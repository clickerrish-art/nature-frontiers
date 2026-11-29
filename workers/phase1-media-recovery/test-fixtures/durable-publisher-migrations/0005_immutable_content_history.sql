-- Make content revision and canonical content audit history immutable at the database layer.
CREATE TRIGGER IF NOT EXISTS content_revisions_no_update
BEFORE UPDATE ON content_revisions
BEGIN
  SELECT RAISE(ABORT, 'content_revisions is append-only');
END;

CREATE TRIGGER IF NOT EXISTS content_revisions_no_delete
BEFORE DELETE ON content_revisions
BEGIN
  SELECT RAISE(ABORT, 'content_revisions is append-only');
END;

CREATE TRIGGER IF NOT EXISTS content_audit_events_no_update
BEFORE UPDATE ON content_audit_events
BEGIN
  SELECT RAISE(ABORT, 'content_audit_events is append-only');
END;

CREATE TRIGGER IF NOT EXISTS content_audit_events_no_delete
BEFORE DELETE ON content_audit_events
BEGIN
  SELECT RAISE(ABORT, 'content_audit_events is append-only');
END;
