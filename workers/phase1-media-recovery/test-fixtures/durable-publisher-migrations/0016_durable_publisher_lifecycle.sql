PRAGMA foreign_keys = ON;

-- D1-backed publisher lifecycle. This is additive and plan-only: no provider dispatch.
CREATE TABLE publisher_jobs (
  id TEXT PRIMARY KEY NOT NULL,
  schedule_slot_id TEXT NOT NULL UNIQUE REFERENCES schedule_slots(id),
  content_id TEXT NOT NULL REFERENCES content_items(id),
  platform TEXT NOT NULL CHECK(platform IN ('facebook','instagram')),
  owner_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  payload_sha256 TEXT NOT NULL CHECK(length(payload_sha256)=64 AND payload_sha256 NOT GLOB '*[^a-f0-9]*'),
  source_payload_sha256 TEXT NOT NULL CHECK(length(source_payload_sha256)=64 AND source_payload_sha256 NOT GLOB '*[^a-f0-9]*'),
  approval_receipt_id TEXT NOT NULL REFERENCES approval_receipts(id),
  rights_evidence_sha256 TEXT NOT NULL CHECK(length(rights_evidence_sha256)=64 AND rights_evidence_sha256 NOT GLOB '*[^a-f0-9]*'),
  plan_only INTEGER NOT NULL DEFAULT 1 CHECK(plan_only=1),
  status TEXT NOT NULL DEFAULT 'planned' CHECK(status IN ('planned','approved','leased','attempt_reserved','reconciliation_required','retry_wait','dead_letter','cancelled')),
  approved_by TEXT,
  approved_at TEXT,
  lease_owner TEXT,
  lease_worker_id TEXT,
  lease_token_sha256 TEXT,
  lease_generation INTEGER NOT NULL DEFAULT 0 CHECK(lease_generation>=0),
  lease_expires_at TEXT,
  active_attempt_id TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK(attempt_count>=0),
  max_attempts INTEGER NOT NULL CHECK(max_attempts BETWEEN 1 AND 10),
  recovery_count INTEGER NOT NULL DEFAULT 0 CHECK(recovery_count>=0),
  next_attempt_at TEXT,
  transition_seq INTEGER NOT NULL DEFAULT 1 CHECK(transition_seq>=1),
  transition_type TEXT NOT NULL DEFAULT 'job.created',
  transition_actor TEXT NOT NULL,
  transition_details_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(transition_details_json)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK(attempt_count<=max_attempts),
  CHECK((status IN ('leased','attempt_reserved') AND lease_owner IS NOT NULL AND lease_worker_id IS NOT NULL AND lease_token_sha256 IS NOT NULL AND lease_expires_at IS NOT NULL) OR
        (status NOT IN ('leased','attempt_reserved') AND lease_owner IS NULL AND lease_worker_id IS NULL AND lease_token_sha256 IS NULL AND lease_expires_at IS NULL)),
  CHECK((status='attempt_reserved' AND active_attempt_id IS NOT NULL) OR status<>'attempt_reserved'),
  CHECK((status IN ('approved','leased','attempt_reserved','reconciliation_required','retry_wait','dead_letter','cancelled') AND approved_by IS NOT NULL AND approved_at IS NOT NULL) OR status='planned')
);
CREATE INDEX idx_publisher_jobs_claim ON publisher_jobs(status,next_attempt_at,lease_expires_at,created_at);
CREATE INDEX idx_publisher_jobs_owner ON publisher_jobs(owner_id,created_at DESC);

