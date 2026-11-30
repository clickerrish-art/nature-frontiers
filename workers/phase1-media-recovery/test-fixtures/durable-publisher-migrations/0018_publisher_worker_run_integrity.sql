-- Bind each durable publisher lease to one immutable worker-run identity.
-- This migration is additive and plan-only; it does not enable provider dispatch.
CREATE UNIQUE INDEX IF NOT EXISTS idx_worker_runs_publisher_lease_generation
  ON worker_runs(publisher_job_id,lease_generation)
  WHERE publisher_job_id IS NOT NULL AND lease_generation IS NOT NULL;

CREATE TRIGGER worker_runs_publisher_identity_immutable
BEFORE UPDATE ON worker_runs
WHEN OLD.publisher_job_id IS NOT NULL AND (
 NEW.id IS NOT OLD.id OR NEW.schedule_slot_id IS NOT OLD.schedule_slot_id OR
 NEW.worker_id IS NOT OLD.worker_id OR NEW.started_at IS NOT OLD.started_at OR
 NEW.publisher_job_id IS NOT OLD.publisher_job_id OR NEW.lease_owner IS NOT OLD.lease_owner OR
 NEW.lease_generation IS NOT OLD.lease_generation
)
BEGIN SELECT RAISE(ABORT,'publisher worker-run identity is immutable'); END;

CREATE TRIGGER worker_runs_publisher_state_transition
BEFORE UPDATE OF state ON worker_runs
WHEN OLD.publisher_job_id IS NOT NULL AND NEW.state<>OLD.state AND NOT (
 (OLD.state='started' AND NEW.state IN ('heartbeat','completed','failed','abandoned')) OR
 (OLD.state='heartbeat' AND NEW.state IN ('heartbeat','completed','failed','abandoned'))
)
BEGIN SELECT RAISE(ABORT,'invalid publisher worker-run state transition'); END;

CREATE TRIGGER worker_runs_publisher_terminal_protection
BEFORE UPDATE OF state ON worker_runs
WHEN OLD.publisher_job_id IS NOT NULL AND OLD.state IN ('completed','failed','abandoned') AND NEW.state<>OLD.state
BEGIN SELECT RAISE(ABORT,'publisher worker-run terminal state cannot be reopened'); END;

CREATE TRIGGER worker_runs_publisher_no_delete
BEFORE DELETE ON worker_runs
WHEN OLD.publisher_job_id IS NOT NULL
BEGIN SELECT RAISE(ABORT,'publisher worker-run history cannot be deleted'); END;
