import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { handlePrivateMediaStream } from "./private-media-stream.js";

if (!globalThis.crypto) globalThis.crypto = webcrypto;

const ASSET = "a6a6b7c8-9d10-4e11-8f12-131415161718";
const PLAN = "b7b7c8d9-0e11-4f22-9a23-242526272829";
const SECRET = "isolated-media-stream-hmac-secret-0123456789abcdef";
const MEDIA = Uint8Array.from([0,0,0,20,102,116,121,112,105,115,111,109,0,0,0,0,109,112,52,50,0,0,0,1]);
const KEY = "phase1-test-only/" + ASSET + "/private-media.mp4";

async function sha(bytes) {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map(value => value.toString(16).padStart(2, "0")).join("");
}
async function hmac(value) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value)))]
    .map(value => value.toString(16).padStart(2, "0")).join("");
}
function fixture() {
  const mediaSha256Promise = sha(MEDIA);
  const plan = { assetId: ASSET, sourceSha256: null, originType: "stock", provider: "pexels" };
  const planJson = JSON.stringify(plan);
  const rightsEvidence = {
    provider: "pexels", providerAssetId: "test-asset", sourceUrl: "https://www.pexels.com/video/test/",
    creatorName: "Test Creator", creatorProfileUrl: "https://www.pexels.com/@test",
    licenseUrl: "https://www.pexels.com/license/", licenseCheckedAt: "2026-11-29T00:00:00.000Z",
    reviewedAt: "2026-11-29T00:01:00.000Z", reviewedBy: "owner:test", rightsNote: "Isolated unit fixture"
  };
  const rowPromise = (async () => {
    const mediaSha256 = await mediaSha256Promise;
    plan.sourceSha256 = mediaSha256;
    const canonicalPlanJson = JSON.stringify(plan);
    const planSha256 = await sha(new TextEncoder().encode(canonicalPlanJson));
    const rightsEvidenceSha256 = await sha(new TextEncoder().encode(JSON.stringify(rightsEvidence)));
    return {
      provider: "pexels", provider_asset_id: "test-asset",
      source_url: rightsEvidence.sourceUrl, creator_name: rightsEvidence.creatorName,
      creator_profile_url: rightsEvidence.creatorProfileUrl, license_url: rightsEvidence.licenseUrl,
      license_checked_at: rightsEvidence.licenseCheckedAt, rights_verified_at: rightsEvidence.reviewedAt,
      rights_verified_by: rightsEvidence.reviewedBy, rights_note: rightsEvidence.rightsNote,
      rights_evidence_sha256: rightsEvidenceSha256, storage_key: KEY, media_sha256: mediaSha256,
      byte_length: MEDIA.byteLength, rights_status: "licensed", inspection_status: "passed",
      asset_status: "downloaded", plan_json: canonicalPlanJson, plan_sha256: planSha256,
      plan_status: "plan_only", approval_status: "approved", approved_by: "owner:test",
      approved_at: "2026-11-29T00:02:00.000Z"
    };
  })();
  const consumed = new Set();
  let dbCalls = 0;
  const db = {
    prepare(sql) {
      dbCalls++;
      return {
        bind(...values) {
          return {
            async run() {
              if (!sql.includes("INSERT INTO private_media_stream_nonces")) throw new Error("Unexpected D1 write");
              const nonceHash = values[0];
              if (consumed.has(nonceHash)) return { meta: { changes: 0 } };
              consumed.add(nonceHash);
              return { meta: { changes: 1 } };
            },
            async first() {
              if (sql.includes("SELECT a.provider")) return rowPromise;
              if (sql.includes("SELECT details_json")) {
                const row = await rowPromise;
                return { details_json: JSON.stringify({
                  rightsEvidenceSha256: row.rights_evidence_sha256,
                  platforms: ["facebook", "instagram"]
                }) };
              }
              throw new Error("Unexpected D1 query");
            }
          };
        }
      };
    }
  };
  const objects = new Map([[KEY, MEDIA.slice()]]);
  const bucket = {
    async get(key) {
      const bytes = objects.get(key);
      if (!bytes) return null;
      const copy = bytes.slice();
      return { size: copy.byteLength, arrayBuffer: async () => copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength) };
    }
  };
  return { env: { DB: db, MEDIA_BUCKET: bucket, MEDIA_STREAM_HMAC_SECRET: SECRET }, objects, dbCalls: () => dbCalls, consumed };
}
async function signedRequest(mediaSha256, nonce = "a".repeat(32), timestamp = String(Date.now())) {
  const path = "/internal/media-stream/" + ASSET + "/" + PLAN + "/" + mediaSha256;
  const signature = await hmac(["GET", path, mediaSha256, timestamp, nonce].join("\n"));
  return new Request("https://media-worker.invalid" + path, {
    method: "GET",
    headers: { "X-NF-Timestamp": timestamp, "X-NF-Nonce": nonce, "X-NF-Signature": signature }
  });
}

test("actual media Worker validates signature, rights, exact R2 bytes and one-shot nonce", async () => {
  const state = fixture();
  const mediaSha256 = await sha(MEDIA);
  const request = await signedRequest(mediaSha256);
  const response = await handlePrivateMediaStream(request, state.env);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "video/mp4");
  assert.equal(response.headers.get("x-nf-media-sha256"), mediaSha256);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), MEDIA);

  const replay = await handlePrivateMediaStream(request, state.env);
  assert.equal(replay.status, 409);
  assert.match((await replay.json()).error, /already been used/);
});

test("invalid HMAC is rejected before nonce persistence", async () => {
  const state = fixture();
  const mediaSha256 = await sha(MEDIA);
  const request = await signedRequest(mediaSha256);
  const headers = new Headers(request.headers);
  headers.set("X-NF-Signature", "0".repeat(64));
  const response = await handlePrivateMediaStream(new Request(request, { headers }), state.env);
  assert.equal(response.status, 401);
  assert.equal(state.consumed.size, 0);
});

test("corrupt private R2 bytes are rejected by the real media Worker", async () => {
  const state = fixture();
  const mediaSha256 = await sha(MEDIA);
  state.objects.set(KEY, Uint8Array.from([...MEDIA.slice(0, -1), MEDIA[MEDIA.length - 1] ^ 1]));
  const response = await handlePrivateMediaStream(await signedRequest(mediaSha256), state.env);
  assert.equal(response.status, 422);
  assert.match((await response.json()).error, /SHA-256/);
});

test("expired signed retrieval is rejected before nonce persistence", async () => {
  const state = fixture();
  const mediaSha256 = await sha(MEDIA);
  const request = await signedRequest(mediaSha256, "b".repeat(32), String(Date.now() - 120_000));
  const response = await handlePrivateMediaStream(request, state.env);
  assert.equal(response.status, 401);
  assert.equal(state.consumed.size, 0);
});

test("non-media paths are not claimed by the media stream handler", async () => {
  const state = fixture();
  const response = await handlePrivateMediaStream(new Request("https://media-worker.invalid/health"), state.env);
  assert.equal(response, null);
  assert.equal(state.dbCalls(), 0);
});
