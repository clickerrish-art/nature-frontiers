import rehearsal from "./publisher-lifecycle-rehearsal-entry.js";

const json=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store","X-Content-Type-Options":"nosniff"}});
function equal(a,b){
 if(typeof a!=="string"||typeof b!=="string"||a.length!==b.length)return false;
 let mismatch=0;for(let i=0;i<a.length;i++)mismatch|=a.charCodeAt(i)^b.charCodeAt(i);
 return mismatch===0;
}
export default {
 async fetch(request,env){
  const url=new URL(request.url);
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
  if(env.NF_PUBLISHER_LOCAL_D1_TESTS==="true"&&request.headers.get("X-Local-Test-Mock-R2")==="empty"){
   return rehearsal.fetch(request,{...env,MEDIA_BUCKET:{async get(){return null;}}});
  }
  return rehearsal.fetch(request,env);
 }
};
