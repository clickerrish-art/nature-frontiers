import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import worker, { captureWorkerResponse, runPhase1Recovery } from "./publisher-media-rehearsal-entry.js";
import { createPhase1RecoveryHandler } from "./phase1-r2-recovery-test.js";
import mediaWorker from "../phase1-media-worker/worker.js";

if(!globalThis.crypto)globalThis.crypto=webcrypto;

const ASSET="a6a6b7c8-9d10-4e11-8f12-131415161718";
const KEY="phase1-test-only/"+ASSET+"/synthetic-corruption-recovery.mp4";
const OWNER="isolated-rehearsal-owner-token-0123456789abcdef0123456789";
const STREAM_SECRET="isolated-media-stream-hmac-secret-0123456789abcdef";
const original=Uint8Array.from([0,0,0,20,102,116,121,112,105,115,111,109,0,0,0,0,109,112,52,50,0,0,0,1]);

async function sha(bytes){
 return [...new Uint8Array(await crypto.subtle.digest("SHA-256",bytes))].map(x=>x.toString(16).padStart(2,"0")).join("");
}
async function hmac(secret,value){
 const key=await crypto.subtle.importKey("raw",new TextEncoder().encode(secret),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
 return [...new Uint8Array(await crypto.subtle.sign("HMAC",key,new TextEncoder().encode(value)))].map(x=>x.toString(16).padStart(2,"0")).join("");
}
function makeEnvironment(expectedHash){
 const objects=new Map([[KEY,original.slice()]]);
 const bucket={
  objects,
  async head(key){const value=objects.get(key);return value?{size:value.byteLength}:null;},
  async get(key){
   const value=objects.get(key);if(!value)return null;
   const copy=value.slice();
   return {arrayBuffer:async()=>copy.buffer.slice(copy.byteOffset,copy.byteOffset+copy.byteLength)};
  },
  async put(key,value){
   const bytes=value instanceof Uint8Array?value.slice():value instanceof ArrayBuffer?new Uint8Array(value):new TextEncoder().encode(String(value));
   objects.set(key,bytes);
   return {};
  }
 };
 const consumed=new Set();
 const mediaWorker={async fetch(request){
  assert.equal(request.method,"GET");
  const nonce=request.headers.get("X-NF-Nonce")||"";
  const timestamp=request.headers.get("X-NF-Timestamp")||"";
  const signature=request.headers.get("X-NF-Signature")||"";
  assert.match(timestamp,/^\d{13}$/);
  assert.match(nonce,/^[a-f0-9-]{32,64}$/i);
  assert.equal(signature,await hmac(STREAM_SECRET,["GET",new URL(request.url).pathname,expectedHash,timestamp,nonce].join("\n")));
  if(consumed.has(nonce))return new Response("Replay rejected",{status:409,headers:{"content-type":"text/plain","cache-control":"no-store"}});
  consumed.add(nonce);
  const object=await bucket.get(KEY);
  if(!object)return new Response("Fixture missing",{status:404});
  const bytes=new Uint8Array(await object.arrayBuffer());
  const actual=await sha(bytes);
  if(actual!==expectedHash)return new Response("Media SHA-256 mismatch",{status:422,headers:{"content-type":"text/plain","cache-control":"no-store","x-content-type-options":"nosniff"}});
  return new Response(bytes,{status:200,headers:{"content-type":"video/mp4","content-length":String(bytes.byteLength),"cache-control":"no-store","x-content-type-options":"nosniff","x-content-sha256":actual}});
 }};
 return {bucket,env:{MEDIA_BUCKET:bucket,MEDIA_WORKER:mediaWorker,MEDIA_STREAM_HMAC_SECRET:STREAM_SECRET,NF_PUBLISHER_REHEARSAL_OWNER_TOKEN:OWNER}};
}

test("query-string credentials and unauthenticated runner requests are rejected before fixture mutation",async()=>{
 const expectedHash=await sha(original);
 const {bucket,env}=makeEnvironment(expectedHash);
 const noAuth=await worker.fetch(new Request("https://runner.invalid/__phase1-test/run",{method:"POST"}),env);
 assert.equal(noAuth.status,401);
 const queryToken=await worker.fetch(new Request("https://runner.invalid/__phase1-test/run?token="+OWNER,{method:"POST"}),env);
 assert.equal(queryToken.status,400);
 const wrong=await worker.fetch(new Request("https://runner.invalid/__phase1-test/run",{method:"POST",headers:{authorization:"Bearer wrong"}}),env);
 assert.equal(wrong.status,401);
 assert.equal(bucket.objects.size,1);
 assert.equal(await sha(bucket.objects.get(KEY)),expectedHash);
});

test("runner captures actual HTTP response metadata/body and verifies exact R2 readback",async()=>{
 const expectedHash=await sha(original);
 const {bucket,env}=makeEnvironment(expectedHash);
 const recoveryHandler=createPhase1RecoveryHandler({expectedSha256:expectedHash});
 const response=await runPhase1Recovery(env,"isolated_unit_test",recoveryHandler);
 assert.equal(response.status,200);
 const summary=await response.json();
 assert.equal(summary.status,"PASS");
 assert.equal(summary.assertions.length,5);
 assert.ok(summary.assertions.every(item=>item.passed),JSON.stringify(summary.assertions));
 assert.equal(summary.response.status,200);
 assert.equal(summary.response.headers["content-type"],"application/json");
 assert.equal(summary.persistence.readBackVerified,true);
 const stored=bucket.objects.get(summary.persistence.key);
 assert.ok(stored);
 assert.equal(await sha(stored),summary.persistence.sha256);
 const record=JSON.parse(new TextDecoder().decode(stored));
 assert.equal(record.response.status,200);
 assert.equal(record.response.bodySha256,summary.response.bodySha256);
 assert.equal(record.response.headers["content-type"],"application/json");
 const testResult=JSON.parse(atob(record.response.bodyBase64));
 assert.equal(testResult.passed,true);
 assert.equal(testResult.assertions.length,5);
 assert.equal(JSON.stringify(record).includes(OWNER),false);
 assert.equal(JSON.stringify(record).includes("token="),false);
 assert.equal(await sha(bucket.objects.get(KEY)),expectedHash,"the fixture must be restored byte-for-byte");
});

test("HTTP response capture preserves status, safe headers, byte length and SHA-256",async()=>{
 const response=await captureWorkerResponse(new Response("actual-response",{status:207,headers:{"content-type":"text/plain","cache-control":"no-store","set-cookie":"must-not-be-captured"}}));
 assert.equal(response.status,207);
 assert.equal(response.headers["content-type"],"text/plain");
 assert.equal(response.headers["cache-control"],"no-store");
 assert.equal("set-cookie" in response.headers,false);
 assert.equal(response.bodyByteLength,15);
 assert.equal(response.bodySha256,await sha(new TextEncoder().encode("actual-response")));
 assert.equal(atob(response.bodyBase64),"actual-response");
});

test("internal recovery endpoint requires POST, header authentication and a nonce header",async()=>{
 const expectedHash=await sha(original);
 const {env}=makeEnvironment(expectedHash);
 const get=await worker.fetch(new Request("https://runner.invalid/__phase1-test/recovery?token="+OWNER+"&nonce="+"a".repeat(32)),env);
 assert.equal(get.status,405);
 const query=await worker.fetch(new Request("https://runner.invalid/__phase1-test/recovery?token="+OWNER,{method:"POST"}),env);
 assert.equal(query.status,400);
 const missingNonce=await worker.fetch(new Request("https://runner.invalid/__phase1-test/recovery",{method:"POST",headers:{authorization:"Bearer "+OWNER}}),env);
 assert.equal(missingNonce.status,400);
 const wrongAuth=await worker.fetch(new Request("https://runner.invalid/__phase1-test/recovery",{method:"POST",headers:{authorization:"Bearer wrong","X-NF-Run-Nonce":"a".repeat(32)}}),env);
 assert.equal(wrongAuth.status,401);
});

test("publisher and media Worker entrypoints expose no unattended scheduled execution path",()=>{
 assert.equal(worker.scheduled,undefined,"publisher recovery entrypoint must not export scheduled()");
 assert.equal(mediaWorker.scheduled,undefined,"media Worker entrypoint must not export scheduled()");
});

test("runner preflight failures occur before media retrieval or recovery-record writes",async()=>{
 const expectedHash=await sha(original);
 const missingFixture=makeEnvironment(expectedHash);
 missingFixture.bucket.objects.delete(KEY);
 let mediaCalls=0;
 const originalFetch=missingFixture.env.MEDIA_WORKER.fetch;
 missingFixture.env.MEDIA_WORKER.fetch=async request=>{
  mediaCalls++;
  return originalFetch(request);
 };
 await assert.rejects(
  runPhase1Recovery(missingFixture.env,"preflight_missing_fixture"),
  /recovery fixture is missing/
 );
 assert.equal(mediaCalls,0,"missing fixture must fail before media service invocation");
 assert.equal(missingFixture.bucket.objects.size,0,"missing fixture must not create a recovery record");

 const missingSecret=makeEnvironment(expectedHash);
 delete missingSecret.env.MEDIA_STREAM_HMAC_SECRET;
 await assert.rejects(
  runPhase1Recovery(missingSecret.env,"preflight_missing_secret"),
  /Media stream signing secret is unavailable/
 );
 assert.equal(missingSecret.bucket.objects.size,1,"missing signing secret must not mutate the fixture or write a result");
 assert.equal(await sha(missingSecret.bucket.objects.get(KEY)),expectedHash);
});
