-- Job 4C reconstruction: isolated plan-only lifecycle tables.
-- REVIEW ONLY. Do not execute this DDL against staging or production.
-- Apply only to a separately provisioned disposable rehearsal D1 after review.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS nf_job4c_plans (
  id TEXT PRIMARY KEY NOT NULL,
  target_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL CHECK(length(payload_sha256)=64 AND payload_sha256 NOT GLOB '*[^a-f0-9]*'),
  status TEXT NOT NULL CHECK(status IN ('planned','approved','locked','interrupted')),
  created_by TEXT NOT NULL,
  approved_by TEXT,
  approved_at TEXT,
  lock_owner TEXT,
  lock_token_sha256 TEXT,
  lock_expires_at TEXT,
  recovery_count INTEGER NOT NULL DEFAULT 0 CHECK(recovery_count >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (
    (status='locked' AND lock_owner IS NOT NULL AND lock_token_sha256 IS NOT NULL AND lock_expires_at IS NOT NULL)
    OR
    (status<>'locked' AND lock_owner IS NULL AND lock_token_sha256 IS NULL AND lock_expires_at IS NULL)
  ),
  CHECK (
    (status IN ('approved','locked','interrupted') AND approved_by IS NOT NULL AND approved_at IS NOT NULL)
    OR status='planned'
  )
);

CREATE TABLE IF NOT EXISTS nf_job4c_events (
  id TEXT PRIMARY KEY NOT NULL,
  plan_id TEXT NOT NULL REFERENCES nf_job4c_plans(id),
  event_type TEXT NOT NULL CHECK(event_type IN (
    'plan.created','plan.approved','plan.lock.acquired','plan.lock.released',
    'plan.interrupted','plan.recovered'
  )),
  actor TEXT NOT NULL,
  details_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_nf_job4c_events_plan_created
  ON nf_job4c_events(plan_id, created_at, id);

CREATE INDEX IF NOT EXISTS idx_nf_job4c_plans_target_status
  ON nf_job4c_plans(target_id, status, updated_at);

-- Plan inputs and their digest are immutable after creation.
CREATE TRIGGER IF NOT EXISTS trg_nf_job4c_plan_payload_immutable
BEFORE UPDATE OF target_id, payload_json, payload_sha256, created_by, created_at
ON nf_job4c_plans
BEGIN
  SELECT RAISE(ABORT, 'Job 4C plan identity and payload are immutable');
END;

-- Event history is append-only.
CREATE TRIGGER IF NOT EXISTS trg_nf_job4c_events_no_update
BEFORE UPDATE ON nf_job4c_events
BEGIN
  SELECT RAISE(ABORT, 'Job 4C event history is append-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_nf_job4c_events_no_delete
BEFORE DELETE ON nf_job4c_events
BEGIN
  SELECT RAISE(ABORT, 'Job 4C event history is append-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_nf_job4c_plans_no_delete
BEFORE DELETE ON nf_job4c_plans
BEGIN
  SELECT RAISE(ABORT, 'Job 4C plans are retained for audit history');
END;
