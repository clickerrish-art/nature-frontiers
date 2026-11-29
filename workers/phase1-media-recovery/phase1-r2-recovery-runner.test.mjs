import test from "node:test";
import assert from "node:assert/strict";
import worker from "./publisher-media-rehearsal-entry.js";

const ASSET="a6a6b7c8-9d10-4e11-8f12-131415161718";
const KEY="phase1-test-only/"+ASSET+"/synthetic-corruption-recovery.mp4";
const MEDIA="7727e98800c129598eb92cfbe3bd85d5d0f7543209166d11ea3b933d6ac5cd76";
const OWNER="isolated-rehearsal-owner-token-0123456789abcdef0123456789";
const STREAM_SECRET="isolated-media-stream-hmac-secret-0123456789abcdef";
const original=Uint8Array.from([0,0,0,20,102,116,121,112,105,115,111,109,0,0,0,0,109,112,52,50,0,0,0,1]);

async function sha(bytes){
 return [...new Uint8Array(await crypto.subtle.digest("SHA-256",bytes))].map(x=>x.toString(16).padStart(2,"0")).join("");
}
function makeEnvironment(){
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
  const nonce=request.headers.get("X-NF-Nonce")||"";
  if(consumed.has(nonce))return new Response("Replay rejected",{status:409,headers:{"content-type":"text/plain","cache-control":"no-store"}});
  consumed.add(nonce);
  const object=await bucket.get(KEY);
  if(!object)return new Response("Fixture missing",{status:404});
  const bytes=new Uint8Array(await object.arrayBuffer());
  const actual=await sha(bytes);
  if(actual!==MEDIA)return new Response("Media SHA-256 mismatch",{status:422,headers:{"content-type":"text/plain","cache-control":"no-store","x-content-type-options":"nosniff"}});
  return new Response(bytes,{status:200,headers:{"content-type":"video/mp4","content-length":String(bytes.byteLength),"cache-control":"no-store","x-content-type-options":"nosniff","x-content-sha256":actual}});
 }};
 return {
  bucket,
  env:{
   MEDIA_BUCKET:bucket,
   MEDIA_WORKER:mediaWorker,
   MEDIA_STREAM_HMAC_SECRET:STREAM_SECRET,
   NF_PUBLISHER_REHEARSAL_OWNER_TOKEN:OWNER
  }
 };
}

test("query-string credentials and unauthenticated runner requests are rejected before fixture mutation",async()=>{
 const {bucket,env}=makeEnvironment();
 const noAuth=await worker.fetch(new Request("https://runner.invalid/__phase1-test/run",{method:"POST"}),env);
 assert.equal(noAuth.status,401);
 const queryToken=await worker.fetch(new Request("https://runner.invalid/__phase1-test/run?token="+OWNER,{method:"POST"}),env);
 assert.equal(queryToken.status,400);
 const wrong=await worker.fetch(new Request("https://runner.invalid/__phase1-test/run",{method:"POST",headers:{authorization:"Bearer wrong"}}),env);
 assert.equal(wrong.status,401);
 assert.equal(bucket.objects.size,1);
 assert.equal(await sha(bucket.objects.get(KEY)),MEDIA);
});

test("authenticated runner captures actual HTTP response metadata/body and verifies immutable R2 readback",async()=>{
 const {bucket,env}=makeEnvironment();
 const response=await worker.fetch(new Request("https://runner.invalid/__phase1-test/run",{method:"POST",headers:{authorization:"Bearer "+OWNER}}),env);
 assert.equal(response.status,200);
 const summary=await response.json();
 assert.equal(summary.status,"PASS");
 assert.equal(summary.assertions.length,5);
 assert.ok(summary.assertions.every(item=>item.passed),JSON.stringify(summary.assertions));
 assert.equal(summary.response.status,200);
 assert.equal(summary.response.headers["content-type"],"application/json; charset=utf-8");
 assert.equal(summary.persistence.readBackVerified,true);
 const stored=bucket.objects.get(summary.persistence.key);
 assert.ok(stored);
 assert.equal(await sha(stored),summary.persistence.sha256);
 const record=JSON.parse(new TextDecoder().decode(stored));
 assert.equal(record.response.status,200);
 assert.equal(record.response.bodySha256,summary.response.bodySha256);
 assert.equal(record.response.headers["content-type"],"application/json; charset=utf-8");
 const testResult=JSON.parse(atob(record.response.bodyBase64));
 assert.equal(testResult.passed,true);
 assert.equal(testResult.assertions.length,5);
 assert.equal(JSON.stringify(record).includes(OWNER),false);
 assert.equal(JSON.stringify(record).includes("token="),false);
 assert.equal(await sha(bucket.objects.get(KEY)),MEDIA,"the fixture must be restored byte-for-byte");
});

test("scheduled entrypoint uses the same authenticated runner and persists a separate response record",async()=>{
 const {bucket,env}=makeEnvironment();
 await worker.scheduled({},env);
 const records=[...bucket.objects.keys()].filter(key=>key.startsWith("phase1-test-only/"+ASSET+"/recovery-results/"));
 assert.equal(records.length,1);
 const record=JSON.parse(new TextDecoder().decode(bucket.objects.get(records[0])));
 assert.equal(record.triggeredBy,"scheduled");
 assert.equal(record.request.method,"POST");
 assert.equal(record.request.queryCredentials,false);
 assert.equal(record.response.status,200);
 assert.equal(await sha(bucket.objects.get(KEY)),MEDIA);
});

test("the internal recovery endpoint requires POST, header authentication and a nonce header",async()=>{
 const {env}=makeEnvironment();
 const get=await worker.fetch(new Request("https://runner.invalid/__phase1-test/recovery?token="+OWNER+"&nonce="+"a".repeat(32)),env);
 assert.equal(get.status,405);
 const query=await worker.fetch(new Request("https://runner.invalid/__phase1-test/recovery?token="+OWNER,{method:"POST"}),env);
 assert.equal(query.status,400);
 const missingNonce=await worker.fetch(new Request("https://runner.invalid/__phase1-test/recovery",{method:"POST",headers:{authorization:"Bearer "+OWNER}}),env);
 assert.equal(missingNonce.status,400);
 const wrongAuth=await worker.fetch(new Request("https://runner.invalid/__phase1-test/recovery",{method:"POST",headers:{authorization:"Bearer wrong","X-NF-Run-Nonce":"a".repeat(32)}}),env);
 assert.equal(wrongAuth.status,401);
});
