-- Durable provider audit and Meta circuit-breaker state. This migration is additive;
-- it does not enable publishing or alter existing reservations.
CREATE TABLE IF NOT EXISTS publisher_provider_audit (
  id TEXT PRIMARY KEY,
  correlation_id TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('provider.request','provider.response','provider.ambiguous')),
  reservation_id TEXT NOT NULL REFERENCES publication_attempts(id),
  content_id TEXT NOT NULL REFERENCES content_items(id),
  platform TEXT NOT NULL CHECK (platform IN ('facebook','instagram')),
  account_id TEXT NOT NULL,
  request_sha256 TEXT,
  http_status INTEGER,
  provider_object_id TEXT,
  error_code TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(correlation_id, event_type)
);
CREATE INDEX IF NOT EXISTS idx_publisher_provider_audit_reservation
  ON publisher_provider_audit(reservation_id, created_at);

CREATE TABLE IF NOT EXISTS publisher_circuit_breaker (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  is_open INTEGER NOT NULL CHECK (is_open IN (0,1)),
  reason TEXT,
  opened_at TEXT,
  opened_by TEXT,
  closed_at TEXT,
  closed_by TEXT,
  updated_at TEXT NOT NULL
);
