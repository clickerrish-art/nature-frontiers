import assert from "node:assert/strict";
import { executeFacebookPublication } from "./facebook-durable-publisher.mjs";
import { createHash } from "node:crypto";

const caption = "Approved exact Facebook photo caption";
const mediaBytes = Buffer.from("exact approved Facebook photo bytes");
const mediaHash = createHash("sha256").update(mediaBytes).digest("hex");
const captionHash = createHash("sha256").update(caption).digest("hex");

function fixture({ fetchImpl, replay = false, auditFails = false, contentOverrides = {} } = {}) {
  const calls = [];
  const api = {
    async getContent() {
      calls.push("content");
      return { item: {
        id: "nf-content-001", status: "approved", content_type: "feed_post",
        caption, media_url: "https://cdn.example.org/approved.jpg",
        media_sha256: mediaHash, caption_sha256: captionHash, ...contentOverrides
      } };
    },
    async getCircuitBreaker() { calls.push("circuit-read"); return { open: false }; },
    async reservePublication() {
      calls.push("reserve");
      return { reservation_id: "attempt-001", state: "reserved", ...(replay ? { idempotent_replay: true } : {}) };
    },
    async recordPublicationAudit(event) {
      calls.push(event.eventType);
      if (auditFails) throw new Error("audit unavailable");
      return { ok: true };
    },
    async openCircuitBreaker() { calls.push("circuit-open"); return { open: true }; },
    async reconcilePublication(event) { calls.push("reconcile:" + event.outcome); return { state: event.outcome }; }
  };
  const defaultFetch = async (url, options = {}) => {
    calls.push((options.method || "GET") + ":" + String(url));
    if (options.method === "GET") {
      return new Response(mediaBytes, { status: 200, headers: {
        "content-type": "image/jpeg", "content-length": String(mediaBytes.byteLength)
      } });
    }
    assert.equal(options.method, "POST");
    assert.match(String(url), /graph\.facebook\.com\/v\d+\.\d+\/1431329126735709\/photos$/);
    assert.ok(options.body instanceof FormData);
    assert.equal(options.body.get("caption"), caption);
    assert.equal(options.body.get("published"), "true");
    assert.equal(options.body.get("access_token"), "test-token");
    const source = options.body.get("source");
    assert.ok(source instanceof Blob);
    assert.equal(source.type, "image/jpeg");
    assert.equal(source.size, mediaBytes.byteLength);
    return new Response(JSON.stringify({ id: "meta-photo-123", post_id: "meta-post-123" }), { status: 200 });
  };
  return { api, calls, fetchImpl: fetchImpl || defaultFetch };
}

const input = {
  graphVersion: "v27.0", pageId: "1431329126735709", accessToken: "test-token",
  contentId: "nf-content-001", message: caption, idempotencyKey: "facebook-nf-content-001"
};
{
  const f = fixture();
  const result = await executeFacebookPublication({ ...input, ...f });
  assert.equal(result.platform_post_id, "meta-post-123");
  assert.ok(f.calls.includes("reconcile:confirmed"));
  assert.ok(f.calls.some(call => call.includes("/photos")));
}
{
  const f = fixture({ replay: true });
  await assert.rejects(() => executeFacebookPublication({ ...input, ...f }), /will not be retried/);
  assert.equal(f.calls.some(call => call.includes("graph.facebook.com")), false);
  assert.equal(f.calls.includes("provider.request"), false);
}
{
  const f = fixture({ fetchImpl: async (url, options = {}) => {
    if (options.method !== "POST") return new Response(mediaBytes, { status: 200, headers: { "content-type": "image/jpeg" } });
    throw new Error("socket timeout");
  } });
  await assert.rejects(() => executeFacebookPublication({ ...input, ...f }), /ambiguous/);
  assert.ok(f.calls.includes("reconcile:ambiguous"));
}
{
  const f = fixture({ fetchImpl: async (url, options = {}) => options.method === "POST"
    ? new Response(JSON.stringify({ error: { code: 190, message: "invalid token" } }), { status: 400 })
    : new Response(mediaBytes, { status: 200, headers: { "content-type": "image/jpeg" } }) });
  await assert.rejects(() => executeFacebookPublication({ ...input, ...f }), /rejected the request/);
  assert.ok(f.calls.includes("reconcile:failed"));
}
{
  const f = fixture({ fetchImpl: async (url, options = {}) => options.method === "POST"
    ? new Response(JSON.stringify({ error: { code: 4, message: "rate limit" } }), { status: 429 })
    : new Response(mediaBytes, { status: 200, headers: { "content-type": "image/jpeg" } }) });
  await assert.rejects(() => executeFacebookPublication({
    ...input, ...f, shouldOpenCircuit: ({ status }) => status === 429
  }), /rejected the request/);
  assert.ok(f.calls.includes("circuit-open"));
  assert.ok(f.calls.includes("reconcile:failed"));
}
{
  const f = fixture({ auditFails: true });
  await assert.rejects(() => executeFacebookPublication({ ...input, ...f }), /audit failed/);
  assert.equal(f.calls.some(call => call.includes("graph.facebook.com")), false);
  assert.ok(f.calls.includes("reconcile:failed"));
}
{
  const f = fixture({ contentOverrides: { media_sha256: "f".repeat(64) } });
  await assert.rejects(() => executeFacebookPublication({ ...input, ...f }), /do not match the approved SHA-256/);
  assert.equal(f.calls.includes("reserve"), false);
  assert.equal(f.calls.some(call => call.includes("graph.facebook.com")), false);
}
{
  const f = fixture({ contentOverrides: { content_type: "reel" } });
  await assert.rejects(() => executeFacebookPublication({ ...input, ...f }), /Reels remain disabled/);
  assert.equal(f.calls.includes("reserve"), false);
  assert.equal(f.calls.some(call => call.includes("graph.facebook.com")), false);
}
{
  const f = fixture({ fetchImpl: async () => new Response(mediaBytes, { status: 200, headers: { "content-type": "text/html" } }) });
  await assert.rejects(() => executeFacebookPublication({ ...input, ...f }), /JPEG or PNG/);
  assert.equal(f.calls.includes("reserve"), false);
}
{
  const f = fixture();
  f.api.getContent = async () => ({ item: {
    id: "nf-content-001", status: "approved", content_type: "feed_post", caption: caption + " changed",
    media_url: "https://cdn.example.org/approved.jpg", media_sha256: mediaHash, caption_sha256: captionHash
  } });
  await assert.rejects(() => executeFacebookPublication({ ...input, ...f }), /exact caption/);
  assert.equal(f.calls.includes("reserve"), false);
}
console.log("PASS: Facebook photo dispatch, exact media SHA-256 binding, replay suppression, timeout ambiguity, provider rejection, rate-limit circuit opening, audit fail-closed, MIME rejection, unsupported Reel hold and exact-caption binding");
