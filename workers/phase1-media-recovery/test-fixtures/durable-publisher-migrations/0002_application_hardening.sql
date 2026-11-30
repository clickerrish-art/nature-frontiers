-- Additive application hardening schema.
-- Apply only after reviewing against the live D1 schema and a tested backup.
-- This file intentionally creates new tables only; it does not alter or delete
-- the seven recovered production tables.

CREATE TABLE IF NOT EXISTS oauth_states (
  state_hash TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('meta')),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  redirect_uri TEXT NOT NULL,
  initiating_subject TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_oauth_states_expiry
  ON oauth_states(expires_at, consumed_at);

CREATE TABLE IF NOT EXISTS meta_connections (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider = 'meta'),
  page_id TEXT NOT NULL,
  page_name TEXT,
  instagram_business_account_id TEXT,
  granted_permissions_json TEXT NOT NULL DEFAULT '[]',
  secret_binding_name TEXT NOT NULL,
  token_expires_at TEXT,
  identity_verified_at TEXT,
  permissions_verified_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('unverified','verified','expired','revoked','blocked')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_meta_connection_page
  ON meta_connections(provider, page_id);

CREATE TABLE IF NOT EXISTS media_assets (
  media_sha256 TEXT PRIMARY KEY,
  storage_provider TEXT NOT NULL CHECK (storage_provider IN ('r2','external')),
  object_key TEXT,
  media_url TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  byte_length INTEGER NOT NULL CHECK (byte_length > 0),
  duration_ms INTEGER,
  width INTEGER,
  height INTEGER,
  provenance_json TEXT NOT NULL,
  validation_status TEXT NOT NULL CHECK (validation_status IN ('pending','passed','failed','held')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS media_rights_evidence (
  id TEXT PRIMARY KEY,
  media_sha256 TEXT NOT NULL REFERENCES media_assets(media_sha256),
  rights_status TEXT NOT NULL CHECK (rights_status IN ('owned','licensed','public_domain','rejected','unverified')),
  rights_holder TEXT,
  source_url TEXT,
  license_reference TEXT,
  permitted_platforms_json TEXT NOT NULL DEFAULT '[]',
  permitted_uses_json TEXT NOT NULL DEFAULT '[]',
  evidence_uri TEXT,
  evidence_sha256 TEXT,
  verified_by TEXT NOT NULL,
  verified_at TEXT NOT NULL,
  expires_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_rights_media_status
  ON media_rights_evidence(media_sha256, rights_status, expires_at);

CREATE TABLE IF NOT EXISTS approval_receipts (
  id TEXT PRIMARY KEY,
  content_id TEXT NOT NULL REFERENCES content_items(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('facebook','instagram')),
  decision TEXT NOT NULL CHECK (decision IN ('approved','rejected')),
  reviewer_id TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL,
  rights_evidence_sha256 TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  signed_receipt TEXT NOT NULL,
  approved_at TEXT NOT NULL,
  expires_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_approval_payload
  ON approval_receipts(content_id, platform, payload_sha256, decision);

CREATE TABLE IF NOT EXISTS schedule_slots (
  id TEXT PRIMARY KEY,
  content_id TEXT NOT NULL REFERENCES content_items(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('facebook','instagram')),
  scheduled_at TEXT NOT NULL,
  timezone TEXT NOT NULL CHECK (timezone = 'Africa/Johannesburg'),
  state TEXT NOT NULL CHECK (state IN ('held','ready','leased','publishing','published','failed','cancelled','dead_letter')),
  idempotency_key TEXT NOT NULL UNIQUE,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 10),
  lease_token_hash TEXT,
  lease_expires_at TEXT,
  next_attempt_at TEXT,
  published_at TEXT,
  last_error_code TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(content_id, platform)
);

CREATE INDEX IF NOT EXISTS idx_schedule_due
  ON schedule_slots(state, scheduled_at, next_attempt_at, lease_expires_at);

CREATE TABLE IF NOT EXISTS worker_runs (
  id TEXT PRIMARY KEY,
  schedule_slot_id TEXT NOT NULL REFERENCES schedule_slots(id),
  worker_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('started','heartbeat','completed','failed','abandoned')),
  started_at TEXT NOT NULL,
  heartbeat_at TEXT,
  finished_at TEXT,
  error_code TEXT
);

CREATE INDEX IF NOT EXISTS idx_worker_runs_slot
  ON worker_runs(schedule_slot_id, started_at);

CREATE TABLE IF NOT EXISTS webhook_delivery_events (
  provider_event_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider = 'meta'),
  signature_verified INTEGER NOT NULL CHECK (signature_verified IN (0,1)),
  received_at TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL,
  processing_state TEXT NOT NULL CHECK (processing_state IN ('received','processed','ignored','failed')),
  processed_at TEXT,
  error_code TEXT
);

CREATE INDEX IF NOT EXISTS idx_webhook_received
  ON webhook_delivery_events(received_at, processing_state);

CREATE TABLE IF NOT EXISTS analytics_snapshots (
  id TEXT PRIMARY KEY,
  content_id TEXT NOT NULL REFERENCES content_items(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('facebook','instagram')),
  collected_at TEXT NOT NULL,
  source_api_version TEXT NOT NULL,
  metrics_json TEXT NOT NULL,
  UNIQUE(content_id, platform, collected_at)
);

CREATE TABLE IF NOT EXISTS backup_records (
  id TEXT PRIMARY KEY,
  backup_uri TEXT NOT NULL,
  storage_provider TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  byte_length INTEGER NOT NULL CHECK (byte_length > 0),
  encryption_key_reference TEXT NOT NULL,
  created_at TEXT NOT NULL,
  verified_at TEXT,
  restore_tested_at TEXT,
  restore_test_sha256 TEXT
);

CREATE TABLE IF NOT EXISTS audit_chain (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  actor TEXT NOT NULL,
  event_type TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT,
  payload_sha256 TEXT,
  previous_hash TEXT NOT NULL,
  event_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_audit_chain_created
  ON audit_chain(created_at, sequence);

-- Audit records are append-only; the application verifies event_hash before insert.
CREATE TRIGGER IF NOT EXISTS audit_chain_no_update
BEFORE UPDATE ON audit_chain
BEGIN
  SELECT RAISE(ABORT, 'audit_chain is append-only');
END;

CREATE TRIGGER IF NOT EXISTS audit_chain_no_delete
BEFORE DELETE ON audit_chain
BEGIN
  SELECT RAISE(ABORT, 'audit_chain is append-only');
END;

-- A schedule cannot become ready or start dispatch without a current signed
-- approval record and a rights record for the exact media evidence.
CREATE TRIGGER IF NOT EXISTS schedule_requires_approval_insert
BEFORE INSERT ON schedule_slots
WHEN NEW.state IN ('ready','leased','publishing')
AND NOT EXISTS (
  SELECT 1
  FROM content_items ci
  JOIN content_revisions cr ON cr.content_id = ci.id
   AND cr.revision = (SELECT MAX(revision) FROM content_revisions WHERE content_id = ci.id)
  JOIN approval_receipts ar
    ON ar.content_id = ci.id
   AND ar.platform = NEW.platform
   AND ar.payload_sha256 = cr.payload_sha256
   AND ar.decision = 'approved'
   AND ar.revoked_at IS NULL
   AND (ar.expires_at IS NULL OR ar.expires_at > CURRENT_TIMESTAMP)
  JOIN media_assets ma ON ma.media_sha256 = ci.media_sha256
  JOIN media_rights_evidence mre
    ON mre.media_sha256 = ma.media_sha256
   AND mre.evidence_sha256 = ar.rights_evidence_sha256
   AND mre.rights_status IN ('owned','licensed','public_domain')
   AND mre.revoked_at IS NULL
   AND (mre.expires_at IS NULL OR mre.expires_at > CURRENT_TIMESTAMP)
  JOIN content_targets ct
    ON ct.content_id = ci.id
   AND ct.platform = NEW.platform
   AND ct.status = 'approved'
  WHERE ci.id = NEW.content_id
    AND ci.status IN ('approved','scheduled')
    AND EXISTS (
      SELECT 1 FROM meta_connections mc
      WHERE mc.provider = 'meta'
        AND mc.status = 'verified'
        AND mc.identity_verified_at IS NOT NULL
        AND mc.permissions_verified_at IS NOT NULL
        AND (
          (NEW.platform = 'facebook' AND mc.page_id = ct.account_id)
          OR
          (NEW.platform = 'instagram' AND mc.instagram_business_account_id = ct.account_id)
        )
    )
)
BEGIN
  SELECT RAISE(ABORT, 'schedule blocked: current approval and media rights evidence required');
END;

CREATE TRIGGER IF NOT EXISTS schedule_requires_approval_update
BEFORE UPDATE OF state ON schedule_slots
WHEN NEW.state IN ('ready','leased','publishing')
AND NOT EXISTS (
  SELECT 1
  FROM content_items ci
  JOIN content_revisions cr ON cr.content_id = ci.id
  JOIN approval_receipts ar
    ON ar.content_id = ci.id
   AND ar.platform = NEW.platform
   AND ar.payload_sha256 = cr.payload_sha256
   AND ar.decision = 'approved'
   AND ar.revoked_at IS NULL
   AND (ar.expires_at IS NULL OR ar.expires_at > CURRENT_TIMESTAMP)
  JOIN media_assets ma ON ma.media_sha256 = ci.media_sha256
  JOIN media_rights_evidence mre
    ON mre.media_sha256 = ma.media_sha256
   AND mre.evidence_sha256 = ar.rights_evidence_sha256
   AND mre.rights_status IN ('owned','licensed','public_domain')
   AND mre.revoked_at IS NULL
   AND (mre.expires_at IS NULL OR mre.expires_at > CURRENT_TIMESTAMP)
  WHERE ci.id = NEW.content_id
)
BEGIN
  SELECT RAISE(ABORT, 'dispatch blocked: current approval and media rights evidence required');
END;
