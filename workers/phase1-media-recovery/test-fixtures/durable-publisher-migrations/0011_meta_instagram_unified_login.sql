-- Isolated storage for Meta Instagram API with Unified Login.
-- Never stores the Business Integration System User Access Token in plaintext.
CREATE TABLE IF NOT EXISTS meta_instagram_unified_states (
  state_hash TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  redirect_uri TEXT NOT NULL,
  initiating_subject TEXT NOT NULL,
  config_id TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_meta_ig_unified_states_expiry
  ON meta_instagram_unified_states(expires_at, consumed_at);

CREATE TABLE IF NOT EXISTS meta_instagram_unified_connections (
  id TEXT NOT NULL,
  client_business_id TEXT NOT NULL,
  instagram_account_id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  config_id TEXT NOT NULL,
  granted_permissions_json TEXT NOT NULL DEFAULT '[]',
  access_token_ciphertext TEXT NOT NULL,
  access_token_nonce TEXT NOT NULL,
  token_expires_at TEXT,
  identity_verified_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_meta_ig_unified_connections_updated
  ON meta_instagram_unified_connections(updated_at DESC);
