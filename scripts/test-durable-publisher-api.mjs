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
  ["GET", "publisher"], ["POST", "publisher"], ["POST", "publisher"]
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

const lifecycleCalls = [];
const lifecycleApi = createDurablePublisherApi({
  baseUrl: "https://publisher.example", publisherSecret, publisherId, ownerSecret, ownerId,
  now: () => now,
  fetchImpl: async (url, init) => {
    const claims = JSON.parse(Buffer.from(init.headers.authorization.split(".")[1], "base64url").toString("utf8"));
    lifecycleCalls.push({ path: new URL(url).pathname, role: claims.role, body: init.body ? JSON.parse(init.body) : null });
    return new Response(JSON.stringify({ ok: true, open: false, audit_event_id: "audit-001", closed_by: ownerId }), { status: 200 });
  }
});
assert.equal((await lifecycleApi.getCircuitBreaker()).open, false);
assert.equal((await lifecycleApi.openCircuitBreaker({ reason: "Meta rate limit" })).open, false);
assert.equal((await lifecycleApi.recordPublicationAudit({
  eventType: "provider.request", reservationId: "attempt-123",
  correlationId: "b9a7d89c-5a33-4c10-8b5e-0a1b2c3d4e5f", requestSha256: "a".repeat(64)
})).audit_event_id, "audit-001");
assert.equal((await lifecycleApi.resetCircuitBreaker({ reason: "reviewed", manualReviewConfirmed: true })).closed_by, ownerId);
assert.deepEqual(lifecycleCalls.map((call) => [call.path, call.role]), [
  ["/api/meta/circuit-breaker", "publisher"],
  ["/api/meta/circuit-breaker/open", "publisher"],
  ["/api/publication-audit-events", "publisher"],
  ["/api/meta/circuit-breaker/reset", "owner"]
]);
assert.equal(lifecycleCalls[2].body.request_sha256, "a".repeat(64));
assert.equal(lifecycleCalls[3].body.manual_review_confirmed, true);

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


let publisherOnlyRole;
const publisherOnlyApi = createDurablePublisherApi({
  baseUrl: "https://publisher.example", publisherSecret, publisherId,
  fetchImpl: async (_url, init) => {
    publisherOnlyRole = JSON.parse(Buffer.from(init.headers.authorization.split(".")[1], "base64url").toString("utf8")).role;
    return new Response(JSON.stringify({ ok: true, state: "ambiguous" }), { status: 200 });
  }
});
await publisherOnlyApi.reconcilePublication({ attemptId: "attempt-123", outcome: "ambiguous", errorCode: "REMOTE_TIMEOUT" });
assert.equal(publisherOnlyRole, "publisher");
await assert.rejects(
  () => publisherOnlyApi.resetCircuitBreaker({ reason: "reviewed", manualReviewConfirmed: true }),
  /Unsupported durable publisher API role/
);

const failedApi = createDurablePublisherApi({
  baseUrl: "https://publisher.example", publisherSecret, publisherId, ownerSecret, ownerId,
  fetchImpl: async () => new Response(JSON.stringify({ ok: false, error: "unauthorized" }), { status: 401 })
});
await assert.rejects(() => failedApi.getContent("nf-test-001"), /HTTP 401, unauthorized/);

console.log("PASS: signed publisher/owner API client, exact-hash reservation payload, owner reconciliation, HTTPS and fail-closed configuration");
