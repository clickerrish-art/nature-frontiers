import assert from "node:assert/strict";
import test from "node:test";
import { loadApprovedPublisherMedia } from "./publisher-media-handoff.js";

test("publisher media handoff rechecks the exact current approval receipt before reading R2", async () => {
  let sql = "";
  let binds = [];
  let bucketReads = 0;
  const db = {
    prepare(query) {
      sql = query;
      return {
        bind(...values) {
          binds = values;
          return this;
        },
        async first() {
          return null;
        }
      };
    }
  };
  const job = {
    id: "11111111-1111-4111-8111-111111111111",
    content_id: "22222222-2222-4222-8222-222222222222",
    platform: "facebook",
    status: "approved",
    plan_only: 1,
    approval_receipt_id: "33333333-3333-4333-8333-333333333333",
    source_payload_sha256: "b".repeat(64),
    rights_evidence_sha256: "c".repeat(64),
    payload_json: JSON.stringify({
      contentType: "reel",
      mediaSha256: "a".repeat(64)
    })
  };
  const bucket = {
    async get() {
      bucketReads += 1;
      return null;
    }
  };

  await assert.rejects(
    loadApprovedPublisherMedia({ db, bucket, job }),
    error => error.code === "MEDIA_ASSET_NOT_ELIGIBLE" && error.status === 409
  );

  assert.match(sql, /JOIN approval_receipts ar/);
  assert.match(sql, /ar\.revoked_at IS NULL/);
  assert.match(sql, /ar\.payload_sha256=\?/);
  assert.match(sql, /ar\.expires_at>CURRENT_TIMESTAMP/);
  assert.deepEqual(binds, [
    job.approval_receipt_id,
    job.content_id,
    job.platform,
    job.source_payload_sha256,
    "a".repeat(64),
    job.rights_evidence_sha256
  ]);
  assert.equal(bucketReads, 0, "revoked or stale approval must be rejected before private media retrieval");
});
