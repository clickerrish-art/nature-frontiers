-- Media provenance, rights and human approval history hardening.
-- Additive only. Apply to isolated staging first; never auto-apply to production.

CREATE TRIGGER IF NOT EXISTS media_assets_insert_pending
BEFORE INSERT ON media_assets
WHEN NEW.validation_status <> 'pending'
BEGIN SELECT RAISE(ABORT, 'media assets must enter pending validation'); END;

CREATE TRIGGER IF NOT EXISTS media_assets_transition_only
BEFORE UPDATE ON media_assets
WHEN
  NEW.media_sha256 IS NOT OLD.media_sha256 OR
  NEW.storage_provider IS NOT OLD.storage_provider OR
  NEW.object_key IS NOT OLD.object_key OR
  NEW.media_url IS NOT OLD.media_url OR
  NEW.mime_type IS NOT OLD.mime_type OR
  NEW.byte_length IS NOT OLD.byte_length OR
  NEW.duration_ms IS NOT OLD.duration_ms OR
  NEW.width IS NOT OLD.width OR
  NEW.height IS NOT OLD.height OR
  NEW.provenance_json IS NOT OLD.provenance_json OR
  NEW.created_at IS NOT OLD.created_at OR
  NOT (
    (OLD.validation_status = 'pending' AND NEW.validation_status IN ('passed','failed','held')) OR
    (OLD.validation_status = 'passed' AND NEW.validation_status IN ('failed','held'))
  )
BEGIN SELECT RAISE(ABORT, 'media asset metadata is immutable; only a fail-closed validation transition is allowed'); END;

CREATE TRIGGER IF NOT EXISTS media_assets_no_delete
BEFORE DELETE ON media_assets
BEGIN SELECT RAISE(ABORT, 'media asset history is immutable'); END;

CREATE TRIGGER IF NOT EXISTS media_rights_evidence_insert_guard
BEFORE INSERT ON media_rights_evidence
WHEN NEW.rights_status IN ('owned','licensed','public_domain')
AND NOT EXISTS (SELECT 1 FROM media_assets WHERE media_sha256=NEW.media_sha256 AND validation_status='passed')
BEGIN SELECT RAISE(ABORT, 'verified rights require a media asset whose bytes passed hash validation'); END;

CREATE TRIGGER IF NOT EXISTS media_rights_evidence_update_guard
BEFORE UPDATE ON media_rights_evidence
WHEN
  NEW.id IS NOT OLD.id OR NEW.media_sha256 IS NOT OLD.media_sha256 OR
  NEW.rights_status IS NOT OLD.rights_status OR NEW.rights_holder IS NOT OLD.rights_holder OR
  NEW.source_url IS NOT OLD.source_url OR NEW.license_reference IS NOT OLD.license_reference OR
  NEW.permitted_platforms_json IS NOT OLD.permitted_platforms_json OR NEW.permitted_uses_json IS NOT OLD.permitted_uses_json OR
  NEW.evidence_uri IS NOT OLD.evidence_uri OR NEW.evidence_sha256 IS NOT OLD.evidence_sha256 OR
  NEW.verified_by IS NOT OLD.verified_by OR NEW.verified_at IS NOT OLD.verified_at OR
  NEW.expires_at IS NOT OLD.expires_at OR NEW.created_at IS NOT OLD.created_at OR
  OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL OR NEW.revoked_at IS OLD.revoked_at
BEGIN SELECT RAISE(ABORT, 'media rights evidence is immutable; only one-way revocation is allowed'); END;

CREATE TRIGGER IF NOT EXISTS media_rights_evidence_no_delete
BEFORE DELETE ON media_rights_evidence
BEGIN SELECT RAISE(ABORT, 'media rights evidence history is immutable'); END;

CREATE TRIGGER IF NOT EXISTS media_rights_evidence_audit_insert
AFTER INSERT ON media_rights_evidence
BEGIN
  INSERT INTO audit_events(id,event_type,content_id,actor,details_json,created_at)
  SELECT lower(hex(randomblob(16))), 'media.rights.recorded', ci.id, NEW.verified_by,
    json_object('mediaSha256',NEW.media_sha256,'rightsStatus',NEW.rights_status,'evidenceSha256',NEW.evidence_sha256,'evidenceId',NEW.id),
    NEW.created_at FROM content_items ci WHERE ci.media_sha256=NEW.media_sha256;
END;

CREATE TRIGGER IF NOT EXISTS media_rights_evidence_audit_revoke
AFTER UPDATE OF revoked_at ON media_rights_evidence
WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
BEGIN
  INSERT INTO audit_events(id,event_type,content_id,actor,details_json,created_at)
  SELECT lower(hex(randomblob(16))), 'media.rights.revoked', ci.id, NEW.verified_by,
    json_object('mediaSha256',NEW.media_sha256,'evidenceSha256',NEW.evidence_sha256,'evidenceId',NEW.id,'revokedAt',NEW.revoked_at),
    NEW.revoked_at FROM content_items ci WHERE ci.media_sha256=NEW.media_sha256;
  UPDATE approval_receipts SET revoked_at=NEW.revoked_at
    WHERE rights_evidence_sha256=NEW.evidence_sha256 AND revoked_at IS NULL;
END;

