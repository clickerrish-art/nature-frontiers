-- Facebook Reels upload/finish checkpoints are separate from Instagram's
-- container phases. This table makes each non-idempotent provider boundary
-- explicit without widening the legacy publication_attempts CHECK constraint.
CREATE TABLE IF NOT EXISTS facebook_reel_progress (
  reservation_id TEXT PRIMARY KEY REFERENCES publication_attempts(id) ON DELETE CASCADE,
  content_id TEXT NOT NULL REFERENCES content_items(id),
  page_id TEXT NOT NULL,
  video_id TEXT NOT NULL,
  media_sha256 TEXT NOT NULL CHECK (length(media_sha256) = 64),
  phase TEXT NOT NULL CHECK (phase IN (
    'upload_pending','uploaded','finish_pending','published_unverified','verified','ambiguous'
  )),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_facebook_reel_progress_content
  ON facebook_reel_progress(content_id, updated_at);
