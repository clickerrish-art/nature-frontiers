PRAGMA foreign_keys = ON;

-- Licensed third-party stock footage is deliberately isolated from original-media provenance.
-- This migration is additive and must only be rehearsed on disposable local D1 before any deployment.
CREATE TABLE IF NOT EXISTS licensed_stock_assets (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider = 'pexels'),
  provider_asset_id TEXT NOT NULL,
  source_url TEXT NOT NULL,
  creator_name TEXT NOT NULL,
  creator_profile_url TEXT NOT NULL,
  license_url TEXT NOT NULL CHECK (license_url = 'https://www.pexels.com/license/'),
  license_checked_at TEXT NOT NULL,
  download_url TEXT NOT NULL,
  rights_status TEXT NOT NULL DEFAULT 'pending' CHECK (rights_status IN ('pending','licensed','rejected')),
  rights_verified_by TEXT,
  rights_verified_at TEXT,
  rights_note TEXT,
  rights_evidence_sha256 TEXT CHECK (rights_evidence_sha256 IS NULL OR length(rights_evidence_sha256) = 64),
  asset_status TEXT NOT NULL DEFAULT 'registered' CHECK (asset_status IN ('registered','downloaded')),
  inspection_status TEXT NOT NULL DEFAULT 'pending' CHECK (inspection_status IN ('pending','passed','failed')),
  storage_key TEXT,
  media_sha256 TEXT,
  byte_length INTEGER CHECK (byte_length IS NULL OR byte_length BETWEEN 1 AND 41943040),
  mime_type TEXT,
  width REAL,
  height REAL,
  duration_seconds REAL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(provider, provider_asset_id),
  CHECK ((rights_status = 'licensed' AND rights_verified_by IS NOT NULL AND rights_verified_at IS NOT NULL) OR rights_status <> 'licensed'),
  CHECK (media_sha256 IS NULL OR length(media_sha256) = 64)
);

CREATE TABLE IF NOT EXISTS licensed_stock_events (
  id TEXT PRIMARY KEY,
  asset_id TEXT NOT NULL REFERENCES licensed_stock_assets(id),
  event_type TEXT NOT NULL,
  actor TEXT NOT NULL,
  details_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_licensed_stock_events_asset ON licensed_stock_events(asset_id, created_at);

CREATE TABLE IF NOT EXISTS licensed_stock_reel_plans (
  id TEXT PRIMARY KEY,
  asset_id TEXT NOT NULL REFERENCES licensed_stock_assets(id),
  plan_json TEXT NOT NULL,
  plan_sha256 TEXT NOT NULL CHECK (length(plan_sha256) = 64),
  status TEXT NOT NULL CHECK (status IN ('plan_only','rendered','rejected')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_licensed_stock_reel_plans_asset ON licensed_stock_reel_plans(asset_id, created_at);
