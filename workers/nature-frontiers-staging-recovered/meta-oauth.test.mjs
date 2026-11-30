import { test } from "node:test";
import assert from "node:assert/strict";
import { handleMetaOAuth, metaGraphRead } from "./meta-oauth.js";

const origin = "https://nature-frontiers-staging.example.workers.dev";
const encryptionSecret = "x".repeat(48);

async function sealToken(token, secret, aad) {
  const material = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  const key = await crypto.subtle.importKey("raw", material, { name: "AES-GCM" }, false, ["encrypt"]);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce, additionalData: new TextEncoder().encode(aad) },
    key,
    new TextEncoder().encode(token)
  );
  const encode = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)));
  return { ciphertext: encode(ciphertext), nonce: encode(nonce) };
}

test("Meta OAuth start is blocked before DB mutation or external requests", async () => {
  let dbCalls = 0;
  let fetchCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { fetchCalls += 1; throw new Error("network must not be called"); };
  try {
    const response = await handleMetaOAuth(
      new Request(origin + "/api/meta/oauth/start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirmation: "START META ACCOUNT CONNECTION" })
      }),
      { DB: { prepare() { dbCalls += 1; throw new Error("DB must not be touched"); } } },
      { user: { id: "nf-staging-owner" } }
    );
    assert.equal(response.status, 423);
    assert.equal((await response.json()).error, "oauth_write_flow_disabled_by_account_policy");
    assert.equal(dbCalls, 0);
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Meta OAuth callback is blocked before state consumption, token exchange or persistence", async () => {
  let dbCalls = 0;
  let fetchCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { fetchCalls += 1; throw new Error("network must not be called"); };
  try {
    const response = await handleMetaOAuth(
      new Request(origin + "/api/meta/oauth/callback?state=" + "a".repeat(64) + "&code=must-not-be-exchanged"),
      { DB: { prepare() { dbCalls += 1; throw new Error("DB must not be touched"); } } },
      null
    );
    assert.equal(response.status, 423);
    assert.equal((await response.json()).error, "oauth_write_flow_disabled_by_account_policy");
    assert.equal(dbCalls, 0);
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("read-only Facebook identity verification uses Graph GET and requires only read permissions and ANALYZE task", async () => {
  const pageToken = "existing-read-only-page-token";
  const sealed = await sealToken(pageToken, encryptionSecret, "11111111-1111-4111-8111-111111111111:page-123");
  const row = {
    id: "11111111-1111-4111-8111-111111111111",
    page_id: "page-123",
    page_name: "Nature Frontiers",
    instagram_business_account_id: null,
    access_token_ciphertext: sealed.ciphertext,
    access_token_nonce: sealed.nonce,
    granted_permissions_json: JSON.stringify(["pages_show_list", "pages_read_engagement"]),
    page_tasks_json: JSON.stringify(["ANALYZE"]),
    status: "unverified"
  };
  const writes = [];
  const db = {
    prepare(sql) {
      return {
        values: [],
        bind(...values) { this.values = values; return this; },
        async first() { return sql.includes("FROM meta_connections") ? row : null; },
        async run() { writes.push({ sql, values: this.values }); return { meta: { changes: 1 } }; }
      };
    }
  };
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    calls.push({ url: String(input), method: init.method, authorization: new Headers(init.headers).get("authorization") });
    return Response.json({ id: "page-123", name: "Nature Frontiers", instagram_business_account: null });
  };
  try {
    const response = await handleMetaOAuth(
      new Request(origin + "/api/meta/connections/11111111-1111-4111-8111-111111111111/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirmation: "VERIFY NATURE FRONTIERS PAGE", expectedPageId: "page-123" })
      }),
      { NF_META_TOKEN_ENCRYPTION_KEY: encryptionSecret, NF_META_GRAPH_API_VERSION: "v27.0", DB: db },
      { user: { id: "nf-staging-owner" } }
    );
    assert.equal(response.status, 200);
    assert.equal((await response.json()).facebook.verified, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "GET");
    assert.match(calls[0].url, /graph\.facebook\.com\/v27\.0\/page-123/);
    assert.equal(calls[0].authorization, "Bearer " + pageToken);
    assert.equal(writes.length, 2);
    assert.ok(writes.every(item => item.sql.startsWith("UPDATE meta_connections") || item.sql.startsWith("INSERT INTO audit_events")));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("read-only identity verification rejects write-capable Page tasks", async () => {
  const sealed = await sealToken("existing-page-token", encryptionSecret, "22222222-2222-4222-8222-222222222222:page-456");
  const row = {
    id: "22222222-2222-4222-8222-222222222222",
    page_id: "page-456",
    page_name: "Nature Frontiers",
    access_token_ciphertext: sealed.ciphertext,
    access_token_nonce: sealed.nonce,
    granted_permissions_json: JSON.stringify(["pages_show_list", "pages_read_engagement"]),
    page_tasks_json: JSON.stringify(["CREATE_CONTENT"]),
    status: "unverified"
  };
  let writes = 0;
  const db = {
    prepare(sql) {
      return {
        bind() { return this; },
        async first() { return row; },
        async run() { writes += 1; return { meta: { changes: 1 } }; }
      };
    }
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ id: "page-456", name: "Nature Frontiers" });
  try {
    await assert.rejects(
      handleMetaOAuth(
        new Request(origin + "/api/meta/connections/22222222-2222-4222-8222-222222222222/verify", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ confirmation: "VERIFY NATURE FRONTIERS PAGE", expectedPageId: "page-456" })
        }),
        { NF_META_TOKEN_ENCRYPTION_KEY: encryptionSecret, DB: db },
        { user: { id: "nf-staging-owner" } }
      ),
      error => error?.status === 403 && /ANALYZE/.test(error.message)
    );
    assert.equal(writes, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Meta Graph reads reject unexpected redirects without following them", async () => {
  const originalFetch = globalThis.fetch;
  let redirectMode;
  globalThis.fetch = async (_input, init = {}) => {
    redirectMode = init.redirect;
    return new Response(null, {
      status: 302,
      headers: { location: "https://unexpected.example.invalid/redirect" }
    });
  };
  try {
    await assert.rejects(
      () => metaGraphRead("me/permissions", "test-token", "v27.0"),
      error => error?.status === 502 && /unexpected redirect/.test(error.message)
    );
    assert.equal(redirectMode, "manual");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
