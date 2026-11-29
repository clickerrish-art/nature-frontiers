-- Forward-only correction: event ordering must include both job and attempt events.
-- transition_seq remains a job version; event sequence is allocated from persisted history.
DROP TRIGGER IF EXISTS publisher_jobs_event_insert;
DROP TRIGGER IF EXISTS publisher_jobs_event_update;

CREATE TRIGGER publisher_jobs_event_insert
AFTER INSERT ON publisher_jobs
BEGIN
 INSERT INTO publisher_job_events(id,job_id,sequence_no,event_type,from_state,to_state,actor,actor_role,payload_sha256,lease_generation,details_json,created_at)
 VALUES(lower(hex(randomblob(16))),NEW.id,
  COALESCE((SELECT MAX(sequence_no)+1 FROM publisher_job_events WHERE job_id=NEW.id),1),
  NEW.transition_type,NULL,NEW.status,NEW.transition_actor,'owner',NEW.payload_sha256,NEW.lease_generation,NEW.transition_details_json,NEW.created_at);
END;

CREATE TRIGGER publisher_jobs_event_update
AFTER UPDATE ON publisher_jobs
WHEN NEW.transition_seq=OLD.transition_seq+1
BEGIN
 INSERT INTO publisher_job_events(id,job_id,sequence_no,event_type,from_state,to_state,actor,actor_role,payload_sha256,lease_generation,details_json,created_at)
 VALUES(lower(hex(randomblob(16))),NEW.id,
  COALESCE((SELECT MAX(sequence_no)+1 FROM publisher_job_events WHERE job_id=NEW.id),1),
  NEW.transition_type,OLD.status,NEW.status,NEW.transition_actor,'owner',NEW.payload_sha256,NEW.lease_generation,NEW.transition_details_json,NEW.updated_at);
END;
