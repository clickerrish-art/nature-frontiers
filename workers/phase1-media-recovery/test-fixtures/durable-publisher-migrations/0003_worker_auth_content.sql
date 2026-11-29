-- Persistent authentication and content revision support for the Cloudflare Worker.
-- Apply to a staging D1 database first. Never run automatically against production.

CREATE TABLE IF NOT EXISTS operator_sessions (
  session_hash TEXT PRIMARY KEY,
  operator_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner')),
  csrf_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  last_seen_at TEXT NOT NULL,
  ip_hash TEXT NOT NULL,
  user_agent_hash TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_operator_sessions_expiry
  ON operator_sessions(expires_at, revoked_at);

CREATE TABLE IF NOT EXISTS login_rate_limits (
  ip_hash TEXT PRIMARY KEY,
  window_started_at INTEGER NOT NULL,
  failure_count INTEGER NOT NULL CHECK (failure_count >= 0),
  blocked_until INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_login_rate_limits_blocked
  ON login_rate_limits(blocked_until);

CREATE TABLE IF NOT EXISTS content_revisions (
  content_id TEXT NOT NULL REFERENCES content_items(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK (revision > 0),
  content_type TEXT NOT NULL CHECK (content_type IN ('feed_post','reel')),
  caption TEXT NOT NULL,
  media_url TEXT NOT NULL,
  media_sha256 TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL,
  editor TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (content_id, revision)
);
CREATE INDEX IF NOT EXISTS idx_content_revisions_latest
  ON content_revisions(content_id, revision DESC);

CREATE TABLE IF NOT EXISTS content_audit_events (
  id TEXT PRIMARY KEY,
  content_id TEXT NOT NULL REFERENCES content_items(id),
  actor TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('content.created','content.updated')),
  revision INTEGER NOT NULL,
  payload_sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_content_audit_events_content
  ON content_audit_events(content_id, created_at);
