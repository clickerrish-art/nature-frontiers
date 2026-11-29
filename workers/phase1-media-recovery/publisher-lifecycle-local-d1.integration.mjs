import assert from "node:assert/strict";
import { randomBytes,randomUUID,createHash } from "node:crypto";
import { spawn,spawnSync } from "node:child_process";
import { readFile,readdir,writeFile,unlink,mkdir,rm,copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalPublisherMediaFixtures } from "./publisher-local-media-fixtures.js";

const CONFIG="workers/phase1-media-recovery/wrangler.local-d1.toml";
const DB="nf-publisher-lifecycle-local-test";
const BASE="http://127.0.0.1:8799";
const OWNER="nf-phase2-rehearsal-owner";
const token=randomBytes(32).toString("hex");
const hash=value=>createHash("sha256").update(value).digest("hex");
const quote=String.fromCharCode(39);const literal=value=>quote+String(value).replaceAll(quote,quote+quote)+quote;

const formatCases=createLocalPublisherMediaFixtures().map(fixture=>({
 ...fixture,contentId:randomUUID(),slotId:randomUUID(),approvalId:randomUUID(),rightsId:randomUUID(),
 mediaSha256:hash(fixture.bytes),rightsSha256:hash("rights:"+fixture.key+":"+randomUUID()),sourceSha256:hash("source:"+fixture.key+":"+randomUUID()),
 scheduledAt:new Date(Date.now()+4*60*60*1000).toISOString(),idempotencyKey:"nf-publisher-format:"+randomUUID()
}));

const negativeCases=[
 {key:"missing-private-object",platform:"facebook",contentType:"feed_post",mimeType:"image/png",objectKey:"private-media/local-publisher-fixtures/missing-object.png",mediaSha256:hash("missing-object:"+randomUUID()),bytes:formatCases[0].bytes},
 {key:"mismatched-private-object-hash",platform:"facebook",contentType:"feed_post",mimeType:"image/png",objectKey:formatCases[0].key,mediaSha256:hash("wrong-manifest-hash:"+randomUUID()),bytes:formatCases[0].bytes}
].map(fixture=>({...fixture,contentId:randomUUID(),slotId:randomUUID(),approvalId:randomUUID(),rightsId:randomUUID(),rightsSha256:hash("negative-rights:"+randomUUID()),sourceSha256:hash("negative-source:"+randomUUID()),scheduledAt:new Date(Date.now()+5*60*60*1000).toISOString(),idempotencyKey:"nf-publisher-negative:"+randomUUID()}));
const allFixtureCases=[...formatCases,...negativeCases];
const formatFixtureSql=allFixtureCases.flatMap(item=>{
 const nowIso=new Date().toISOString(),account=item.platform==="facebook"?"1431329126735709":"local-instagram-account";
 const value=(v)=>literal(v);
 return [
  "INSERT INTO content_items(id,content_type,caption,media_url,media_sha256,status,created_at,updated_at) VALUES("+[item.contentId,item.contentType,"Synthetic four-format HTTP fixture: "+item.key,"https://media.invalid/local-fixture",item.mediaSha256,"approved",nowIso,nowIso].map(value).join(",")+")",
  "INSERT OR IGNORE INTO media_assets(media_sha256,storage_provider,object_key,media_url,mime_type,byte_length,provenance_json,validation_status,created_at) VALUES("+[item.mediaSha256,"r2",item.objectKey||item.key,"https://media.invalid/local-fixture",item.mimeType,item.bytes.byteLength,'{"source":"local-test-fixture"}',"passed",nowIso].map(value).join(",")+")",
  "INSERT INTO media_rights_evidence(id,media_sha256,rights_status,rights_holder,source_url,license_reference,permitted_platforms_json,permitted_uses_json,evidence_uri,evidence_sha256,verified_by,verified_at,created_at) VALUES("+[item.rightsId,item.mediaSha256,"owned","Local synthetic fixture","https://media.invalid/local-fixture","LOCAL-TEST-ONLY",JSON.stringify([item.platform]),'["social_media"]',"test://local-fixture",item.rightsSha256,OWNER,nowIso,nowIso].map(value).join(",")+")",
  "INSERT INTO content_revisions(content_id,revision,content_type,caption,media_url,media_sha256,payload_sha256,editor,created_at) VALUES("+[item.contentId,1,item.contentType,"Synthetic four-format HTTP fixture: "+item.key,"https://media.invalid/local-fixture",item.mediaSha256,item.sourceSha256,OWNER,nowIso].map(value).join(",")+")",
  "INSERT INTO content_targets(content_id,platform,account_id,status) VALUES("+[item.contentId,item.platform,account,"approved"].map(value).join(",")+")",
  "INSERT INTO approval_receipts(id,content_id,platform,decision,reviewer_id,payload_sha256,rights_evidence_sha256,policy_version,signed_receipt,approved_at,created_at) VALUES("+[item.approvalId,item.contentId,item.platform,"approved",OWNER,item.sourceSha256,item.rightsSha256,"local-test-only","synthetic:"+item.key,nowIso,nowIso].map(value).join(",")+")",
  "INSERT INTO schedule_slots(id,content_id,platform,scheduled_at,timezone,state,idempotency_key,attempt_count,max_attempts,created_at,updated_at) VALUES("+[item.slotId,item.contentId,item.platform,item.scheduledAt,"Africa/Johannesburg","held",item.idempotencyKey,0,3,nowIso,nowIso].map(value).join(",")+")"
 ];
}).join(";\n");

