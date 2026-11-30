PRAGMA foreign_keys = ON;

-- Exact-hash Reel approvals are immutable after insertion. A single explicit,
-- attributed, one-way revocation is allowed and is recorded in the asset event log.
ALTER TABLE licensed_stock_reel_approvals ADD COLUMN revoked_by TEXT;
ALTER TABLE licensed_stock_reel_approvals ADD COLUMN revoked_at TEXT;

CREATE TRIGGER IF NOT EXISTS licensed_stock_reel_approvals_update_guard
BEFORE UPDATE ON licensed_stock_reel_approvals
WHEN
  NEW.id IS NOT OLD.id OR
  NEW.plan_id IS NOT OLD.plan_id OR
  NEW.asset_id IS NOT OLD.asset_id OR
  NEW.plan_sha256 IS NOT OLD.plan_sha256 OR
  NEW.media_sha256 IS NOT OLD.media_sha256 OR
  NEW.approval_status <> 'revoked' OR
  OLD.approval_status <> 'approved' OR
  NEW.approved_by IS NOT OLD.approved_by OR
  NEW.approved_at IS NOT OLD.approved_at OR
  NEW.revoked_by IS NULL OR length(trim(NEW.revoked_by)) = 0 OR
  NEW.revoked_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'Reel approval is immutable; only one attributed revocation is allowed');
END;

CREATE TRIGGER IF NOT EXISTS licensed_stock_reel_approvals_no_delete
BEFORE DELETE ON licensed_stock_reel_approvals
BEGIN
  SELECT RAISE(ABORT, 'Reel approval history cannot be deleted');
END;

CREATE TRIGGER IF NOT EXISTS licensed_stock_events_no_update
BEFORE UPDATE ON licensed_stock_events
BEGIN
  SELECT RAISE(ABORT, 'Licensed stock events are append-only');
END;

CREATE TRIGGER IF NOT EXISTS licensed_stock_events_no_delete
BEFORE DELETE ON licensed_stock_events
BEGIN
  SELECT RAISE(ABORT, 'Licensed stock events are append-only');
END;

CREATE TRIGGER IF NOT EXISTS licensed_stock_reel_approval_revocation_audit
AFTER UPDATE OF approval_status ON licensed_stock_reel_approvals
WHEN OLD.approval_status = 'approved' AND NEW.approval_status = 'revoked'
BEGIN
  INSERT INTO licensed_stock_events(id,asset_id,event_type,actor,details_json,created_at)
  VALUES(
    lower(hex(randomblob(16))),
    NEW.asset_id,
    'reel.approval.revoked',
    NEW.revoked_by,
    json_object(
      'approvalId',NEW.id,
      'planId',NEW.plan_id,
      'planSha256',NEW.plan_sha256,
      'mediaSha256',NEW.media_sha256,
      'revokedAt',NEW.revoked_at
    ),
    NEW.revoked_at
  );
END;
