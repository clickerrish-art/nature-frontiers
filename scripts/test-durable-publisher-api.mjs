import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createDurablePublisherApi } from "./durable-publisher-api.mjs";

const publisherSecret = "publisher-test-secret-0123456789abcdef";
const ownerSecret = "owner-test-secret-0123456789abcdef";
const publisherId = "nf-publisher-service";
const ownerId = "nf-owner-recovery";
const now = 1_795_000_000_000;
const calls = [];

const api = createDurablePublisherApi({
  baseUrl: "https://publisher.example",
  publisherSecret, publisherId, ownerSecret, ownerId,
  now: () => now,
  fetchImpl: async (url, init) => {
    const token = init.headers.authorization.slice("Bearer ".length);
    const [headerPart, payloadPart, signature] = token.split(".");
    const header = JSON.parse(Buffer.from(headerPart, "base64url").toString("utf8"));
    const claims = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8"));
    const secret = claims.role === "publisher" ? publisherSecret : ownerSecret;
    const expected = createHmac("sha256", secret).update(headerPart + "." + payloadPart).digest("base64url");
    assert.equal(signature, expected);
    assert.deepEqual(header, { alg: "HS256", typ: "JWT" });
    assert.equal(claims.aud, "nature-frontiers-publisher-api");
    assert.equal(claims.sub, claims.role === "publisher" ? publisherId : ownerId);
    assert.equal(claims.exp - claims.iat, 300);
    assert.match(claims.jti, /^[a-f0-9-]{36}$/i);
    calls.push({ url, method: init.method ?? "GET", role: claims.role, body: init.body ? JSON.parse(init.body) : null });
    const payload = calls.length === 1
      ? { ok: true, item: { id: "nf-test-001", status: "approved" } }
      : calls.length === 2
        ? { ok: true, reservation_id: "attempt-123", state: "reserved" }
        : { ok: true, reservation_id: "attempt-123", state: "confirmed" };
    return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
  }
});

const item = await api.getContent("nf-test-001");
assert.equal(item.item.status, "approved");
const reservation = await api.reservePublication({
  contentId: "nf-test-001",
  platform: "facebook",
  accountId: "1431329126735709",
  idempotencyKey: "nf-test-idempotency-001",
  mediaSha256: "a".repeat(64),
  captionSha256: "b".repeat(64)
});
assert.equal(reservation.reservation_id, "attempt-123");
const reconciled = await api.reconcilePublication({
  attemptId: "attempt-123",
  outcome: "confirmed",
  platformPostId: "meta-post-001"
});
assert.equal(reconciled.state, "confirmed");

assert.deepEqual(calls.map((call) => [call.method, call.role]), [
  ["GET", "publisher"], ["POST", "publisher"], ["POST", "owner"]
]);
assert.deepEqual(calls[1].body, {
  content_id: "nf-test-001",
  platform: "facebook",
  account_id: "1431329126735709",
  idempotency_key: "nf-test-idempotency-001",
  media_sha256: "a".repeat(64),
  caption_sha256: "b".repeat(64)
});
assert.equal(calls[2].body.platform_post_id, "meta-post-001");

assert.throws(() => createDurablePublisherApi({
  baseUrl: "http://publisher.example", publisherSecret, publisherId, ownerSecret, ownerId
}), /trusted HTTPS/);
const longLifetimeApi = createDurablePublisherApi({
  baseUrl: "https://publisher.example", publisherSecret, publisherId, ownerSecret, ownerId,
  tokenLifetimeSeconds: 901
});
await assert.rejects(() => longLifetimeApi.getContent("nf-test-001"), /between 1 and 900/);
assert.throws(() => createDurablePublisherApi({
  baseUrl: "https://publisher.example", publisherSecret, publisherId, ownerSecret: publisherSecret, ownerId
}), /must be distinct/);

const failedApi = createDurablePublisherApi({
  baseUrl: "https://publisher.example", publisherSecret, publisherId, ownerSecret, ownerId,
  fetchImpl: async () => new Response(JSON.stringify({ ok: false, error: "unauthorized" }), { status: 401 })
});
await assert.rejects(() => failedApi.getContent("nf-test-001"), /HTTP 401, unauthorized/);

console.log("PASS: signed publisher/owner API client, exact-hash reservation payload, owner reconciliation, HTTPS and fail-closed configuration");
