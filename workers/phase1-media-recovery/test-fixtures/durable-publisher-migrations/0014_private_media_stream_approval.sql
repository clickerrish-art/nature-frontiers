PRAGMA foreign_keys = ON;

-- Approval is immutable and bound to the exact editorial plan and source bytes.
-- The retrieval route accepts only this owner-approved tuple.
CREATE TABLE IF NOT EXISTS licensed_stock_reel_approvals (
  id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL REFERENCES licensed_stock_reel_plans(id),
  asset_id TEXT NOT NULL REFERENCES licensed_stock_assets(id),
  plan_sha256 TEXT NOT NULL CHECK (length(plan_sha256) = 64),
  media_sha256 TEXT NOT NULL CHECK (length(media_sha256) = 64),
  approval_status TEXT NOT NULL CHECK (approval_status IN ('approved','revoked')),
  approved_by TEXT NOT NULL,
  approved_at TEXT NOT NULL,
  UNIQUE(plan_id, plan_sha256, media_sha256)
);
CREATE INDEX IF NOT EXISTS idx_stock_reel_approvals_exact
  ON licensed_stock_reel_approvals(asset_id, plan_id, approval_status, approved_at);

-- A nonce is consumed before R2 access. A repeated signed request is rejected
-- even if the first attempt failed after authentication.
CREATE TABLE IF NOT EXISTS private_media_stream_nonces (
  nonce_sha256 TEXT PRIMARY KEY CHECK (length(nonce_sha256) = 64),
  asset_id TEXT NOT NULL REFERENCES licensed_stock_assets(id),
  plan_id TEXT NOT NULL REFERENCES licensed_stock_reel_plans(id),
  media_sha256 TEXT NOT NULL CHECK (length(media_sha256) = 64),
  expires_at TEXT NOT NULL,
  consumed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_private_media_stream_nonces_expiry
  ON private_media_stream_nonces(expires_at);
