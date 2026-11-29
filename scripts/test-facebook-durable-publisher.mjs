import assert from "node:assert/strict";
import { executeFacebookPublication } from "./facebook-durable-publisher.mjs";
import { createHash } from "node:crypto";
const caption = "Approved exact Facebook caption";
const mediaHash = "a".repeat(64);
const captionHash = createHash("sha256").update(caption).digest("hex");
function fixture({ fetchImpl, replay = false, auditFails = false } = {}) {
  const calls = [];
  const api = {
    async getContent() { calls.push("content"); return { item: { id: "nf-content-001", status: "approved", caption, media_sha256: mediaHash, caption_sha256: captionHash } }; },
    async getCircuitBreaker() { calls.push("circuit-read"); return { open: false }; },
    async reservePublication() { calls.push("reserve"); return { reservation_id: "attempt-001", state: "reserved", ...(replay ? { idempotent_replay: true } : {}) }; },
    async recordPublicationAudit(event) { calls.push(event.eventType); if (auditFails) throw new Error("audit unavailable"); return { ok: true }; },
    async openCircuitBreaker() { calls.push("circuit-open"); return { open: true }; },
    async reconcilePublication(event) { calls.push("reconcile:" + event.outcome); return { state: event.outcome }; }
  };
  return { api, calls, fetchImpl: fetchImpl || (async () => new Response(JSON.stringify({ id: "meta-123" }), { status: 200 })) };
}
const input = { graphVersion: "v25.0", pageId: "1431329126735709", accessToken: "test-token", contentId: "nf-content-001", message: caption, idempotencyKey: "facebook-nf-content-001" };
{
 const f=fixture(); const result=await executeFacebookPublication({ ...input, ...f });
 assert.equal(result.platform_post_id,"meta-123"); assert.ok(f.calls.includes("reconcile:confirmed"));
}
{
 const f=fixture({replay:true}); await assert.rejects(()=>executeFacebookPublication({...input,...f}),/will not be retried/);
 assert.equal(f.calls.includes("provider.request"),false);
}
{
 const f=fixture({fetchImpl:async()=>{throw new Error("socket timeout");}});
 await assert.rejects(()=>executeFacebookPublication({...input,...f}),/ambiguous/);
 assert.ok(f.calls.includes("reconcile:ambiguous"));
}
{
 const f=fixture({fetchImpl:async()=>new Response(JSON.stringify({error:{code:190,message:"invalid token"}}),{status:400})});
 await assert.rejects(()=>executeFacebookPublication({...input,...f}),/rejected the request/);
 assert.ok(f.calls.includes("reconcile:failed"));
}
{
 const f=fixture({fetchImpl:async()=>new Response(JSON.stringify({error:{code:4,message:"rate limit"}}),{status:429})});
 await assert.rejects(()=>executeFacebookPublication({...input,...f,shouldOpenCircuit:({status})=>status===429}),/rejected the request/);
 assert.ok(f.calls.includes("circuit-open")); assert.ok(f.calls.includes("reconcile:failed"));
}
{
 const f=fixture({auditFails:true}); await assert.rejects(()=>executeFacebookPublication({...input,...f}),/audit failed/);
 assert.equal(f.calls.includes("provider.request"),true); assert.equal(f.calls.includes("reconcile:failed"),true);
 assert.equal(f.calls.includes("provider.response"),false);
}
{
 const f=fixture(); f.api.getContent=async()=>({item:{id:"nf-content-001",status:"approved",caption:caption+" changed",media_sha256:mediaHash,caption_sha256:captionHash}});
 await assert.rejects(()=>executeFacebookPublication({...input,...f}),/exact caption/);
 assert.equal(f.calls.includes("reserve"),false);
}
console.log("PASS: Facebook durable lifecycle success, replay suppression, timeout ambiguity, provider rejection, rate-limit circuit opening, audit fail-closed and exact-caption binding");
