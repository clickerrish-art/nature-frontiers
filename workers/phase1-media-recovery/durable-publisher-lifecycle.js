import { resolvePublisherAdapter } from "./publisher-adapter-registry.js";
import { loadApprovedPublisherMedia, prepareWorkerPublisherAdapter } from "./publisher-media-handoff.js";
import { createTemporaryInstagramMediaUrl } from "./instagram-media-delivery.js";
const json=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store","X-Content-Type-Options":"nosniff"}});
const fail=(message,status=400)=>Object.assign(new Error(message),{status});
const enc=new TextEncoder(),HEX=/^[a-f0-9]{64}$/,UUID=/^[0-9a-f-]{36}$/i,MAX_BODY=16384,MAX_LEASE=300;
export function canonicalizePublisherValue(value){
 if(value===null||typeof value==="string"||typeof value==="boolean")return JSON.stringify(value);
 if(typeof value==="number"){if(!Number.isFinite(value))throw fail("Payload contains a non-finite number");return JSON.stringify(value);}
 if(Array.isArray(value))return "["+value.map(canonicalizePublisherValue).join(",")+"]";
 if(typeof value!=="object")throw fail("Payload contains an unsupported value");
 return "{"+Object.keys(value).sort().map(k=>JSON.stringify(k)+":"+canonicalizePublisherValue(value[k])).join(",")+"}";
}
export async function publisherSha256(value){const b=await crypto.subtle.digest("SHA-256",enc.encode(value));return [...new Uint8Array(b)].map(x=>x.toString(16).padStart(2,"0")).join("");}
async function readBody(request){const raw=await request.text();if(raw.length>MAX_BODY)throw fail("Request body too large",413);try{return JSON.parse(raw)}catch{throw fail("Invalid JSON body")}}
function principal(session,env){const id=session?.user?.id,role=session?.user?.role;if(typeof id!=="string"||!id)throw fail("Owner session required",403);if(role==="owner")return {actor:id,ownerId:id,actorRole:"owner",system:false};if(role==="system"&&id==="system:publisher-planner"&&env.NF_DURABLE_PUBLISHER_PLAN_ONLY==="true")return {actor:id,ownerId:null,actorRole:"system",system:true};throw fail("Owner session required",403)}
function publisherDatabase(env){
 if(env.NF_PUBLISHER_REHEARSAL_MODE==="true"&&env.PUBLISHER_REHEARSAL_DB&&env.NF_PUBLISHER_REHEARSAL_TARGET_ID==="nf-phase2-publisher-lifecycle-20261129")return env.PUBLISHER_REHEARSAL_DB;
 if(env.NF_DURABLE_PUBLISHER_PLAN_ONLY==="true"&&env.NF_PUBLISHER_REHEARSAL_TARGET_ID==="nf-phase2-publisher-lifecycle-20261129"&&env.DB)return env.DB;
 throw fail("Publisher lifecycle requires an explicitly enabled plan-only D1 binding",503);
}
async function enforcePlanOnlySafety(db){
 let row;
 try{
  row=await db.prepare("SELECT (SELECT COUNT(*) FROM d1_migrations WHERE name IN ('0016_durable_publisher_lifecycle.sql','0017_publisher_event_sequence_fix.sql','0018_publisher_worker_run_integrity.sql','0019_publisher_system_actor_audit.sql')) durable_migrations,(SELECT enabled FROM system_controls WHERE key='publishing_enabled') publishing_enabled,(SELECT enabled FROM system_controls WHERE key='dry_run') dry_run,(SELECT enabled FROM system_controls WHERE key='emergency_stop') emergency_stop").first();
 }catch{throw fail("Publisher D1 migration ledger or safety controls are unavailable",503);}
 if(row?.durable_migrations!==4||row?.publishing_enabled!==0||row?.dry_run!==1||row?.emergency_stop!==1)
  throw fail("Publisher lifecycle requires all four durable migrations and fail-closed publishing controls",503);
}
async function getJob(db,id){return db.prepare("SELECT id,schedule_slot_id,content_id,platform,owner_id,idempotency_key,payload_json,payload_sha256,source_payload_sha256,approval_receipt_id,rights_evidence_sha256,plan_only,status,approved_by,approved_at,lease_owner,lease_worker_id,lease_token_sha256,lease_generation,lease_expires_at,active_attempt_id,attempt_count,max_attempts,recovery_count,next_attempt_at,created_at,updated_at FROM publisher_jobs WHERE id=?").bind(id).first()}
export async function runDurablePublisherPlanner(env,nowIso=new Date().toISOString()){
 if(env?.NF_DURABLE_PUBLISHER_PLAN_ONLY!=="true"||!env.DB)return {status:"disabled",scanned:0,created:0,idempotent:0,blocked:0,providerMutation:false};
 if(!Number.isFinite(Date.parse(nowIso)))throw fail("Publisher planner clock is invalid",500);
 const db=publisherDatabase(env);await enforcePlanOnlySafety(db);
 const horizon=new Date(Date.parse(nowIso)+7*24*60*60*1000).toISOString();
 const candidates=await db.prepare("SELECT ss.id schedule_slot_id,ar.reviewer_id owner_id FROM schedule_slots ss JOIN content_items ci ON ci.id=ss.content_id JOIN content_revisions cr ON cr.content_id=ci.id AND cr.revision=(SELECT MAX(revision) FROM content_revisions WHERE content_id=ci.id) JOIN approval_receipts ar ON ar.content_id=ci.id AND ar.platform=ss.platform AND ar.decision='approved' AND ar.payload_sha256=cr.payload_sha256 AND ar.revoked_at IS NULL AND (ar.expires_at IS NULL OR ar.expires_at>CURRENT_TIMESTAMP) JOIN media_assets ma ON ma.media_sha256=ci.media_sha256 AND ma.validation_status='passed' JOIN media_rights_evidence mre ON mre.media_sha256=ma.media_sha256 AND mre.evidence_sha256=ar.rights_evidence_sha256 AND mre.rights_status IN ('owned','licensed','public_domain') AND mre.revoked_at IS NULL AND (mre.expires_at IS NULL OR mre.expires_at>CURRENT_TIMESTAMP) AND EXISTS(SELECT 1 FROM json_each(mre.permitted_platforms_json) WHERE value=ss.platform) AND EXISTS(SELECT 1 FROM json_each(mre.permitted_uses_json) WHERE value='social_media') JOIN content_targets ct ON ct.content_id=ci.id AND ct.platform=ss.platform AND ct.status='approved' WHERE ss.state='held' AND ss.scheduled_at>=? AND ss.scheduled_at<=? AND NOT EXISTS(SELECT 1 FROM publisher_jobs pj WHERE pj.schedule_slot_id=ss.id OR pj.idempotency_key=ss.idempotency_key) ORDER BY ss.scheduled_at ASC LIMIT 50").bind(nowIso,horizon).all();
 let created=0,idempotent=0,blocked=0;
 for(const candidate of candidates.results||[]){
  const request=new Request("https://publisher.internal/api/publisher/jobs",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({scheduleSlotId:candidate.schedule_slot_id,ownerId:candidate.owner_id})});
  const response=await handleDurablePublisherLifecycle(request,env,{user:{id:"system:publisher-planner",role:"system"}});
  if(response?.status===201)created++;
  else if(response?.status===200)idempotent++;
  else blocked++;
 }
 return {status:blocked?"PARTIAL":"PASS",scanned:(candidates.results||[]).length,created,idempotent,blocked,providerMutation:false};
}
export async function runDurablePublisherMaintenance(env,nowIso=new Date().toISOString()){
 if(env?.NF_DURABLE_PUBLISHER_PLAN_ONLY!=="true"||!env.DB)return {status:"disabled",scanned:0,recovered:0,reconciliationRequired:0,blocked:0,providerMutation:false};
 if(!Number.isFinite(Date.parse(nowIso)))throw fail("Publisher maintenance clock is invalid",500);
 const db=publisherDatabase(env);await enforcePlanOnlySafety(db);
 const expired=await db.prepare("SELECT id,status,active_attempt_id,payload_sha256,lease_generation,lease_owner,lease_expires_at FROM publisher_jobs WHERE status IN ('leased','attempt_reserved') AND lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL AND lease_expires_at<=? ORDER BY lease_expires_at LIMIT 100").bind(nowIso).all();
 let recovered=0,reconciliationRequired=0,blocked=0,conflicts=0;
 for(const job of expired.results||[]){
  const workerRun=await db.prepare("SELECT id FROM worker_runs WHERE publisher_job_id=? AND lease_generation=? AND lease_owner=? AND state IN ('started','heartbeat') LIMIT 1").bind(job.id,job.lease_generation,job.lease_owner).first();
  if(!workerRun){blocked++;continue;}
  if(job.status==="leased"&&!job.active_attempt_id){
   const details=JSON.stringify({reason:"LEASE_EXPIRED_BEFORE_ATTEMPT",workerRunId:workerRun.id,providerMutation:false});
   const result=await db.batch([
    db.prepare("UPDATE publisher_jobs SET status='approved',lease_owner=NULL,lease_worker_id=NULL,lease_token_sha256=NULL,lease_expires_at=NULL,recovery_count=recovery_count+1,transition_seq=transition_seq+1,transition_type='lease.expired.recovered',transition_actor='system:publisher-lease-reaper',transition_actor_role='system',transition_details_json=?,updated_at=? WHERE id=? AND status='leased' AND lease_expires_at<=? AND active_attempt_id IS NULL AND payload_sha256=? AND lease_generation=? AND EXISTS(SELECT 1 FROM worker_runs WHERE publisher_job_id=? AND lease_generation=? AND lease_owner=? AND state IN ('started','heartbeat')) RETURNING id")
     .bind(details,nowIso,job.id,nowIso,job.payload_sha256,job.lease_generation,job.id,job.lease_generation,job.lease_owner),
    db.prepare("UPDATE worker_runs SET state='abandoned',finished_at=? WHERE id=? AND state IN ('started','heartbeat') RETURNING id")
     .bind(nowIso,workerRun.id)
   ]);
   if(changes(result?.[0])===1&&changes(result?.[1])===1)recovered++;else conflicts++;
   continue;
  }
  if(job.status==="attempt_reserved"&&job.active_attempt_id){
   const attempt=await db.prepare("SELECT id,state,provider_mutation_started,payload_sha256,lease_generation FROM publication_attempts WHERE id=? AND publisher_job_id=?").bind(job.active_attempt_id,job.id).first();
   if(!attempt||attempt.state!=="reserved"||attempt.provider_mutation_started!==0||attempt.payload_sha256!==job.payload_sha256||attempt.lease_generation!==job.lease_generation){blocked++;continue;}
   const details=JSON.stringify({reason:"LEASE_EXPIRED_WITH_RESERVED_ATTEMPT",attemptId:attempt.id,workerRunId:workerRun.id,ownerReconciliationRequired:true,providerMutation:false});
   const result=await db.batch([
    db.prepare("UPDATE publication_attempts SET state='ambiguous',finished_at=?,error_code='LEASE_EXPIRED_REQUIRES_OWNER_RECONCILIATION',transition_actor='system:publisher-lease-reaper',transition_actor_role='system' WHERE id=? AND publisher_job_id=? AND state='reserved' AND provider_mutation_started=0 AND payload_sha256=? AND lease_generation=? RETURNING id")
     .bind(nowIso,attempt.id,job.id,job.payload_sha256,job.lease_generation),
    db.prepare("UPDATE publisher_jobs SET status='reconciliation_required',lease_owner=NULL,lease_worker_id=NULL,lease_token_sha256=NULL,lease_expires_at=NULL,recovery_count=recovery_count+1,transition_seq=transition_seq+1,transition_type='lease.expired.ambiguous',transition_actor='system:publisher-lease-reaper',transition_actor_role='system',transition_details_json=?,updated_at=? WHERE id=? AND status='attempt_reserved' AND active_attempt_id=? AND lease_expires_at<=? AND payload_sha256=? AND lease_generation=? AND EXISTS(SELECT 1 FROM worker_runs WHERE publisher_job_id=? AND lease_generation=? AND lease_owner=? AND state IN ('started','heartbeat')) RETURNING id")
     .bind(details,nowIso,job.id,attempt.id,nowIso,job.payload_sha256,job.lease_generation,job.id,job.lease_generation,job.lease_owner),
    db.prepare("UPDATE worker_runs SET state='abandoned',finished_at=? WHERE id=? AND state IN ('started','heartbeat') RETURNING id")
     .bind(nowIso,workerRun.id)
   ]);
   if(changes(result?.[0])===1&&changes(result?.[1])===1&&changes(result?.[2])===1)reconciliationRequired++;else conflicts++;
   continue;
  }
  blocked++;
 }
 return {status:blocked||conflicts?"PARTIAL":"PASS",scanned:(expired.results||[]).length,recovered,reconciliationRequired,blocked,conflicts,providerMutation:false};
}
function safeJob(row){if(!row)return null;let payload={};try{payload=JSON.parse(row.payload_json||"{}")}catch{};return {...row,adapter:resolvePublisherAdapter({platform:row.platform,contentType:payload.contentType}),providerMutation:false,dispatchEnabled:false,lease_token_sha256:undefined}}
async function requireHash(job,input){if(typeof input.expectedHash!=="string"||!HEX.test(input.expectedHash)||input.expectedHash!==job.payload_sha256)throw fail("Exact approved payload hash mismatch",409)}
async function requireCurrentPublisherEligibility(db,job){
 const row=await db.prepare("SELECT ar.id FROM approval_receipts ar "+
  "JOIN content_items ci ON ci.id=ar.content_id "+
  "JOIN content_revisions cr ON cr.content_id=ci.id AND cr.revision=(SELECT MAX(revision) FROM content_revisions WHERE content_id=ci.id) "+
  "JOIN media_assets ma ON ma.media_sha256=ci.media_sha256 AND ma.validation_status='passed' "+
  "JOIN media_rights_evidence mre ON mre.media_sha256=ma.media_sha256 AND mre.evidence_sha256=ar.rights_evidence_sha256 "+
  "JOIN content_targets ct ON ct.content_id=ci.id AND ct.platform=ar.platform AND ct.status='approved' "+
  "JOIN schedule_slots ss ON ss.id=? AND ss.content_id=ci.id AND ss.platform=ar.platform AND ss.state='held' "+
  "WHERE ar.id=? AND ar.content_id=? AND ar.platform=? AND ar.decision='approved' AND ar.payload_sha256=? "+
  "AND ar.rights_evidence_sha256=? AND ar.revoked_at IS NULL AND (ar.expires_at IS NULL OR ar.expires_at>CURRENT_TIMESTAMP) "+
  "AND cr.payload_sha256=ar.payload_sha256 AND ci.status IN ('approved','scheduled') "+
  "AND mre.rights_status IN ('owned','licensed','public_domain') AND mre.revoked_at IS NULL "+
  "AND (mre.expires_at IS NULL OR mre.expires_at>CURRENT_TIMESTAMP) "+
  "AND EXISTS(SELECT 1 FROM json_each(mre.permitted_platforms_json) WHERE value=ar.platform) "+
  "AND EXISTS(SELECT 1 FROM json_each(mre.permitted_uses_json) WHERE value='social_media') LIMIT 1")
  .bind(job.schedule_slot_id,job.approval_receipt_id,job.content_id,job.platform,job.source_payload_sha256,job.rights_evidence_sha256).first();
 if(!row)throw fail("Current exact-hash approval, held schedule, validated media and active platform rights are required",409);
}
async function leaseAuth(job,actor,input,now){if(!["leased","attempt_reserved"].includes(job.status)||job.lease_owner!==actor||!job.lease_expires_at||job.lease_expires_at<=now||typeof input.leaseToken!=="string"||await publisherSha256(input.leaseToken)!==job.lease_token_sha256)throw fail("A current owner-bound lease is required",403)}
function changes(result){return Array.isArray(result?.results)?result.results.length:Number(result?.meta?.changes||0)}
async function updateEvent(db,id,actor,kind,details,now,fields,fieldBinds,where,whereBinds){
 const sql="UPDATE publisher_jobs SET "+fields.join(",")+(fields.length?",":"")+"transition_seq=transition_seq+1,transition_type=?,transition_actor=?,transition_details_json=?,updated_at=? WHERE "+where;
 const result=await db.prepare(sql+" RETURNING id").bind(...fieldBinds,kind,actor,JSON.stringify(details),now,...whereBinds).all();
 if(changes(result)!==1)throw fail("Publisher job changed concurrently; reload and inspect history",409);
 return getJob(db,id);
}
export async function handleDurablePublisherLifecycle(request,env,session){
 const url=new URL(request.url),path=url.pathname,method=request.method;
 if(!path.startsWith("/api/publisher/"))return null;
 let actor,db,principalInfo;
 try{
  principalInfo=principal(session,env);actor=principalInfo.actor;db=publisherDatabase(env);await enforcePlanOnlySafety(db);
  if(principalInfo.system&&!(method==="POST"&&path==="/api/publisher/jobs"))throw fail("System planner may only create plan-only publisher jobs",403);
  if(method==="GET"&&path==="/api/publisher/jobs"){
   const rows=await db.prepare("SELECT j.id,j.schedule_slot_id,j.content_id,j.platform,ci.content_type,j.status,j.payload_sha256,j.attempt_count,j.max_attempts,j.recovery_count,j.next_attempt_at,j.lease_generation,j.lease_expires_at,j.created_at,j.updated_at,ss.scheduled_at,ss.timezone FROM publisher_jobs j JOIN schedule_slots ss ON ss.id=j.schedule_slot_id JOIN content_items ci ON ci.id=j.content_id WHERE j.owner_id=? ORDER BY j.updated_at DESC LIMIT 100").bind(actor).all();
   return json({jobs:(rows.results||[]).map(row=>({...row,adapter:resolvePublisherAdapter({platform:row.platform,contentType:row.content_type}),content_type:undefined,providerMutation:false,dispatchEnabled:false})),planOnly:true,providerMutation:false});
  }
  if(method==="POST"&&path==="/api/publisher/jobs"){
   const input=await readBody(request);if(!UUID.test(input.scheduleSlotId||""))throw fail("A valid held schedule slot ID is required");
   const slot=await db.prepare(`SELECT ss.id,ss.content_id,ss.platform,ss.scheduled_at,ss.timezone,ss.idempotency_key,ss.max_attempts,
    ci.caption,ci.content_type,ci.media_url,ci.media_sha256,cr.payload_sha256 source_payload_sha256,
    ar.id approval_receipt_id,ar.rights_evidence_sha256,ar.reviewer_id
    FROM schedule_slots ss JOIN content_items ci ON ci.id=ss.content_id
    JOIN content_revisions cr ON cr.content_id=ci.id AND cr.revision=(SELECT MAX(revision) FROM content_revisions WHERE content_id=ci.id)
    JOIN approval_receipts ar ON ar.content_id=ci.id AND ar.platform=ss.platform AND ar.decision='approved'
      AND ar.payload_sha256=cr.payload_sha256 AND ar.revoked_at IS NULL
      AND (ar.expires_at IS NULL OR ar.expires_at>CURRENT_TIMESTAMP)
    JOIN media_assets ma ON ma.media_sha256=ci.media_sha256 AND ma.validation_status='passed'
    JOIN media_rights_evidence mre ON mre.media_sha256=ma.media_sha256 AND mre.evidence_sha256=ar.rights_evidence_sha256
      AND mre.rights_status IN ('owned','licensed','public_domain') AND mre.revoked_at IS NULL
      AND (mre.expires_at IS NULL OR mre.expires_at>CURRENT_TIMESTAMP)
      AND EXISTS(SELECT 1 FROM json_each(mre.permitted_platforms_json) WHERE value=ss.platform)
      AND EXISTS(SELECT 1 FROM json_each(mre.permitted_uses_json) WHERE value='social_media')
    JOIN content_targets ct ON ct.content_id=ci.id AND ct.platform=ss.platform AND ct.status='approved'
    WHERE ss.id=? AND ss.state='held' LIMIT 1`).bind(input.scheduleSlotId).first();
   if(!slot)throw fail("No eligible held schedule with current exact-hash approval, validated media and active rights was found",409);
    const ownerId=principalInfo.system?input.ownerId:actor;
    if(typeof ownerId!=="string"||!ownerId||ownerId.length>256||slot.reviewer_id!==ownerId)throw fail("Publisher job owner must match the owner who approved the exact payload",403);
   const payload={scheduleSlotId:slot.id,contentId:slot.content_id,platform:slot.platform,scheduledAt:slot.scheduled_at,timezone:slot.timezone,
    contentType:slot.content_type,caption:slot.caption,mediaUrl:slot.media_url,mediaSha256:slot.media_sha256,
    sourcePayloadSha256:slot.source_payload_sha256,approvalReceiptId:slot.approval_receipt_id,rightsEvidenceSha256:slot.rights_evidence_sha256};
   const payloadJson=canonicalizePublisherValue(payload),payloadHash=await publisherSha256(payloadJson),id=crypto.randomUUID(),now=new Date().toISOString();
   const findExisting=()=>db.prepare("SELECT id,schedule_slot_id,owner_id,idempotency_key,payload_sha256,status FROM publisher_jobs WHERE schedule_slot_id=? OR idempotency_key=? LIMIT 1").bind(slot.id,slot.idempotency_key).first();
   const existing=await findExisting();
   if(existing){
    if(existing.owner_id!==ownerId)throw fail("The held schedule is already owned by another operator",403);
    if(existing.schedule_slot_id!==slot.id||existing.idempotency_key!==slot.idempotency_key||existing.payload_sha256!==payloadHash)throw fail("The schedule already has a durable job with a different immutable payload; create a new held schedule",409);
    return json({jobId:existing.id,status:existing.status,payloadSha256:existing.payload_sha256,planOnly:true,providerMutation:false,idempotent:true});
   }
   const inserted=await db.prepare(`INSERT INTO publisher_jobs(id,schedule_slot_id,content_id,platform,owner_id,idempotency_key,payload_json,payload_sha256,
    source_payload_sha256,approval_receipt_id,rights_evidence_sha256,plan_only,status,approved_by,approved_at,lease_generation,
    attempt_count,max_attempts,recovery_count,transition_seq,transition_type,transition_actor,transition_actor_role,transition_details_json,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,1,'planned',NULL,NULL,0,0,?,0,1,'job.created',?,?,'{}',?,?)
    ON CONFLICT DO NOTHING RETURNING id`)
    .bind(id,slot.id,slot.content_id,slot.platform,ownerId,slot.idempotency_key,payloadJson,payloadHash,slot.source_payload_sha256,
      slot.approval_receipt_id,slot.rights_evidence_sha256,slot.max_attempts,actor,principalInfo.actorRole,now,now).all();
   if(changes(inserted)===1)return json({jobId:id,status:"planned",payloadSha256:payloadHash,planOnly:true,providerMutation:false,idempotent:false},201);
   const raced=await findExisting();
   if(raced&&raced.owner_id===ownerId&&raced.schedule_slot_id===slot.id&&raced.idempotency_key===slot.idempotency_key&&raced.payload_sha256===payloadHash)return json({jobId:raced.id,status:raced.status,payloadSha256:raced.payload_sha256,planOnly:true,providerMutation:false,idempotent:true});
   throw fail("A conflicting durable job already uses this schedule or idempotency key",409);

  }
  const m=path.match(/^\/api\/publisher\/jobs\/([0-9a-f-]{36})(?:\/(approve|claim|release|reserve-attempt|interrupt|recover|cancel|history|prepare))?$/i);
  if(!m)return json({error:"Not found"},404);
  const id=m[1],action=m[2]||"";if(!UUID.test(id))throw fail("Invalid job ID");
  const job=await getJob(db,id);if(!job)return json({error:"Publisher job not found"},404);
  if(job.owner_id!==actor)throw fail("Only the job-owning owner may access this publisher job",403);
  if(method==="GET"&&(action==="history"||!action)){
   const rows=await db.prepare("SELECT sequence_no,event_type,from_state,to_state,actor,actor_role,payload_sha256,lease_generation,details_json,created_at FROM publisher_job_events WHERE job_id=? ORDER BY sequence_no ASC LIMIT 500").bind(id).all();
   return json({job:safeJob(job),events:rows.results||[],planOnly:true,providerMutation:false});
  }
  if(method!=="POST"||!["approve","claim","release","reserve-attempt","interrupt","recover","cancel","prepare"].includes(action))return json({error:"Not found"},404);
  const input=await readBody(request),now=new Date().toISOString();await requireHash(job,input);
  if(["approve","claim","reserve-attempt","prepare"].includes(action))await requireCurrentPublisherEligibility(db,job);
  if(action==="prepare"){
   if(job.status!=="approved")throw fail("Only an owner-approved publisher job can enter media preparation",409);
   const payload=JSON.parse(job.payload_json||"{}");
   const adapter=resolvePublisherAdapter({platform:job.platform,contentType:payload.contentType});
   const media=await loadApprovedPublisherMedia({db,bucket:env.MEDIA_BUCKET,job,mediaBinding:env.MEDIA,createImageBitmapImpl:env.NF_PUBLISHER_LOCAL_D1_TESTS==="true"?env.NF_LOCAL_TEST_CREATE_IMAGE_BITMAP:undefined});
   const prepared=prepareWorkerPublisherAdapter({job,media});
   if(adapter.adapterId!==prepared.adapterId||adapter.status!=="WORKER_NATIVE_PREPARE_ONLY"||
      adapter.dispatchEnabled!==false||adapter.providerMutation!==false)
    throw fail("Publisher adapter registry and Worker preparation implementation do not match",409);
   let mediaDelivery=null;
   if(job.platform==="instagram"&&prepared.contentType==="feed_post"){
    let allowedHosts=[];try{allowedHosts=JSON.parse(env.MEDIA_DELIVERY_ALLOWED_HOSTS||"[]")}catch{throw fail("MEDIA_DELIVERY_ALLOWLIST_INVALID","Instagram media delivery hostname allowlist is invalid",503)}
    mediaDelivery=await createTemporaryInstagramMediaUrl({job,media,origin:env.NF_PUBLISHER_LOCAL_D1_TESTS==="true"?"https://127.0.0.1":new URL(request.url).origin,secret:env.MEDIA_DELIVERY_HMAC_SECRET,allowedHosts});
   }
   return json({jobId:id,status:prepared.status,adapterId:adapter.adapterId,platform:prepared.platform,contentType:prepared.contentType,
    media:{sha256:prepared.media.sha256,mimeType:prepared.media.mimeType,byteLength:prepared.media.byteLength,inspection:{level:prepared.media.inspection.validationLevel,decoded:prepared.media.inspection.decoded,format:prepared.media.inspection.format,width:prepared.media.inspection.width,height:prepared.media.inspection.height,durationSeconds:prepared.media.inspection.durationSeconds,frameRate:prepared.media.inspection.frameRate},decode:prepared.media.decode},
    mediaDelivery,planOnly:true,dispatchEnabled:false,providerMutation:false,videoMetadataValidation:prepared.media.decode.method==="cloudflare-media-transformations"?"FULL_VIDEO_SEGMENT_DECODE":"FULL_IMAGE_DECODE"});
  }
  if(action==="approve"){
   if(job.status!=="planned")throw fail("Only a planned job can be approved",409);
   const row=await updateEvent(db,id,actor,"job.approved",{payloadSha256:job.payload_sha256},now,
    ["status='approved'","approved_by=?","approved_at=?"],[actor,now],"id=? AND owner_id=? AND status='planned' AND payload_sha256=?",
    [id,actor,job.payload_sha256]);
   return json({job:safeJob(row),planOnly:true,providerMutation:false});
  }
  if(action==="claim"){
   if(!["approved","retry_wait"].includes(job.status)||(job.next_attempt_at&&job.next_attempt_at>now))throw fail("Job is not eligible for a lease claim",409);
   const leaseSeconds=Math.min(MAX_LEASE,Math.max(30,Number.isInteger(input.leaseSeconds)?input.leaseSeconds:120));
   const workerId=typeof input.workerId==="string"?input.workerId.trim():"";
   if(!/^[a-zA-Z0-9._:-]{3,100}$/.test(workerId))throw fail("A valid worker ID is required");
   const token=[...crypto.getRandomValues(new Uint8Array(32))].map(x=>x.toString(16).padStart(2,"0")).join(""),tokenHash=await publisherSha256(token),expires=new Date(Date.now()+leaseSeconds*1000).toISOString();
    const workerRunId=crypto.randomUUID(),generation=job.lease_generation+1;
    const r=await db.batch([
     db.prepare("UPDATE publisher_jobs SET status='leased',lease_owner=?,lease_worker_id=?,lease_token_sha256=?,lease_generation=lease_generation+1,lease_expires_at=?,transition_seq=transition_seq+1,transition_type='lease.acquired',transition_actor=?,transition_details_json=?,updated_at=? WHERE id=? AND owner_id=? AND payload_sha256=? AND plan_only=1 AND (status='approved' OR (status='retry_wait' AND (next_attempt_at IS NULL OR next_attempt_at<=?))) AND lease_owner IS NULL RETURNING id")
      .bind(actor,workerId,tokenHash,expires,actor,JSON.stringify({workerId,workerRunId,leaseSeconds,expiresAt:expires}),now,id,actor,job.payload_sha256,now),
     db.prepare("INSERT INTO worker_runs(id,schedule_slot_id,worker_id,state,started_at,publisher_job_id,lease_owner,lease_generation) SELECT ?,schedule_slot_id,?,'started',?,?,?,lease_generation FROM publisher_jobs WHERE id=? AND status='leased' AND lease_owner=? AND lease_worker_id=? AND lease_token_sha256=? AND lease_generation=? AND lease_expires_at>? RETURNING id")
      .bind(workerRunId,workerId,now,id,actor,id,actor,workerId,tokenHash,generation,now)
    ]);
    if(changes(r?.[0])!==1||changes(r?.[1])!==1)throw fail("Atomic lease and worker-run acquisition conflicted; reload job history",409);
    return json({job:safeJob(await getJob(db,id)),workerRunId,leaseToken:token,expiresAt:expires,planOnly:true,providerMutation:false});

  }
  if(action==="release"){
   await leaseAuth(job,actor,input,now);if(job.active_attempt_id)throw fail("A job with a reserved attempt cannot release its lease; interrupt and reconcile first",409);
   const r=await db.batch([
     db.prepare("UPDATE publisher_jobs SET status='approved',lease_owner=NULL,lease_worker_id=NULL,lease_token_sha256=NULL,lease_expires_at=NULL,transition_seq=transition_seq+1,transition_type='lease.released',transition_actor=?,transition_details_json=?,updated_at=? WHERE id=? AND owner_id=? AND status='leased' AND lease_owner=? AND lease_token_sha256=? AND lease_expires_at>? RETURNING id")
      .bind(actor,JSON.stringify({ownerOnly:true}),now,id,actor,actor,job.lease_token_sha256,now),
     db.prepare("UPDATE worker_runs SET state='abandoned',finished_at=? WHERE publisher_job_id=? AND lease_generation=? AND lease_owner=? AND state IN ('started','heartbeat') RETURNING id")
      .bind(now,id,job.lease_generation,actor)
    ]);
    if(changes(r?.[0])!==1||changes(r?.[1])!==1)throw fail("Lease release and worker-run closure conflicted; inspect history",409);
    return json({job:safeJob(await getJob(db,id)),planOnly:true,providerMutation:false});

  }
  if(action==="reserve-attempt"){
   await leaseAuth(job,actor,input,now);if(job.status!=="leased"||job.active_attempt_id)throw fail("A new attempt cannot be reserved for this job",409);
   if(job.attempt_count>=job.max_attempts)throw fail("Maximum attempt count reached",409);
   const attemptId=crypto.randomUUID(),number=job.attempt_count+1,key="nf-publisher:"+id+":"+number;
    const workerRun=await db.prepare("SELECT id FROM worker_runs WHERE publisher_job_id=? AND lease_generation=? AND lease_owner=? AND state IN ('started','heartbeat') LIMIT 1").bind(id,job.lease_generation,actor).first();
    if(!workerRun)throw fail("The current lease has no active durable worker-run record",409);
    const r=await db.batch([
     db.prepare("UPDATE publisher_jobs SET active_attempt_id=?,transition_seq=transition_seq+1,transition_type='attempt.reservation_started',transition_actor=?,transition_details_json=?,updated_at=? WHERE id=? AND status='leased' AND active_attempt_id IS NULL AND lease_owner=? AND lease_token_sha256=? AND lease_expires_at>? AND payload_sha256=? RETURNING id")
      .bind(attemptId,actor,JSON.stringify({attemptId,attemptNumber:number,workerRunId:workerRun.id}),now,id,actor,job.lease_token_sha256,now,job.payload_sha256),
     db.prepare("INSERT INTO publication_attempts(id,content_id,platform,idempotency_key,state,started_at,publisher_job_id,attempt_number,payload_sha256,lease_generation,worker_run_id,request_fingerprint,provider_mutation_started,retry_allowed) SELECT ?,?,?,?,'reserved',?,?,?,?,?,?,?,0,0 WHERE EXISTS(SELECT 1 FROM publisher_jobs WHERE id=? AND status='leased' AND active_attempt_id=? AND lease_owner=? AND lease_token_sha256=? AND lease_expires_at>?) AND EXISTS(SELECT 1 FROM worker_runs WHERE id=? AND publisher_job_id=? AND lease_generation=? AND state IN ('started','heartbeat')) RETURNING id")
      .bind(attemptId,job.content_id,job.platform,key,now,id,number,job.payload_sha256,job.lease_generation,workerRun.id,job.payload_sha256,id,attemptId,actor,job.lease_token_sha256,now,workerRun.id,id,job.lease_generation),
     db.prepare("UPDATE publisher_jobs SET status='attempt_reserved',attempt_count=attempt_count+1,transition_seq=transition_seq+1,transition_type='attempt.reserved',transition_actor=?,transition_details_json=?,updated_at=? WHERE id=? AND status='leased' AND active_attempt_id=? AND lease_owner=? AND lease_token_sha256=? AND lease_expires_at>? AND payload_sha256=? RETURNING id")
      .bind(actor,JSON.stringify({attemptId,attemptNumber:number,workerRunId:workerRun.id,providerMutation:false}),now,id,attemptId,actor,job.lease_token_sha256,now,job.payload_sha256)
    ]);
    if(changes(r?.[0])!==1||changes(r?.[1])!==1||changes(r?.[2])!==1)throw fail("Attempt reservation lost an atomic compare-and-swap; inspect history before retry",409);
    return json({job:safeJob(await getJob(db,id)),attemptId,attemptNumber:number,workerRunId:workerRun.id,providerMutation:false,planOnly:true},201);

  }
  if(action==="interrupt"){
   await leaseAuth(job,actor,input,now);if(job.status!=="attempt_reserved"||!job.active_attempt_id)throw fail("Only an attempt-reserved job can be interrupted",409);
   const r=await db.batch([
     db.prepare("UPDATE publication_attempts SET state='ambiguous',finished_at=?,error_code='PLAN_ONLY_INTERRUPTION_REQUIRES_OWNER_RECONCILIATION' WHERE id=? AND publisher_job_id=? AND state='reserved' AND provider_mutation_started=0 AND payload_sha256=? AND lease_generation=? RETURNING id")
      .bind(now,job.active_attempt_id,id,job.payload_sha256,job.lease_generation),
     db.prepare("UPDATE publisher_jobs SET status='reconciliation_required',lease_owner=NULL,lease_worker_id=NULL,lease_token_sha256=NULL,lease_expires_at=NULL,transition_seq=transition_seq+1,transition_type='job.interrupted',transition_actor=?,transition_details_json=?,updated_at=? WHERE id=? AND status='attempt_reserved' AND active_attempt_id=? AND owner_id=? AND payload_sha256=? RETURNING id")
      .bind(actor,JSON.stringify({attemptId:job.active_attempt_id,providerMutation:false}),now,id,job.active_attempt_id,actor,job.payload_sha256),
     db.prepare("UPDATE worker_runs SET state='abandoned',finished_at=? WHERE publisher_job_id=? AND lease_generation=? AND lease_owner=? AND state IN ('started','heartbeat') RETURNING id")
      .bind(now,id,job.lease_generation,actor)
    ]);
    if(changes(r?.[0])!==1||changes(r?.[1])!==1||changes(r?.[2])!==1)throw fail("Interruption, attempt and worker-run transitions conflicted; inspect history",409);
   return json({job:safeJob(await getJob(db,id)),reconciliationRequired:true,providerMutation:false,planOnly:true});
  }
  if(action==="recover"){
   const attempt=job.active_attempt_id?await db.prepare("SELECT id,state,provider_mutation_started FROM publication_attempts WHERE id=? AND publisher_job_id=?").bind(job.active_attempt_id,id).first():null;
   if(job.status==="leased"&&job.lease_expires_at&&job.lease_expires_at<=now&&!job.active_attempt_id){
    const r=await db.batch([
      db.prepare("UPDATE publisher_jobs SET status='approved',lease_owner=NULL,lease_worker_id=NULL,lease_token_sha256=NULL,lease_expires_at=NULL,recovery_count=recovery_count+1,transition_seq=transition_seq+1,transition_type='lease.expired.recovered',transition_actor=?,transition_details_json=?,updated_at=? WHERE id=? AND status='leased' AND lease_expires_at<=? AND active_attempt_id IS NULL AND payload_sha256=? RETURNING id")
       .bind(actor,JSON.stringify({recoveryCount:job.recovery_count+1}),now,id,now,job.payload_sha256),
      db.prepare("UPDATE worker_runs SET state='abandoned',finished_at=? WHERE publisher_job_id=? AND lease_generation=? AND lease_owner=? AND state IN ('started','heartbeat') RETURNING id")
       .bind(now,id,job.lease_generation,actor)
     ]);
     if(changes(r?.[0])!==1||changes(r?.[1])!==1)throw fail("Expired lease and worker-run recovery conflicted; inspect history",409);
     return json({job:safeJob(await getJob(db,id)),recovered:true,providerMutation:false,planOnly:true});
   }
   if((job.status==="attempt_reserved"||job.status==="reconciliation_required")&&attempt&&attempt.provider_mutation_started===0&&["reserved","ambiguous"].includes(attempt.state)&&input.confirmNoProviderDispatch===true){
    const next=job.attempt_count>=job.max_attempts?"dead_letter":"retry_wait";
    const r=await db.batch([
      db.prepare("UPDATE publication_attempts SET state='failed',finished_at=?,reconciled_at=?,reconciled_by=?,transition_actor=?,transition_actor_role='owner',retry_allowed=1,error_code='OWNER_CONFIRMED_NO_PROVIDER_DISPATCH' WHERE id=? AND publisher_job_id=? AND state IN ('reserved','ambiguous') AND provider_mutation_started=0 AND payload_sha256=? RETURNING id")
       .bind(now,now,actor,actor,attempt.id,id,job.payload_sha256),
      db.prepare("UPDATE publisher_jobs SET status=?,active_attempt_id=NULL,lease_owner=NULL,lease_worker_id=NULL,lease_token_sha256=NULL,lease_expires_at=NULL,next_attempt_at=?,recovery_count=recovery_count+1,transition_seq=transition_seq+1,transition_type='attempt.reconciled.not_dispatched',transition_actor=?,transition_details_json=?,updated_at=? WHERE id=? AND status IN ('attempt_reserved','reconciliation_required') AND active_attempt_id=? AND payload_sha256=? RETURNING id")
       .bind(next,now,actor,JSON.stringify({attemptId:attempt.id,confirmedByOwner:actor,providerMutation:false}),now,id,attempt.id,job.payload_sha256),
      db.prepare("UPDATE worker_runs SET state='abandoned',finished_at=? WHERE publisher_job_id=? AND lease_generation=? AND state IN ('started','heartbeat') RETURNING id")
       .bind(now,id,job.lease_generation),
     ]);
     if(changes(r?.[0])!==1||changes(r?.[1])!==1||changes(r?.[2])>1)throw fail("Owner reconciliation or worker-run closure conflicted; inspect history",409);
    return json({job:safeJob(await getJob(db,id)),recovered:true,retryAllowed:true,providerMutation:false,planOnly:true});
   }
   throw fail("No expired lease or explicitly confirmed no-dispatch interruption is eligible for recovery",409);
  }
  if(action==="cancel"){
   if(!["planned","approved","retry_wait"].includes(job.status)||job.active_attempt_id)throw fail("Only unleased jobs without attempts can be cancelled",409);
   const row=await updateEvent(db,id,actor,"job.cancelled",{ownerCancelled:true},now,
    ["status='cancelled'"],[],"id=? AND owner_id=? AND status=? AND active_attempt_id IS NULL AND payload_sha256=?",
    [id,actor,job.status,job.payload_sha256]);
   return json({job:safeJob(row),planOnly:true,providerMutation:false});
  }
  return json({error:"Not found"},404);
 }catch(error){return json({error:Number.isInteger(error?.status)&&error.status<500?error.message:"Publisher lifecycle request failed closed",planOnly:true,providerMutation:false},error?.status||503)}
}
