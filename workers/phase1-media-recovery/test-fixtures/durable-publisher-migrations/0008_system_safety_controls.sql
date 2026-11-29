-- Fail-closed system controls. Emergency stop is a one-way latch.
-- Publishing remains disabled and dry-run remains enabled at the database layer.

CREATE TABLE IF NOT EXISTS system_controls (
  key TEXT PRIMARY KEY CHECK (key IN ('emergency_stop','publishing_enabled','dry_run')),
  enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0)
);

INSERT OR IGNORE INTO system_controls(key,enabled,updated_by,updated_at,version)
VALUES
  ('emergency_stop',1,'system','2026-11-25T00:00:00.000Z',1),
  ('publishing_enabled',0,'system','2026-11-25T00:00:00.000Z',1),
  ('dry_run',1,'system','2026-11-25T00:00:00.000Z',1);

CREATE TRIGGER IF NOT EXISTS system_controls_no_delete
BEFORE DELETE ON system_controls
BEGIN SELECT RAISE(ABORT, 'system safety controls cannot be deleted'); END;

CREATE TRIGGER IF NOT EXISTS audit_events_no_update
BEFORE UPDATE ON audit_events
BEGIN SELECT RAISE(ABORT, 'audit_events is append-only'); END;

CREATE TRIGGER IF NOT EXISTS audit_events_no_delete
BEFORE DELETE ON audit_events
BEGIN SELECT RAISE(ABORT, 'audit_events is append-only'); END;

CREATE TRIGGER IF NOT EXISTS emergency_stop_one_way_latch
BEFORE UPDATE OF enabled ON system_controls
WHEN OLD.key='emergency_stop' AND OLD.enabled=1 AND NEW.enabled=0
BEGIN SELECT RAISE(ABORT, 'emergency stop cannot be disabled through the application'); END;

CREATE TRIGGER IF NOT EXISTS publishing_disabled_until_release
BEFORE UPDATE OF enabled ON system_controls
WHEN OLD.key='publishing_enabled' AND NEW.enabled=1
BEGIN SELECT RAISE(ABORT, 'publishing requires a separately reviewed release migration'); END;

CREATE TRIGGER IF NOT EXISTS dry_run_required_until_release
BEFORE UPDATE OF enabled ON system_controls
WHEN OLD.key='dry_run' AND NEW.enabled=0
BEGIN SELECT RAISE(ABORT, 'dry-run cannot be disabled through the application'); END;