function runWrangler(args){
 const result=spawnSync("npx",["--yes","wrangler@4.169.0",...args],{encoding:"utf8",timeout:90000});
 if(result.status!==0)throw new Error("Wrangler rehearsal command failed: "+(result.stderr||result.stdout||"unknown error").slice(-3000));
 return result.stdout;
}
async function wait(ms){return new Promise(resolve=>setTimeout(resolve,ms));}
async function call(path,body,method="POST",bearer=token,principal=null){
 const headers={};if(bearer)headers.Authorization="Bearer "+bearer;if(principal)headers["X-Local-Test-Principal"]=principal;
 if(body!==undefined)headers["Content-Type"]="application/json";
 const response=await fetch(BASE+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});
 let data=null;try{data=await response.json()}catch{}
 return {status:response.status,data};
}
const content=randomUUID(),contentSafe=randomUUID(),contentAmbiguous=randomUUID(),slot=randomUUID(),slotSafe=randomUUID(),slotAmbiguous=randomUUID(),approval=randomUUID(),approvalSafe=randomUUID(),approvalAmbiguous=randomUUID(),rightsId=randomUUID();
const media=hash(randomBytes(32)),rights=hash(randomBytes(32)),source=hash(randomBytes(32)),sourceSafe=hash(randomBytes(32)),sourceAmbiguous=hash(randomBytes(32));
const scheduledAt=new Date(Date.now()+60*60*1000).toISOString(),scheduledAtSafe=new Date(Date.now()+2*60*60*1000).toISOString(),scheduledAtAmbiguous=new Date(Date.now()+3*60*60*1000).toISOString(),now=new Date().toISOString();
const idempotency="nf-publisher-rehearsal:"+randomUUID(),idempotencySafe="nf-publisher-rehearsal:"+randomUUID(),idempotencyAmbiguous="nf-publisher-rehearsal:"+randomUUID();
const sql=[
 `INSERT INTO content_items(id,content_type,caption,media_url,media_sha256,status,created_at,updated_at) VALUES(${literal(content)},'reel','Synthetic isolated publisher lifecycle fixture','https://media.invalid/rehearsal.mp4',${literal(media)},'approved',${literal(now)},${literal(now)})`,
  `INSERT INTO content_items(id,content_type,caption,media_url,media_sha256,status,created_at,updated_at) VALUES(${literal(contentSafe)},'reel','Synthetic safe lease expiry fixture','https://media.invalid/rehearsal.mp4',${literal(media)},'approved',${literal(now)},${literal(now)})`,
  `INSERT INTO content_items(id,content_type,caption,media_url,media_sha256,status,created_at,updated_at) VALUES(${literal(contentAmbiguous)},'reel','Synthetic ambiguous lease expiry fixture','https://media.invalid/rehearsal.mp4',${literal(media)},'approved',${literal(now)},${literal(now)})`,
 `INSERT INTO media_assets(media_sha256,storage_provider,object_key,media_url,mime_type,byte_length,provenance_json,validation_status,created_at) VALUES(${literal(media)},'r2',${literal("phase2-test/"+content+".mp4")},'https://media.invalid/rehearsal.mp4','video/mp4',100,'{}','pending',${literal(now)})`,
 `UPDATE media_assets SET validation_status='passed' WHERE media_sha256=${literal(media)}`,
 `INSERT INTO media_rights_evidence(id,media_sha256,rights_status,rights_holder,source_url,license_reference,permitted_platforms_json,permitted_uses_json,evidence_uri,evidence_sha256,verified_by,verified_at,created_at) VALUES(${literal(rightsId)},${literal(media)},'licensed','Synthetic test owner','https://media.invalid/source','TEST-ONLY','["facebook"]','["social_media"]','test://evidence',${literal(rights)},${literal(OWNER)},${literal(now)},${literal(now)})`,
 `INSERT INTO content_revisions(content_id,revision,content_type,caption,media_url,media_sha256,payload_sha256,editor,created_at) VALUES(${literal(content)},1,'reel','Synthetic isolated publisher lifecycle fixture','https://media.invalid/rehearsal.mp4',${literal(media)},${literal(source)},${literal(OWNER)},${literal(now)})`,
  `INSERT INTO content_revisions(content_id,revision,content_type,caption,media_url,media_sha256,payload_sha256,editor,created_at) VALUES(${literal(contentSafe)},1,'reel','Synthetic safe lease expiry fixture','https://media.invalid/rehearsal.mp4',${literal(media)},${literal(sourceSafe)},${literal(OWNER)},${literal(now)})`,
  `INSERT INTO content_revisions(content_id,revision,content_type,caption,media_url,media_sha256,payload_sha256,editor,created_at) VALUES(${literal(contentAmbiguous)},1,'reel','Synthetic ambiguous lease expiry fixture','https://media.invalid/rehearsal.mp4',${literal(media)},${literal(sourceAmbiguous)},${literal(OWNER)},${literal(now)})`,
 `INSERT INTO content_targets(content_id,platform,account_id,status) VALUES(${literal(content)},'facebook','1431329126735709','approved')`,
  `INSERT INTO content_targets(content_id,platform,account_id,status) VALUES(${literal(contentSafe)},'facebook','1431329126735709','approved')`,
  `INSERT INTO content_targets(content_id,platform,account_id,status) VALUES(${literal(contentAmbiguous)},'facebook','1431329126735709','approved')`,
 `INSERT INTO approval_receipts(id,content_id,platform,decision,reviewer_id,payload_sha256,rights_evidence_sha256,policy_version,signed_receipt,approved_at,created_at) VALUES(${literal(approval)},${literal(content)},'facebook','approved',${literal(OWNER)},${literal(source)},${literal(rights)},'test-only','synthetic-test-receipt',${literal(now)},${literal(now)})`,
  `INSERT INTO approval_receipts(id,content_id,platform,decision,reviewer_id,payload_sha256,rights_evidence_sha256,policy_version,signed_receipt,approved_at,created_at) VALUES(${literal(approvalSafe)},${literal(contentSafe)},'facebook','approved',${literal(OWNER)},${literal(sourceSafe)},${literal(rights)},'test-only','synthetic-safe-receipt',${literal(now)},${literal(now)})`,
  `INSERT INTO approval_receipts(id,content_id,platform,decision,reviewer_id,payload_sha256,rights_evidence_sha256,policy_version,signed_receipt,approved_at,created_at) VALUES(${literal(approvalAmbiguous)},${literal(contentAmbiguous)},'facebook','approved',${literal(OWNER)},${literal(sourceAmbiguous)},${literal(rights)},'test-only','synthetic-ambiguous-receipt',${literal(now)},${literal(now)})`,
 `INSERT INTO schedule_slots(id,content_id,platform,scheduled_at,timezone,state,idempotency_key,attempt_count,max_attempts,created_at,updated_at) VALUES(${literal(slot)},${literal(content)},'facebook',${literal(scheduledAt)},'Africa/Johannesburg','held',${literal(idempotency)},0,3,${literal(now)},${literal(now)})`,
  `INSERT INTO schedule_slots(id,content_id,platform,scheduled_at,timezone,state,idempotency_key,attempt_count,max_attempts,created_at,updated_at) VALUES(${literal(slotSafe)},${literal(contentSafe)},'facebook',${literal(scheduledAtSafe)},'Africa/Johannesburg','held',${literal(idempotencySafe)},0,3,${literal(now)},${literal(now)})`,
  `INSERT INTO schedule_slots(id,content_id,platform,scheduled_at,timezone,state,idempotency_key,attempt_count,max_attempts,created_at,updated_at) VALUES(${literal(slotAmbiguous)},${literal(contentAmbiguous)},'facebook',${literal(scheduledAtAmbiguous)},'Africa/Johannesburg','held',${literal(idempotencyAmbiguous)},0,3,${literal(now)},${literal(now)})`
].join(";\n");
let worker,stdout="",stderr="";
async function stopWorker(){
 if(worker&&worker.exitCode===null){
  try{process.kill(-worker.pid,"SIGTERM")}catch{worker.kill("SIGTERM")}
  await wait(1200);
  if(worker.exitCode===null){try{process.kill(-worker.pid,"SIGKILL")}catch{worker.kill("SIGKILL")}}
 }
}
async function startWorker(){
 worker=spawn("npx",["--yes","wrangler@4.169.0","dev","--local","--config",CONFIG,"--ip","127.0.0.1","--port","8799"],{stdio:["ignore","pipe","pipe"],detached:true});
 worker.stdout.on("data",chunk=>{stdout+=chunk.toString();});
 worker.stderr.on("data",chunk=>{stderr+=chunk.toString();});
 let health,lastHealth=null,lastFetchError=null;
 for(let i=0;i<60;i++){
  if(worker.exitCode!==null)throw new Error("Local D1 Worker exited before ready: "+JSON.stringify({exitCode:worker.exitCode,stderr:stderr.slice(-2000),stdout:stdout.slice(-1000)}));
  try{
   const response=await fetch(BASE+"/health",{signal:AbortSignal.timeout(2000)});
   const body=await response.text();
   lastHealth={status:response.status,body:body.slice(0,1200)};
   if(response.ok){health=JSON.parse(body);break;}
  }catch(error){lastFetchError=String(error);}
  await wait(500);
 }
 assert.ok(health,"Local D1 Worker did not become ready: "+JSON.stringify({lastHealth,lastFetchError,stderr:stderr.slice(-2000),stdout:stdout.slice(-1000)}));
 return health;
}
try{
 const fixtureDir=new URL("./test-fixtures/durable-publisher-migrations/",import.meta.url);
 const manifest=JSON.parse(await readFile(new URL("fixture-manifest.json",fixtureDir),"utf8"));
 assert.equal(manifest.migrations.length,19,"exactly 19 source migrations are required");
 const sqlFiles=(await readdir(fixtureDir)).filter(name=>/^\d{4}_.+\.sql$/.test(name)).sort();
 assert.deepEqual(sqlFiles,manifest.migrations.map(item=>item.file).sort(),"local migration fixture file set differs from the pinned manifest");
 for(const item of manifest.migrations){
  const bytes=await readFile(new URL(item.file,fixtureDir));
  assert.equal(createHash("sha256").update(bytes).digest("hex"),item.sha256,"migration SHA-256 mismatch: "+item.file);
 }
 const migrationScratch=await import("node:fs/promises").then(async fs=>fs.mkdtemp(join(tmpdir(),"nf-publisher-migration-failure-")));
 try{
  const isolatedMigrations=join(migrationScratch,"migrations");
  await mkdir(isolatedMigrations,{recursive:true});
  for(const item of manifest.migrations)await copyFile(new URL(item.file,fixtureDir),join(isolatedMigrations,item.file));
  const migrationConfig=join(migrationScratch,"wrangler.toml");
  const migrationState=join(migrationScratch,"state");
  const migrationDb="nf-migration-failure-"+randomUUID().slice(0,8);
  await writeFile(migrationConfig,[
   'name = "nf-publisher-migration-failure-test"',
   'compatibility_date = "2026-11-29"',
   '',
   '[[d1_databases]]',
   'binding = "DB"',
   'database_name = "'+migrationDb+'"',
   'database_id = "'+randomUUID()+'"',
   'migrations_dir = "migrations"',
   ''
  ].join("\n"));
  const migrationArgs=["--config",migrationConfig,"--persist-to",migrationState];
  const failingMigration="CREATE TABLE migration_failure_atomicity_probe(id INTEGER PRIMARY KEY);\nINSERT INTO migration_failure_atomicity_probe(id) VALUES(1);\nTHIS IS DELIBERATELY INVALID SQL;";
  await writeFile(join(isolatedMigrations,"0020_failure_atomicity_probe.sql"),failingMigration);
  assert.throws(()=>runWrangler(["d1","migrations","apply",migrationDb,"--local",...migrationArgs]),/Wrangler rehearsal command failed/,"deliberately broken migration must fail");
  const rollbackProbe=runWrangler(["d1","execute",migrationDb,"--local",...migrationArgs,"--command","SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='migration_failure_atomicity_probe') AND NOT EXISTS(SELECT 1 FROM d1_migrations WHERE name='0020_failure_atomicity_probe.sql') THEN 'MIGRATION_FAILURE_ROLLED_BACK' ELSE 'MIGRATION_FAILURE_LEFT_PARTIAL_STATE' END AS result"]);
  assert.match(rollbackProbe,/MIGRATION_FAILURE_ROLLED_BACK/,"failed migration must leave neither partial DDL nor a ledger row");
  await writeFile(join(isolatedMigrations,"0020_failure_atomicity_probe.sql"),"CREATE TABLE migration_failure_atomicity_probe(id INTEGER PRIMARY KEY);\nINSERT INTO migration_failure_atomicity_probe(id) VALUES(1);");
  runWrangler(["d1","migrations","apply",migrationDb,"--local",...migrationArgs]);
  const replayProbe=runWrangler(["d1","execute",migrationDb,"--local",...migrationArgs,"--command","SELECT CASE WHEN (SELECT COUNT(*) FROM migration_failure_atomicity_probe)=1 AND (SELECT COUNT(*) FROM d1_migrations WHERE name='0020_failure_atomicity_probe.sql')=1 THEN 'MIGRATION_REPLAY_OK' ELSE 'MIGRATION_REPLAY_BAD' END AS result"]);
  assert.match(replayProbe,/MIGRATION_REPLAY_OK/,"corrected migration must replay once and persist its ledger row");
 }finally{await rm(migrationScratch,{recursive:true,force:true});}
 const localConfig=await readFile(new URL("./wrangler.local-d1.toml",import.meta.url),"utf8");
 assert.match(localConfig,/database_id = "00000000-0000-0000-0000-000000000001"/);
 assert.doesNotMatch(localConfig,/account_id|r2_buckets|\[triggers\]/i,"local config must have no account, R2 or cron binding");
 assert.match(localConfig,/migrations_dir = "test-fixtures\/durable-publisher-migrations"/);
 runWrangler(["d1","migrations","apply",DB,"--local","--config",CONFIG]);
 runWrangler(["d1","migrations","apply",DB,"--local","--config",CONFIG]);
 runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command",sql]);
 runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command",formatFixtureSql]);
 await writeFile(new URL("./.dev.vars",import.meta.url),[
  "NF_PUBLISHER_REHEARSAL_OWNER_TOKEN="+token,
  ""
 ].join("\n"),{mode:0o600});
 const health=await startWorker();
 assert.equal(health.status,"ready");assert.equal(health.database,"connected");
 assert.equal(health.migrations,19);
 assert.equal(health.planOnly,true);assert.equal(health.providerMutation,false);assert.equal(health.dispatchEnabled,false);
 const missing=await call("/api/publisher/jobs",{}, "POST",null);assert.equal(missing.status,401);
 const invalid=await call("/api/publisher/jobs",{}, "POST","deliberately-invalid-token");assert.equal(invalid.status,401);
 const created=await call("/api/publisher/jobs",{scheduleSlotId:slot});assert.equal(created.status,201,JSON.stringify(created.data));
 const jobId=created.data.jobId,payloadSha256=created.data.payloadSha256;
 assert.equal(created.data.planOnly,true);assert.equal(created.data.providerMutation,false);
 const foreignRead=await call("/api/publisher/jobs/"+jobId,undefined,"GET",token,"unauthorized-local-owner");assert.equal(foreignRead.status,403);
 const foreignCreate=await call("/api/publisher/jobs",{scheduleSlotId:slot},"POST",token,"unauthorized-local-owner");assert.equal(foreignCreate.status,403);
 const badHash=await call("/api/publisher/jobs/"+jobId+"/approve",{expectedHash:"f".repeat(64)});assert.equal(badHash.status,409);
 const rollback=await call("/__local_test/d1-batch-rollback",{jobId,payloadSha256});
 assert.equal(rollback.status,200,JSON.stringify(rollback.data));
 assert.equal(rollback.data.batchRejected,true,JSON.stringify(rollback.data));
 assert.equal(rollback.data.rolledBack,true,JSON.stringify(rollback.data));
 assert.equal(rollback.data.probeRows,0);
 const listed=await call("/api/publisher/jobs",undefined,"GET");
 assert.equal(listed.status,200);assert.ok(listed.data.jobs.some(x=>x.id===jobId));
 const listedJob=listed.data.jobs.find(x=>x.id===jobId);
 assert.equal(listedJob.adapter.adapterId,"meta-facebook-page-reel-worker-v1");
 assert.equal(listedJob.adapter.status,"WORKER_NATIVE_PREPARE_ONLY");
 assert.equal(listedJob.adapter.runtimeCompatible,true);
 assert.equal(listedJob.adapter.dispatchEnabled,false);
 assert.equal(listedJob.adapter.dispatchExport,"dispatchWorkerPublisherAdapter");
 assert.equal(listedJob.adapter.providerMutation,false);
 assert.equal(JSON.stringify(listed.data).includes("lease_token_sha256"),false);
 const duplicate=await call("/api/publisher/jobs",{scheduleSlotId:slot});
 assert.equal(duplicate.status,200);assert.equal(duplicate.data.jobId,jobId);assert.equal(duplicate.data.idempotent,true);
 const approved=await call("/api/publisher/jobs/"+jobId+"/approve",{expectedHash:payloadSha256});assert.equal(approved.status,200,JSON.stringify(approved.data));
 const currentApprovalMediaJoin=runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command",
  "SELECT CASE WHEN COUNT(*)=1 THEN 'CURRENT_APPROVAL_MEDIA_JOIN_OK' ELSE 'CURRENT_APPROVAL_MEDIA_JOIN_BAD' END AS result FROM publisher_jobs j JOIN approval_receipts ar ON ar.id=j.approval_receipt_id AND ar.content_id=j.content_id AND ar.platform=j.platform AND ar.decision='approved' AND ar.payload_sha256=j.source_payload_sha256 AND ar.rights_evidence_sha256=j.rights_evidence_sha256 AND ar.revoked_at IS NULL AND (ar.expires_at IS NULL OR ar.expires_at>CURRENT_TIMESTAMP) JOIN content_items ci ON ci.id=j.content_id JOIN media_assets ma ON ma.media_sha256=ci.media_sha256 JOIN media_rights_evidence mre ON mre.media_sha256=ma.media_sha256 AND mre.evidence_sha256=j.rights_evidence_sha256 WHERE j.id="+literal(jobId)]);
 assert.match(currentApprovalMediaJoin,/CURRENT_APPROVAL_MEDIA_JOIN_OK/,"temporary media delivery's exact current-approval and rights join must execute against real local SQLite/D1");
 const prepareWithoutR2=await call("/api/publisher/jobs/"+jobId+"/prepare",{expectedHash:payloadSha256});assert.equal(prepareWithoutR2.status,503,JSON.stringify(prepareWithoutR2.data));
 const dispatchRoute=await call("/api/publisher/jobs/"+jobId+"/dispatch",{expectedHash:payloadSha256});assert.equal(dispatchRoute.status,404);
 const invalidWorker=await call("/api/publisher/jobs/"+jobId+"/claim",{expectedHash:payloadSha256,workerId:"x"});assert.equal(invalidWorker.status,400);
 const claimed=await call("/api/publisher/jobs/"+jobId+"/claim",{expectedHash:payloadSha256,workerId:"cloudflare-build-rehearsal",leaseSeconds:120});assert.equal(claimed.status,200,JSON.stringify(claimed.data));
 const leaseToken=claimed.data.leaseToken,workerRunId=claimed.data.workerRunId;
 assert.ok(workerRunId);
 const wrongLease=await call("/api/publisher/jobs/"+jobId+"/reserve-attempt",{expectedHash:payloadSha256,leaseToken:"wrong-lease-token"});assert.equal(wrongLease.status,403);
 const reserved=await call("/api/publisher/jobs/"+jobId+"/reserve-attempt",{expectedHash:payloadSha256,leaseToken});assert.equal(reserved.status,201,JSON.stringify(reserved.data));
 assert.equal(reserved.data.workerRunId,workerRunId);
 const releaseReserved=await call("/api/publisher/jobs/"+jobId+"/release",{expectedHash:payloadSha256,leaseToken});assert.equal(releaseReserved.status,409);
 const failInterrupt="CREATE TRIGGER local_fail_interrupt BEFORE UPDATE OF status ON publisher_jobs WHEN NEW.id="+literal(jobId)+" AND NEW.status='reconciliation_required' BEGIN SELECT RAISE(ABORT,'injected local interruption failure'); END";
 runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command",failInterrupt]);
 const interruptedFailure=await call("/api/publisher/jobs/"+jobId+"/interrupt",{expectedHash:payloadSha256,leaseToken});assert.ok(interruptedFailure.status>=500,JSON.stringify(interruptedFailure.data));
 const unchangedAfterInterruptFailure=await call("/api/publisher/jobs/"+jobId,undefined,"GET");assert.equal(unchangedAfterInterruptFailure.data.job.status,"attempt_reserved");
 runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","DROP TRIGGER local_fail_interrupt"]);
  const failInterruptWorker="CREATE TRIGGER local_fail_interrupt_worker BEFORE UPDATE OF state ON worker_runs WHEN NEW.publisher_job_id="+literal(jobId)+" AND NEW.state='abandoned' BEGIN SELECT RAISE(ABORT,'injected local worker-run interruption failure'); END";
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command",failInterruptWorker]);
  const interruptedWorkerFailure=await call("/api/publisher/jobs/"+jobId+"/interrupt",{expectedHash:payloadSha256,leaseToken});assert.ok(interruptedWorkerFailure.status>=500,JSON.stringify(interruptedWorkerFailure.data));
  const interruptionRollbackProbe=runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","SELECT CASE WHEN (SELECT status FROM publisher_jobs WHERE id="+literal(jobId)+")='attempt_reserved' AND (SELECT state FROM publication_attempts WHERE publisher_job_id="+literal(jobId)+")='reserved' AND (SELECT state FROM worker_runs WHERE publisher_job_id="+literal(jobId)+")='started' THEN 'INTERRUPTION_BATCH_ROLLED_BACK' ELSE 'INTERRUPTION_BATCH_PARTIAL' END AS result"]);
  assert.match(interruptionRollbackProbe,/INTERRUPTION_BATCH_ROLLED_BACK/);
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","DROP TRIGGER local_fail_interrupt_worker"]);
  const interrupted=await call("/api/publisher/jobs/"+jobId+"/interrupt",{expectedHash:payloadSha256,leaseToken});assert.equal(interrupted.status,200,JSON.stringify(interrupted.data));
 const deniedRecovery=await call("/api/publisher/jobs/"+jobId+"/recover",{expectedHash:payloadSha256});assert.equal(deniedRecovery.status,409);
 const recovered=await call("/api/publisher/jobs/"+jobId+"/recover",{expectedHash:payloadSha256,confirmNoProviderDispatch:true});assert.equal(recovered.status,200,JSON.stringify(recovered.data));
 assert.equal(recovered.data.job.status,"retry_wait");assert.equal(recovered.data.providerMutation,false);
 const history=await call("/api/publisher/jobs/"+jobId+"/history",undefined,"GET");assert.equal(history.status,200);
 assert.ok(history.data.events.length>=8);
 assert.equal(new Set(history.data.events.map(x=>x.sequence_no)).size,history.data.events.length);
 assert.ok(history.data.events.some(x=>x.event_type==="attempt.reserved"));
 assert.ok(history.data.events.some(x=>x.event_type==="attempt.reconciled.not_dispatched"));
 
   const planner=await call("/api/publisher/planner",{});assert.equal(planner.status,200,JSON.stringify(planner.data));assert.ok(planner.data.created>=2);assert.equal(planner.data.providerMutation,false);
   const plannedJobs=await call("/api/publisher/jobs",undefined,"GET");
   const safeJob=plannedJobs.data.jobs.find(x=>x.schedule_slot_id===slotSafe),ambiguousJob=plannedJobs.data.jobs.find(x=>x.schedule_slot_id===slotAmbiguous);
   assert.ok(safeJob);assert.ok(ambiguousJob);
   const safeJobId=safeJob.id,safeHash=safeJob.payload_sha256,ambiguousJobId=ambiguousJob.id,ambiguousHash=ambiguousJob.payload_sha256;
   const safePlanned=await call("/api/publisher/jobs/"+safeJobId,undefined,"GET");assert.ok(safePlanned.data.events.some(x=>x.actor==="system:publisher-planner"&&x.actor_role==="system"));
  await call("/api/publisher/jobs/"+safeJobId+"/approve",{expectedHash:safeHash});
  const failClaim="CREATE TRIGGER local_fail_worker_run BEFORE INSERT ON worker_runs WHEN NEW.publisher_job_id="+literal(safeJobId)+" BEGIN SELECT RAISE(ABORT,'injected local worker-run insert failure'); END";
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command",failClaim]);
  const failedClaim=await call("/api/publisher/jobs/"+safeJobId+"/claim",{expectedHash:safeHash,workerId:"forced-worker-run-failure"});assert.ok(failedClaim.status>=500,JSON.stringify(failedClaim.data));
  const claimRolledBack=await call("/api/publisher/jobs/"+safeJobId,undefined,"GET");assert.equal(claimRolledBack.data.job.status,"approved");assert.equal(claimRolledBack.data.job.lease_owner,null);
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","DROP TRIGGER local_fail_worker_run"]);
  const competingClaims=await Promise.all([
   call("/api/publisher/jobs/"+safeJobId+"/claim",{expectedHash:safeHash,workerId:"lease-reaper-safe-a"}),
   call("/api/publisher/jobs/"+safeJobId+"/claim",{expectedHash:safeHash,workerId:"lease-reaper-safe-b"})
  ]);
  assert.deepEqual(competingClaims.map(x=>x.status).sort(),[200,409]);
  const safeClaim=competingClaims.find(x=>x.status===200);
  const safeState=await call("/api/publisher/jobs/"+safeJobId,undefined,"GET");
  const expiredAt="2020-01-01T00:00:00.000Z";
  const safeExpireSql="UPDATE publisher_jobs SET lease_expires_at="+literal(expiredAt)+",transition_seq=transition_seq+1,transition_type="+literal("test.lease.expired")+",transition_actor="+literal(OWNER)+",transition_details_json="+literal("{}")+",updated_at="+literal(expiredAt)+" WHERE id="+literal(safeJobId)+" AND status="+literal("leased")+" AND lease_generation="+safeState.data.job.lease_generation+" AND lease_owner="+literal(OWNER);
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command",safeExpireSql]);
  const failSafeReaper="CREATE TRIGGER local_fail_safe_reaper BEFORE UPDATE OF state ON worker_runs WHEN NEW.publisher_job_id="+literal(safeJobId)+" AND NEW.state='abandoned' BEGIN SELECT RAISE(ABORT,'injected local safe-reaper worker-run failure'); END";
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command",failSafeReaper]);
  const failedSafeMaintenance=await call("/api/publisher/maintenance",{});assert.ok(failedSafeMaintenance.status>=500,JSON.stringify(failedSafeMaintenance.data));
  const safeReaperRollback=runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","SELECT CASE WHEN (SELECT status FROM publisher_jobs WHERE id="+literal(safeJobId)+")='leased' AND (SELECT state FROM worker_runs WHERE publisher_job_id="+literal(safeJobId)+")='started' THEN 'SAFE_REAPER_BATCH_ROLLED_BACK' ELSE 'SAFE_REAPER_BATCH_PARTIAL' END AS result"]);
  assert.match(safeReaperRollback,/SAFE_REAPER_BATCH_ROLLED_BACK/);
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","DROP TRIGGER local_fail_safe_reaper"]);
  const safeMaintenance=await call("/api/publisher/maintenance",{});assert.equal(safeMaintenance.status,200,JSON.stringify(safeMaintenance.data));assert.equal(safeMaintenance.data.recovered,1);assert.equal(safeMaintenance.data.providerMutation,false);
  const safeAfter=await call("/api/publisher/jobs/"+safeJobId,undefined,"GET");assert.equal(safeAfter.data.job.status,"approved");assert.equal(safeAfter.data.job.lease_owner,null);
  assert.ok(safeAfter.data.events.some(x=>x.actor==="system:publisher-lease-reaper"&&x.actor_role==="system"));
  const maxAttemptsSql="UPDATE publisher_jobs SET attempt_count=max_attempts,transition_seq=transition_seq+1,transition_type='test.attempt_limit',transition_actor="+literal(OWNER)+",transition_actor_role='owner',transition_details_json='{}',updated_at="+literal(new Date().toISOString())+" WHERE id="+literal(safeJobId)+" AND status='approved'";
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command",maxAttemptsSql]);
  const releaseClaim=await call("/api/publisher/jobs/"+safeJobId+"/claim",{expectedHash:safeHash,workerId:"release-lease-worker"});assert.equal(releaseClaim.status,200);
  const maxAttemptRejected=await call("/api/publisher/jobs/"+safeJobId+"/reserve-attempt",{expectedHash:safeHash,leaseToken:releaseClaim.data.leaseToken});assert.equal(maxAttemptRejected.status,409);
  const failReleaseWorker="CREATE TRIGGER local_fail_release_worker BEFORE UPDATE OF state ON worker_runs WHEN NEW.publisher_job_id="+literal(safeJobId)+" AND NEW.state='abandoned' BEGIN SELECT RAISE(ABORT,'injected local lease-release worker-run failure'); END";
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command",failReleaseWorker]);
  const failedRelease=await call("/api/publisher/jobs/"+safeJobId+"/release",{expectedHash:safeHash,leaseToken:releaseClaim.data.leaseToken});assert.ok(failedRelease.status>=500,JSON.stringify(failedRelease.data));
  const releaseRollbackProbe=runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","SELECT CASE WHEN (SELECT status FROM publisher_jobs WHERE id="+literal(safeJobId)+")='leased' AND EXISTS(SELECT 1 FROM worker_runs WHERE publisher_job_id="+literal(safeJobId)+" AND state='started') THEN 'RELEASE_BATCH_ROLLED_BACK' ELSE 'RELEASE_BATCH_PARTIAL' END AS result"]);
  assert.match(releaseRollbackProbe,/RELEASE_BATCH_ROLLED_BACK/);
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","DROP TRIGGER local_fail_release_worker"]);
  const releaseResult=await call("/api/publisher/jobs/"+safeJobId+"/release",{expectedHash:safeHash,leaseToken:releaseClaim.data.leaseToken});assert.equal(releaseResult.status,200,JSON.stringify(releaseResult.data));
  assert.equal(releaseResult.data.job.status,"approved");assert.equal(releaseResult.data.job.lease_owner,null);
  const staleRelease=await call("/api/publisher/jobs/"+safeJobId+"/release",{expectedHash:safeHash,leaseToken:releaseClaim.data.leaseToken});assert.equal(staleRelease.status,403);
  const cancelled=await call("/api/publisher/jobs/"+safeJobId+"/cancel",{expectedHash:safeHash});assert.equal(cancelled.status,200,JSON.stringify(cancelled.data));assert.equal(cancelled.data.job.status,"cancelled");
  const approveCancelled=await call("/api/publisher/jobs/"+safeJobId+"/approve",{expectedHash:safeHash});assert.equal(approveCancelled.status,409);
  await call("/api/publisher/jobs/"+ambiguousJobId+"/approve",{expectedHash:ambiguousHash});
  const ambiguousClaim=await call("/api/publisher/jobs/"+ambiguousJobId+"/claim",{expectedHash:ambiguousHash,workerId:"lease-reaper-ambiguous"});assert.equal(ambiguousClaim.status,200,JSON.stringify(ambiguousClaim.data));
  const failAttempt="CREATE TRIGGER local_fail_attempt BEFORE INSERT ON publication_attempts WHEN NEW.publisher_job_id="+literal(ambiguousJobId)+" BEGIN SELECT RAISE(ABORT,'injected local attempt insert failure'); END";
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command",failAttempt]);
  const failedAttempt=await call("/api/publisher/jobs/"+ambiguousJobId+"/reserve-attempt",{expectedHash:ambiguousHash,leaseToken:ambiguousClaim.data.leaseToken});assert.ok(failedAttempt.status>=500,JSON.stringify(failedAttempt.data));
  const attemptRolledBack=await call("/api/publisher/jobs/"+ambiguousJobId,undefined,"GET");assert.equal(attemptRolledBack.data.job.status,"leased");assert.equal(attemptRolledBack.data.job.active_attempt_id,null);assert.equal(attemptRolledBack.data.job.attempt_count,0);
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","DROP TRIGGER local_fail_attempt"]);
  const failAttemptCommit="CREATE TRIGGER local_fail_attempt_commit BEFORE UPDATE OF status ON publisher_jobs WHEN NEW.id="+literal(ambiguousJobId)+" AND NEW.status='attempt_reserved' BEGIN SELECT RAISE(ABORT,'injected local attempt commit failure'); END";
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command",failAttemptCommit]);
  const failedAttemptCommit=await call("/api/publisher/jobs/"+ambiguousJobId+"/reserve-attempt",{expectedHash:ambiguousHash,leaseToken:ambiguousClaim.data.leaseToken});assert.ok(failedAttemptCommit.status>=500,JSON.stringify(failedAttemptCommit.data));
  const attemptCommitRolledBack=await call("/api/publisher/jobs/"+ambiguousJobId,undefined,"GET");assert.equal(attemptCommitRolledBack.data.job.status,"leased");assert.equal(attemptCommitRolledBack.data.job.active_attempt_id,null);assert.equal(attemptCommitRolledBack.data.job.attempt_count,0);
  const attemptCountProbe=runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","SELECT CASE WHEN COUNT(*)=0 THEN 'ATTEMPT_BATCH_ROLLED_BACK' ELSE 'ATTEMPT_BATCH_PARTIAL' END AS result FROM publication_attempts WHERE publisher_job_id="+literal(ambiguousJobId)]);
  assert.match(attemptCountProbe,/ATTEMPT_BATCH_ROLLED_BACK/);
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","DROP TRIGGER local_fail_attempt_commit"]);
  const ambiguousAttempt=await call("/api/publisher/jobs/"+ambiguousJobId+"/reserve-attempt",{expectedHash:ambiguousHash,leaseToken:ambiguousClaim.data.leaseToken});assert.equal(ambiguousAttempt.status,201,JSON.stringify(ambiguousAttempt.data));
  const ambiguousState=await call("/api/publisher/jobs/"+ambiguousJobId,undefined,"GET");
  const ambiguousExpireSql="UPDATE publisher_jobs SET lease_expires_at="+literal(expiredAt)+",transition_seq=transition_seq+1,transition_type="+literal("test.lease.expired")+",transition_actor="+literal(OWNER)+",transition_details_json="+literal("{}")+",updated_at="+literal(expiredAt)+" WHERE id="+literal(ambiguousJobId)+" AND status="+literal("attempt_reserved")+" AND lease_generation="+ambiguousState.data.job.lease_generation+" AND lease_owner="+literal(OWNER);
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command",ambiguousExpireSql]);
  const failOwnerRecoveryWorker="CREATE TRIGGER local_fail_owner_recovery_worker BEFORE UPDATE OF state ON worker_runs WHEN NEW.publisher_job_id="+literal(ambiguousJobId)+" AND NEW.state='abandoned' BEGIN SELECT RAISE(ABORT,'injected local owner-recovery worker-run failure'); END";
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command",failOwnerRecoveryWorker]);
  const failedOwnerRecovery=await call("/api/publisher/jobs/"+ambiguousJobId+"/recover",{expectedHash:ambiguousHash,confirmNoProviderDispatch:true});assert.ok(failedOwnerRecovery.status>=500,JSON.stringify(failedOwnerRecovery.data));
  const ownerRecoveryRollback=runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","SELECT CASE WHEN (SELECT status FROM publisher_jobs WHERE id="+literal(ambiguousJobId)+")='attempt_reserved' AND (SELECT state FROM publication_attempts WHERE publisher_job_id="+literal(ambiguousJobId)+")='reserved' AND EXISTS(SELECT 1 FROM worker_runs WHERE publisher_job_id="+literal(ambiguousJobId)+" AND state='started') THEN 'OWNER_RECOVERY_BATCH_ROLLED_BACK' ELSE 'OWNER_RECOVERY_BATCH_PARTIAL' END AS result"]);
  assert.match(ownerRecoveryRollback,/OWNER_RECOVERY_BATCH_ROLLED_BACK/);
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","DROP TRIGGER local_fail_owner_recovery_worker"]);
  const failAmbiguousReaper="CREATE TRIGGER local_fail_ambiguous_reaper BEFORE UPDATE OF state ON worker_runs WHEN NEW.publisher_job_id="+literal(ambiguousJobId)+" AND NEW.state='abandoned' BEGIN SELECT RAISE(ABORT,'injected local ambiguous-reaper worker-run failure'); END";
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command",failAmbiguousReaper]);
  const failedAmbiguousMaintenance=await call("/api/publisher/maintenance",{});assert.ok(failedAmbiguousMaintenance.status>=500,JSON.stringify(failedAmbiguousMaintenance.data));
  const ambiguousReaperRollback=runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","SELECT CASE WHEN (SELECT status FROM publisher_jobs WHERE id="+literal(ambiguousJobId)+")='attempt_reserved' AND (SELECT state FROM publication_attempts WHERE publisher_job_id="+literal(ambiguousJobId)+")='reserved' AND (SELECT state FROM worker_runs WHERE publisher_job_id="+literal(ambiguousJobId)+")='started' THEN 'AMBIGUOUS_REAPER_BATCH_ROLLED_BACK' ELSE 'AMBIGUOUS_REAPER_BATCH_PARTIAL' END AS result"]);
  assert.match(ambiguousReaperRollback,/AMBIGUOUS_REAPER_BATCH_ROLLED_BACK/);
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","DROP TRIGGER local_fail_ambiguous_reaper"]);
  const ambiguousMaintenance=await call("/api/publisher/maintenance",{});assert.equal(ambiguousMaintenance.status,200,JSON.stringify(ambiguousMaintenance.data));assert.equal(ambiguousMaintenance.data.reconciliationRequired,1);assert.equal(ambiguousMaintenance.data.providerMutation,false);
  const ambiguousAfter=await call("/api/publisher/jobs/"+ambiguousJobId,undefined,"GET");assert.equal(ambiguousAfter.data.job.status,"reconciliation_required");
  assert.ok(ambiguousAfter.data.events.some(x=>x.actor==="system:publisher-lease-reaper"&&x.actor_role==="system"));
  const ownerRecovery=await call("/api/publisher/jobs/"+ambiguousJobId+"/recover",{expectedHash:ambiguousHash,confirmNoProviderDispatch:true});assert.equal(ownerRecovery.status,200,JSON.stringify(ownerRecovery.data));assert.equal(ownerRecovery.data.job.status,"retry_wait");assert.equal(ownerRecovery.data.providerMutation,false);
  assert.equal(ownerRecovery.data.job.status,"retry_wait");
  const retryClaim=await call("/api/publisher/jobs/"+ambiguousJobId+"/claim",{expectedHash:ambiguousHash,workerId:"retry-after-reconciliation"});assert.equal(retryClaim.status,200,JSON.stringify(retryClaim.data));
  const retryRelease=await call("/api/publisher/jobs/"+ambiguousJobId+"/release",{expectedHash:ambiguousHash,leaseToken:retryClaim.data.leaseToken});assert.equal(retryRelease.status,200,JSON.stringify(retryRelease.data));
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","DROP TRIGGER media_rights_evidence_update_guard"]);
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","UPDATE media_rights_evidence SET expires_at='2000-01-01 00:00:00' WHERE id="+literal(rightsId)]);
  const expiredRightsClaim=await call("/api/publisher/jobs/"+ambiguousJobId+"/claim",{expectedHash:ambiguousHash,workerId:"expired-rights-claim"});assert.equal(expiredRightsClaim.status,409,"expired media rights must block a claim");
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","UPDATE media_rights_evidence SET expires_at=strftime('%Y-%m-%d %H:%M:%S','now') WHERE id="+literal(rightsId)]);
  const boundaryRightsClaim=await call("/api/publisher/jobs/"+ambiguousJobId+"/claim",{expectedHash:ambiguousHash,workerId:"boundary-rights-claim"});assert.equal(boundaryRightsClaim.status,409,"rights expiring exactly at CURRENT_TIMESTAMP must be rejected");
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","UPDATE media_rights_evidence SET expires_at='2999-01-01 00:00:00' WHERE id="+literal(rightsId)]);
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command",`CREATE TRIGGER media_rights_evidence_update_guard BEFORE UPDATE ON media_rights_evidence WHEN NEW.id IS NOT OLD.id OR NEW.media_sha256 IS NOT OLD.media_sha256 OR NEW.rights_status IS NOT OLD.rights_status OR NEW.rights_holder IS NOT OLD.rights_holder OR NEW.source_url IS NOT OLD.source_url OR NEW.license_reference IS NOT OLD.license_reference OR NEW.permitted_platforms_json IS NOT OLD.permitted_platforms_json OR NEW.permitted_uses_json IS NOT OLD.permitted_uses_json OR NEW.evidence_uri IS NOT OLD.evidence_uri OR NEW.evidence_sha256 IS NOT OLD.evidence_sha256 OR NEW.verified_by IS NOT OLD.verified_by OR NEW.verified_at IS NOT OLD.verified_at OR NEW.expires_at IS NOT OLD.expires_at OR NEW.created_at IS NOT OLD.created_at OR OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL OR NEW.revoked_at IS OLD.revoked_at BEGIN SELECT RAISE(ABORT,'media rights evidence is immutable; only one-way revocation is allowed'); END`]);
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","DROP TRIGGER approval_receipts_update_guard"]);
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","UPDATE approval_receipts SET expires_at='2000-01-01 00:00:00' WHERE id="+literal(approvalAmbiguous)]);
  const expiredApprovalClaim=await call("/api/publisher/jobs/"+ambiguousJobId+"/claim",{expectedHash:ambiguousHash,workerId:"expired-approval-claim"});assert.equal(expiredApprovalClaim.status,409,"expired approval must block a claim");
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","UPDATE approval_receipts SET expires_at=strftime('%Y-%m-%d %H:%M:%S','now') WHERE id="+literal(approvalAmbiguous)]);
  const boundaryApprovalClaim=await call("/api/publisher/jobs/"+ambiguousJobId+"/claim",{expectedHash:ambiguousHash,workerId:"boundary-approval-claim"});assert.equal(boundaryApprovalClaim.status,409,"approval expiring exactly at CURRENT_TIMESTAMP must be rejected");
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","UPDATE approval_receipts SET expires_at='2999-01-01 00:00:00' WHERE id="+literal(approvalAmbiguous)]);
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command",`CREATE TRIGGER approval_receipts_update_guard BEFORE UPDATE ON approval_receipts WHEN NEW.id IS NOT OLD.id OR NEW.content_id IS NOT OLD.content_id OR NEW.platform IS NOT OLD.platform OR NEW.decision IS NOT OLD.decision OR NEW.reviewer_id IS NOT OLD.reviewer_id OR NEW.payload_sha256 IS NOT OLD.payload_sha256 OR NEW.rights_evidence_sha256 IS NOT OLD.rights_evidence_sha256 OR NEW.policy_version IS NOT OLD.policy_version OR NEW.signed_receipt IS NOT OLD.signed_receipt OR NEW.approved_at IS NOT OLD.approved_at OR NEW.expires_at IS NOT OLD.expires_at OR NEW.created_at IS NOT OLD.created_at OR OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL OR NEW.revoked_at IS OLD.revoked_at BEGIN SELECT RAISE(ABORT,'approval receipt is immutable; only one-way revocation is allowed'); END`]);
  const supersedingHash=hash("superseding content revision "+randomUUID());
  const supersedingSql="INSERT INTO content_revisions(content_id,revision,content_type,caption,media_url,media_sha256,payload_sha256,editor,created_at) VALUES("+[contentSafe,2,"reel","Superseding synthetic content revision","https://media.invalid/rehearsal-v2.mp4",media,supersedingHash,OWNER,new Date().toISOString()].map(literal).join(",")+")";
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command",supersedingSql]);
  const supersededClaim=await call("/api/publisher/jobs/"+safeJobId+"/claim",{expectedHash:safeHash,workerId:"superseded-content-claim"});assert.equal(supersededClaim.status,409,"a newer content revision must invalidate the old job approval");
  const staleReceiptProbe=runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","SELECT CASE WHEN revoked_at IS NOT NULL AND payload_sha256<>"+literal(supersedingHash)+" THEN 'STALE_APPROVAL_REVOKED' ELSE 'STALE_APPROVAL_REMAINS_ACTIVE' END AS result FROM approval_receipts WHERE id="+literal(approvalSafe)]);
  assert.match(staleReceiptProbe,/STALE_APPROVAL_REVOKED/);