CREATE TABLE publisher_job_events (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  job_id TEXT NOT NULL REFERENCES publisher_jobs(id),
  sequence_no INTEGER NOT NULL,
  attempt_id TEXT REFERENCES publication_attempts(id),
  event_type TEXT NOT NULL,
  from_state TEXT,
  to_state TEXT,
  actor TEXT NOT NULL,
  actor_role TEXT NOT NULL CHECK(actor_role IN ('owner','system')),
  payload_sha256 TEXT NOT NULL CHECK(length(payload_sha256)=64 AND payload_sha256 NOT GLOB '*[^a-f0-9]*'),
  lease_generation INTEGER NOT NULL DEFAULT 0 CHECK(lease_generation>=0),
  details_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(details_json)),
  created_at TEXT NOT NULL,
  UNIQUE(job_id,sequence_no)
);
CREATE INDEX idx_publisher_job_events_history ON publisher_job_events(job_id,sequence_no);

ALTER TABLE publication_attempts ADD COLUMN publisher_job_id TEXT REFERENCES publisher_jobs(id);
ALTER TABLE publication_attempts ADD COLUMN attempt_number INTEGER CHECK(attempt_number IS NULL OR attempt_number BETWEEN 1 AND 10);
ALTER TABLE publication_attempts ADD COLUMN payload_sha256 TEXT;
ALTER TABLE publication_attempts ADD COLUMN lease_generation INTEGER;
ALTER TABLE publication_attempts ADD COLUMN worker_run_id TEXT REFERENCES worker_runs(id);
ALTER TABLE publication_attempts ADD COLUMN request_fingerprint TEXT;
ALTER TABLE publication_attempts ADD COLUMN response_sha256 TEXT;
ALTER TABLE publication_attempts ADD COLUMN reconciled_at TEXT;
ALTER TABLE publication_attempts ADD COLUMN reconciled_by TEXT;
ALTER TABLE publication_attempts ADD COLUMN retry_allowed INTEGER NOT NULL DEFAULT 0 CHECK(retry_allowed IN (0,1));
ALTER TABLE publication_attempts ADD COLUMN next_retry_at TEXT;
ALTER TABLE publication_attempts ADD COLUMN provider_mutation_started INTEGER NOT NULL DEFAULT 0 CHECK(provider_mutation_started=0);

ALTER TABLE worker_runs ADD COLUMN publisher_job_id TEXT REFERENCES publisher_jobs(id);
ALTER TABLE worker_runs ADD COLUMN lease_owner TEXT;
ALTER TABLE worker_runs ADD COLUMN lease_generation INTEGER CHECK(lease_generation IS NULL OR lease_generation>0);

CREATE UNIQUE INDEX idx_publisher_attempt_number ON publication_attempts(publisher_job_id,attempt_number) WHERE publisher_job_id IS NOT NULL;
CREATE INDEX idx_publisher_attempt_job_state ON publication_attempts(publisher_job_id,state,started_at);
CREATE INDEX idx_worker_runs_publisher_job ON worker_runs(publisher_job_id,lease_generation,started_at);

CREATE TRIGGER publisher_jobs_insert_guard
BEFORE INSERT ON publisher_jobs
WHEN NEW.plan_only<>1 OR NOT EXISTS (
 SELECT 1 FROM schedule_slots ss
 JOIN content_items ci ON ci.id=ss.content_id
 JOIN content_revisions cr ON cr.content_id=ci.id AND cr.revision=(SELECT MAX(revision) FROM content_revisions WHERE content_id=ci.id)
 JOIN approval_receipts ar ON ar.id=NEW.approval_receipt_id AND ar.content_id=ci.id AND ar.platform=ss.platform
   AND ar.decision='approved' AND ar.payload_sha256=cr.payload_sha256 AND ar.rights_evidence_sha256=NEW.rights_evidence_sha256
   AND ar.revoked_at IS NULL AND (ar.expires_at IS NULL OR ar.expires_at>CURRENT_TIMESTAMP) AND length(ar.signed_receipt)>0
 JOIN media_assets ma ON ma.media_sha256=ci.media_sha256 AND ma.validation_status='passed'
 JOIN media_rights_evidence mre ON mre.media_sha256=ma.media_sha256 AND mre.evidence_sha256=ar.rights_evidence_sha256
   AND mre.rights_status IN ('owned','licensed','public_domain') AND mre.revoked_at IS NULL
   AND (mre.expires_at IS NULL OR mre.expires_at>CURRENT_TIMESTAMP)
   AND EXISTS(SELECT 1 FROM json_each(mre.permitted_platforms_json) WHERE value=ss.platform)
   AND EXISTS(SELECT 1 FROM json_each(mre.permitted_uses_json) WHERE value='social_media')
 JOIN content_targets ct ON ct.content_id=ci.id AND ct.platform=ss.platform AND ct.status='approved'
 WHERE ss.id=NEW.schedule_slot_id AND ss.content_id=NEW.content_id AND ss.platform=NEW.platform
   AND ss.idempotency_key=NEW.idempotency_key AND ss.state='held' AND ss.max_attempts=NEW.max_attempts
   AND ci.status IN ('approved','scheduled') AND cr.payload_sha256=NEW.source_payload_sha256
)
BEGIN SELECT RAISE(ABORT,'publisher job requires exact held schedule, current approval, validated media and unrevoked platform rights'); END;

