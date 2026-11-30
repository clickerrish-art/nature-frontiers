-- Record the real principal class for owner and scheduled publisher lifecycle transitions.
ALTER TABLE publisher_jobs
  ADD COLUMN transition_actor_role TEXT NOT NULL DEFAULT 'owner'
  CHECK (transition_actor_role IN ('owner','system'));

ALTER TABLE publication_attempts ADD COLUMN transition_actor TEXT;
ALTER TABLE publication_attempts
  ADD COLUMN transition_actor_role TEXT NOT NULL DEFAULT 'owner'
  CHECK (transition_actor_role IN ('owner','system'));

DROP TRIGGER publisher_jobs_event_insert;
DROP TRIGGER publisher_jobs_event_update;

CREATE TRIGGER publisher_jobs_event_insert AFTER INSERT ON publisher_jobs
BEGIN
  INSERT INTO publisher_job_events(id,job_id,sequence_no,event_type,from_state,to_state,actor,actor_role,payload_sha256,lease_generation,details_json,created_at)
  VALUES(lower(hex(randomblob(16))),NEW.id,COALESCE((SELECT MAX(sequence_no)+1 FROM publisher_job_events WHERE job_id=NEW.id),1),NEW.transition_type,NULL,NEW.status,NEW.transition_actor,NEW.transition_actor_role,NEW.payload_sha256,NEW.lease_generation,NEW.transition_details_json,NEW.created_at);
END;

CREATE TRIGGER publisher_jobs_event_update AFTER UPDATE ON publisher_jobs
WHEN NEW.transition_seq=OLD.transition_seq+1
BEGIN
  INSERT INTO publisher_job_events(id,job_id,sequence_no,event_type,from_state,to_state,actor,actor_role,payload_sha256,lease_generation,details_json,created_at)
  VALUES(lower(hex(randomblob(16))),NEW.id,COALESCE((SELECT MAX(sequence_no)+1 FROM publisher_job_events WHERE job_id=NEW.id),1),NEW.transition_type,OLD.status,NEW.status,NEW.transition_actor,NEW.transition_actor_role,NEW.payload_sha256,NEW.lease_generation,NEW.transition_details_json,NEW.updated_at);
END;

DROP TRIGGER publication_attempts_event_update;

CREATE TRIGGER publication_attempts_event_update AFTER UPDATE OF state ON publication_attempts
WHEN NEW.publisher_job_id IS NOT NULL AND NEW.state<>OLD.state
BEGIN
  INSERT INTO publisher_job_events(id,job_id,sequence_no,attempt_id,event_type,from_state,to_state,actor,actor_role,payload_sha256,lease_generation,details_json,created_at)
  SELECT lower(hex(randomblob(16))),j.id,COALESCE((SELECT MAX(sequence_no)+1 FROM publisher_job_events WHERE job_id=j.id),1),
    NEW.id,'attempt.state.changed',OLD.state,NEW.state,COALESCE(NEW.transition_actor,NEW.reconciled_by,j.owner_id),
    NEW.transition_actor_role,NEW.payload_sha256,NEW.lease_generation,
    json_object('retryAllowed',NEW.retry_allowed,'reconciledAt',NEW.reconciled_at),COALESCE(NEW.finished_at,NEW.started_at)
  FROM publisher_jobs j WHERE j.id=NEW.publisher_job_id AND j.payload_sha256=NEW.payload_sha256;
END;

CREATE TRIGGER publisher_jobs_actor_role_requires_transition
BEFORE UPDATE OF transition_actor_role ON publisher_jobs
WHEN NEW.transition_actor_role<>OLD.transition_actor_role AND NEW.transition_seq<>OLD.transition_seq+1
BEGIN SELECT RAISE(ABORT,'publisher actor role may change only with an audited transition'); END;

CREATE TRIGGER publication_attempts_actor_requires_transition
BEFORE UPDATE OF transition_actor,transition_actor_role ON publication_attempts
WHEN OLD.publisher_job_id IS NOT NULL AND (
  NEW.transition_actor IS NOT OLD.transition_actor OR NEW.transition_actor_role IS NOT OLD.transition_actor_role
) AND NEW.state=OLD.state
BEGIN SELECT RAISE(ABORT,'attempt actor may change only with a state transition'); END;
