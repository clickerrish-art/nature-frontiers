import assert from "node:assert/strict";
import test from "node:test";
import publisher from "./publisher-lifecycle-rehearsal-entry.js";
import mediaRehearsal from "./publisher-media-rehearsal-entry.js";
import mediaWorker from "../phase1-media-worker/worker.js";

const request=(path,method="GET",headers={})=>new Request("https://publisher-rehearsal.example"+path,{method,headers});
const ownerToken="test-owner-token-that-is-long-enough-for-authentication";
const noReadDb={prepare(){throw new Error("database must not be touched by this test");}};

test("isolated publisher and media entrypoints expose fetch only",()=>{
  for (const entrypoint of [mediaRehearsal, mediaWorker]) {
    assert.equal(typeof entrypoint.fetch,"function");
    assert.equal(entrypoint.scheduled,undefined);
    assert.equal(entrypoint.queue,undefined);
  }
});

test("lifecycle rehearsal entrypoint exposes fetch only",()=>{
  assert.equal(typeof publisher.fetch,"function");
  assert.equal(publisher.scheduled,undefined);
  assert.equal(publisher.queue,undefined);
});

test("health fails closed before reading any database unless exact plan-only target is enabled",async()=>{
  const response=await publisher.fetch(request("/health"),{DB:noReadDb});
  assert.equal(response.status,503);
  assert.deepEqual(await response.json(),{status:"blocked",planOnly:true,providerMutation:false});
});

test("owner routes reject missing and incorrect header credentials",async()=>{
  const env={NF_PUBLISHER_REHEARSAL_OWNER_TOKEN:ownerToken,DB:noReadDb};
  const missing=await publisher.fetch(request("/api/publisher/planner","POST"),env);
  assert.equal(missing.status,401);
  const incorrect=await publisher.fetch(request("/api/publisher/planner","POST",{"Authorization":"Bearer wrong"}),env);
  assert.equal(incorrect.status,401);
});

test("query-string credentials never authenticate the owner route",async()=>{
  const response=await publisher.fetch(request("/api/publisher/planner?token="+encodeURIComponent(ownerToken),"POST"),{
    NF_PUBLISHER_REHEARSAL_OWNER_TOKEN:ownerToken,
    DB:noReadDb
  });
  assert.equal(response.status,401);
});

test("missing owner secret fails closed without touching the database",async()=>{
  const response=await publisher.fetch(request("/api/publisher/maintenance","POST"),{DB:noReadDb});
  assert.equal(response.status,503);
});

test("planner and maintenance remain disabled without the explicit plan-only gate",async()=>{
  const env={NF_PUBLISHER_REHEARSAL_OWNER_TOKEN:ownerToken,DB:noReadDb};
  const planner=await publisher.fetch(request("/api/publisher/planner","POST",{"Authorization":"Bearer "+ownerToken}),env);
  assert.equal(planner.status,200);
  assert.deepEqual(await planner.json(),{status:"disabled",scanned:0,created:0,idempotent:0,blocked:0,providerMutation:false});
  const maintenance=await publisher.fetch(request("/api/publisher/maintenance","POST",{"Authorization":"Bearer "+ownerToken}),env);
  assert.equal(maintenance.status,200);
  assert.deepEqual(await maintenance.json(),{status:"disabled",scanned:0,recovered:0,reconciliationRequired:0,blocked:0,providerMutation:false});
});
