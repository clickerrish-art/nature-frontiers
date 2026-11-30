import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import publisherRehearsal from "./publisher-lifecycle-rehearsal-entry.js";
import { loadApprovedPublisherMedia, prepareWorkerPublisherAdapter, dispatchWorkerPublisherAdapter } from "./publisher-media-handoff.js";
import { createTemporaryInstagramMediaUrl, handleInstagramMediaDelivery } from "./instagram-media-delivery.js";
import { publisherAdapterMatrix, resolvePublisherAdapter } from "./publisher-adapter-registry.js";
import { workerPublisherAdapterMatrix } from "./publisher-media-handoff.js";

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


test("durable publisher prepare route reads the exact in-memory private R2 object and never dispatches", async () => {
  const mediaSha256 = digest(PNG_BYTES);
  const rightsEvidenceSha256 = "c".repeat(64);
  const approvalReceiptId = "33333333-3333-4333-8333-333333333333";
  const jobId = "11111111-1111-4111-8111-111111111111";
  const ownerId = "nf-media-route-test-owner";
  const ownerToken = "local-only-owner-token-with-more-than-thirty-two-bytes";
  const payload = {
    contentType: "feed_post",
    caption: "Synthetic route-level media preparation fixture",
    mediaSha256
  };
  const job = {
    id: jobId,
    schedule_slot_id: "44444444-4444-4444-8444-444444444444",
    content_id: "22222222-2222-4222-8222-222222222222",
    platform: "facebook",
    owner_id: ownerId,
    idempotency_key: "route-test-idempotency",
    payload_json: JSON.stringify(payload),
    payload_sha256: "d".repeat(64),
    source_payload_sha256: "b".repeat(64),
    approval_receipt_id: approvalReceiptId,
    rights_evidence_sha256: rightsEvidenceSha256,
    plan_only: 1,
    status: "approved",
    approved_by: ownerId,
    approved_at: new Date().toISOString(),
    lease_generation: 0,
    attempt_count: 0,
    max_attempts: 3,
    recovery_count: 0
  };
  const mediaRow = {
    storage_provider: "r2",
    object_key: "private-media/route-test/one-pixel.png",
    mime_type: "image/png",
    byte_length: PNG_BYTES.byteLength,
    validation_status: "passed",
    rights_status: "licensed",
    evidence_sha256: rightsEvidenceSha256,
    permitted_platforms_json: JSON.stringify(["facebook"]),
    permitted_uses_json: JSON.stringify(["social_media"]),
    revoked_at: null,
    expires_at: null
  };
  const queries = [];
  const db = {
    prepare(sql) {
      queries.push(sql);
      return {
        bind() { return this; },
        async first() {
          if (sql.includes("durable_migrations")) {
            return { durable_migrations: 4, publishing_enabled: 0, dry_run: 1, emergency_stop: 1 };
          }
          if (sql.startsWith("SELECT id,schedule_slot_id,content_id")) return job;
          if (sql.startsWith("SELECT ar.id FROM approval_receipts ar")) return { id: approvalReceiptId };
          if (sql.startsWith("SELECT ma.storage_provider")) return mediaRow;
          throw new Error("Unexpected D1 query in route test: " + sql.slice(0, 160));
        }
      };
    }
  };
  const bucketReads = [];
  const bucket = {
    async get(key) {
      bucketReads.push(key);
      return {
        size: PNG_BYTES.byteLength,
        async arrayBuffer() {
          return PNG_BYTES.buffer.slice(PNG_BYTES.byteOffset, PNG_BYTES.byteOffset + PNG_BYTES.byteLength);
        }
      };
    }
  };
  const previousDecoder = globalThis.createImageBitmap;
  const previousFetch = globalThis.fetch;
  let providerFetches = 0;
  globalThis.createImageBitmap = async blob => {
    assert.equal(blob.type, "image/png");
    return { width: 1, height: 1, close() {} };
  };
  globalThis.fetch = async () => {
    providerFetches++;
    throw new Error("Provider network access is forbidden in this test");
  };

  try {
    const env = {
      DB: db,
      MEDIA_BUCKET: bucket,
      NF_DURABLE_PUBLISHER_PLAN_ONLY: "true",
      NF_PUBLISHER_REHEARSAL_TARGET_ID: "nf-phase2-publisher-lifecycle-20261129",
      NF_PUBLISHER_REHEARSAL_OWNER_ID: ownerId,
      NF_PUBLISHER_REHEARSAL_OWNER_TOKEN: ownerToken
    };
    const request = new Request("https://publisher-rehearsal.example/api/publisher/jobs/" + jobId + "/prepare", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + ownerToken,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ expectedHash: job.payload_sha256 })
    });
    const response = await publisherRehearsal.fetch(request, env);
    const result = await response.json();

    assert.equal(response.status, 200, JSON.stringify(result));
    assert.equal(result.status, "PREPARED_NOT_DISPATCHED");
    assert.equal(result.adapterId, "meta-facebook-page-feed-worker-v1");
    assert.equal(result.media.sha256, mediaSha256);
    assert.equal(result.media.decode.decoded, true);
    assert.equal(result.planOnly, true);
    assert.equal(result.dispatchEnabled, false);
    assert.equal(result.providerMutation, false);
    assert.deepEqual(bucketReads, [mediaRow.object_key]);
    assert.equal(providerFetches, 0);
    assert.ok(queries.some(sql => sql.startsWith("SELECT ar.id FROM approval_receipts ar")));
    assert.ok(queries.some(sql => sql.startsWith("SELECT ma.storage_provider")));

    const dispatch = await publisherRehearsal.fetch(new Request(
      "https://publisher-rehearsal.example/api/publisher/jobs/" + jobId + "/dispatch",
      { method: "POST", headers: { Authorization: "Bearer " + ownerToken, "Content-Type": "application/json" }, body: "{}" }
    ), env);
    assert.equal(dispatch.status, 404);
    assert.equal(providerFetches, 0);
  } finally {
    if (previousDecoder === undefined) delete globalThis.createImageBitmap;
    else globalThis.createImageBitmap = previousDecoder;
    globalThis.fetch = previousFetch;
  }
});