CREATE TRIGGER publisher_jobs_identity_immutable
BEFORE UPDATE ON publisher_jobs
WHEN NEW.id IS NOT OLD.id OR NEW.schedule_slot_id IS NOT OLD.schedule_slot_id OR NEW.content_id IS NOT OLD.content_id OR
 NEW.platform IS NOT OLD.platform OR NEW.owner_id IS NOT OLD.owner_id OR NEW.idempotency_key IS NOT OLD.idempotency_key OR
 NEW.payload_json IS NOT OLD.payload_json OR NEW.payload_sha256 IS NOT OLD.payload_sha256 OR
 NEW.source_payload_sha256 IS NOT OLD.source_payload_sha256 OR NEW.approval_receipt_id IS NOT OLD.approval_receipt_id OR
 NEW.rights_evidence_sha256 IS NOT OLD.rights_evidence_sha256 OR NEW.plan_only IS NOT OLD.plan_only OR
 NEW.max_attempts IS NOT OLD.max_attempts OR NEW.created_at IS NOT OLD.created_at
BEGIN SELECT RAISE(ABORT,'publisher job identity and approved payload hashes are immutable'); END;

CREATE TRIGGER publisher_jobs_approval_immutable
BEFORE UPDATE ON publisher_jobs
WHEN OLD.approved_by IS NOT NULL AND (NEW.approved_by IS NOT OLD.approved_by OR NEW.approved_at IS NOT OLD.approved_at)
BEGIN SELECT RAISE(ABORT,'publisher job approval is immutable'); END;

CREATE TRIGGER publisher_jobs_state_transition
BEFORE UPDATE OF status ON publisher_jobs
WHEN NEW.status<>OLD.status AND NOT (
 (OLD.status='planned' AND NEW.status IN ('approved','cancelled')) OR
 (OLD.status='approved' AND NEW.status IN ('leased','cancelled')) OR
 (OLD.status='leased' AND NEW.status IN ('approved','attempt_reserved','reconciliation_required','cancelled')) OR
 (OLD.status='attempt_reserved' AND NEW.status IN ('reconciliation_required','retry_wait','dead_letter')) OR
 (OLD.status='reconciliation_required' AND NEW.status IN ('retry_wait','dead_letter','cancelled')) OR
 (OLD.status='retry_wait' AND NEW.status IN ('leased','cancelled','dead_letter'))
)
BEGIN SELECT RAISE(ABORT,'invalid publisher job state transition'); END;

CREATE TRIGGER publisher_jobs_terminal_protection
BEFORE UPDATE ON publisher_jobs
WHEN OLD.status IN ('dead_letter','cancelled') AND NEW.status<>OLD.status
BEGIN SELECT RAISE(ABORT,'publisher job terminal state cannot be reopened'); END;

