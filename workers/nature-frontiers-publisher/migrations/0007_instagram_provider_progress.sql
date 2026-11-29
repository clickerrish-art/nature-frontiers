-- Persist Instagram container and publish phases with the shared attempt.
-- Legacy attempts are intentionally unknown and cannot be resumed automatically.
ALTER TABLE publication_attempts
  ADD COLUMN provider_phase TEXT NOT NULL DEFAULT 'legacy_unknown'
  CHECK (provider_phase IN ('legacy_unknown','reserved','container_creating','container_created','publishing'));
ALTER TABLE publication_attempts ADD COLUMN provider_container_id TEXT;