const INSTAGRAM_MEDIA_BYTES = new Uint8Array(Buffer.from("synthetic-private-jpeg-fixture"));
const INSTAGRAM_MEDIA_HASH = digest(INSTAGRAM_MEDIA_BYTES);
const INSTAGRAM_JOB_ID = "55555555-5555-4555-8555-555555555555";
const INSTAGRAM_APPROVAL_ID = "66666666-6666-4666-8666-666666666666";
const INSTAGRAM_OWNER_SECRET = "local-only-instagram-media-signing-secret-32-bytes";

function instagramDeliveryFixture({ approvalCurrent = true } = {}) {
  const job = {
    id: INSTAGRAM_JOB_ID,
    platform: "instagram",
    status: "approved",
    plan_only: 1,
    payload_sha256: "d".repeat(64),
    source_payload_sha256: "b".repeat(64),
    approval_receipt_id: INSTAGRAM_APPROVAL_ID,
    rights_evidence_sha256: "c".repeat(64),
    payload_json: JSON.stringify({ contentType: "feed_post", mediaSha256: INSTAGRAM_MEDIA_HASH })
  };
  const row = {
    id: job.id,
    platform: "instagram",
    status: "approved",
    plan_only: 1,
    payload_sha256: job.payload_sha256,
    source_payload_sha256: job.source_payload_sha256,
    payload_json: job.payload_json,
    approval_receipt_id: job.approval_receipt_id,
    rights_evidence_sha256: job.rights_evidence_sha256,
    content_type: "feed_post",
    media_sha256: INSTAGRAM_MEDIA_HASH,
    storage_provider: "r2",
    object_key: "private-media/instagram/fixture.jpg",
    mime_type: "image/jpeg",
    byte_length: INSTAGRAM_MEDIA_BYTES.byteLength,
    validation_status: "passed",
    rights_status: "licensed",
    evidence_sha256: job.rights_evidence_sha256,
    permitted_platforms_json: JSON.stringify(["instagram"]),
    permitted_uses_json: JSON.stringify(["social_media"]),
    revoked_at: null,
    expires_at: null
  };
  let query = "";
  let bucketReads = 0;
  const env = {
    DB: {
      prepare(sql) {
        query = sql;
        return {
          bind() { return this; },
          async first() { return approvalCurrent ? row : null; }
        };
      }
    },
    MEDIA_BUCKET: {
      async get(key) {
        bucketReads++;
        assert.equal(key, row.object_key);
        return {
          size: INSTAGRAM_MEDIA_BYTES.byteLength,
          async arrayBuffer() {
            return INSTAGRAM_MEDIA_BYTES.buffer.slice(
              INSTAGRAM_MEDIA_BYTES.byteOffset,
              INSTAGRAM_MEDIA_BYTES.byteOffset + INSTAGRAM_MEDIA_BYTES.byteLength
            );
          }
        };
      }
    },
    MEDIA_DELIVERY_HMAC_SECRET: INSTAGRAM_OWNER_SECRET
  };
  return { job, row, env, get query() { return query; }, get bucketReads() { return bucketReads; } };
}