CREATE TRIGGER publisher_jobs_transition_sequence
BEFORE UPDATE ON publisher_jobs
WHEN (NEW.status IS NOT OLD.status OR NEW.lease_owner IS NOT OLD.lease_owner OR NEW.lease_worker_id IS NOT OLD.lease_worker_id OR
 NEW.lease_token_sha256 IS NOT OLD.lease_token_sha256 OR NEW.lease_generation IS NOT OLD.lease_generation OR
 NEW.lease_expires_at IS NOT OLD.lease_expires_at OR NEW.active_attempt_id IS NOT OLD.active_attempt_id OR
 NEW.attempt_count IS NOT OLD.attempt_count OR NEW.recovery_count IS NOT OLD.recovery_count)
 AND NEW.transition_seq<>OLD.transition_seq+1
BEGIN SELECT RAISE(ABORT,'publisher job mutation requires exactly one transition sequence increment'); END;

CREATE TRIGGER publisher_jobs_no_delete BEFORE DELETE ON publisher_jobs
BEGIN SELECT RAISE(ABORT,'publisher jobs are retained for audit'); END;
CREATE TRIGGER publisher_job_events_no_update BEFORE UPDATE ON publisher_job_events
BEGIN SELECT RAISE(ABORT,'publisher job events are append-only'); END;
CREATE TRIGGER publisher_job_events_no_delete BEFORE DELETE ON publisher_job_events
BEGIN SELECT RAISE(ABORT,'publisher job events are append-only'); END;

CREATE TRIGGER publisher_jobs_event_insert AFTER INSERT ON publisher_jobs
BEGIN
 INSERT INTO publisher_job_events(id,job_id,sequence_no,event_type,from_state,to_state,actor,actor_role,payload_sha256,lease_generation,details_json,created_at)
 VALUES(lower(hex(randomblob(16))),NEW.id,NEW.transition_seq,NEW.transition_type,NULL,NEW.status,NEW.transition_actor,'owner',NEW.payload_sha256,NEW.lease_generation,NEW.transition_details_json,NEW.created_at);
END;
CREATE TRIGGER publisher_jobs_event_update AFTER UPDATE ON publisher_jobs
WHEN NEW.transition_seq=OLD.transition_seq+1
BEGIN
 INSERT INTO publisher_job_events(id,job_id,sequence_no,event_type,from_state,to_state,actor,actor_role,payload_sha256,lease_generation,details_json,created_at)
 VALUES(lower(hex(randomblob(16))),NEW.id,NEW.transition_seq,NEW.transition_type,OLD.status,NEW.status,NEW.transition_actor,'owner',NEW.payload_sha256,NEW.lease_generation,NEW.transition_details_json,NEW.updated_at);
END;

CREATE TRIGGER publication_attempts_insert_guard
BEFORE INSERT ON publication_attempts
WHEN NEW.publisher_job_id IS NOT NULL AND (
 NEW.state<>'reserved' OR NEW.provider_mutation_started<>0 OR NEW.payload_sha256 IS NULL OR NEW.lease_generation IS NULL OR
 NOT EXISTS(SELECT 1 FROM publisher_jobs j WHERE j.id=NEW.publisher_job_id AND j.status='leased' AND j.plan_only=1
  AND j.active_attempt_id=NEW.id AND j.content_id=NEW.content_id AND j.platform=NEW.platform
  AND j.payload_sha256=NEW.payload_sha256 AND j.lease_generation=NEW.lease_generation)
)
BEGIN SELECT RAISE(ABORT,'plan-only attempt must bind to exact leased job; provider dispatch is forbidden'); END;

