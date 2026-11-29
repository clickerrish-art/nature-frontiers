-- Bind every durable review and publication attempt to the exact caption,
-- media bytes and destination account. Existing rows remain unapproved until
-- the missing caption hash is explicitly recorded by the owner/reviewer flow.
ALTER TABLE content_items ADD COLUMN caption_sha256 TEXT;
ALTER TABLE approvals ADD COLUMN caption_sha256 TEXT;
ALTER TABLE review_evidence ADD COLUMN caption_sha256 TEXT;
ALTER TABLE publication_attempts ADD COLUMN caption_sha256 TEXT;
ALTER TABLE publication_attempts ADD COLUMN media_sha256 TEXT;
ALTER TABLE publication_attempts ADD COLUMN account_id TEXT;

CREATE INDEX IF NOT EXISTS idx_attempt_exact_payload
  ON publication_attempts(content_id, platform, caption_sha256, media_sha256, account_id);