const revokedApprovalAt=new Date().toISOString();
 const revokeApprovalSql="UPDATE approval_receipts SET revoked_at="+literal(revokedApprovalAt)+" WHERE id="+literal(approvalAmbiguous);
 runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command",revokeApprovalSql]);
 const revokedPrepare=await call("/api/publisher/jobs/"+ambiguousJobId+"/prepare",{expectedHash:ambiguousHash});assert.equal(revokedPrepare.status,409,JSON.stringify(revokedPrepare.data));
 const revokedClaim=await call("/api/publisher/jobs/"+ambiguousJobId+"/claim",{expectedHash:ambiguousHash,workerId:"revoked-approval-claim"});assert.equal(revokedClaim.status,409,JSON.stringify(revokedClaim.data));
 const revokedCreate=await call("/api/publisher/jobs",{scheduleSlotId:slotAmbiguous});assert.equal(revokedCreate.status,409);
 assert.throws(()=>runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","UPDATE approval_receipts SET revoked_at="+literal(new Date(Date.now()+1000).toISOString())+" WHERE id="+literal(approvalAmbiguous)]),/Wrangler rehearsal command failed/);
 const revokedRightsAt=new Date().toISOString();
 runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","UPDATE media_rights_evidence SET revoked_at="+literal(revokedRightsAt)+" WHERE id="+literal(rightsId)]);
 const revokedRightsCreate=await call("/api/publisher/jobs",{scheduleSlotId:slotSafe});assert.equal(revokedRightsCreate.status,409);
 assert.throws(()=>runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","UPDATE media_rights_evidence SET revoked_at="+literal(new Date(Date.now()+1000).toISOString())+" WHERE id="+literal(rightsId)]),/Wrangler rehearsal command failed/);
 const immutableEvent=history.data.events[0];
 assert.throws(()=>runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","UPDATE publisher_job_events SET details_json='{}' WHERE job_id="+literal(jobId)+" AND sequence_no="+Number(immutableEvent.sequence_no)]),/Wrangler rehearsal command failed/);
 assert.throws(()=>runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","DELETE FROM publisher_job_events WHERE job_id="+literal(jobId)]),/Wrangler rehearsal command failed/);
 assert.throws(()=>runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","DELETE FROM publisher_jobs WHERE id="+literal(jobId)]),/Wrangler rehearsal command failed/);
 assert.throws(()=>runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","UPDATE worker_runs SET worker_id='tampered' WHERE publisher_job_id="+literal(jobId)]),/Wrangler rehearsal command failed/);
 assert.throws(()=>runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","DELETE FROM publication_attempts WHERE publisher_job_id="+literal(jobId)]),/Wrangler rehearsal command failed/);

 const fourFormatResults=[];
 const expectedAdapters={
  "facebook:feed_post":"meta-facebook-page-feed-worker-v1",
  "facebook:reel":"meta-facebook-page-reel-worker-v1",
  "instagram:feed_post":"meta-instagram-feed-image-worker-v1",
  "instagram:reel":"meta-instagram-reel-worker-v1"
 };
 for(const fixture of formatCases){
  const create=await call("/api/publisher/jobs",{scheduleSlotId:fixture.slotId});
  assert.equal(create.status,201,JSON.stringify({fixture:fixture.key,response:create.data}));
  assert.equal(create.data.planOnly,true);assert.equal(create.data.providerMutation,false);
  const approve=await call("/api/publisher/jobs/"+create.data.jobId+"/approve",{expectedHash:create.data.payloadSha256});
  assert.equal(approve.status,200,JSON.stringify({fixture:fixture.key,response:approve.data}));
  const prepare=await call("/api/publisher/jobs/"+create.data.jobId+"/prepare",{expectedHash:create.data.payloadSha256});
  assert.equal(prepare.status,200,JSON.stringify({fixture:fixture.key,response:prepare.data}));
  assert.equal(prepare.data.status,"PREPARED_NOT_DISPATCHED");
  assert.equal(prepare.data.adapterId,expectedAdapters[fixture.platform+":"+fixture.contentType]);
  assert.equal(prepare.data.media.sha256,fixture.mediaSha256);
  assert.equal(prepare.data.media.mimeType,fixture.mimeType);
  assert.equal(prepare.data.media.decode.decoded,true);
  assert.equal(prepare.data.planOnly,true);assert.equal(prepare.data.dispatchEnabled,false);assert.equal(prepare.data.providerMutation,false);
  if(fixture.contentType==="reel"){
   assert.equal(prepare.data.videoMetadataValidation,"FULL_VIDEO_SEGMENT_DECODE");
   assert.equal(prepare.data.media.decode.method,"cloudflare-media-transformations");
  }else{
   assert.ok(["createImageBitmap","worker-image-decoder"].includes(prepare.data.media.decode.method));
  }
  fourFormatResults.push({jobId:create.data.jobId,platform:fixture.platform,contentType:fixture.contentType,adapterId:prepare.data.adapterId,httpStatus:prepare.status,mediaSha256:prepare.data.media.sha256,decodeMethod:prepare.data.media.decode.method,providerMutation:false});
  const wrongHash=await call("/api/publisher/jobs/"+create.data.jobId+"/prepare",{expectedHash:"f".repeat(64)});
  assert.equal(wrongHash.status,409,"wrong expected hash must fail at the HTTP route");
 }

 const fourFormatNegativeResults=[];
 for(const fixture of negativeCases){
  const create=await call("/api/publisher/jobs",{scheduleSlotId:fixture.slotId});
  assert.equal(create.status,201,JSON.stringify({negativeFixture:fixture.key,response:create.data}));
  const approve=await call("/api/publisher/jobs/"+create.data.jobId+"/approve",{expectedHash:create.data.payloadSha256});
  assert.equal(approve.status,200,JSON.stringify(approve.data));
  const prepare=await call("/api/publisher/jobs/"+create.data.jobId+"/prepare",{expectedHash:create.data.payloadSha256});
  if(fixture.key==="missing-private-object")assert.equal(prepare.status,404,JSON.stringify(prepare.data));
  else assert.equal(prepare.status,409,JSON.stringify(prepare.data));
  fourFormatNegativeResults.push({case:fixture.key,httpStatus:prepare.status,expected:fixture.key==="missing-private-object"?404:409,providerMutation:false});
 }

 const fourFormatDispatch=await call("/api/publisher/jobs/"+fourFormatResults[0].jobId+"/dispatch",{expectedHash:"f".repeat(64)});
 assert.equal(fourFormatDispatch.status,404);

 const finalHistory=await call("/api/publisher/jobs/"+jobId+"/history",undefined,"GET");assert.equal(finalHistory.status,200);
 assert.equal(new Set(finalHistory.data.events.map(x=>x.sequence_no)).size,finalHistory.data.events.length);
 assert.deepEqual(finalHistory.data.events.map(x=>x.sequence_no),finalHistory.data.events.map((_,i)=>i+1),"event sequence must be contiguous");
 const isolated=await call("/api/system/status",undefined,"GET");assert.equal(isolated.status,404);
 await stopWorker();
 const restartedHealth=await startWorker();
 assert.equal(restartedHealth.status,"ready");
 const persisted=await call("/api/publisher/jobs/"+jobId+"/history",undefined,"GET");
 assert.equal(persisted.status,200,JSON.stringify(persisted.data));
 assert.ok(persisted.data.events.length>=history.data.events.length,"job/event history must survive Worker restart");
 assert.ok(persisted.data.events.some(x=>x.event_type==="attempt.reserved"));
 console.log(JSON.stringify({status:"PASS",target:DB,execution:"Wrangler local D1 only",migrationCount:19,migrationHashes:"PASS",migrationFailureAtomicity:"PASS",migrationFailureReplay:"PASS",health:"PASS",missingBearer:"401",invalidBearer:"401",foreignOwner:"403",wrongPayloadHash:"409",invalidWorkerId:"400",create:"PASS",scheduledPlanner:"PASS",ownerScopedJobListing:"PASS",persistentIdempotency:"PASS",exactHashApproval:"PASS",concurrentClaim:"PASS (one winner, one conflict)",claimBatchRollback:"PASS",attemptBatchRollback:"PASS",attemptBatchFinalStatementRollback:"PASS",interruptionBatchRollback:"PASS",interruptionBatchFinalStatementRollback:"PASS",ownerRecoveryBatchRollback:"PASS",releaseBatchRollback:"PASS",leaseReaperBatchRollback:"PASS (both recovery paths)",d1BatchRollback:"PASS",workerRunPersistence:"PASS",attemptWorkerRunBinding:"PASS",attemptReservation:"PASS",wrongLeaseToken:"403",releaseReservedAttempt:"409",ownerRelease:"PASS",staleLeaseToken:"403",cancelTerminalProtection:"PASS",maxAttemptsEnforced:"PASS",ownerReconciliation:"PASS",appendOnlyHistory:"PASS",eventSequenceContiguous:"PASS",scheduledLeaseRecovery:"PASS",scheduledAmbiguousReconciliation:"PASS",approvalExpiryBoundary:"PASS (past and exact CURRENT_TIMESTAMP)",rightsExpiryBoundary:"PASS (past and exact CURRENT_TIMESTAMP)",contentRevisionSupersession:"PASS",workerRestartPersistence:"PASS",fourFormatHttpMatrix:fourFormatResults,fourFormatNegativeHttpMatrix:fourFormatNegativeResults,wrongExpectedHash:"409 for all four formats",dispatchRoute:"404",providerMutation:false,jobStatus:recovered.data.job.status,eventCount:finalHistory.data.events.length}));
}catch(error){
 console.error("Local publisher D1 integration failed:",String(error));
 if(stderr)console.error(stderr.slice(-3000));
 process.exitCode=1;
}finally{
 await stopWorker();
 await unlink(new URL("./.dev.vars",import.meta.url)).catch(()=>{});
 await new Promise(resolve=>process.stdout.write("",resolve));
 process.exit(process.exitCode||0);
}
"'"+String(value).replaceAll("'","''")+"'";
function runWrangler(args){
 const result=spawnSync("npx",["--yes","wrangler@4.169.0",...args],{encoding:"utf8",timeout:90000});
 if(result.status!==0)throw new Error("Wrangler rehearsal command failed: "+(result.stderr||result.stdout||"unknown error").slice(-3000));
 return result.stdout;
}
async function wait(ms){return new Promise(resolve=>setTimeout(resolve,ms));}
async function call(path,body,method="POST",bearer=token,principal=null){
 const headers={};if(bearer)headers.Authorization="Bearer "+bearer;if(principal)headers["X-Local-Test-Principal"]=principal;
 if(body!==undefined)headers["Content-Type"]="application/json";
 const response=await fetch(BASE+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});
 let data=null;try{data=await response.json()}catch{}
 return {status:response.status,data};
}
const content=randomUUID(),contentSafe=randomUUID(),contentAmbiguous=randomUUID(),slot=randomUUID(),slotSafe=randomUUID(),slotAmbiguous=randomUUID(),approval=randomUUID(),approvalSafe=randomUUID(),approvalAmbiguous=randomUUID(),rightsId=randomUUID();
const media=hash(randomBytes(32)),rights=hash(randomBytes(32)),source=hash(randomBytes(32)),sourceSafe=hash(randomBytes(32)),sourceAmbiguous=hash(randomBytes(32));
const scheduledAt=new Date(Date.now()+60*60*1000).toISOString(),scheduledAtSafe=new Date(Date.now()+2*60*60*1000).toISOString(),scheduledAtAmbiguous=new Date(Date.now()+3*60*60*1000).toISOString(),now=new Date().toISOString();
const idempotency="nf-publisher-rehearsal:"+randomUUID(),idempotencySafe="nf-publisher-rehearsal:"+randomUUID(),idempotencyAmbiguous="nf-publisher-rehearsal:"+randomUUID();
const sql=[
 `INSERT INTO content_items(id,content_type,caption,media_url,media_sha256,status,created_at,updated_at) VALUES(${literal(content)},'reel','Synthetic isolated publisher lifecycle fixture','https://media.invalid/rehearsal.mp4',${literal(media)},'approved',${literal(now)},${literal(now)})`,
  `INSERT INTO content_items(id,content_type,caption,media_url,media_sha256,status,created_at,updated_at) VALUES(${literal(contentSafe)},'reel','Synthetic safe lease expiry fixture','https://media.invalid/rehearsal.mp4',${literal(media)},'approved',${literal(now)},${literal(now)})`,
  `INSERT INTO content_items(id,content_type,caption,media_url,media_sha256,status,created_at,updated_at) VALUES(${literal(contentAmbiguous)},'reel','Synthetic ambiguous lease expiry fixture','https://media.invalid/rehearsal.mp4',${literal(media)},'approved',${literal(now)},${literal(now)})`,
 `INSERT INTO media_assets(media_sha256,storage_provider,object_key,media_url,mime_type,byte_length,provenance_json,validation_status,created_at) VALUES(${literal(media)},'r2',${literal("phase2-test/"+content+".mp4")},'https://media.invalid/rehearsal.mp4','video/mp4',100,'{}','pending',${literal(now)})`,
 `UPDATE media_assets SET validation_status='passed' WHERE media_sha256=${literal(media)}`,
 `INSERT INTO media_rights_evidence(id,media_sha256,rights_status,rights_holder,source_url,license_reference,permitted_platforms_json,permitted_uses_json,evidence_uri,evidence_sha256,verified_by,verified_at,created_at) VALUES(${literal(rightsId)},${literal(media)},'licensed','Synthetic test owner','https://media.invalid/source','TEST-ONLY','["facebook"]','["social_media"]','test://evidence',${literal(rights)},${literal(OWNER)},${literal(now)},${literal(now)})`,
 `INSERT INTO content_revisions(content_id,revision,content_type,caption,media_url,media_sha256,payload_sha256,editor,created_at) VALUES(${literal(content)},1,'reel','Synthetic isolated publisher lifecycle fixture','https://media.invalid/rehearsal.mp4',${literal(media)},${literal(source)},${literal(OWNER)},${literal(now)})`,
  `INSERT INTO content_revisions(content_id,revision,content_type,caption,media_url,media_sha256,payload_sha256,editor,created_at) VALUES(${literal(contentSafe)},1,'reel','Synthetic safe lease expiry fixture','https://media.invalid/rehearsal.mp4',${literal(media)},${literal(sourceSafe)},${literal(OWNER)},${literal(now)})`,
  `INSERT INTO content_revisions(content_id,revision,content_type,caption,media_url,media_sha256,payload_sha256,editor,created_at) VALUES(${literal(contentAmbiguous)},1,'reel','Synthetic ambiguous lease expiry fixture','https://media.invalid/rehearsal.mp4',${literal(media)},${literal(sourceAmbiguous)},${literal(OWNER)},${literal(now)})`,
 `INSERT INTO content_targets(content_id,platform,account_id,status) VALUES(${literal(content)},'facebook','1431329126735709','approved')`,
  `INSERT INTO content_targets(content_id,platform,account_id,status) VALUES(${literal(contentSafe)},'facebook','1431329126735709','approved')`,
  `INSERT INTO content_targets(content_id,platform,account_id,status) VALUES(${literal(contentAmbiguous)},'facebook','1431329126735709','approved')`,
 `INSERT INTO approval_receipts(id,content_id,platform,decision,reviewer_id,payload_sha256,rights_evidence_sha256,policy_version,signed_receipt,approved_at,created_at) VALUES(${literal(approval)},${literal(content)},'facebook','approved',${literal(OWNER)},${literal(source)},${literal(rights)},'test-only','synthetic-test-receipt',${literal(now)},${literal(now)})`,
  `INSERT INTO approval_receipts(id,content_id,platform,decision,reviewer_id,payload_sha256,rights_evidence_sha256,policy_version,signed_receipt,approved_at,created_at) VALUES(${literal(approvalSafe)},${literal(contentSafe)},'facebook','approved',${literal(OWNER)},${literal(sourceSafe)},${literal(rights)},'test-only','synthetic-safe-receipt',${literal(now)},${literal(now)})`,
  `INSERT INTO approval_receipts(id,content_id,platform,decision,reviewer_id,payload_sha256,rights_evidence_sha256,policy_version,signed_receipt,approved_at,created_at) VALUES(${literal(approvalAmbiguous)},${literal(contentAmbiguous)},'facebook','approved',${literal(OWNER)},${literal(sourceAmbiguous)},${literal(rights)},'test-only','synthetic-ambiguous-receipt',${literal(now)},${literal(now)})`,
 `INSERT INTO schedule_slots(id,content_id,platform,scheduled_at,timezone,state,idempotency_key,attempt_count,max_attempts,created_at,updated_at) VALUES(${literal(slot)},${literal(content)},'facebook',${literal(scheduledAt)},'Africa/Johannesburg','held',${literal(idempotency)},0,3,${literal(now)},${literal(now)})`,
  `INSERT INTO schedule_slots(id,content_id,platform,scheduled_at,timezone,state,idempotency_key,attempt_count,max_attempts,created_at,updated_at) VALUES(${literal(slotSafe)},${literal(contentSafe)},'facebook',${literal(scheduledAtSafe)},'Africa/Johannesburg','held',${literal(idempotencySafe)},0,3,${literal(now)},${literal(now)})`,
  `INSERT INTO schedule_slots(id,content_id,platform,scheduled_at,timezone,state,idempotency_key,attempt_count,max_attempts,created_at,updated_at) VALUES(${literal(slotAmbiguous)},${literal(contentAmbiguous)},'facebook',${literal(scheduledAtAmbiguous)},'Africa/Johannesburg','held',${literal(idempotencyAmbiguous)},0,3,${literal(now)},${literal(now)})`
].join(";\n");
let worker,stdout="",stderr="";
async function stopWorker(){
 if(worker&&worker.exitCode===null){
  try{process.kill(-worker.pid,"SIGTERM")}catch{worker.kill("SIGTERM")}
  await wait(1200);
  if(worker.exitCode===null){try{process.kill(-worker.pid,"SIGKILL")}catch{worker.kill("SIGKILL")}}
 }
}
async function startWorker(){
 worker=spawn("npx",["--yes","wrangler@4.169.0","dev","--local","--config",CONFIG,"--ip","127.0.0.1","--port","8799"],{stdio:["ignore","pipe","pipe"],detached:true});
 worker.stdout.on("data",chunk=>{stdout+=chunk.toString();});
 worker.stderr.on("data",chunk=>{stderr+=chunk.toString();});
 let health,lastHealth=null,lastFetchError=null;
 for(let i=0;i<60;i++){
  if(worker.exitCode!==null)throw new Error("Local D1 Worker exited before ready: "+JSON.stringify({exitCode:worker.exitCode,stderr:stderr.slice(-2000),stdout:stdout.slice(-1000)}));
  try{
   const response=await fetch(BASE+"/health",{signal:AbortSignal.timeout(2000)});
   const body=await response.text();
   lastHealth={status:response.status,body:body.slice(0,1200)};
   if(response.ok){health=JSON.parse(body);break;}
  }catch(error){lastFetchError=String(error);}
  await wait(500);
 }
 assert.ok(health,"Local D1 Worker did not become ready: "+JSON.stringify({lastHealth,lastFetchError,stderr:stderr.slice(-2000),stdout:stdout.slice(-1000)}));
 return health;
}
try{
 const fixtureDir=new URL("./test-fixtures/durable-publisher-migrations/",import.meta.url);
 const manifest=JSON.parse(await readFile(new URL("fixture-manifest.json",fixtureDir),"utf8"));
 assert.equal(manifest.migrations.length,19,"exactly 19 source migrations are required");
 const sqlFiles=(await readdir(fixtureDir)).filter(name=>/^\d{4}_.+\.sql$/.test(name)).sort();
 assert.deepEqual(sqlFiles,manifest.migrations.map(item=>item.file).sort(),"local migration fixture file set differs from the pinned manifest");
 for(const item of manifest.migrations){
  const bytes=await readFile(new URL(item.file,fixtureDir));
  assert.equal(createHash("sha256").update(bytes).digest("hex"),item.sha256,"migration SHA-256 mismatch: "+item.file);
 }
 const migrationScratch=await import("node:fs/promises").then(async fs=>fs.mkdtemp(join(tmpdir(),"nf-publisher-migration-failure-")));
 try{
  const isolatedMigrations=join(migrationScratch,"migrations");
  await mkdir(isolatedMigrations,{recursive:true});
  for(const item of manifest.migrations)await copyFile(new URL(item.file,fixtureDir),join(isolatedMigrations,item.file));
  const migrationConfig=join(migrationScratch,"wrangler.toml");
  const migrationState=join(migrationScratch,"state");
  const migrationDb="nf-migration-failure-"+randomUUID().slice(0,8);
  await writeFile(migrationConfig,[
   'name = "nf-publisher-migration-failure-test"',
   'compatibility_date = "2026-11-29"',
   '',
   '[[d1_databases]]',
   'binding = "DB"',
   'database_name = "'+migrationDb+'"',
   'database_id = "'+randomUUID()+'"',
   'migrations_dir = "migrations"',
   ''
  ].join("\n"));
  const migrationArgs=["--config",migrationConfig,"--persist-to",migrationState];
  const failingMigration="CREATE TABLE migration_failure_atomicity_probe(id INTEGER PRIMARY KEY);\nINSERT INTO migration_failure_atomicity_probe(id) VALUES(1);\nTHIS IS DELIBERATELY INVALID SQL;";
  await writeFile(join(isolatedMigrations,"0020_failure_atomicity_probe.sql"),failingMigration);
  assert.throws(()=>runWrangler(["d1","migrations","apply",migrationDb,"--local",...migrationArgs]),/Wrangler rehearsal command failed/,"deliberately broken migration must fail");
  const rollbackProbe=runWrangler(["d1","execute",migrationDb,"--local",...migrationArgs,"--command","SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='migration_failure_atomicity_probe') AND NOT EXISTS(SELECT 1 FROM d1_migrations WHERE name='0020_failure_atomicity_probe.sql') THEN 'MIGRATION_FAILURE_ROLLED_BACK' ELSE 'MIGRATION_FAILURE_LEFT_PARTIAL_STATE' END AS result"]);
  assert.match(rollbackProbe,/MIGRATION_FAILURE_ROLLED_BACK/,"failed migration must leave neither partial DDL nor a ledger row");
  await writeFile(join(isolatedMigrations,"0020_failure_atomicity_probe.sql"),"CREATE TABLE migration_failure_atomicity_probe(id INTEGER PRIMARY KEY);\nINSERT INTO migration_failure_atomicity_probe(id) VALUES(1);");
  runWrangler(["d1","migrations","apply",migrationDb,"--local",...migrationArgs]);
  const replayProbe=runWrangler(["d1","execute",migrationDb,"--local",...migrationArgs,"--command","SELECT CASE WHEN (SELECT COUNT(*) FROM migration_failure_atomicity_probe)=1 AND (SELECT COUNT(*) FROM d1_migrations WHERE name='0020_failure_atomicity_probe.sql')=1 THEN 'MIGRATION_REPLAY_OK' ELSE 'MIGRATION_REPLAY_BAD' END AS result"]);
  assert.match(replayProbe,/MIGRATION_REPLAY_OK/,"corrected migration must replay once and persist its ledger row");
 }finally{await rm(migrationScratch,{recursive:true,force:true});}
 const localConfig=await readFile(new URL("./wrangler.local-d1.toml",import.meta.url),"utf8");
 assert.match(localConfig,/database_id = "00000000-0000-0000-0000-000000000001"/);
 assert.doesNotMatch(localConfig,/account_id|r2_buckets|\[triggers\]/i,"local config must have no account, R2 or cron binding");
 assert.match(localConfig,/migrations_dir = "test-fixtures\/durable-publisher-migrations"/);
 runWrangler(["d1","migrations","apply",DB,"--local","--config",CONFIG]);
 runWrangler(["d1","migrations","apply",DB,"--local","--config",CONFIG]);
 runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command",sql]);
 await writeFile(new URL("./.dev.vars",import.meta.url),[
  "NF_PUBLISHER_REHEARSAL_OWNER_TOKEN="+token,
  ""
 ].join("\n"),{mode:0o600});
 const health=await startWorker();
 assert.equal(health.status,"ready");assert.equal(health.database,"connected");
 assert.equal(health.migrations,19);
 assert.equal(health.planOnly,true);assert.equal(health.providerMutation,false);assert.equal(health.dispatchEnabled,false);
 const missing=await call("/api/publisher/jobs",{}, "POST",null);assert.equal(missing.status,401);
 const invalid=await call("/api/publisher/jobs",{}, "POST","deliberately-invalid-token");assert.equal(invalid.status,401);
 const created=await call("/api/publisher/jobs",{scheduleSlotId:slot});assert.equal(created.status,201,JSON.stringify(created.data));
 const jobId=created.data.jobId,payloadSha256=created.data.payloadSha256;
 assert.equal(created.data.planOnly,true);assert.equal(created.data.providerMutation,false);
 const foreignRead=await call("/api/publisher/jobs/"+jobId,undefined,"GET",token,"unauthorized-local-owner");assert.equal(foreignRead.status,403);
 const foreignCreate=await call("/api/publisher/jobs",{scheduleSlotId:slot},"POST",token,"unauthorized-local-owner");assert.equal(foreignCreate.status,403);
 const badHash=await call("/api/publisher/jobs/"+jobId+"/approve",{expectedHash:"f".repeat(64)});assert.equal(badHash.status,409);
 const rollback=await call("/__local_test/d1-batch-rollback",{jobId,payloadSha256});
 assert.equal(rollback.status,200,JSON.stringify(rollback.data));
 assert.equal(rollback.data.batchRejected,true,JSON.stringify(rollback.data));
 assert.equal(rollback.data.rolledBack,true,JSON.stringify(rollback.data));
 assert.equal(rollback.data.probeRows,0);
 const listed=await call("/api/publisher/jobs",undefined,"GET");
 assert.equal(listed.status,200);assert.ok(listed.data.jobs.some(x=>x.id===jobId));
 const listedJob=listed.data.jobs.find(x=>x.id===jobId);
 assert.equal(listedJob.adapter.adapterId,"meta-facebook-page-reel-worker-v1");
 assert.equal(listedJob.adapter.status,"WORKER_NATIVE_PREPARE_ONLY");
 assert.equal(listedJob.adapter.runtimeCompatible,true);
 assert.equal(listedJob.adapter.dispatchEnabled,false);
 assert.equal(listedJob.adapter.dispatchExport,"dispatchWorkerPublisherAdapter");
 assert.equal(listedJob.adapter.providerMutation,false);
 assert.equal(JSON.stringify(listed.data).includes("lease_token_sha256"),false);
 const duplicate=await call("/api/publisher/jobs",{scheduleSlotId:slot});
 assert.equal(duplicate.status,200);assert.equal(duplicate.data.jobId,jobId);assert.equal(duplicate.data.idempotent,true);
 const approved=await call("/api/publisher/jobs/"+jobId+"/approve",{expectedHash:payloadSha256});assert.equal(approved.status,200,JSON.stringify(approved.data));
 const currentApprovalMediaJoin=runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command",
  "SELECT CASE WHEN COUNT(*)=1 THEN 'CURRENT_APPROVAL_MEDIA_JOIN_OK' ELSE 'CURRENT_APPROVAL_MEDIA_JOIN_BAD' END AS result FROM publisher_jobs j JOIN approval_receipts ar ON ar.id=j.approval_receipt_id AND ar.content_id=j.content_id AND ar.platform=j.platform AND ar.decision='approved' AND ar.payload_sha256=j.source_payload_sha256 AND ar.rights_evidence_sha256=j.rights_evidence_sha256 AND ar.revoked_at IS NULL AND (ar.expires_at IS NULL OR ar.expires_at>CURRENT_TIMESTAMP) JOIN content_items ci ON ci.id=j.content_id JOIN media_assets ma ON ma.media_sha256=ci.media_sha256 JOIN media_rights_evidence mre ON mre.media_sha256=ma.media_sha256 AND mre.evidence_sha256=j.rights_evidence_sha256 WHERE j.id="+literal(jobId)]);
 assert.match(currentApprovalMediaJoin,/CURRENT_APPROVAL_MEDIA_JOIN_OK/,"temporary media delivery's exact current-approval and rights join must execute against real local SQLite/D1");
 const prepareWithoutR2=await call("/api/publisher/jobs/"+jobId+"/prepare",{expectedHash:payloadSha256});assert.equal(prepareWithoutR2.status,503,JSON.stringify(prepareWithoutR2.data));
 const dispatchRoute=await call("/api/publisher/jobs/"+jobId+"/dispatch",{expectedHash:payloadSha256});assert.equal(dispatchRoute.status,404);
 const invalidWorker=await call("/api/publisher/jobs/"+jobId+"/claim",{expectedHash:payloadSha256,workerId:"x"});assert.equal(invalidWorker.status,400);
 const claimed=await call("/api/publisher/jobs/"+jobId+"/claim",{expectedHash:payloadSha256,workerId:"cloudflare-build-rehearsal",leaseSeconds:120});assert.equal(claimed.status,200,JSON.stringify(claimed.data));
 const leaseToken=claimed.data.leaseToken,workerRunId=claimed.data.workerRunId;
 assert.ok(workerRunId);
 const wrongLease=await call("/api/publisher/jobs/"+jobId+"/reserve-attempt",{expectedHash:payloadSha256,leaseToken:"wrong-lease-token"});assert.equal(wrongLease.status,403);
 const reserved=await call("/api/publisher/jobs/"+jobId+"/reserve-attempt",{expectedHash:payloadSha256,leaseToken});assert.equal(reserved.status,201,JSON.stringify(reserved.data));
 assert.equal(reserved.data.workerRunId,workerRunId);
 const releaseReserved=await call("/api/publisher/jobs/"+jobId+"/release",{expectedHash:payloadSha256,leaseToken});assert.equal(releaseReserved.status,409);
 const failInterrupt="CREATE TRIGGER local_fail_interrupt BEFORE UPDATE OF status ON publisher_jobs WHEN NEW.id="+literal(jobId)+" AND NEW.status='reconciliation_required' BEGIN SELECT RAISE(ABORT,'injected local interruption failure'); END";
 runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command",failInterrupt]);
 const interruptedFailure=await call("/api/publisher/jobs/"+jobId+"/interrupt",{expectedHash:payloadSha256,leaseToken});assert.ok(interruptedFailure.status>=500,JSON.stringify(interruptedFailure.data));
 const unchangedAfterInterruptFailure=await call("/api/publisher/jobs/"+jobId,undefined,"GET");assert.equal(unchangedAfterInterruptFailure.data.job.status,"attempt_reserved");
 runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","DROP TRIGGER local_fail_interrupt"]);
  const failInterruptWorker="CREATE TRIGGER local_fail_interrupt_worker BEFORE UPDATE OF state ON worker_runs WHEN NEW.publisher_job_id="+literal(jobId)+" AND NEW.state='abandoned' BEGIN SELECT RAISE(ABORT,'injected local worker-run interruption failure'); END";
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command",failInterruptWorker]);
  const interruptedWorkerFailure=await call("/api/publisher/jobs/"+jobId+"/interrupt",{expectedHash:payloadSha256,leaseToken});assert.ok(interruptedWorkerFailure.status>=500,JSON.stringify(interruptedWorkerFailure.data));
  const interruptionRollbackProbe=runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","SELECT CASE WHEN (SELECT status FROM publisher_jobs WHERE id="+literal(jobId)+")='attempt_reserved' AND (SELECT state FROM publication_attempts WHERE publisher_job_id="+literal(jobId)+")='reserved' AND (SELECT state FROM worker_runs WHERE publisher_job_id="+literal(jobId)+")='started' THEN 'INTERRUPTION_BATCH_ROLLED_BACK' ELSE 'INTERRUPTION_BATCH_PARTIAL' END AS result"]);
  assert.match(interruptionRollbackProbe,/INTERRUPTION_BATCH_ROLLED_BACK/);
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","DROP TRIGGER local_fail_interrupt_worker"]);
  const interrupted=await call("/api/publisher/jobs/"+jobId+"/interrupt",{expectedHash:payloadSha256,leaseToken});assert.equal(interrupted.status,200,JSON.stringify(interrupted.data));
 const deniedRecovery=await call("/api/publisher/jobs/"+jobId+"/recover",{expectedHash:payloadSha256});assert.equal(deniedRecovery.status,409);
 const recovered=await call("/api/publisher/jobs/"+jobId+"/recover",{expectedHash:payloadSha256,confirmNoProviderDispatch:true});assert.equal(recovered.status,200,JSON.stringify(recovered.data));
 assert.equal(recovered.data.job.status,"retry_wait");assert.equal(recovered.data.providerMutation,false);
 const history=await call("/api/publisher/jobs/"+jobId+"/history",undefined,"GET");assert.equal(history.status,200);
 assert.ok(history.data.events.length>=8);
 assert.equal(new Set(history.data.events.map(x=>x.sequence_no)).size,history.data.events.length);
 assert.ok(history.data.events.some(x=>x.event_type==="attempt.reserved"));
 assert.ok(history.data.events.some(x=>x.event_type==="attempt.reconciled.not_dispatched"));
 
   const planner=await call("/api/publisher/planner",{});assert.equal(planner.status,200,JSON.stringify(planner.data));assert.ok(planner.data.created>=2);assert.equal(planner.data.providerMutation,false);
   const plannedJobs=await call("/api/publisher/jobs",undefined,"GET");
   const safeJob=plannedJobs.data.jobs.find(x=>x.schedule_slot_id===slotSafe),ambiguousJob=plannedJobs.data.jobs.find(x=>x.schedule_slot_id===slotAmbiguous);
   assert.ok(safeJob);assert.ok(ambiguousJob);
   const safeJobId=safeJob.id,safeHash=safeJob.payload_sha256,ambiguousJobId=ambiguousJob.id,ambiguousHash=ambiguousJob.payload_sha256;
   const safePlanned=await call("/api/publisher/jobs/"+safeJobId,undefined,"GET");assert.ok(safePlanned.data.events.some(x=>x.actor==="system:publisher-planner"&&x.actor_role==="system"));
  await call("/api/publisher/jobs/"+safeJobId+"/approve",{expectedHash:safeHash});
  const failClaim="CREATE TRIGGER local_fail_worker_run BEFORE INSERT ON worker_runs WHEN NEW.publisher_job_id="+literal(safeJobId)+" BEGIN SELECT RAISE(ABORT,'injected local worker-run insert failure'); END";
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command",failClaim]);
  const failedClaim=await call("/api/publisher/jobs/"+safeJobId+"/claim",{expectedHash:safeHash,workerId:"forced-worker-run-failure"});assert.ok(failedClaim.status>=500,JSON.stringify(failedClaim.data));
  const claimRolledBack=await call("/api/publisher/jobs/"+safeJobId,undefined,"GET");assert.equal(claimRolledBack.data.job.status,"approved");assert.equal(claimRolledBack.data.job.lease_owner,null);
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","DROP TRIGGER local_fail_worker_run"]);
  const competingClaims=await Promise.all([
   call("/api/publisher/jobs/"+safeJobId+"/claim",{expectedHash:safeHash,workerId:"lease-reaper-safe-a"}),
   call("/api/publisher/jobs/"+safeJobId+"/claim",{expectedHash:safeHash,workerId:"lease-reaper-safe-b"})
  ]);
  assert.deepEqual(competingClaims.map(x=>x.status).sort(),[200,409]);
  const safeClaim=competingClaims.find(x=>x.status===200);
  const safeState=await call("/api/publisher/jobs/"+safeJobId,undefined,"GET");
  const expiredAt="2020-01-01T00:00:00.000Z";
  const safeExpireSql="UPDATE publisher_jobs SET lease_expires_at="+literal(expiredAt)+",transition_seq=transition_seq+1,transition_type="+literal("test.lease.expired")+",transition_actor="+literal(OWNER)+",transition_details_json="+literal("{}")+",updated_at="+literal(expiredAt)+" WHERE id="+literal(safeJobId)+" AND status="+literal("leased")+" AND lease_generation="+safeState.data.job.lease_generation+" AND lease_owner="+literal(OWNER);
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command",safeExpireSql]);
  const failSafeReaper="CREATE TRIGGER local_fail_safe_reaper BEFORE UPDATE OF state ON worker_runs WHEN NEW.publisher_job_id="+literal(safeJobId)+" AND NEW.state='abandoned' BEGIN SELECT RAISE(ABORT,'injected local safe-reaper worker-run failure'); END";
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command",failSafeReaper]);
  const failedSafeMaintenance=await call("/api/publisher/maintenance",{});assert.ok(failedSafeMaintenance.status>=500,JSON.stringify(failedSafeMaintenance.data));
  const safeReaperRollback=runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","SELECT CASE WHEN (SELECT status FROM publisher_jobs WHERE id="+literal(safeJobId)+")='leased' AND (SELECT state FROM worker_runs WHERE publisher_job_id="+literal(safeJobId)+")='started' THEN 'SAFE_REAPER_BATCH_ROLLED_BACK' ELSE 'SAFE_REAPER_BATCH_PARTIAL' END AS result"]);
  assert.match(safeReaperRollback,/SAFE_REAPER_BATCH_ROLLED_BACK/);
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","DROP TRIGGER local_fail_safe_reaper"]);
  const safeMaintenance=await call("/api/publisher/maintenance",{});assert.equal(safeMaintenance.status,200,JSON.stringify(safeMaintenance.data));assert.equal(safeMaintenance.data.recovered,1);assert.equal(safeMaintenance.data.providerMutation,false);
  const safeAfter=await call("/api/publisher/jobs/"+safeJobId,undefined,"GET");assert.equal(safeAfter.data.job.status,"approved");assert.equal(safeAfter.data.job.lease_owner,null);
  assert.ok(safeAfter.data.events.some(x=>x.actor==="system:publisher-lease-reaper"&&x.actor_role==="system"));
  const maxAttemptsSql="UPDATE publisher_jobs SET attempt_count=max_attempts,transition_seq=transition_seq+1,transition_type='test.attempt_limit',transition_actor="+literal(OWNER)+",transition_actor_role='owner',transition_details_json='{}',updated_at="+literal(new Date().toISOString())+" WHERE id="+literal(safeJobId)+" AND status='approved'";
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command",maxAttemptsSql]);
  const releaseClaim=await call("/api/publisher/jobs/"+safeJobId+"/claim",{expectedHash:safeHash,workerId:"release-lease-worker"});assert.equal(releaseClaim.status,200);
  const maxAttemptRejected=await call("/api/publisher/jobs/"+safeJobId+"/reserve-attempt",{expectedHash:safeHash,leaseToken:releaseClaim.data.leaseToken});assert.equal(maxAttemptRejected.status,409);
  const failReleaseWorker="CREATE TRIGGER local_fail_release_worker BEFORE UPDATE OF state ON worker_runs WHEN NEW.publisher_job_id="+literal(safeJobId)+" AND NEW.state='abandoned' BEGIN SELECT RAISE(ABORT,'injected local lease-release worker-run failure'); END";
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command",failReleaseWorker]);
  const failedRelease=await call("/api/publisher/jobs/"+safeJobId+"/release",{expectedHash:safeHash,leaseToken:releaseClaim.data.leaseToken});assert.ok(failedRelease.status>=500,JSON.stringify(failedRelease.data));
  const releaseRollbackProbe=runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","SELECT CASE WHEN (SELECT status FROM publisher_jobs WHERE id="+literal(safeJobId)+")='leased' AND EXISTS(SELECT 1 FROM worker_runs WHERE publisher_job_id="+literal(safeJobId)+" AND state='started') THEN 'RELEASE_BATCH_ROLLED_BACK' ELSE 'RELEASE_BATCH_PARTIAL' END AS result"]);
  assert.match(releaseRollbackProbe,/RELEASE_BATCH_ROLLED_BACK/);
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","DROP TRIGGER local_fail_release_worker"]);
  const releaseResult=await call("/api/publisher/jobs/"+safeJobId+"/release",{expectedHash:safeHash,leaseToken:releaseClaim.data.leaseToken});assert.equal(releaseResult.status,200,JSON.stringify(releaseResult.data));
  assert.equal(releaseResult.data.job.status,"approved");assert.equal(releaseResult.data.job.lease_owner,null);
  const staleRelease=await call("/api/publisher/jobs/"+safeJobId+"/release",{expectedHash:safeHash,leaseToken:releaseClaim.data.leaseToken});assert.equal(staleRelease.status,403);
  const cancelled=await call("/api/publisher/jobs/"+safeJobId+"/cancel",{expectedHash:safeHash});assert.equal(cancelled.status,200,JSON.stringify(cancelled.data));assert.equal(cancelled.data.job.status,"cancelled");
  const approveCancelled=await call("/api/publisher/jobs/"+safeJobId+"/approve",{expectedHash:safeHash});assert.equal(approveCancelled.status,409);
  await call("/api/publisher/jobs/"+ambiguousJobId+"/approve",{expectedHash:ambiguousHash});
  const ambiguousClaim=await call("/api/publisher/jobs/"+ambiguousJobId+"/claim",{expectedHash:ambiguousHash,workerId:"lease-reaper-ambiguous"});assert.equal(ambiguousClaim.status,200,JSON.stringify(ambiguousClaim.data));
  const failAttempt="CREATE TRIGGER local_fail_attempt BEFORE INSERT ON publication_attempts WHEN NEW.publisher_job_id="+literal(ambiguousJobId)+" BEGIN SELECT RAISE(ABORT,'injected local attempt insert failure'); END";
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command",failAttempt]);
  const failedAttempt=await call("/api/publisher/jobs/"+ambiguousJobId+"/reserve-attempt",{expectedHash:ambiguousHash,leaseToken:ambiguousClaim.data.leaseToken});assert.ok(failedAttempt.status>=500,JSON.stringify(failedAttempt.data));
  const attemptRolledBack=await call("/api/publisher/jobs/"+ambiguousJobId,undefined,"GET");assert.equal(attemptRolledBack.data.job.status,"leased");assert.equal(attemptRolledBack.data.job.active_attempt_id,null);assert.equal(attemptRolledBack.data.job.attempt_count,0);
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","DROP TRIGGER local_fail_attempt"]);
  const failAttemptCommit="CREATE TRIGGER local_fail_attempt_commit BEFORE UPDATE OF status ON publisher_jobs WHEN NEW.id="+literal(ambiguousJobId)+" AND NEW.status='attempt_reserved' BEGIN SELECT RAISE(ABORT,'injected local attempt commit failure'); END";
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command",failAttemptCommit]);
  const failedAttemptCommit=await call("/api/publisher/jobs/"+ambiguousJobId+"/reserve-attempt",{expectedHash:ambiguousHash,leaseToken:ambiguousClaim.data.leaseToken});assert.ok(failedAttemptCommit.status>=500,JSON.stringify(failedAttemptCommit.data));
  const attemptCommitRolledBack=await call("/api/publisher/jobs/"+ambiguousJobId,undefined,"GET");assert.equal(attemptCommitRolledBack.data.job.status,"leased");assert.equal(attemptCommitRolledBack.data.job.active_attempt_id,null);assert.equal(attemptCommitRolledBack.data.job.attempt_count,0);
  const attemptCountProbe=runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","SELECT CASE WHEN COUNT(*)=0 THEN 'ATTEMPT_BATCH_ROLLED_BACK' ELSE 'ATTEMPT_BATCH_PARTIAL' END AS result FROM publication_attempts WHERE publisher_job_id="+literal(ambiguousJobId)]);
  assert.match(attemptCountProbe,/ATTEMPT_BATCH_ROLLED_BACK/);
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","DROP TRIGGER local_fail_attempt_commit"]);
  const ambiguousAttempt=await call("/api/publisher/jobs/"+ambiguousJobId+"/reserve-attempt",{expectedHash:ambiguousHash,leaseToken:ambiguousClaim.data.leaseToken});assert.equal(ambiguousAttempt.status,201,JSON.stringify(ambiguousAttempt.data));
  const ambiguousState=await call("/api/publisher/jobs/"+ambiguousJobId,undefined,"GET");
  const ambiguousExpireSql="UPDATE publisher_jobs SET lease_expires_at="+literal(expiredAt)+",transition_seq=transition_seq+1,transition_type="+literal("test.lease.expired")+",transition_actor="+literal(OWNER)+",transition_details_json="+literal("{}")+",updated_at="+literal(expiredAt)+" WHERE id="+literal(ambiguousJobId)+" AND status="+literal("attempt_reserved")+" AND lease_generation="+ambiguousState.data.job.lease_generation+" AND lease_owner="+literal(OWNER);
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command",ambiguousExpireSql]);
  const failOwnerRecoveryWorker="CREATE TRIGGER local_fail_owner_recovery_worker BEFORE UPDATE OF state ON worker_runs WHEN NEW.publisher_job_id="+literal(ambiguousJobId)+" AND NEW.state='abandoned' BEGIN SELECT RAISE(ABORT,'injected local owner-recovery worker-run failure'); END";
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command",failOwnerRecoveryWorker]);
  const failedOwnerRecovery=await call("/api/publisher/jobs/"+ambiguousJobId+"/recover",{expectedHash:ambiguousHash,confirmNoProviderDispatch:true});assert.ok(failedOwnerRecovery.status>=500,JSON.stringify(failedOwnerRecovery.data));
  const ownerRecoveryRollback=runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","SELECT CASE WHEN (SELECT status FROM publisher_jobs WHERE id="+literal(ambiguousJobId)+")='attempt_reserved' AND (SELECT state FROM publication_attempts WHERE publisher_job_id="+literal(ambiguousJobId)+")='reserved' AND EXISTS(SELECT 1 FROM worker_runs WHERE publisher_job_id="+literal(ambiguousJobId)+" AND state='started') THEN 'OWNER_RECOVERY_BATCH_ROLLED_BACK' ELSE 'OWNER_RECOVERY_BATCH_PARTIAL' END AS result"]);
  assert.match(ownerRecoveryRollback,/OWNER_RECOVERY_BATCH_ROLLED_BACK/);
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","DROP TRIGGER local_fail_owner_recovery_worker"]);
  const failAmbiguousReaper="CREATE TRIGGER local_fail_ambiguous_reaper BEFORE UPDATE OF state ON worker_runs WHEN NEW.publisher_job_id="+literal(ambiguousJobId)+" AND NEW.state='abandoned' BEGIN SELECT RAISE(ABORT,'injected local ambiguous-reaper worker-run failure'); END";
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command",failAmbiguousReaper]);
  const failedAmbiguousMaintenance=await call("/api/publisher/maintenance",{});assert.ok(failedAmbiguousMaintenance.status>=500,JSON.stringify(failedAmbiguousMaintenance.data));
  const ambiguousReaperRollback=runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","SELECT CASE WHEN (SELECT status FROM publisher_jobs WHERE id="+literal(ambiguousJobId)+")='attempt_reserved' AND (SELECT state FROM publication_attempts WHERE publisher_job_id="+literal(ambiguousJobId)+")='reserved' AND (SELECT state FROM worker_runs WHERE publisher_job_id="+literal(ambiguousJobId)+")='started' THEN 'AMBIGUOUS_REAPER_BATCH_ROLLED_BACK' ELSE 'AMBIGUOUS_REAPER_BATCH_PARTIAL' END AS result"]);
  assert.match(ambiguousReaperRollback,/AMBIGUOUS_REAPER_BATCH_ROLLED_BACK/);
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","DROP TRIGGER local_fail_ambiguous_reaper"]);
  const ambiguousMaintenance=await call("/api/publisher/maintenance",{});assert.equal(ambiguousMaintenance.status,200,JSON.stringify(ambiguousMaintenance.data));assert.equal(ambiguousMaintenance.data.reconciliationRequired,1);assert.equal(ambiguousMaintenance.data.providerMutation,false);
  const ambiguousAfter=await call("/api/publisher/jobs/"+ambiguousJobId,undefined,"GET");assert.equal(ambiguousAfter.data.job.status,"reconciliation_required");
  assert.ok(ambiguousAfter.data.events.some(x=>x.actor==="system:publisher-lease-reaper"&&x.actor_role==="system"));
  const ownerRecovery=await call("/api/publisher/jobs/"+ambiguousJobId+"/recover",{expectedHash:ambiguousHash,confirmNoProviderDispatch:true});assert.equal(ownerRecovery.status,200,JSON.stringify(ownerRecovery.data));assert.equal(ownerRecovery.data.job.status,"retry_wait");assert.equal(ownerRecovery.data.providerMutation,false);
  assert.equal(ownerRecovery.data.job.status,"retry_wait");
  const retryClaim=await call("/api/publisher/jobs/"+ambiguousJobId+"/claim",{expectedHash:ambiguousHash,workerId:"retry-after-reconciliation"});assert.equal(retryClaim.status,200,JSON.stringify(retryClaim.data));
  const retryRelease=await call("/api/publisher/jobs/"+ambiguousJobId+"/release",{expectedHash:ambiguousHash,leaseToken:retryClaim.data.leaseToken});assert.equal(retryRelease.status,200,JSON.stringify(retryRelease.data));
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","DROP TRIGGER media_rights_evidence_update_guard"]);
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","UPDATE media_rights_evidence SET expires_at='2000-01-01 00:00:00' WHERE id="+literal(rightsId)]);
  const expiredRightsClaim=await call("/api/publisher/jobs/"+ambiguousJobId+"/claim",{expectedHash:ambiguousHash,workerId:"expired-rights-claim"});assert.equal(expiredRightsClaim.status,409,"expired media rights must block a claim");
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","UPDATE media_rights_evidence SET expires_at=strftime('%Y-%m-%d %H:%M:%S','now') WHERE id="+literal(rightsId)]);
  const boundaryRightsClaim=await call("/api/publisher/jobs/"+ambiguousJobId+"/claim",{expectedHash:ambiguousHash,workerId:"boundary-rights-claim"});assert.equal(boundaryRightsClaim.status,409,"rights expiring exactly at CURRENT_TIMESTAMP must be rejected");
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","UPDATE media_rights_evidence SET expires_at='2999-01-01 00:00:00' WHERE id="+literal(rightsId)]);
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command",`CREATE TRIGGER media_rights_evidence_update_guard BEFORE UPDATE ON media_rights_evidence WHEN NEW.id IS NOT OLD.id OR NEW.media_sha256 IS NOT OLD.media_sha256 OR NEW.rights_status IS NOT OLD.rights_status OR NEW.rights_holder IS NOT OLD.rights_holder OR NEW.source_url IS NOT OLD.source_url OR NEW.license_reference IS NOT OLD.license_reference OR NEW.permitted_platforms_json IS NOT OLD.permitted_platforms_json OR NEW.permitted_uses_json IS NOT OLD.permitted_uses_json OR NEW.evidence_uri IS NOT OLD.evidence_uri OR NEW.evidence_sha256 IS NOT OLD.evidence_sha256 OR NEW.verified_by IS NOT OLD.verified_by OR NEW.verified_at IS NOT OLD.verified_at OR NEW.expires_at IS NOT OLD.expires_at OR NEW.created_at IS NOT OLD.created_at OR OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL OR NEW.revoked_at IS OLD.revoked_at BEGIN SELECT RAISE(ABORT,'media rights evidence is immutable; only one-way revocation is allowed'); END`]);
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","DROP TRIGGER approval_receipts_update_guard"]);
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","UPDATE approval_receipts SET expires_at='2000-01-01 00:00:00' WHERE id="+literal(approvalAmbiguous)]);
  const expiredApprovalClaim=await call("/api/publisher/jobs/"+ambiguousJobId+"/claim",{expectedHash:ambiguousHash,workerId:"expired-approval-claim"});assert.equal(expiredApprovalClaim.status,409,"expired approval must block a claim");
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","UPDATE approval_receipts SET expires_at=strftime('%Y-%m-%d %H:%M:%S','now') WHERE id="+literal(approvalAmbiguous)]);
  const boundaryApprovalClaim=await call("/api/publisher/jobs/"+ambiguousJobId+"/claim",{expectedHash:ambiguousHash,workerId:"boundary-approval-claim"});assert.equal(boundaryApprovalClaim.status,409,"approval expiring exactly at CURRENT_TIMESTAMP must be rejected");
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","UPDATE approval_receipts SET expires_at='2999-01-01 00:00:00' WHERE id="+literal(approvalAmbiguous)]);
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command",`CREATE TRIGGER approval_receipts_update_guard BEFORE UPDATE ON approval_receipts WHEN NEW.id IS NOT OLD.id OR NEW.content_id IS NOT OLD.content_id OR NEW.platform IS NOT OLD.platform OR NEW.decision IS NOT OLD.decision OR NEW.reviewer_id IS NOT OLD.reviewer_id OR NEW.payload_sha256 IS NOT OLD.payload_sha256 OR NEW.rights_evidence_sha256 IS NOT OLD.rights_evidence_sha256 OR NEW.policy_version IS NOT OLD.policy_version OR NEW.signed_receipt IS NOT OLD.signed_receipt OR NEW.approved_at IS NOT OLD.approved_at OR NEW.expires_at IS NOT OLD.expires_at OR NEW.created_at IS NOT OLD.created_at OR OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL OR NEW.revoked_at IS OLD.revoked_at BEGIN SELECT RAISE(ABORT,'approval receipt is immutable; only one-way revocation is allowed'); END`]);
  const supersedingHash=hash("superseding content revision "+randomUUID());
  const supersedingSql="INSERT INTO content_revisions(content_id,revision,content_type,caption,media_url,media_sha256,payload_sha256,editor,created_at) VALUES("+[contentSafe,2,"reel","Superseding synthetic content revision","https://media.invalid/rehearsal-v2.mp4",media,supersedingHash,OWNER,new Date().toISOString()].map(literal).join(",")+")";
  runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command",supersedingSql]);
  const supersededClaim=await call("/api/publisher/jobs/"+safeJobId+"/claim",{expectedHash:safeHash,workerId:"superseded-content-claim"});assert.equal(supersededClaim.status,409,"a newer content revision must invalidate the old job approval");
  const staleReceiptProbe=runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","SELECT CASE WHEN revoked_at IS NOT NULL AND payload_sha256<>"+literal(supersedingHash)+" THEN 'STALE_APPROVAL_REVOKED' ELSE 'STALE_APPROVAL_REMAINS_ACTIVE' END AS result FROM approval_receipts WHERE id="+literal(approvalSafe)]);
  assert.match(staleReceiptProbe,/STALE_APPROVAL_REVOKED/);
const revokedApprovalAt=new Date().toISOString();
 const revokeApprovalSql="UPDATE approval_receipts SET revoked_at="+literal(revokedApprovalAt)+" WHERE id="+literal(approvalAmbiguous);
 runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command",revokeApprovalSql]);
 const revokedPrepare=await call("/api/publisher/jobs/"+ambiguousJobId+"/prepare",{expectedHash:ambiguousHash});assert.equal(revokedPrepare.status,409,JSON.stringify(revokedPrepare.data));
 const revokedClaim=await call("/api/publisher/jobs/"+ambiguousJobId+"/claim",{expectedHash:ambiguousHash,workerId:"revoked-approval-claim"});assert.equal(revokedClaim.status,409,JSON.stringify(revokedClaim.data));
 const revokedCreate=await call("/api/publisher/jobs",{scheduleSlotId:slotAmbiguous});assert.equal(revokedCreate.status,409);
 assert.throws(()=>runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","UPDATE approval_receipts SET revoked_at="+literal(new Date(Date.now()+1000).toISOString())+" WHERE id="+literal(approvalAmbiguous)]),/Wrangler rehearsal command failed/);
 const revokedRightsAt=new Date().toISOString();
 runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","UPDATE media_rights_evidence SET revoked_at="+literal(revokedRightsAt)+" WHERE id="+literal(rightsId)]);
 const revokedRightsCreate=await call("/api/publisher/jobs",{scheduleSlotId:slotSafe});assert.equal(revokedRightsCreate.status,409);
 assert.throws(()=>runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","UPDATE media_rights_evidence SET revoked_at="+literal(new Date(Date.now()+1000).toISOString())+" WHERE id="+literal(rightsId)]),/Wrangler rehearsal command failed/);
 const immutableEvent=history.data.events[0];
 assert.throws(()=>runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","UPDATE publisher_job_events SET details_json='{}' WHERE job_id="+literal(jobId)+" AND sequence_no="+Number(immutableEvent.sequence_no)]),/Wrangler rehearsal command failed/);
 assert.throws(()=>runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","DELETE FROM publisher_job_events WHERE job_id="+literal(jobId)]),/Wrangler rehearsal command failed/);
 assert.throws(()=>runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","DELETE FROM publisher_jobs WHERE id="+literal(jobId)]),/Wrangler rehearsal command failed/);
 assert.throws(()=>runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","UPDATE worker_runs SET worker_id='tampered' WHERE publisher_job_id="+literal(jobId)]),/Wrangler rehearsal command failed/);
 assert.throws(()=>runWrangler(["d1","execute",DB,"--local","--config",CONFIG,"--command","DELETE FROM publication_attempts WHERE publisher_job_id="+literal(jobId)]),/Wrangler rehearsal command failed/);
 const finalHistory=await call("/api/publisher/jobs/"+jobId+"/history",undefined,"GET");assert.equal(finalHistory.status,200);
 assert.equal(new Set(finalHistory.data.events.map(x=>x.sequence_no)).size,finalHistory.data.events.length);
 assert.deepEqual(finalHistory.data.events.map(x=>x.sequence_no),finalHistory.data.events.map((_,i)=>i+1),"event sequence must be contiguous");
 const isolated=await call("/api/system/status",undefined,"GET");assert.equal(isolated.status,404);
 await stopWorker();
 const restartedHealth=await startWorker();
 assert.equal(restartedHealth.status,"ready");
 const persisted=await call("/api/publisher/jobs/"+jobId+"/history",undefined,"GET");
 assert.equal(persisted.status,200,JSON.stringify(persisted.data));
 assert.ok(persisted.data.events.length>=history.data.events.length,"job/event history must survive Worker restart");
 assert.ok(persisted.data.events.some(x=>x.event_type==="attempt.reserved"));
 console.log(JSON.stringify({status:"PASS",target:DB,execution:"Wrangler local D1 only",migrationCount:19,migrationHashes:"PASS",migrationFailureAtomicity:"PASS",migrationFailureReplay:"PASS",health:"PASS",missingBearer:"401",invalidBearer:"401",foreignOwner:"403",wrongPayloadHash:"409",invalidWorkerId:"400",create:"PASS",scheduledPlanner:"PASS",ownerScopedJobListing:"PASS",persistentIdempotency:"PASS",exactHashApproval:"PASS",concurrentClaim:"PASS (one winner, one conflict)",claimBatchRollback:"PASS",attemptBatchRollback:"PASS",attemptBatchFinalStatementRollback:"PASS",interruptionBatchRollback:"PASS",interruptionBatchFinalStatementRollback:"PASS",ownerRecoveryBatchRollback:"PASS",releaseBatchRollback:"PASS",leaseReaperBatchRollback:"PASS (both recovery paths)",d1BatchRollback:"PASS",workerRunPersistence:"PASS",attemptWorkerRunBinding:"PASS",attemptReservation:"PASS",wrongLeaseToken:"403",releaseReservedAttempt:"409",ownerRelease:"PASS",staleLeaseToken:"403",cancelTerminalProtection:"PASS",maxAttemptsEnforced:"PASS",ownerReconciliation:"PASS",appendOnlyHistory:"PASS",eventSequenceContiguous:"PASS",scheduledLeaseRecovery:"PASS",scheduledAmbiguousReconciliation:"PASS",approvalExpiryBoundary:"PASS (past and exact CURRENT_TIMESTAMP)",rightsExpiryBoundary:"PASS (past and exact CURRENT_TIMESTAMP)",contentRevisionSupersession:"PASS",workerRestartPersistence:"PASS",providerMutation:false,jobStatus:recovered.data.job.status,eventCount:finalHistory.data.events.length}));
}catch(error){
 console.error("Local publisher D1 integration failed:",String(error));
 if(stderr)console.error(stderr.slice(-3000));
 process.exitCode=1;
}finally{
 await stopWorker();
 await unlink(new URL("./.dev.vars",import.meta.url)).catch(()=>{});
 await new Promise(resolve=>process.stdout.write("",resolve));
 process.exit(process.exitCode||0);
}
