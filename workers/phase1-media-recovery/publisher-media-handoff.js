/**
 * Worker-native, read-only media handoff and publisher adapter preparation.
 *
 * This module deliberately has no provider URLs, credentials, fetch calls, or
 * dispatch implementation. It reads a rights-bound R2 object, verifies its
 * exact bytes, and returns a prepared in-memory payload. Dispatch is denied.
 */
import { inspectWorkerMedia } from "./media-inspection.js";
import { decodeApprovedMedia } from "./media-runtime-validation.js";
const SHA256 = /^[a-f0-9]{64}$/;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_VIDEO_BYTES = 40 * 1024 * 1024;
const MIME_BY_KIND = Object.freeze({
  "facebook:feed_post": new Set(["image/jpeg", "image/png", "image/webp"]),
  "instagram:feed_post": new Set(["image/jpeg"]),
  "facebook:reel": new Set(["video/mp4"]),
  "instagram:reel": new Set(["video/mp4"])
});
const ADAPTER_IDS = Object.freeze({
  "facebook:feed_post": "meta-facebook-page-feed-worker-v1",
  "facebook:reel": "meta-facebook-page-reel-worker-v1",
  "instagram:feed_post": "meta-instagram-feed-image-worker-v1",
  "instagram:reel": "meta-instagram-reel-worker-v1"
});
const fail = (code, message, status = 409) => Object.assign(new Error(message), { code, status });
const sha256 = async bytes => [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
  .map(value => value.toString(16).padStart(2, "0")).join("");

function parseJsonArray(value, label) {
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed) || parsed.some(item => typeof item !== "string")) throw new Error();
    return parsed;
  } catch {
    throw fail("MEDIA_RIGHTS_INVALID", label + " is not a valid string array");
  }
}

function mediaKind(platform, contentType) {
  const key = platform + ":" + contentType;
  if (!MIME_BY_KIND[key]) throw fail("ADAPTER_UNSUPPORTED", "No Worker-native adapter exists for this destination and content type");
  return key;
}

/**
 * Load exactly the media object pinned by the approved plan from private R2.
 * This function performs read-only D1/R2 operations and never contacts Meta.
 */
export async function loadApprovedPublisherMedia({ db, bucket, job, maxBytes, mediaBinding, imageDecoder, createImageBitmapImpl } = {}) {
  if (!db?.prepare || typeof bucket?.get !== "function") {
    throw fail("MEDIA_STORAGE_UNAVAILABLE", "Read-only D1 and private R2 bindings are required", 503);
  }
  if (!job || job.plan_only !== 1 || !["approved", "leased", "attempt_reserved"].includes(job.status)) {
    throw fail("JOB_NOT_APPROVED", "A plan-only job with current owner approval is required");
  }

  let payload;
  try { payload = JSON.parse(job.payload_json); }
  catch { throw fail("JOB_PAYLOAD_INVALID", "Publisher job payload is invalid"); }

  const platform = job.platform;
  const contentType = payload.contentType;
  const key = mediaKind(platform, contentType);
  const expectedHash = payload.mediaSha256;
  const rightsHash = job.rights_evidence_sha256;
  if (!SHA256.test(expectedHash || "") || !SHA256.test(rightsHash || "")) {
    throw fail("MEDIA_HASH_INVALID", "Exact media and rights SHA-256 values are required");
  }

  const row = await db.prepare(
    "SELECT ma.storage_provider,ma.object_key,ma.mime_type,ma.byte_length,ma.validation_status," +
    "mre.rights_status,mre.evidence_sha256,mre.permitted_platforms_json,mre.permitted_uses_json,mre.revoked_at,mre.expires_at " +
    "FROM media_assets ma JOIN media_rights_evidence mre ON mre.media_sha256=ma.media_sha256 " +
    "JOIN approval_receipts ar ON ar.id=? AND ar.content_id=? AND ar.platform=? AND ar.decision='approved' " +
    "AND ar.payload_sha256=? AND ar.rights_evidence_sha256=mre.evidence_sha256 AND ar.revoked_at IS NULL " +
    "AND (ar.expires_at IS NULL OR ar.expires_at>CURRENT_TIMESTAMP) " +
    "WHERE ma.media_sha256=? AND mre.evidence_sha256=? AND ma.validation_status='passed' " +
    "AND mre.rights_status IN ('owned','licensed','public_domain') AND mre.revoked_at IS NULL " +
    "AND (mre.expires_at IS NULL OR mre.expires_at>CURRENT_TIMESTAMP) LIMIT 1"
  ).bind(job.approval_receipt_id, job.content_id, job.platform, job.source_payload_sha256, expectedHash, rightsHash).first();

  const expired = row?.expires_at != null && (!Number.isFinite(Date.parse(row.expires_at)) || Date.parse(row.expires_at) <= Date.now());
  if (!row || row.validation_status !== "passed" || !["owned", "licensed", "public_domain"].includes(row.rights_status) ||
      row.revoked_at != null || expired || row.storage_provider !== "r2" || typeof row.object_key !== "string" ||
      !row.object_key || row.object_key.length > 1024 || row.object_key.startsWith("/") ||
      row.object_key.split("/").some(part => !part || part === "." || part === "..")) {
    throw fail("MEDIA_ASSET_NOT_ELIGIBLE", "A validated, rights-current private R2 media asset is required");
  }
  if (row.evidence_sha256 !== rightsHash) throw fail("MEDIA_RIGHTS_HASH_MISMATCH", "Rights evidence hash does not match the approved job");
  const platforms = parseJsonArray(row.permitted_platforms_json, "Permitted platforms");
  const uses = parseJsonArray(row.permitted_uses_json, "Permitted uses");
  if (!platforms.includes(platform) || !uses.includes("social_media")) {
    throw fail("MEDIA_RIGHTS_SCOPE_MISMATCH", "Rights evidence does not authorize this destination and social-media use", 403);
  }

  const allowedMimes = MIME_BY_KIND[key];
  if (!allowedMimes.has(String(row.mime_type || "").toLowerCase())) {
    throw fail("MEDIA_MIME_MISMATCH", "Stored media MIME type is not supported by this adapter");
  }
  const limit = maxBytes ?? (contentType === "reel" ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES);
  if (!Number.isSafeInteger(row.byte_length) || row.byte_length < 1 || row.byte_length > limit) {
    throw fail("MEDIA_SIZE_INVALID", "Registered media byte length is outside the permitted limit", 413);
  }

  const object = await bucket.get(row.object_key);
  if (!object) throw fail("MEDIA_OBJECT_MISSING", "The exact private R2 media object is missing", 404);
  if (object.size !== undefined && object.size !== row.byte_length) {
    throw fail("MEDIA_SIZE_MISMATCH", "R2 object size does not match the D1 media manifest");
  }
  if (typeof object.arrayBuffer !== "function") throw fail("MEDIA_BODY_UNAVAILABLE", "R2 object body is unavailable", 503);
  const bytes = new Uint8Array(await object.arrayBuffer());
  if (bytes.byteLength !== row.byte_length || bytes.byteLength > limit) {
    throw fail("MEDIA_SIZE_MISMATCH", "Retrieved media byte length does not match the registered manifest");
  }
  const actualHash = await sha256(bytes);
  if (actualHash !== expectedHash) throw fail("MEDIA_SHA256_MISMATCH", "Retrieved R2 bytes do not match the exact approved media SHA-256");
  let inspection;
  try { inspection = inspectWorkerMedia(bytes, { platform, contentType, mimeType: row.mime_type }); }
  catch (error) { throw fail(error.code || "MEDIA_INSPECTION_FAILED", error.message || "Media bytes failed Worker-native inspection"); }
  const decode = await decodeApprovedMedia({ bytes, mimeType: row.mime_type, inspection, mediaBinding, imageDecoder, createImageBitmapImpl });

  return Object.freeze({
    bytes,
    byteLength: bytes.byteLength,
    mimeType: row.mime_type,
    sha256: actualHash,
    objectKey: row.object_key,
    rightsEvidenceSha256: rightsHash,
    platform,
    contentType,
    adapterId: ADAPTER_IDS[key],
    verified: true,
    inspection,
    decode,
    storage: "private-r2",
    providerMutation: false
  });
}