CREATE TRIGGER IF NOT EXISTS media_asset_failed_revoke_rights
AFTER UPDATE OF validation_status ON media_assets
WHEN NEW.validation_status IN ('failed','held') AND OLD.validation_status<>NEW.validation_status
BEGIN
  UPDATE media_rights_evidence SET revoked_at=CURRENT_TIMESTAMP
    WHERE media_sha256=NEW.media_sha256 AND revoked_at IS NULL;
END;

CREATE TRIGGER IF NOT EXISTS approval_receipts_insert_guard
BEFORE INSERT ON approval_receipts
WHEN NEW.decision='approved'
AND NOT EXISTS (
  SELECT 1 FROM content_items ci
  JOIN content_revisions cr ON cr.content_id=ci.id
    AND cr.revision=(SELECT MAX(revision) FROM content_revisions WHERE content_id=ci.id)
    AND cr.payload_sha256=NEW.payload_sha256
  JOIN media_assets ma ON ma.media_sha256=ci.media_sha256 AND ma.validation_status='passed'
  JOIN media_rights_evidence mre ON mre.media_sha256=ma.media_sha256
    AND mre.evidence_sha256=NEW.rights_evidence_sha256
    AND mre.rights_status IN ('owned','licensed','public_domain')
    AND mre.revoked_at IS NULL AND (mre.expires_at IS NULL OR mre.expires_at>CURRENT_TIMESTAMP)
    AND EXISTS (SELECT 1 FROM json_each(mre.permitted_platforms_json) WHERE value=NEW.platform)
    AND EXISTS (SELECT 1 FROM json_each(mre.permitted_uses_json) WHERE value='social_media')
  WHERE ci.id=NEW.content_id
)
BEGIN SELECT RAISE(ABORT, 'approval blocked: current revision, validated media and matching unrevoked social rights are required'); END;

CREATE TRIGGER IF NOT EXISTS approval_receipts_update_guard
BEFORE UPDATE ON approval_receipts
WHEN
  NEW.id IS NOT OLD.id OR NEW.content_id IS NOT OLD.content_id OR NEW.platform IS NOT OLD.platform OR
  NEW.decision IS NOT OLD.decision OR NEW.reviewer_id IS NOT OLD.reviewer_id OR
  NEW.payload_sha256 IS NOT OLD.payload_sha256 OR NEW.rights_evidence_sha256 IS NOT OLD.rights_evidence_sha256 OR
  NEW.policy_version IS NOT OLD.policy_version OR NEW.signed_receipt IS NOT OLD.signed_receipt OR
  NEW.approved_at IS NOT OLD.approved_at OR NEW.expires_at IS NOT OLD.expires_at OR
  NEW.created_at IS NOT OLD.created_at OR OLD.revoked_at IS NOT NULL OR
  NEW.revoked_at IS NULL OR NEW.revoked_at IS OLD.revoked_at
BEGIN SELECT RAISE(ABORT, 'approval receipt is immutable; only one-way revocation is allowed'); END;

CREATE TRIGGER IF NOT EXISTS approval_receipts_no_delete
BEFORE DELETE ON approval_receipts
BEGIN SELECT RAISE(ABORT, 'approval receipt history is immutable'); END;

CREATE TRIGGER IF NOT EXISTS approval_receipts_audit_insert
AFTER INSERT ON approval_receipts
BEGIN
  INSERT INTO audit_events(id,event_type,content_id,actor,details_json,created_at)
  VALUES(lower(hex(randomblob(16))),'content.approval.recorded',NEW.content_id,NEW.reviewer_id,
    json_object('approvalId',NEW.id,'platform',NEW.platform,'decision',NEW.decision,'payloadSha256',NEW.payload_sha256,'rightsEvidenceSha256',NEW.rights_evidence_sha256,'policyVersion',NEW.policy_version),
    NEW.created_at);
END;

CREATE TRIGGER IF NOT EXISTS approval_receipts_audit_revoke
AFTER UPDATE OF revoked_at ON approval_receipts
WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
BEGIN
  INSERT INTO audit_events(id,event_type,content_id,actor,details_json,created_at)
  VALUES(lower(hex(randomblob(16))),'content.approval.revoked',NEW.content_id,NEW.reviewer_id,
    json_object('approvalId',NEW.id,'platform',NEW.platform,'payloadSha256',NEW.payload_sha256,'revokedAt',NEW.revoked_at),
    NEW.revoked_at);
  UPDATE schedule_slots SET state='held',lease_token_hash=NULL,lease_expires_at=NULL,updated_at=NEW.revoked_at
    WHERE content_id=NEW.content_id AND platform=NEW.platform AND state IN ('ready','leased');
END;

CREATE TRIGGER IF NOT EXISTS content_revision_revoke_stale_approvals
AFTER INSERT ON content_revisions
BEGIN
  UPDATE approval_receipts SET revoked_at=NEW.created_at
    WHERE content_id=NEW.content_id AND payload_sha256<>NEW.payload_sha256 AND revoked_at IS NULL;
END;

CREATE TRIGGER IF NOT EXISTS audit_events_no_update
BEFORE UPDATE ON audit_events
BEGIN SELECT RAISE(ABORT, 'audit events are append-only'); END;

CREATE TRIGGER IF NOT EXISTS audit_events_no_delete
BEFORE DELETE ON audit_events
BEGIN SELECT RAISE(ABORT, 'audit events are append-only'); END;
