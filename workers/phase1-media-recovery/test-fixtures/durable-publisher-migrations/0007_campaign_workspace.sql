-- Additive campaign workspace support. Existing content remains unassigned (NULL).
-- Campaigns are archived, never deleted. Commercial/disclosure defaults remain false.

CREATE TABLE IF NOT EXISTS campaigns (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 2 AND 160),
  description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 2000),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','archived')),
  commercial INTEGER NOT NULL DEFAULT 0 CHECK (commercial IN (0,1)),
  disclosure_required INTEGER NOT NULL DEFAULT 0 CHECK (disclosure_required IN (0,1)),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

ALTER TABLE content_items ADD COLUMN campaign_id TEXT REFERENCES campaigns(id);
ALTER TABLE content_revisions ADD COLUMN campaign_id TEXT REFERENCES campaigns(id);

CREATE INDEX IF NOT EXISTS idx_campaign_status_updated
  ON campaigns(status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_content_campaign
  ON content_items(campaign_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_revision_campaign
  ON content_revisions(campaign_id, content_id, revision);

CREATE TRIGGER IF NOT EXISTS campaigns_no_delete
BEFORE DELETE ON campaigns
BEGIN SELECT RAISE(ABORT, 'campaign records are archived, never deleted'); END;

CREATE TRIGGER IF NOT EXISTS campaigns_audit_insert
AFTER INSERT ON campaigns
BEGIN
  INSERT INTO audit_events(id,event_type,content_id,actor,details_json,created_at)
  VALUES(lower(hex(randomblob(16))),'campaign.created',NULL,NEW.created_by,
    json_object('campaignId',NEW.id,'name',NEW.name,'commercial',NEW.commercial,'disclosureRequired',NEW.disclosure_required),NEW.created_at);
END;
