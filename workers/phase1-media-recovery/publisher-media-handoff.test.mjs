import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { loadApprovedPublisherMedia, prepareWorkerPublisherAdapter, dispatchWorkerPublisherAdapter } from "./publisher-media-handoff.js";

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


const PNG_BYTES = new Uint8Array(Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64"
));
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

function eligibleFixture({ bytes = PNG_BYTES, platforms = ["facebook"], expiresAt = null } = {}) {
  const mediaSha256 = digest(PNG_BYTES);
  const rightsEvidenceSha256 = "c".repeat(64);
  const job = {
    id: "11111111-1111-4111-8111-111111111111",
    content_id: "22222222-2222-4222-8222-222222222222",
    platform: "facebook",
    status: "approved",
    plan_only: 1,
    approval_receipt_id: "33333333-3333-4333-8333-333333333333",
    source_payload_sha256: "b".repeat(64),
    payload_sha256: "d".repeat(64),
    rights_evidence_sha256: rightsEvidenceSha256,
    payload_json: JSON.stringify({
      contentType: "feed_post",
      caption: "Synthetic local media handoff fixture",
      mediaSha256
    })
  };
  const row = {
    storage_provider: "r2",
    object_key: "private-media/fixture/one-pixel.png",
    mime_type: "image/png",
    byte_length: PNG_BYTES.byteLength,
    validation_status: "passed",
    rights_status: "licensed",
    evidence_sha256: rightsEvidenceSha256,
    permitted_platforms_json: JSON.stringify(platforms),
    permitted_uses_json: JSON.stringify(["social_media"]),
    revoked_at: null,
    expires_at: expiresAt
  };
  let bucketReads = 0;
  const db = {
    prepare(query) {
      assert.match(query, /JOIN approval_receipts ar/);
      assert.match(query, /ar\.rights_evidence_sha256=mre\.evidence_sha256/);
      return {
        bind(...values) {
          assert.deepEqual(values, [
            job.approval_receipt_id,
            job.content_id,
            job.platform,
            job.source_payload_sha256,
            mediaSha256,
            rightsEvidenceSha256
          ]);
          return this;
        },
        async first() { return row; }
      };
    }
  };
  const bucket = {
    async get(key) {
      bucketReads++;
      assert.equal(key, row.object_key);
      return {
        size: bytes.byteLength,
        async arrayBuffer() {
          return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        }
      };
    }
  };
  const createImageBitmapImpl = async blob => {
    assert.equal(blob.type, "image/png");
    return { width: 1, height: 1, close() {} };
  };
  return { job, row, db, bucket, createImageBitmapImpl, get bucketReads() { return bucketReads; }, mediaSha256 };
}

test("approved private R2 media is hash-checked, fully decoded, and prepared without dispatch", async () => {
  const fixture = eligibleFixture();
  const media = await loadApprovedPublisherMedia({
    db: fixture.db,
    bucket: fixture.bucket,
    job: fixture.job,
    createImageBitmapImpl: fixture.createImageBitmapImpl
  });

  assert.equal(fixture.bucketReads, 1);
  assert.equal(media.verified, true);
  assert.equal(media.storage, "private-r2");
  assert.equal(media.sha256, fixture.mediaSha256);
  assert.equal(media.byteLength, PNG_BYTES.byteLength);
  assert.equal(media.inspection.format, "png");
  assert.equal(media.inspection.decoded, false);
  assert.equal(media.decode.decoded, true);
  assert.equal(media.decode.method, "createImageBitmap");

  const prepared = prepareWorkerPublisherAdapter({ job: fixture.job, media });
  assert.equal(prepared.status, "PREPARED_NOT_DISPATCHED");
  assert.equal(prepared.adapterId, "meta-facebook-page-feed-worker-v1");
  assert.equal(prepared.media.sha256, fixture.mediaSha256);
  assert.equal(prepared.media.decode.decoded, true);
  assert.equal(prepared.dispatchEnabled, false);
  assert.equal(prepared.providerMutation, false);
  assert.throws(
    () => dispatchWorkerPublisherAdapter({ prepared }),
    error => error.code === "PROVIDER_DISPATCH_DISABLED" && error.status === 403
  );
});

test("private R2 byte corruption is rejected before any media decoder is called", async () => {
  const corrupted = new Uint8Array(PNG_BYTES);
  corrupted[corrupted.length - 1] ^= 0x01;
  const fixture = eligibleFixture({ bytes: corrupted });
  let decoderCalls = 0;

  await assert.rejects(
    loadApprovedPublisherMedia({
      db: fixture.db,
      bucket: fixture.bucket,
      job: fixture.job,
      createImageBitmapImpl: async () => {
        decoderCalls++;
        return { width: 1, height: 1, close() {} };
      }
    }),
    error => error.code === "MEDIA_SHA256_MISMATCH" && error.status === 409
  );
  assert.equal(fixture.bucketReads, 1);
  assert.equal(decoderCalls, 0);
});

test("media handoff rejects rights that do not authorize the selected platform before R2 access", async () => {
  const fixture = eligibleFixture({ platforms: ["instagram"] });
  await assert.rejects(
    loadApprovedPublisherMedia({
      db: fixture.db,
      bucket: fixture.bucket,
      job: fixture.job,
      createImageBitmapImpl: fixture.createImageBitmapImpl
    }),
    error => error.code === "MEDIA_RIGHTS_SCOPE_MISMATCH" && error.status === 403
  );
  assert.equal(fixture.bucketReads, 0);
});

test("media handoff rejects expired rights before R2 access", async () => {
  const fixture = eligibleFixture({ expiresAt: new Date(Date.now() - 1000).toISOString() });
  await assert.rejects(
    loadApprovedPublisherMedia({
      db: fixture.db,
      bucket: fixture.bucket,
      job: fixture.job,
      createImageBitmapImpl: fixture.createImageBitmapImpl
    }),
    error => error.code === "MEDIA_ASSET_NOT_ELIGIBLE" && error.status === 409
  );
  assert.equal(fixture.bucketReads, 0);
});
