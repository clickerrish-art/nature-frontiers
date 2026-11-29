import phase1Recovery from "./phase1-r2-recovery-test.js";
import publisherRehearsal from "./publisher-lifecycle-rehearsal-entry.js";
import { handleInstagramMediaDelivery } from "./instagram-media-delivery.js";

const RECOVERY_PREFIX="phase1-test-only/a6a6b7c8-9d10-4e11-8f12-131415161718/recovery-results";
const FIXTURE_KEY="phase1-test-only/a6a6b7c8-9d10-4e11-8f12-131415161718/synthetic-corruption-recovery.mp4";
const enc=new TextEncoder();
const json=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store","X-Content-Type-Options":"nosniff"}});
const equal=(a,b)=>{
 if(typeof a!=="string"||typeof b!=="string"||a.length!==b.length)return false;
 let mismatch=0;for(let i=0;i<a.length;i++)mismatch|=a.charCodeAt(i)^b.charCodeAt(i);
 return mismatch===0;
};
const sha256=async bytes=>[...new Uint8Array(await crypto.subtle.digest("SHA-256",bytes))].map(x=>x.toString(16).padStart(2,"0")).join("");
const toBase64=bytes=>{
 let binary="";
 for(let i=0;i<bytes.length;i+=0x8000)binary+=String.fromCharCode(...bytes.subarray(i,i+0x8000));
 return btoa(binary);
};
const responseHeaders=response=>{
 const result={};
 for(const name of ["content-type","content-length","cache-control","x-content-type-options","x-content-sha256","retry-after"]){
  const value=response.headers.get(name);if(value!==null)result[name]=value;
 }
 return result;
};
export async function captureWorkerResponse(response){
 const bytes=new Uint8Array(await response.arrayBuffer());
 return {status:response.status,statusText:response.statusText,headers:responseHeaders(response),bodyByteLength:bytes.byteLength,bodySha256:await sha256(bytes),bodyBase64:toBase64(bytes),bodyText:new TextDecoder().decode(bytes)};
}
function ownerAuthorized(request,env){
 const expected=env.NF_PUBLISHER_REHEARSAL_OWNER_TOKEN||"";
 if(expected.length<32)return {ok:false,status:503,error:"Runner owner secret is unavailable"};
 const authorization=request.headers.get("authorization")||"";
 const supplied=authorization.startsWith("Bearer ")?authorization.slice(7):"";
 return equal(supplied,expected)?{ok:true}:{ok:false,status:401,error:"Owner authentication required"};
}
export async function runPhase1Recovery(env,triggeredBy="authenticated_http",recoveryHandler=phase1Recovery){
 const ownerToken=env.NF_PUBLISHER_REHEARSAL_OWNER_TOKEN||"";
 if(ownerToken.length<32)throw new Error("Runner owner secret is unavailable");
 if(!env.MEDIA_BUCKET||typeof env.MEDIA_BUCKET.get!=="function"||typeof env.MEDIA_BUCKET.put!=="function"||typeof env.MEDIA_BUCKET.head!=="function")throw new Error("Isolated R2 bucket binding is unavailable");
 if(!env.MEDIA_WORKER||typeof env.MEDIA_WORKER.fetch!=="function")throw new Error("Isolated media Worker service binding is unavailable");
 if(typeof env.MEDIA_STREAM_HMAC_SECRET!=="string"||enc.encode(env.MEDIA_STREAM_HMAC_SECRET).length<32)throw new Error("Media stream signing secret is unavailable");
 if(!await env.MEDIA_BUCKET.head(FIXTURE_KEY))throw new Error("Isolated recovery fixture is missing");
 const runId=crypto.randomUUID();
 const nonce=[...crypto.getRandomValues(new Uint8Array(16))].map(value=>value.toString(16).padStart(2,"0")).join("");
 const startedAt=new Date().toISOString();
 const request=new Request("https://phase1.internal/__phase1-test/recovery",{method:"POST",headers:{"Authorization":"Bearer "+ownerToken,"X-NF-Run-Nonce":nonce}});
 const response=await recoveryHandler.fetch(request,env);
 const captured=await captureWorkerResponse(response);
 const completedAt=new Date().toISOString();
 let payload=null;try{payload=JSON.parse(captured.bodyText)}catch{}
 const responseRecord={status:captured.status,statusText:captured.statusText,headers:captured.headers,bodyByteLength:captured.bodyByteLength,bodySha256:captured.bodySha256,bodyBase64:captured.bodyBase64};
 const record={schemaVersion:1,runId,triggeredBy,startedAt,completedAt,request:{method:"POST",path:"/__phase1-test/recovery",nonceHeader:"X-NF-Run-Nonce",queryCredentials:false},response:responseRecord};
 const recordBytes=enc.encode(JSON.stringify(record));
 const recordSha256=await sha256(recordBytes);
 const key=RECOVERY_PREFIX+"/"+runId+".json";
 await env.MEDIA_BUCKET.put(key,recordBytes,{httpMetadata:{contentType:"application/json; charset=utf-8"},customMetadata:{runId,responseStatus:String(captured.status),recordSha256}});
 const stored=await env.MEDIA_BUCKET.get(key);
 if(!stored)throw new Error("Persisted HTTP response record could not be read back");
 const storedBytes=new Uint8Array(await stored.arrayBuffer());
 const readBackSha256=await sha256(storedBytes);
 const readBackVerified=storedBytes.byteLength===recordBytes.byteLength&&readBackSha256===recordSha256;
 if(!readBackVerified)throw new Error("Persisted HTTP response record failed exact-byte readback verification");
 const passed=captured.status===200&&payload?.passed===true;
 const summary={status:passed?"PASS":"FAIL",runId,triggeredBy,assertions:Array.isArray(payload?.assertions)?payload.assertions:[],response:{status:captured.status,statusText:captured.statusText,headers:captured.headers,bodyByteLength:captured.bodyByteLength,bodySha256:captured.bodySha256},persistence:{key,byteLength:recordBytes.byteLength,sha256:recordSha256,readBackSha256,readBackVerified}};
 console.log(JSON.stringify({event:"phase1_recovery_http_response_persisted",runId,triggeredBy,responseStatus:captured.status,responseSha256:captured.bodySha256,recordSha256,readBackVerified,key}));
 return json(summary,passed?200:502);
}
export default {
 async fetch(request,env){
  const mediaDeliveryResponse=await handleInstagramMediaDelivery(request,env);
  if(mediaDeliveryResponse)return mediaDeliveryResponse;
  const url=new URL(request.url),path=url.pathname;
  if(path==="/__phase1-test/run"){
   if(request.method!=="POST")return json({error:"Method not allowed" ,allow:"POST"},405);
   if(url.search!=="")return json({error:"Query parameters are not accepted"},400);
   const auth=ownerAuthorized(request,env);if(!auth.ok)return json({error:auth.error},auth.status);
   try{return await runPhase1Recovery(env,"authenticated_http")}
   catch(error){console.error(JSON.stringify({event:"phase1_recovery_runner_failed",code:error?.code||"RUNNER_FAILED",message:String(error)}));return json({error:"Recovery runner failed",detail:String(error)},503);}
  }
  if(path.startsWith("/__phase1-test/"))return phase1Recovery.fetch(request,env);
  if(path.startsWith("/api/publisher/"))return publisherRehearsal.fetch(request,env);
  return json({error:"Not found"},404);
 },
 async scheduled(controller,env){
  try{
   const result=await runPhase1Recovery(env,"scheduled");
   const summary=await result.json();
   console.log(JSON.stringify({event:"phase1_recovery_scheduled_execution",status:result.status,runId:summary.runId||null,responseStatus:summary.response?.status??null,readBackVerified:summary.persistence?.readBackVerified??false}));
  }catch(error){
   console.error(JSON.stringify({event:"phase1_recovery_scheduled_failed",code:error?.code||"RUNNER_FAILED",message:String(error)}));
  }
 }
};