test("temporary Instagram media delivery rechecks the exact current approval receipt before returning bytes", async () => {
  const fixture = instagramDeliveryFixture();
  const media = {
    verified: true,
    platform: "instagram",
    contentType: "feed_post",
    mimeType: "image/jpeg",
    sha256: INSTAGRAM_MEDIA_HASH,
    objectKey: fixture.row.object_key,
    rightsEvidenceSha256: fixture.job.rights_evidence_sha256,
    decode: { decoded: true }
  };
  const signed = await createTemporaryInstagramMediaUrl({
    job: fixture.job,
    media,
    origin: "https://media.naturefrontiers.example",
    secret: INSTAGRAM_OWNER_SECRET,
    allowedHosts: ["media.naturefrontiers.example"],
    now: 1_800_000_000_000
  });
  const response = await handleInstagramMediaDelivery(
    new Request(signed.url),
    fixture.env,
    1_800_000_000_000
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Content-Type"), "image/jpeg");
  assert.equal(response.headers.get("X-NF-Media-SHA256"), INSTAGRAM_MEDIA_HASH);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), INSTAGRAM_MEDIA_BYTES);
  assert.match(fixture.query, /JOIN approval_receipts ar/);
  assert.match(fixture.query, /ar\.id=j\.approval_receipt_id/);
  assert.match(fixture.query, /ar\.payload_sha256=j\.source_payload_sha256/);
  assert.match(fixture.query, /ar\.rights_evidence_sha256=j\.rights_evidence_sha256/);
  assert.match(fixture.query, /ar\.revoked_at IS NULL/);
  assert.match(fixture.query, /ar\.expires_at IS NULL OR ar\.expires_at>CURRENT_TIMESTAMP/);
  assert.equal(fixture.bucketReads, 1);
});

test("temporary Instagram media URL is rejected after its exact approval receipt is revoked or expired", async () => {
  const fixture = instagramDeliveryFixture({ approvalCurrent: false });
  const media = {
    verified: true,
    platform: "instagram",
    contentType: "feed_post",
    mimeType: "image/jpeg",
    sha256: INSTAGRAM_MEDIA_HASH,
    objectKey: fixture.row.object_key,
    rightsEvidenceSha256: fixture.job.rights_evidence_sha256,
    decode: { decoded: true }
  };
  const signed = await createTemporaryInstagramMediaUrl({
    job: fixture.job,
    media,
    origin: "https://media.naturefrontiers.example",
    secret: INSTAGRAM_OWNER_SECRET,
    allowedHosts: ["media.naturefrontiers.example"],
    now: 1_800_000_000_000
  });
  const response = await handleInstagramMediaDelivery(
    new Request(signed.url),
    fixture.env,
    1_800_000_000_000
  );

  assert.equal(response.status, 404);
  assert.match(fixture.query, /JOIN approval_receipts ar/);
  assert.equal(fixture.bucketReads, 0, "revoked or expired approval must block R2 reads");
});


