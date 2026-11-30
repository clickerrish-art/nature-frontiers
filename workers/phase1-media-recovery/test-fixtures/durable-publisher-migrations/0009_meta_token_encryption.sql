-- Encrypted Meta Page-token storage for the authenticated OAuth connection flow.
-- Tokens are encrypted by the Worker with NF_META_TOKEN_ENCRYPTION_KEY before D1 storage.
ALTER TABLE meta_connections ADD COLUMN access_token_ciphertext TEXT;
ALTER TABLE meta_connections ADD COLUMN access_token_nonce TEXT;
ALTER TABLE meta_connections ADD COLUMN token_key_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE meta_connections ADD COLUMN instagram_identity_verified_at TEXT;
ALTER TABLE meta_connections ADD COLUMN page_tasks_json TEXT NOT NULL DEFAULT '[]';
