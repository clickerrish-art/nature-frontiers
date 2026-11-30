PRAGMA foreign_keys = ON;

-- Temporary R2 objects are eligible for deletion only after a persisted,
-- server-observed successful Facebook Graph API terminal status and 30 minutes.
-- No user-facing route may write these receipts.
CREATE TABLE IF NOT EXISTS temporary_media_publication_receipts (
  id TEXT PRIMARY KEY,
  asset_id TEXT NOT NULL REFERENCES licensed_stock_assets(id),
  platform TEXT NOT NULL CHECK (platform = 'facebook'),
  graph_media_id TEXT NOT NULL,
  graph_status TEXT NOT NULL CHECK (graph_status IN ('PUBLISHED','FINISHED')),
  graph_response_sha256 TEXT NOT NULL CHECK (length(graph_response_sha256) = 64),
  storage_key TEXT NOT NULL,
  media_sha256 TEXT NOT NULL CHECK (length(media_sha256) = 64),
  confirmed_at TEXT NOT NULL,
  delete_after TEXT NOT NULL,
  cleanup_status TEXT NOT NULL DEFAULT 'pending' CHECK (cleanup_status IN ('pending','deleting','deleted')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_attempt_at TEXT NOT NULL,
  lease_token TEXT,
  lease_until TEXT,
  deleted_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(platform, graph_media_id),
  UNIQUE(asset_id, platform),
  CHECK (delete_after >= confirmed_at)
);
CREATE INDEX IF NOT EXISTS idx_temp_media_cleanup_due
  ON temporary_media_publication_receipts(cleanup_status, delete_after, next_attempt_at);

-- Retain the source/provenance row after temporary object deletion.
ALTER TABLE licensed_stock_assets ADD COLUMN storage_deleted_at TEXT;