/**
 * Build a Worker-native adapter preparation result. No HTTP request is made.
 * Full image decoding or full video segment transcoding is required before preparation.
 */
export function prepareWorkerPublisherAdapter({ job, media } = {}) {
  if (!job || job.plan_only !== 1 || !["approved", "leased", "attempt_reserved"].includes(job.status)) {
    throw fail("JOB_NOT_APPROVED", "Only an owner-approved plan-only job may be prepared");
  }
  const payload = JSON.parse(job.payload_json || "{}");
  const key = mediaKind(job.platform, payload.contentType);
  if (!media?.verified || !media.inspection?.validated || media.inspection.decoded !== false || media.decode?.decoded !== true || media.platform !== job.platform || media.contentType !== payload.contentType ||
      media.sha256 !== payload.mediaSha256 || media.rightsEvidenceSha256 !== job.rights_evidence_sha256 ||
      !(media.bytes instanceof Uint8Array) || media.bytes.byteLength !== media.byteLength) {
    throw fail("MEDIA_HANDOFF_MISMATCH", "Verified media bytes are not bound to this exact publisher job");
  }
  if (!MIME_BY_KIND[key].has(media.mimeType)) throw fail("MEDIA_MIME_MISMATCH", "Media MIME type does not match the selected adapter");
  return Object.freeze({
    adapterId: ADAPTER_IDS[key],
    platform: job.platform,
    contentType: payload.contentType,
    caption: payload.caption,
    scheduledAt: payload.scheduledAt,
    media: Object.freeze({
      bytes: media.bytes,
      byteLength: media.byteLength,
      mimeType: media.mimeType,
      sha256: media.sha256,
      inspection: media.inspection,
      decode: media.decode
    }),
    status: "PREPARED_NOT_DISPATCHED",
    runtime: "cloudflare-workers",
    runtimeCompatible: true,
    planOnly: true,
    dispatchEnabled: false,
    providerMutation: false
  });
}

/** A deliberate hard stop. There is no provider fetch path in this module. */
export function dispatchWorkerPublisherAdapter() {
  throw fail("PROVIDER_DISPATCH_DISABLED", "Provider dispatch is disabled for this engineering gate", 403);
}

export function workerPublisherAdapterMatrix() {
  return Object.entries(ADAPTER_IDS).map(([key, adapterId]) => {
    const [platform, contentType] = key.split(":");
    return Object.freeze({
      adapterId, platform, contentType, runtime: "cloudflare-workers",
      runtimeCompatible: true, planOnly: true, dispatchEnabled: false, providerMutation: false
    });
  });
}
