-- Enforce one canonical audit receipt per content revision and event type.
CREATE UNIQUE INDEX IF NOT EXISTS idx_content_audit_event_revision
  ON content_audit_events(content_id, event_type, revision);
