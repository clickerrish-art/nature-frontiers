import rehearsal from "./publisher-lifecycle-rehearsal-entry.js";
import scheduler from "./publisher-scheduler-plan-only.mjs";
import { createLocalPublisherMediaFixtures } from "./publisher-local-media-fixtures.js";

const json=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store","X-Content-Type-Options":"nosniff"}});
function equal(a,b){
 if(typeof a!=="string"||typeof b!=="string"||a.length!==b.length)return false;
 let mismatch=0;for(let i=0;i<a.length;i++)mismatch|=a.charCodeAt(i)^b.charCodeAt(i);
 return mismatch===0;
}
const baseFixtures=createLocalPublisherMediaFixtures();
const fixtureObjects=new Map(baseFixtures.map(item=>[item.key,item.bytes]));
fixtureObjects.set("private-media/local-publisher-fixtures/mismatched-hash.png",baseFixtures[0].bytes);
const localMediaBucket={
 async get(key){
  const bytes=fixtureObjects.get(key);if(!bytes)return null;
  return {size:bytes.byteLength,async arrayBuffer(){return bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength)}};
 }
};
const localMediaTransformations={
 input(stream){
  return {output(options){
   return {async response(){
    if(options?.mode!=="video"||!/^\d+(?:\.\d+)?s$/.test(options?.duration||""))return new Response("invalid local transform request",{status:400});
    const inputBytes=await new Response(stream).arrayBuffer();
    if(inputBytes.byteLength<24)return new Response("local video fixture was truncated",{status:422});
    return new Response(inputBytes,{status:200,headers:{"Content-Type":"video/mp4"}});
   }};
  }};
 }
};
const localImageDecoder=async blob=>{
 const dimensions=blob.type==="image/jpeg"?{width:320,height:320}:{width:2,height:2};
 return {...dimensions,close(){}};
};
export default {
 async fetch(request,env){
  const url=new URL(request.url);
  if(url.pathname==="/__local_test/media-fixtures"&&request.method==="POST"){
   if(env.NF_PUBLISHER_LOCAL_D1_TESTS!=="true"||!env.DB)return json({error:"Local media fixture route is disabled"},404);
   const header=request.headers.get("Authorization")||"",provided=header.startsWith("Bearer ")?header.slice(7):"";
   if(!env.NF_PUBLISHER_REHEARSAL_OWNER_TOKEN||!equal(provided,env.NF_PUBLISHER_REHEARSAL_OWNER_TOKEN))return json({error:"Owner authentication required"},401);
   const length=Number(request.headers.get("Content-Length")||0);
   if(length>8*1024*1024)return json({error:"Fixture payload is too large"},413);
   let input;try{input=await request.json()}catch{return json({error:"Invalid JSON"},400)}
   if(!Array.isArray(input.fixtures)||input.fixtures.length!==4)return json({error:"Exactly four real media fixtures are required"},400);
   const allowed=new Map(baseFixtures.map(item=>[item.key,item.mimeType]));
   const decoded=[];
   if(new Set(input.fixtures.map(item=>item?.key)).size!==4)return json({error:"Duplicate fixture keys are not allowed"},400);
   for(const fixture of input.fixtures){
    if(!fixture||!allowed.has(fixture.key)||allowed.get(fixture.key)!==fixture.mimeType||typeof fixture.base64!=="string"||fixture.base64.length>6*1024*1024||!/^[a-f0-9]{64}$/.test(fixture.sha256||""))return json({error:"Fixture key, MIME type, base64 or SHA-256 is invalid"},400);
    let bytes;try{const raw=atob(fixture.base64);bytes=Uint8Array.from(raw,char=>char.charCodeAt(0));}catch{return json({error:"Fixture base64 is invalid"},400)}
    const digest=new Uint8Array(await crypto.subtle.digest("SHA-256",bytes));
    const actual=[...digest].map(value=>value.toString(16).padStart(2,"0")).join("");
    if(actual!==fixture.sha256)return json({error:"Fixture SHA-256 mismatch"},409);
    decoded.push({key:fixture.key,mimeType:fixture.mimeType,bytes,byteLength:bytes.byteLength,sha256:actual});
   }
   const loaded=decoded.map(({key,mimeType,bytes,byteLength,sha256})=>({key,mimeType,byteLength,sha256}));
   for(const fixture of decoded){
    fixtureObjects.set(fixture.key,fixture.bytes);
    if(fixture.key==="private-media/local-publisher-fixtures/facebook-feed.png")fixtureObjects.set("private-media/local-publisher-fixtures/mismatched-hash.png",fixture.bytes);
   }
   return json({loaded,providerMutation:false});
  }
  if(url.pathname==="/__local_test/scheduler-cycle"&&request.method==="POST"){
   if(env.NF_PUBLISHER_LOCAL_D1_TESTS!=="true"||!env.DB)return json({error:"Local scheduler route is disabled"},404);
   const header=request.headers.get("Authorization")||"",provided=header.startsWith("Bearer ")?header.slice(7):"";
   if(!env.NF_PUBLISHER_REHEARSAL_OWNER_TOKEN||!equal(provided,env.NF_PUBLISHER_REHEARSAL_OWNER_TOKEN))return json({error:"Owner authentication required"},401);
   let input;try{input=await request.json()}catch{return json({error:"Invalid JSON"},400)}
   const pending=[];
   try{
    const result=await scheduler.scheduled({scheduledTime:input.scheduledTime},{...env},{waitUntil(promise){pending.push(promise);}});
    await Promise.all(pending);
    return json(result);
   }catch(error){return json({error:error.code||"SCHEDULED_CYCLE_FAILED",message:String(error?.message||error).slice(0,240)},503);}
  }
  if(url.pathname==="/__local_test/d1-batch-rollback"&&request.method==="POST"){
   if(env.NF_PUBLISHER_LOCAL_D1_TESTS!=="true"||!env.DB)return json({error:"Local D1 test route is disabled"},404);
   const header=request.headers.get("Authorization")||"",provided=header.startsWith("Bearer ")?header.slice(7):"";
   if(!env.NF_PUBLISHER_REHEARSAL_OWNER_TOKEN||!equal(provided,env.NF_PUBLISHER_REHEARSAL_OWNER_TOKEN))return json({error:"Owner authentication required"},401);
   let input;try{input=await request.json()}catch{return json({error:"Invalid JSON"},400)}
   if(typeof input.jobId!=="string"||typeof input.payloadSha256!=="string"||!/^[a-f0-9]{64}$/.test(input.payloadSha256))return json({error:"Valid job ID and payload hash required"},400);
   const job=await env.DB.prepare("SELECT id,owner_id,payload_sha256 FROM publisher_jobs WHERE id=?").bind(input.jobId).first();
   if(!job||job.owner_id!==(env.NF_PUBLISHER_REHEARSAL_OWNER_ID||"")||job.payload_sha256!==input.payloadSha256)return json({error:"Exact local fixture job required"},409);
   const current=await env.DB.prepare("SELECT COALESCE(MAX(sequence_no),0)+1 sequence_no FROM publisher_job_events WHERE job_id=?").bind(job.id).first();
   const sequence=Number(current.sequence_no),now=new Date().toISOString(),firstId=crypto.randomUUID(),secondId=crypto.randomUUID();
   const statement=(id)=>env.DB.prepare("INSERT INTO publisher_job_events(id,job_id,sequence_no,event_type,from_state,to_state,actor,actor_role,payload_sha256,lease_generation,details_json,created_at) VALUES(?,?,?,'local.batch.rollback.probe',NULL,NULL,?,'owner',?,0,'{}',?)").bind(id,job.id,sequence,job.owner_id,job.payload_sha256,now);
   let rejected=false,errorCode="";
   try{await env.DB.batch([statement(firstId),statement(secondId)])}
   catch(error){rejected=true;errorCode=String(error?.message||error).slice(0,240)}
   const persisted=await env.DB.prepare("SELECT COUNT(*) count FROM publisher_job_events WHERE job_id=? AND event_type='local.batch.rollback.probe' AND sequence_no=?").bind(job.id,sequence).first();
   return json({batchRejected:rejected,rolledBack:rejected&&Number(persisted.count)===0,probeRows:Number(persisted.count),error:errorCode,providerMutation:false});
  }
  return rehearsal.fetch(request,{
   ...env,
   MEDIA_BUCKET:localMediaBucket,
   MEDIA:localMediaTransformations,
   MEDIA_DELIVERY_HMAC_SECRET:"local-only-media-delivery-hmac-secret-32-bytes",
   MEDIA_DELIVERY_ALLOWED_HOSTS:'["127.0.0.1"]',
   NF_LOCAL_TEST_CREATE_IMAGE_BITMAP:localImageDecoder
  });
 }
};