CREATE TRIGGER publication_attempts_identity_immutable
BEFORE UPDATE ON publication_attempts
WHEN OLD.publisher_job_id IS NOT NULL AND (
 NEW.id IS NOT OLD.id OR NEW.content_id IS NOT OLD.content_id OR NEW.platform IS NOT OLD.platform OR
 NEW.idempotency_key IS NOT OLD.idempotency_key OR NEW.publisher_job_id IS NOT OLD.publisher_job_id OR
 NEW.attempt_number IS NOT OLD.attempt_number OR NEW.payload_sha256 IS NOT OLD.payload_sha256 OR
 NEW.lease_generation IS NOT OLD.lease_generation OR NEW.worker_run_id IS NOT OLD.worker_run_id OR
 NEW.request_fingerprint IS NOT OLD.request_fingerprint OR NEW.started_at IS NOT OLD.started_at OR
 NEW.provider_mutation_started<>0 OR NEW.state='confirmed'
)
BEGIN SELECT RAISE(ABORT,'attempt identity is immutable and provider confirmation is forbidden'); END;

CREATE TRIGGER publication_attempts_state_transition
BEFORE UPDATE OF state ON publication_attempts
WHEN OLD.publisher_job_id IS NOT NULL AND NEW.state<>OLD.state AND NOT (
 (OLD.state='reserved' AND NEW.state IN ('ambiguous','failed')) OR (OLD.state='ambiguous' AND NEW.state='failed')
)
BEGIN SELECT RAISE(ABORT,'invalid plan-only attempt transition'); END;

CREATE TRIGGER publication_attempts_retry_guard
BEFORE UPDATE OF retry_allowed ON publication_attempts
WHEN OLD.publisher_job_id IS NOT NULL AND NEW.retry_allowed=1 AND (NEW.state<>'failed' OR NEW.provider_mutation_started<>0)
BEGIN SELECT RAISE(ABORT,'retry requires a verified pre-dispatch failure'); END;

CREATE TRIGGER publication_attempts_no_delete
BEFORE DELETE ON publication_attempts WHEN OLD.publisher_job_id IS NOT NULL
BEGIN SELECT RAISE(ABORT,'publisher attempt history cannot be deleted'); END;

CREATE TRIGGER publication_attempts_event_insert AFTER INSERT ON publication_attempts
WHEN NEW.publisher_job_id IS NOT NULL
BEGIN
 INSERT INTO publisher_job_events(id,job_id,sequence_no,attempt_id,event_type,from_state,to_state,actor,actor_role,payload_sha256,lease_generation,details_json,created_at)
 SELECT lower(hex(randomblob(16))),j.id,COALESCE((SELECT MAX(sequence_no)+1 FROM publisher_job_events WHERE job_id=j.id),1),
  NEW.id,'attempt.reserved',NULL,NEW.state,j.owner_id,'owner',NEW.payload_sha256,NEW.lease_generation,
  json_object('attemptNumber',NEW.attempt_number,'providerMutationStarted',0),NEW.started_at
 FROM publisher_jobs j WHERE j.id=NEW.publisher_job_id AND j.payload_sha256=NEW.payload_sha256;
END;
CREATE TRIGGER publication_attempts_event_update AFTER UPDATE OF state ON publication_attempts
WHEN NEW.publisher_job_id IS NOT NULL AND NEW.state<>OLD.state
BEGIN
 INSERT INTO publisher_job_events(id,job_id,sequence_no,attempt_id,event_type,from_state,to_state,actor,actor_role,payload_sha256,lease_generation,details_json,created_at)
 SELECT lower(hex(randomblob(16))),j.id,COALESCE((SELECT MAX(sequence_no)+1 FROM publisher_job_events WHERE job_id=j.id),1),
  NEW.id,'attempt.state.changed',OLD.state,NEW.state,COALESCE(NEW.reconciled_by,j.owner_id),'owner',NEW.payload_sha256,NEW.lease_generation,
  json_object('retryAllowed',NEW.retry_allowed,'reconciledAt',NEW.reconciled_at),COALESCE(NEW.finished_at,NEW.started_at)
 FROM publisher_jobs j WHERE j.id=NEW.publisher_job_id AND j.payload_sha256=NEW.payload_sha256;
END;