test("durable publisher adapter registry exposes all four destination formats as prepare-only", () => {
  const matrix = publisherAdapterMatrix();
  const implementationMatrix = workerPublisherAdapterMatrix();
  assert.equal(matrix.length, implementationMatrix.length);
  for (const adapter of matrix) {
    assert.equal(adapter.modulePath, "./publisher-media-handoff.js");
    const implementation = implementationMatrix.find(item =>
      item.platform === adapter.platform && item.contentType === adapter.contentType
    );
    assert.ok(implementation, "every registry entry must resolve to a Worker implementation");
    assert.equal(implementation.adapterId, adapter.adapterId);
    assert.equal(adapter.prepareExport, "prepareWorkerPublisherAdapter");
    assert.equal(adapter.dispatchExport, "dispatchWorkerPublisherAdapter");
  }
  assert.deepEqual(
    matrix.map(adapter => adapter.platform + ":" + adapter.contentType).sort(),
    ["facebook:feed_post", "facebook:reel", "instagram:feed_post", "instagram:reel"]
  );
  for (const adapter of matrix) {
    assert.equal(adapter.status, "WORKER_NATIVE_PREPARE_ONLY");
    assert.equal(adapter.runtime, "cloudflare-workers");
    assert.equal(adapter.runtimeCompatible, true);
    assert.equal(adapter.planOnly, true);
    assert.equal(adapter.dispatchEnabled, false);
    assert.equal(adapter.providerMutation, false);
    assert.equal(adapter.prepareExport, "prepareWorkerPublisherAdapter");
    assert.equal(adapter.dispatchExport, "dispatchWorkerPublisherAdapter");
  }
  assert.throws(
    () => resolvePublisherAdapter({ platform: "instagram", contentType: "story" }),
    /No approved publisher adapter/
  );
});
test("all four Facebook and Instagram adapter combinations prepare only the matching verified payload", () => {
  const cases = [
    ["facebook", "feed_post", "image/png", "meta-facebook-page-feed-worker-v1"],
    ["facebook", "reel", "video/mp4", "meta-facebook-page-reel-worker-v1"],
    ["instagram", "feed_post", "image/jpeg", "meta-instagram-feed-image-worker-v1"],
    ["instagram", "reel", "video/mp4", "meta-instagram-reel-worker-v1"]
  ];
  for (const [platform, contentType, mimeType, adapterId] of cases) {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const job = {
      platform,
      status: "approved",
      plan_only: 1,
      rights_evidence_sha256: "c".repeat(64),
      payload_json: JSON.stringify({ contentType, caption: "Synthetic adapter fixture", mediaSha256: "a".repeat(64) })
    };
    const prepared = prepareWorkerPublisherAdapter({
      job,
      media: {
        verified: true,
        platform,
        contentType,
        mimeType,
        sha256: "a".repeat(64),
        rightsEvidenceSha256: "c".repeat(64),
        bytes,
        byteLength: bytes.byteLength,
        inspection: { validated: true, decoded: false, format: "fixture" },
        decode: { decoded: true, method: "synthetic-test-decoder" }
      }
    });
    assert.equal(prepared.adapterId, adapterId);
    assert.equal(prepared.status, "PREPARED_NOT_DISPATCHED");
    assert.equal(prepared.planOnly, true);
    assert.equal(prepared.dispatchEnabled, false);
    assert.equal(prepared.providerMutation, false);
  }
});
