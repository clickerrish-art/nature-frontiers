import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { executeInstagramDurablePublication } from "./instagram-durable-publisher.mjs";

const caption = "Approved Instagram wildlife caption";
const mediaSha = "a".repeat(64);
const captionSha = "b".repeat(64);
const campaign = { id: "ig-campaign-001", caption };
const gate = { ok: true, caption_sha256: captionSha, media_sha256: [mediaSha] };

function fixture({ replay = false, providerPhase, providerContainerId, open = false, auditFails = false, contentOverride, runResult, runThrows = false, providerError } = {}) {
  const calls = [];
  const contentId = "nf-ig-content-001";
  const accountId = "17841413164146618";
  const fingerprint = createHash("sha256").update(JSON.stringify({
    contentId, accountId, captionSha256: captionSha, mediaSha256: mediaSha
  })).digest("hex");
  const idempotencyKey = "instagram-" + contentId + "-" + fingerprint;
  const durableApi = {
    async getContent() {
      calls.push("content");
      return { item: contentOverride ?? {
        id: contentId, status: replay ? "publishing" : "approved", caption,
        caption_sha256: captionSha, media_sha256: mediaSha,
        attempts: replay ? [{
          idempotency_key: idempotencyKey, platform: "instagram", account_id: accountId,
          caption_sha256: captionSha, media_sha256: mediaSha, state: "reserved"
        }] : []
      } };
    },
    async getCircuitBreaker() { calls.push("circuit"); return { open }; },
    async reservePublication(args) {
      calls.push("reserve");
      assert.equal(args.platform, "instagram");
      assert.equal(args.accountId, "17841413164146618");
      return {
        reservation_id: "attempt-ig-001", state: "reserved",
        provider_phase: providerPhase ?? (replay ? "container_creating" : "reserved"),
        ...(providerContainerId ? { provider_container_id: providerContainerId } : {}),
        ...(replay ? { idempotent_replay: true } : {})
      };
    },
    async updatePublicationProgress(event) { calls.push("progress:" + event.expectedPhase + "->" + event.phase); return { ok: true }; },
    async recordPublicationAudit(event) {
      calls.push("audit:" + event.eventType);
      if (auditFails) throw new Error("audit unavailable");
      return { ok: true };
    },
    async reconcilePublication(event) {
      calls.push("reconcile:" + event.outcome);
      return { state: event.outcome };
    },
    async openCircuitBreaker(event) { calls.push("circuit-open:" + event.reason); return { open: true }; }
  };
  const runCampaign = async ({ onProviderError, reservation, updateProgress } = {}) => {
    assert.equal(reservation.reservation_id, "attempt-ig-001");
    assert.equal(typeof updateProgress, "function");
    calls.push("provider-workflow");
    if (providerError) await onProviderError?.(providerError);
    if (providerPhase === "container_created") await updateProgress({ expectedPhase: "container_created", phase: "publishing" });
    if (runThrows) throw new Error("provider timeout");
    return runResult ?? { ok: true, status: "published", mediaId: "ig-media-123", permalink: "https://www.instagram.com/p/example/" };
  };
  return { durableApi, runCampaign, calls };
}
const input = {
  durableApi: null, contentId: "nf-ig-content-001", accountId: "17841413164146618",
  campaign, gate, runCampaign: null
};

{
  const f = fixture();
  const result = await executeInstagramDurablePublication({ ...input, ...f });
  assert.equal(result.durableReservationId, "attempt-ig-001");
  assert.equal(result.durableState, "confirmed");
  assert.ok(f.calls.includes("reconcile:confirmed"));
}
{
  const f = fixture({ replay: true });
  await assert.rejects(() => executeInstagramDurablePublication({ ...input, ...f }), /owner reconciliation/);
  assert.equal(f.calls.includes("provider-workflow"), false);
}
{
  const f = fixture({ replay: true, providerPhase: "container_created", providerContainerId: "ig-container-001" });
  const result = await executeInstagramDurablePublication({ ...input, ...f });
  assert.equal(result.durableState, "confirmed");
  assert.ok(f.calls.includes("provider-workflow"));
  assert.ok(f.calls.includes("progress:container_created->publishing"));
}
{
  const f = fixture({ replay: true, providerPhase: "reserved" });
  const result = await executeInstagramDurablePublication({ ...input, ...f });
  assert.equal(result.durableState, "confirmed");
  assert.ok(f.calls.includes("provider-workflow"));
}
{
  const f = fixture({ replay: true, providerPhase: "publishing" });
  await assert.rejects(() => executeInstagramDurablePublication({ ...input, ...f }), /owner reconciliation/);
  assert.ok(f.calls.includes("reconcile:ambiguous"));
  assert.equal(f.calls.includes("provider-workflow"), false);
}
{
  const f = fixture({ open: true });
  await assert.rejects(() => executeInstagramDurablePublication({ ...input, ...f }), /circuit breaker is open/);
  assert.equal(f.calls.includes("reserve"), false);
}
{
  const f = fixture({ contentOverride: { id: "nf-ig-content-001", status: "draft", caption, caption_sha256: captionSha, media_sha256: mediaSha } });
  await assert.rejects(() => executeInstagramDurablePublication({ ...input, ...f }), /must be approved/);
  assert.equal(f.calls.includes("reserve"), false);
}
{
  const f = fixture({ auditFails: true });
  await assert.rejects(() => executeInstagramDurablePublication({ ...input, ...f }), /request audit failed/);
  assert.equal(f.calls.includes("provider-workflow"), false);
}
{
  const f = fixture({ providerError: { status: 429, code: 4, metaMessage: "rate limit" }, runResult: { ok: false, code: "PUBLISH_OUTCOME_AMBIGUOUS" } });
  await executeInstagramDurablePublication({
    ...input, ...f, shouldOpenCircuit: ({ status, code }) => status === 429 || code === 4
  });
  assert.ok(f.calls.some((call) => call.startsWith("circuit-open:")));
}
{
  const f = fixture({ runThrows: true });
  await assert.rejects(() => executeInstagramDurablePublication({ ...input, ...f }), /ambiguous/);
  assert.ok(f.calls.includes("reconcile:ambiguous"));
}
{
  const f = fixture({ runResult: { ok: false, code: "PUBLISH_OUTCOME_AMBIGUOUS", message: "uncertain" } });
  const result = await executeInstagramDurablePublication({ ...input, ...f });
  assert.equal(result.durableState, "ambiguous");
  assert.ok(f.calls.includes("reconcile:ambiguous"));
}
{
  const f = fixture({ runResult: { ok: false, code: "CONTAINER_NOT_READY", message: "not ready" } });
  const result = await executeInstagramDurablePublication({ ...input, ...f });
  assert.equal(result.durableState, "failed");
  assert.ok(f.calls.includes("reconcile:failed"));
}
{
  const f = fixture({ runResult: { ok: false, code: "CONTAINER_NOT_READY", retryable: true } });
  const result = await executeInstagramDurablePublication({ ...input, ...f });
  assert.equal(result.durableState, "reserved");
  assert.ok(!f.calls.some(call => call.startsWith("reconcile:")));
}
{
  const f = fixture();
  const badGate = { ...gate, caption_sha256: "0".repeat(64) };
  await assert.rejects(() => executeInstagramDurablePublication({ ...input, ...f, gate: badGate }), /exact caption and media hashes/);
  assert.equal(f.calls.includes("reserve"), false);
}
console.log("PASS: Instagram durable reservation, exact-hash binding, circuit blocking, replay suppression, audit fail-closed, timeout ambiguity and reconciliation");
