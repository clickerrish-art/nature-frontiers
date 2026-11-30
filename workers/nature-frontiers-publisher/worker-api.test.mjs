import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { webcrypto, randomUUID, createHash } from "node:crypto";
import worker from "./worker.js";

const database = new DatabaseSync(":memory:");
let ownerRecoveryReadBarrier = null;
database.exec("PRAGMA foreign_keys = ON");
database.exec(readFileSync(new URL("./migrations/0001_initial_schema.sql", import.meta.url), "utf8"));
database.exec(readFileSync(new URL("./migrations/0002_meta_webhook_events.sql", import.meta.url), "utf8"));
database.exec(readFileSync(new URL("./migrations/0003_media_evidence.sql", import.meta.url), "utf8"));
database.exec(readFileSync(new URL("./migrations/0004_review_evidence.sql", import.meta.url), "utf8"));
database.exec(readFileSync(new URL("./migrations/0005_exact_caption_publication_binding.sql", import.meta.url), "utf8"));
database.exec(readFileSync(new URL("./migrations/0006_provider_audit_and_circuit_breaker.sql", import.meta.url), "utf8"));
database.exec(readFileSync(new URL("./migrations/0007_instagram_provider_progress.sql", import.meta.url), "utf8"));
database.exec(readFileSync(new URL("./migrations/0008_seed_meta_circuit_breaker_fail_closed.sql", import.meta.url), "utf8"));
database.exec(readFileSync(new URL("./migrations/0009_facebook_reel_checkpoints.sql", import.meta.url), "utf8"));
assert.equal(database.prepare("SELECT is_open FROM publisher_circuit_breaker WHERE id = 1").get().is_open, 1,
  "new publisher databases must start with the Meta circuit breaker open");

function d1Adapter(db) {
  function statement(sql, params = []) {
    return {
      bind(...values) { return statement(sql, values); },
      async first() {
        if (ownerRecoveryReadBarrier && sql === "SELECT * FROM publication_attempts WHERE id = ?" &&
            params[0] === ownerRecoveryReadBarrier.attemptId) {
          const barrier = ownerRecoveryReadBarrier;
          barrier.reads += 1;
          if (barrier.reads === 2) barrier.release();
          await barrier.promise;
        }
        return db.prepare(sql).get(...params) || null;
      },
      async all() { return { results: db.prepare(sql).all(...params) }; },
      async run() {
        const result = db.prepare(sql).run(...params);
        return { success: true, meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid || 0) } };
      },
      _run() {
        const result = db.prepare(sql).run(...params);
        return { success: true, meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid || 0) } };
      }
    };
  }
  return {
    prepare(sql) { return statement(sql); },
    async batch(statements) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const results = statements.map((item) => item._run());
        db.exec("COMMIT");
        return results;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    }
  };
}

const env = {
  DB: d1Adapter(database),
  PUBLISHER_CREATOR_SECRET: "creator-test-secret-0123456789abcdef",
  PUBLISHER_CREATOR_ID: "nf-content-creator",
  PUBLISHER_REVIEWER_SECRET: "reviewer-test-secret-0123456789abcdef",
  PUBLISHER_REVIEWER_ID: "nf-independent-reviewer",
  PUBLISHER_DISPATCH_SECRET: "publisher-test-secret-0123456789abcdef",
  PUBLISHER_DISPATCH_ID: "nf-publisher-service",
  PUBLISHER_OWNER_SECRET: "owner-test-secret-0123456789abcdef",
  PUBLISHER_OWNER_ID: "nf-owner-recovery",
  PUBLISHER_OWNER_RECOVERY_SECRET: "second-owner-test-secret-0123456789",
  PUBLISHER_OWNER_RECOVERY_ID: "nf-second-owner-recovery",
  PUBLISH_ENABLED: "false",
  PUBLISH_DRY_RUN: "true",
  PUBLISH_EMERGENCY_STOP: "true",
  META_PAGE_ID: "1431329126735709",
  META_EXPECTED_PAGE_ID: "1431329126735709",
  META_INSTAGRAM_USER_ID: "17841413164146618",
  META_EXPECTED_INSTAGRAM_USER_ID: "17841413164146618"
};

async function createToken(role, secret, actor, overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const claims = {
    role, sub: actor, aud: "nature-frontiers-publisher-api",
    iat: now, exp: now + 300, jti: randomUUID(), ...overrides
  };
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const signingInput = header + "." + payload;
  const key = await webcrypto.subtle.importKey("raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await webcrypto.subtle.sign("HMAC", key, new TextEncoder().encode(signingInput));
  return signingInput + "." + Buffer.from(signature).toString("base64url");
}

const roleTokens = {
  creator: await createToken("creator", env.PUBLISHER_CREATOR_SECRET, env.PUBLISHER_CREATOR_ID),
  reviewer: await createToken("reviewer", env.PUBLISHER_REVIEWER_SECRET, env.PUBLISHER_REVIEWER_ID),
  publisher: await createToken("publisher", env.PUBLISHER_DISPATCH_SECRET, env.PUBLISHER_DISPATCH_ID),
  owner: await createToken("owner", env.PUBLISHER_OWNER_SECRET, env.PUBLISHER_OWNER_ID),
  ownerRecovery: await createToken("owner", env.PUBLISHER_OWNER_RECOVERY_SECRET, env.PUBLISHER_OWNER_RECOVERY_ID)
};

function request(path, method = "GET", body, token = "creator") {
  const headers = {};
  if (token !== null) headers.authorization = "Bearer " + (roleTokens[token] || token);
  if (body !== undefined) headers["content-type"] = "application/json";
  return new Request("https://publisher.example" + path, {
    method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
}

async function call(path, method, body, token) {
  return worker.fetch(request(path, method, body, token), env);
}

const missingToken = await worker.fetch(request("/api/content", "GET", undefined, null), { ...env, PUBLISHER_CREATOR_SECRET: undefined });
assert.equal(missingToken.status, 503);
assert.equal((await call("/api/content", "GET", undefined, "wrong-token")).status, 401);
const nowSeconds = Math.floor(Date.now() / 1000);
const expiredCreatorToken = await createToken("creator", env.PUBLISHER_CREATOR_SECRET, env.PUBLISHER_CREATOR_ID,
  { iat: nowSeconds - 1200, exp: nowSeconds - 600 });
assert.equal((await call("/api/content", "GET", undefined, expiredCreatorToken)).status, 401);
const tamperedTokenParts = roleTokens.creator.split(".");
tamperedTokenParts[2] = (tamperedTokenParts[2][0] === "A" ? "B" : "A") + tamperedTokenParts[2].slice(1);
assert.equal((await call("/api/content", "GET", undefined, tamperedTokenParts.join("."))).status, 401);
assert.equal((await call("/api/content", "POST", { content_type: "feed_post", caption: "x", media_url: "https://cdn.example.org/x.jpg", media_sha256: "a".repeat(64) }, "reviewer")).status, 403);
assert.equal((await call("/api/content/crocodile-reel-001/approval", "POST", { decision: "approved", content_sha256: "a".repeat(64) }, "creator")).status, 403);
assert.equal((await call("/api/publication-attempts/not-an-id/reconcile", "POST", { outcome: "ambiguous" }, "publisher")).status, 404);
const duplicateIdentityConfig = await worker.fetch(request("/api/content", "GET"), {
  ...env, PUBLISHER_REVIEWER_ID: env.PUBLISHER_CREATOR_ID
});
assert.equal(duplicateIdentityConfig.status, 503);

const mediaHash = "a".repeat(64);
const caption = "A careful wildlife fact. 🐊\r\n\tFootage: Creator via Pexels.  ";
const captionHash = createHash("sha256").update(caption).digest("hex");
const created = await call("/api/content", "POST", {
  id: "crocodile-reel-001", content_type: "reel", caption,
  media_url: "https://cdn.example.org/crocodile.mp4", media_sha256: mediaHash
});
assert.equal(created.status, 201);
assert.equal((await created.json()).status, "draft");
assert.equal(database.prepare("SELECT caption FROM content_items WHERE id = ?").get("crocodile-reel-001").caption, caption,
  "caption bytes represented by the JSON string must survive D1 persistence unchanged");
for (const [id, invalidCaption] of [["empty-caption-001", ""], ["blank-caption-001", " \t\r\n "]]) {
  const invalid = await call("/api/content", "POST", {
    id, content_type: "feed_post", caption: invalidCaption,
    media_url: "https://cdn.example.org/invalid-caption.jpg", media_sha256: "d".repeat(64)
  });
  assert.equal(invalid.status, 400, "empty and whitespace-only captions must be rejected");
}
const feedAttribution = "Image: Creator via Pexels.";
const longCaption = "L".repeat(10000 - feedAttribution.length - 1) + "\n" + feedAttribution;
const longCaptionHash = createHash("sha256").update(longCaption, "utf8").digest("hex");
const longCaptionCreated = await call("/api/content", "POST", {
  id: "long-caption-001", content_type: "feed_post", caption: longCaption,
  media_url: "https://cdn.example.org/long-caption.jpg", media_sha256: "e".repeat(64)
});
assert.equal(longCaptionCreated.status, 201);
assert.equal(database.prepare("SELECT caption_sha256 FROM content_items WHERE id = ?").get("long-caption-001").caption_sha256, longCaptionHash,
  "long captions must be hashed from their exact UTF-8 bytes");
assert.equal(database.prepare("SELECT caption_sha256 FROM content_items WHERE id = ?").get("crocodile-reel-001").caption_sha256, captionHash,
  "draft creation must persist the exact caption hash used by later review and approval");
const duplicateCreate = await call("/api/content", "POST", {
  id: "crocodile-reel-001", content_type: "reel", caption,
  media_url: "https://cdn.example.org/crocodile.mp4", media_sha256: mediaHash
});
assert.equal(duplicateCreate.status, 200);
assert.equal((await duplicateCreate.json()).idempotent_replay, true);
const changedCreate = await call("/api/content", "POST", {
  id: "crocodile-reel-001", content_type: "reel", caption: caption + " changed",
  media_url: "https://cdn.example.org/crocodile.mp4", media_sha256: mediaHash
});
assert.equal(changedCreate.status, 409);

const unsafeUrl = await call("/api/content", "POST", {
  id: "bad-content-001", content_type: "reel", caption: "Unsafe URL",
  media_url: "http://127.0.0.1/video.mp4", media_sha256: "b".repeat(64)
});
assert.equal(unsafeUrl.status, 400);

const rights = await call("/api/content/crocodile-reel-001/rights", "PUT", {
  media_sha256: mediaHash, rights_status: "licensed", rights_holder: "Creator",
  source_url: "https://www.pexels.com/video/example/", license_reference: "Pexels License",
  verified_by: "forged-body-reviewer", verified_at: "2026-11-21T05:00:00.000Z"
}, "reviewer");
assert.equal(database.prepare("SELECT verified_by FROM media_rights WHERE media_sha256 = ?").get(mediaHash).verified_by, "nf-independent-reviewer");
assert.notEqual(database.prepare("SELECT verified_at FROM media_rights WHERE media_sha256 = ?").get(mediaHash).verified_at, "2026-11-21T05:00:00.000Z");
assert.equal(rights.status, 200);

const mediaEvidence = await call("/api/content/crocodile-reel-001/media-evidence", "PUT", {
  media_sha256: mediaHash, media_origin: "licensed_stock", stock_footage_used: true,
  synthetic_visuals: false, ai_generated_video: false, source_creator: "Creator",
  license_name: "Pexels License", license_evidence_url: "https://www.pexels.com/license/",
  provenance_review_passed: true, provenance_reviewer: "forged-body-reviewer",
  provenance_reviewed_at: "2026-11-21T05:05:00.000Z",
  on_screen_disclosure_text: "Licensed stock footage — illustrative, not a Nature Frontiers field recording.",
  on_screen_disclosure_media_sha256: mediaHash, caption_attribution: "Footage: Creator via Pexels."
}, "reviewer");
assert.equal(database.prepare("SELECT provenance_reviewer FROM media_evidence WHERE media_sha256 = ?").get(mediaHash).provenance_reviewer, "nf-independent-reviewer");
assert.notEqual(database.prepare("SELECT provenance_reviewed_at FROM media_evidence WHERE media_sha256 = ?").get(mediaHash).provenance_reviewed_at, "2026-11-21T05:05:00.000Z");
assert.equal(mediaEvidence.status, 200);

const missingDisclosureHash = await call("/api/content/crocodile-reel-001/media-evidence", "PUT", {
  media_sha256: mediaHash, media_origin: "licensed_stock", stock_footage_used: true,
  synthetic_visuals: false, ai_generated_video: false, source_creator: "Creator",
  license_name: "Pexels License", license_evidence_url: "https://www.pexels.com/license/",
  provenance_review_passed: true, provenance_reviewer: "forged-body-reviewer",
  provenance_reviewed_at: "2026-11-21T05:05:00.000Z",
  on_screen_disclosure_text: "Licensed stock footage — illustrative.",
  on_screen_disclosure_media_sha256: "f".repeat(64), caption_attribution: "Footage: Creator via Pexels."
}, "reviewer");
assert.equal(missingDisclosureHash.status, 400);

const mismatchedRights = await call("/api/content/crocodile-reel-001/rights", "PUT", {
  media_sha256: "f".repeat(64), rights_status: "licensed", rights_holder: "Creator",
  source_url: "https://www.pexels.com/video/example/", license_reference: "Pexels License",
  verified_by: "forged-body-reviewer", verified_at: "2026-11-21T05:00:00.000Z"
}, "reviewer");
assert.equal(mismatchedRights.status, 400);

const reviewMissing = await call("/api/content/crocodile-reel-001/submit-review", "POST", {});
assert.equal(reviewMissing.status, 409);

const reviewBody = {
  content_sha256: mediaHash, caption_sha256: captionHash, reviewer: "forged-body-reviewer", reviewed_at: "2026-11-21T05:10:00.000Z",
  human_review_confirmed: true, content_accuracy_confirmed: true, wildlife_welfare_confirmed: true,
  non_graphic_review_passed: true, media_integrity_review_passed: true, media_technical_review_passed: true,
  watermark_scan_passed: true, media_accessibility_confirmed: true,
  script_originality_confirmed: true, voiceover_originality_confirmed: true
};
assert.equal((await call("/api/content/crocodile-reel-001/review-evidence", "PUT", reviewBody, "creator")).status, 403);
const incompleteReview = await call("/api/content/crocodile-reel-001/review-evidence", "PUT", {
  ...reviewBody, wildlife_welfare_confirmed: false
}, "reviewer");
assert.equal(incompleteReview.status, 400);
const reviewRecorded = await call("/api/content/crocodile-reel-001/review-evidence", "PUT", reviewBody, "reviewer");
const reviewRecordedPayload = await reviewRecorded.clone().json();
assert.equal(reviewRecorded.status, 200, JSON.stringify(reviewRecordedPayload));
assert.equal(database.prepare("SELECT reviewer FROM review_evidence WHERE content_id = ?").get("crocodile-reel-001").reviewer, "nf-independent-reviewer");
assert.notEqual(database.prepare("SELECT reviewed_at FROM review_evidence WHERE content_id = ?").get("crocodile-reel-001").reviewed_at, "2026-11-21T05:10:00.000Z");

const submitted = await call("/api/content/crocodile-reel-001/submit-review", "POST", {});
assert.equal(submitted.status, 200);
const hashMismatch = await call("/api/content/crocodile-reel-001/approval", "POST", {
  decision: "approved", reviewer: "forged-body-owner", content_sha256: "f".repeat(64), caption_sha256: captionHash
}, "reviewer");
assert.equal(hashMismatch.status, 400);

const captionMismatch = await call("/api/content/crocodile-reel-001/approval", "POST", {
  decision: "approved", reviewer: "forged-body-owner", content_sha256: mediaHash, caption_sha256: "f".repeat(64)
}, "reviewer");
assert.equal(captionMismatch.status, 400);
const approved = await call("/api/content/crocodile-reel-001/approval", "POST", {
  decision: "approved", reviewer: "forged-body-owner", content_sha256: mediaHash, caption_sha256: captionHash
}, "reviewer");
assert.equal(database.prepare("SELECT reviewer FROM approvals WHERE content_id = ?").get("crocodile-reel-001").reviewer, "nf-independent-reviewer");
assert.equal(approved.status, 200);
assert.equal((await approved.json()).status, "approved");

const disabledReservation = await call("/api/publication-reservations", "POST", {
  content_id: "crocodile-reel-001", platform: "facebook", account_id: "1431329126735709",
  idempotency_key: "reservation-disabled-001", media_sha256: mediaHash
}, "publisher");
assert.equal(disabledReservation.status, 423);

env.PUBLISH_ENABLED = "true";
env.PUBLISH_DRY_RUN = "false";
env.PUBLISH_EMERGENCY_STOP = "false";

const initialCircuitStatus = await call("/api/meta/circuit-breaker", "GET", undefined, "publisher");
assert.equal((await initialCircuitStatus.json()).open, true);
assert.equal((await call("/api/meta/circuit-breaker/reset", "POST", {
  reason: "offline regression fixture owner-reviewed reset", manual_review_confirmed: true
}, "owner")).status, 200);

const wrongAccount = await call("/api/publication-reservations", "POST", {
  content_id: "crocodile-reel-001", platform: "facebook", account_id: "1000000000000000",
  idempotency_key: "reservation-wrong-account", media_sha256: mediaHash, caption_sha256: captionHash
}, "publisher");
assert.equal(wrongAccount.status, 409);

const reservationBody = {
  content_id: "crocodile-reel-001", platform: "facebook", account_id: "1431329126735709",
  idempotency_key: "reservation-crocodile-001", media_sha256: mediaHash, caption_sha256: captionHash
};
database.prepare("DELETE FROM publisher_circuit_breaker WHERE id = 1").run();
const missingCircuitStatus = await call("/api/meta/circuit-breaker", "GET", undefined, "publisher");
const missingCircuitStatusJson = await missingCircuitStatus.json();
assert.equal(missingCircuitStatusJson.open, true, "missing circuit state must be reported as open");
assert.equal(missingCircuitStatusJson.reason, "circuit_breaker_state_missing");
const missingCircuitReservation = await call("/api/publication-reservations", "POST", reservationBody, "publisher");
assert.equal(missingCircuitReservation.status, 423, "missing circuit state must block reservations");
assert.equal((await call("/api/meta/circuit-breaker/open", "POST", {
  reason: "recreate missing circuit state for offline regression"
}, "publisher")).status, 200);
assert.equal((await call("/api/meta/circuit-breaker/reset", "POST", {
  reason: "offline owner reviewed missing circuit state", manual_review_confirmed: true
}, "owner")).status, 200);

const [reservation, competingReservation] = await Promise.all([
  call("/api/publication-reservations", "POST", reservationBody, "publisher"),
  call("/api/publication-reservations", "POST", { ...reservationBody, idempotency_key: "reservation-crocodile-race-002" }, "publisher")
]);
assert.deepEqual([reservation.status, competingReservation.status].sort(), [201, 409],
  "concurrent requests for the same content/platform must produce exactly one durable reservation");
const reservationWinnerBody = reservation.status === 201
  ? reservationBody
  : { ...reservationBody, idempotency_key: "reservation-crocodile-race-002" };
const reservationJson = await (reservation.status === 201 ? reservation : competingReservation).json();
assert.equal(reservationJson.state, "reserved");

const idempotentReplay = await call("/api/publication-reservations", "POST", reservationWinnerBody, "publisher");
assert.equal(idempotentReplay.status, 200);
assert.equal((await idempotentReplay.json()).reservation_id, reservationJson.reservation_id);
const changedIdempotencyPayload = await call("/api/publication-reservations", "POST", {
  ...reservationWinnerBody, caption_sha256: "f".repeat(64)
}, "publisher");
assert.equal(changedIdempotencyPayload.status, 409);

const duplicateAttempt = await call("/api/publication-reservations", "POST", {
  ...reservationWinnerBody, idempotency_key: "reservation-crocodile-duplicate-002"
}, "publisher");
assert.equal(duplicateAttempt.status, 409);

const fbContainerCreating = await call("/api/publication-attempts/" + reservationJson.reservation_id + "/progress", "POST", {
  expected_phase: "reserved", phase: "container_creating"
}, "publisher");
assert.equal(fbContainerCreating.status, 200, "Facebook Reels must persist the start phase before the provider call");
const fbContainerCreatingReplay = await call("/api/publication-attempts/" + reservationJson.reservation_id + "/progress", "POST", {
  expected_phase: "reserved", phase: "container_creating"
}, "publisher");
assert.equal(fbContainerCreatingReplay.status, 409, "a repeated in-flight Facebook container start must require owner reconciliation");
assert.equal((await fbContainerCreatingReplay.json()).error, "owner_reconciliation_required");
const facebookContainerId = "v27.0:123456789";
const fbContainerCreated = await call("/api/publication-attempts/" + reservationJson.reservation_id + "/progress", "POST", {
  expected_phase: "container_creating", phase: "container_created", provider_container_id: facebookContainerId
}, "publisher");
assert.equal(fbContainerCreated.status, 200, "Facebook Reels must persist the returned video ID before upload or finish");
const fbContainerCreatedReplay = await call("/api/publication-attempts/" + reservationJson.reservation_id + "/progress", "POST", {
  expected_phase: "container_creating", phase: "container_created", provider_container_id: facebookContainerId
}, "publisher");
assert.equal(fbContainerCreatedReplay.status, 200);
assert.equal((await fbContainerCreatedReplay.json()).idempotent_replay, true,
  "the same persisted Facebook video ID may be safely resumed");
const fbPublishing = await call("/api/publication-attempts/" + reservationJson.reservation_id + "/progress", "POST", {
  expected_phase: "container_created", phase: "publishing"
}, "publisher");
assert.equal(fbPublishing.status, 200, "Facebook Reels final transition must revalidate approval, rights, target and circuit");
const fbPublishingReplay = await call("/api/publication-attempts/" + reservationJson.reservation_id + "/progress", "POST", {
  expected_phase: "container_created", phase: "publishing"
}, "publisher");
assert.equal(fbPublishingReplay.status, 409, "a repeated Facebook publish phase must not authorize another finish request");
assert.equal((await fbPublishingReplay.json()).error, "owner_reconciliation_required");

const reelProgressPath = "/api/facebook-reel-progress/" + reservationJson.reservation_id;
const reelCheckpointPayload = {
  page_id: "1431329126735709", video_id: facebookContainerId, media_sha256: mediaHash
};
const reelUploadPending = await call(reelProgressPath, "POST", {
  ...reelCheckpointPayload, expected_phase: "session_created", phase: "upload_pending"
}, "publisher");
assert.equal(reelUploadPending.status, 200, "the exact video ID and media hash must be persisted before uploading");
const reelUploaded = await call(reelProgressPath, "POST", {
  ...reelCheckpointPayload, expected_phase: "upload_pending", phase: "uploaded"
}, "publisher");
assert.equal(reelUploaded.status, 200);
const reelUploadReplay = await call(reelProgressPath, "POST", {
  ...reelCheckpointPayload, expected_phase: "upload_pending", phase: "uploaded"
}, "publisher");
assert.equal(reelUploadReplay.status, 409, "an upload completion checkpoint cannot be replayed from an old phase");
const reelFinishPending = await call(reelProgressPath, "POST", {
  ...reelCheckpointPayload, expected_phase: "uploaded", phase: "finish_pending"
}, "publisher");
assert.equal(reelFinishPending.status, 200, "finish must be checkpointed before the provider finish request");
const reelPublishedUnverified = await call(reelProgressPath, "POST", {
  ...reelCheckpointPayload, expected_phase: "finish_pending", phase: "published_unverified"
}, "publisher");
assert.equal(reelPublishedUnverified.status, 200);
const reelVerified = await call(reelProgressPath, "POST", {
  ...reelCheckpointPayload, expected_phase: "published_unverified", phase: "verified"
}, "publisher");
assert.equal(reelVerified.status, 200);
const reelVerifiedState = database.prepare("SELECT phase,video_id,media_sha256 FROM facebook_reel_progress WHERE reservation_id = ?").get(reservationJson.reservation_id);
assert.deepEqual({ ...reelVerifiedState }, { phase: "verified", video_id: facebookContainerId, media_sha256: mediaHash });
const reelWrongHash = await call(reelProgressPath, "POST", {
  ...reelCheckpointPayload, media_sha256: "f".repeat(64), expected_phase: "published_unverified", phase: "verified"
}, "publisher");
assert.equal(reelWrongHash.status, 409, "a checkpoint cannot be rebound to another media hash");

const ambiguous = await call("/api/publication-attempts/" + reservationJson.reservation_id + "/reconcile", "POST", {
  outcome: "ambiguous", error_code: "REMOTE_TIMEOUT"
}, "publisher");
assert.equal(ambiguous.status, 200);
const held = await call("/api/content/crocodile-reel-001", "GET");
const heldJson = await held.json();
assert.equal(heldJson.item.status, "held");
assert.equal(heldJson.attempts[0].state, "ambiguous");
const publisherCannotResolveAmbiguous = await call("/api/publication-attempts/" + reservationJson.reservation_id + "/reconcile", "POST", {
  outcome: "confirmed", platform_post_id: "meta-media-123"
}, "publisher");
assert.equal(publisherCannotResolveAmbiguous.status, 403);

const confirmed = await call("/api/publication-attempts/" + reservationJson.reservation_id + "/reconcile", "POST", {
  outcome: "confirmed", platform_post_id: "meta-media-123"
}, "owner");
assert.equal(confirmed.status, 200);
const published = await call("/api/content/crocodile-reel-001", "GET");
const publishedJson = await published.json();
assert.equal(publishedJson.item.status, "published");
assert.equal(publishedJson.targets[0].status, "published");
assert.equal(publishedJson.targets[0].platform_media_id, "meta-media-123");

const confirmationReplay = await call("/api/publication-attempts/" + reservationJson.reservation_id + "/reconcile", "POST", {
  outcome: "confirmed", platform_post_id: "meta-media-123"
}, "owner");
assert.equal(confirmationReplay.status, 200);
const conflictingConfirmation = await call("/api/publication-attempts/" + reservationJson.reservation_id + "/reconcile", "POST", {
  outcome: "confirmed", platform_post_id: "different-remote-id"
}, "owner");
assert.equal(conflictingConfirmation.status, 409);

const feedMediaHash = "f".repeat(64);
const feedCaption = "A Nile crocodile rests at the water's edge. Image: Creator via Pexels.";
const feedCaptionHash = createHash("sha256").update(feedCaption, "utf8").digest("hex");
const feedCreated = await call("/api/content", "POST", {
  id: "facebook-feed-photo-001", content_type: "feed_post", caption: feedCaption,
  media_url: "https://cdn.example.org/facebook-feed-photo.jpg", media_sha256: feedMediaHash
});
assert.equal(feedCreated.status, 201);
assert.equal((await call("/api/content/facebook-feed-photo-001/rights", "PUT", {
  media_sha256: feedMediaHash, rights_status: "licensed", rights_holder: "Creator",
  source_url: "https://www.pexels.com/photo/example/", license_reference: "Pexels License"
}, "reviewer")).status, 200);
assert.equal((await call("/api/content/facebook-feed-photo-001/media-evidence", "PUT", {
  media_sha256: feedMediaHash, media_origin: "licensed_stock", stock_footage_used: true,
  synthetic_visuals: false, ai_generated_video: false, source_creator: "Creator",
  license_name: "Pexels License", license_evidence_url: "https://www.pexels.com/license/",
  provenance_review_passed: true, provenance_reviewer: "forged-body-reviewer",
  provenance_reviewed_at: "2026-11-21T05:05:00.000Z",
  on_screen_disclosure_text: "Licensed stock image — illustrative.",
  on_screen_disclosure_media_sha256: feedMediaHash, caption_attribution: feedAttribution
}, "reviewer")).status, 200);
const feedReviewBody = {
  content_sha256: feedMediaHash, caption_sha256: feedCaptionHash,
  reviewer: "forged-body-reviewer", reviewed_at: "2026-11-21T05:10:00.000Z",
  human_review_confirmed: true, content_accuracy_confirmed: true, wildlife_welfare_confirmed: true,
  non_graphic_review_passed: true, media_integrity_review_passed: true, media_technical_review_passed: true,
  watermark_scan_passed: true, media_accessibility_confirmed: true,
  script_originality_confirmed: true, voiceover_originality_confirmed: true
};
assert.equal((await call("/api/content/facebook-feed-photo-001/review-evidence", "PUT", feedReviewBody, "reviewer")).status, 200);
assert.equal((await call("/api/content/facebook-feed-photo-001/submit-review", "POST", {})).status, 200);
assert.equal((await call("/api/content/facebook-feed-photo-001/approval", "POST", {
  decision: "approved", reviewer: "forged-body-reviewer",
  content_sha256: feedMediaHash, caption_sha256: feedCaptionHash
}, "reviewer")).status, 200);
const feedReservation = await call("/api/publication-reservations", "POST", {
  content_id: "facebook-feed-photo-001", platform: "facebook", account_id: "1431329126735709",
  idempotency_key: "facebook-feed-post-progress-001", media_sha256: feedMediaHash,
  caption_sha256: feedCaptionHash
}, "publisher");
assert.equal(feedReservation.status, 201);
const feedReservationJson = await feedReservation.json();
const feedPublishing = await call("/api/publication-attempts/" + feedReservationJson.reservation_id + "/progress", "POST", {
  expected_phase: "reserved", phase: "publishing"
}, "publisher");
assert.equal(feedPublishing.status, 200, "Facebook feed photos must pass the final gate directly from reserved");
const feedPublishingReplay = await call("/api/publication-attempts/" + feedReservationJson.reservation_id + "/progress", "POST", {
  expected_phase: "reserved", phase: "publishing"
}, "publisher");
assert.equal(feedPublishingReplay.status, 409, "a Facebook feed-photo publish request must never be replayed automatically");
assert.equal((await feedPublishingReplay.json()).error, "owner_reconciliation_required");
assert.equal((await call("/api/publication-audit-events", "POST", {
  event_type: "provider.response", reservation_id: feedReservationJson.reservation_id,
  correlation_id: randomUUID(), http_status: 200, provider_object_id: "offline-facebook-post-123"
}, "publisher")).status, 201);
const feedAuditedState = await call("/api/content/facebook-feed-photo-001", "GET");
const feedAuditedJson = await feedAuditedState.json();
assert.equal(feedAuditedJson.attempts[0].provider_object_id, "offline-facebook-post-123",
  "owner recovery must be able to retrieve the exact provider object ID persisted in the response audit");
assert.equal((await call("/api/publication-attempts/" + feedReservationJson.reservation_id + "/reconcile", "POST", {
  outcome: "failed", error_code: "OFFLINE_TEST_NO_PROVIDER_CALL"
}, "publisher")).status, 200);

// Exercise the same integrated lifecycle for the Instagram destination.
const igMediaHash = "c".repeat(64);
const igCaption = "Instagram wildlife Reel with licensed-footage disclosure. Footage: Creator via Pexels.";
const igCaptionHash = createHash("sha256").update(igCaption).digest("hex");
const igCreated = await call("/api/content", "POST", {
  id: "ig-crocodile-reel-001", content_type: "reel", caption: igCaption,
  media_url: "https://cdn.example.org/ig-crocodile.mp4", media_sha256: igMediaHash
});
assert.equal(igCreated.status, 201);
assert.equal((await call("/api/content/ig-crocodile-reel-001/rights", "PUT", {
  media_sha256: igMediaHash, rights_status: "licensed", rights_holder: "Creator",
  source_url: "https://www.pexels.com/video/example/", license_reference: "Pexels License"
}, "reviewer")).status, 200);
assert.equal((await call("/api/content/ig-crocodile-reel-001/media-evidence", "PUT", {
  media_sha256: igMediaHash, media_origin: "licensed_stock", stock_footage_used: true,
  synthetic_visuals: false, ai_generated_video: false, source_creator: "Creator",
  license_name: "Pexels License", license_evidence_url: "https://www.pexels.com/license/",
  provenance_review_passed: true, provenance_reviewed_at: "2026-11-21T05:05:00.000Z",
  on_screen_disclosure_text: "Licensed stock footage — illustrative.",
  on_screen_disclosure_media_sha256: igMediaHash, caption_attribution: "Footage: Creator via Pexels."
}, "reviewer")).status, 200);
assert.equal((await call("/api/content/ig-crocodile-reel-001/review-evidence", "PUT", {
  content_sha256: igMediaHash, caption_sha256: igCaptionHash,
  human_review_confirmed: true, content_accuracy_confirmed: true, wildlife_welfare_confirmed: true,
  non_graphic_review_passed: true, media_integrity_review_passed: true, media_technical_review_passed: true,
  watermark_scan_passed: true, media_accessibility_confirmed: true,
  script_originality_confirmed: true, voiceover_originality_confirmed: true
}, "reviewer")).status, 200);
assert.equal((await call("/api/content/ig-crocodile-reel-001/submit-review", "POST", {})).status, 200);
assert.equal((await call("/api/content/ig-crocodile-reel-001/approval", "POST", {
  decision: "approved", content_sha256: igMediaHash, caption_sha256: igCaptionHash
}, "reviewer")).status, 200);
const igReservationBody = {
  content_id: "ig-crocodile-reel-001", platform: "instagram", account_id: "17841413164146618",
  idempotency_key: "reservation-instagram-crocodile-001",
  media_sha256: igMediaHash, caption_sha256: igCaptionHash
};
const igRaceBody = { ...igReservationBody, idempotency_key: "reservation-instagram-crocodile-race-002" };
const [igReservation, igCompetingReservation] = await Promise.all([
  call("/api/publication-reservations", "POST", igReservationBody, "publisher"),
  call("/api/publication-reservations", "POST", igRaceBody, "publisher")
]);
assert.deepEqual([igReservation.status, igCompetingReservation.status].sort(), [201, 409],
  "concurrent Instagram requests must produce exactly one durable reservation");
const igWinnerResponse = igReservation.status === 201 ? igReservation : igCompetingReservation;
const igWinnerBody = igReservation.status === 201 ? igReservationBody : igRaceBody;
const igReservationJson = await igWinnerResponse.json();
assert.equal(igReservationJson.state, "reserved");
const igReplay = await call("/api/publication-reservations", "POST", igWinnerBody, "publisher");
assert.equal(igReplay.status, 200);
const igReplayJson = await igReplay.json();
assert.equal(igReplayJson.reservation_id, igReservationJson.reservation_id);
assert.equal(igReplayJson.provider_phase, "reserved");
assert.equal((await call("/api/publication-attempts/" + igReservationJson.reservation_id + "/progress", "POST", {
  expected_phase: "reserved", phase: "container_creating"
}, "reviewer")).status, 403);
assert.equal((await call("/api/publication-attempts/" + igReservationJson.reservation_id + "/progress", "POST", {
  expected_phase: "reserved", phase: "publishing"
}, "publisher")).status, 409);
const igCreating = await call("/api/publication-attempts/" + igReservationJson.reservation_id + "/progress", "POST", {
  expected_phase: "reserved", phase: "container_creating"
}, "publisher");
assert.equal(igCreating.status, 200);
const igCreatingReplay = await call("/api/publication-attempts/" + igReservationJson.reservation_id + "/progress", "POST", {
  expected_phase: "reserved", phase: "container_creating"
}, "publisher");
assert.equal(igCreatingReplay.status, 409);
assert.equal((await igCreatingReplay.json()).error, "owner_reconciliation_required",
  "a repeated in-flight Instagram container creation must require owner reconciliation");
assert.equal((await call("/api/publication-attempts/" + igReservationJson.reservation_id + "/progress", "POST", {
  expected_phase: "container_creating", phase: "container_created"
}, "publisher")).status, 400);
const igContainerCreated = await call("/api/publication-attempts/" + igReservationJson.reservation_id + "/progress", "POST", {
  expected_phase: "container_creating", phase: "container_created", provider_container_id: "ig-container-123"
}, "publisher");
assert.equal(igContainerCreated.status, 200);
// Rights can expire after the provider container ID has been durably checkpointed.
// Replaying the same reservation must revalidate mutable rights before it can resume.
database.prepare("UPDATE media_rights SET expires_at = ? WHERE media_sha256 = ?")
  .run("2000-01-01T00:00:00.000Z", igMediaHash);
const expiredRightsResume = await call("/api/publication-reservations", "POST", igWinnerBody, "publisher");
assert.equal(expiredRightsResume.status, 409,
  "an expired licence must block an idempotent resume even when an Instagram container ID is persisted");
assert.equal(database.prepare("SELECT provider_phase FROM publication_attempts WHERE id = ?")
  .get(igReservationJson.reservation_id).provider_phase, "container_created",
  "blocked resume must preserve the durable provider checkpoint without advancing it");
// Restore the isolated fixture only so the remaining positive lifecycle assertions can run.
database.prepare("UPDATE media_rights SET expires_at = NULL WHERE media_sha256 = ?").run(igMediaHash);
database.prepare("UPDATE media_rights SET expires_at = ? WHERE media_sha256 = ?")
  .run("2000-01-01T00:00:00.000Z", igMediaHash);
const expiredRightsPublish = await call("/api/publication-attempts/" + igReservationJson.reservation_id + "/progress", "POST", {
  expected_phase: "container_created", phase: "publishing"
}, "publisher");
assert.equal(expiredRightsPublish.status, 409,
  "an expired licence must block the final container_created-to-publishing transition");
assert.equal(database.prepare("SELECT provider_phase FROM publication_attempts WHERE id = ?")
  .get(igReservationJson.reservation_id).provider_phase, "container_created",
  "a blocked final publish transition must preserve the container_created checkpoint");
database.prepare("UPDATE media_rights SET expires_at = NULL WHERE media_sha256 = ?").run(igMediaHash);
database.prepare("DELETE FROM publisher_circuit_breaker WHERE id = 1").run();
const missingCircuitPublish = await call("/api/publication-attempts/" + igReservationJson.reservation_id + "/progress", "POST", {
  expected_phase: "container_created", phase: "publishing"
}, "publisher");
assert.equal(missingCircuitPublish.status, 423, "missing circuit state must block the final publish transition");
assert.equal(database.prepare("SELECT provider_phase FROM publication_attempts WHERE id = ?")
  .get(igReservationJson.reservation_id).provider_phase, "container_created",
  "a missing circuit state must preserve the provider checkpoint");
assert.equal((await call("/api/meta/circuit-breaker/open", "POST", {
  reason: "recreate circuit state for final publish test"
}, "publisher")).status, 200);
const circuitBlockedPublish = await call("/api/publication-attempts/" + igReservationJson.reservation_id + "/progress", "POST", {
  expected_phase: "container_created", phase: "publishing"
}, "publisher");
assert.equal(circuitBlockedPublish.status, 423, "an open Meta circuit breaker must block the final publish transition");
assert.equal(database.prepare("SELECT provider_phase FROM publication_attempts WHERE id = ?")
  .get(igReservationJson.reservation_id).provider_phase, "container_created",
  "a circuit-blocked publish transition must preserve the provider checkpoint");
assert.equal((await call("/api/meta/circuit-breaker/reset", "POST", {
  reason: "offline owner reviewed circuit reset", manual_review_confirmed: true
}, "owner")).status, 200);
assert.equal((await call("/api/publication-attempts/" + igReservationJson.reservation_id + "/progress", "POST", {
  expected_phase: "container_creating", phase: "container_created", provider_container_id: "different-container"
}, "publisher")).status, 409);
const igPublishing = await call("/api/publication-attempts/" + igReservationJson.reservation_id + "/progress", "POST", {
  expected_phase: "container_created", phase: "publishing"
}, "publisher");
assert.equal(igPublishing.status, 200);
const igPublishingReplay = await call("/api/publication-attempts/" + igReservationJson.reservation_id + "/progress", "POST", {
  expected_phase: "container_created", phase: "publishing"
}, "publisher");
assert.equal(igPublishingReplay.status, 409,
  "a persisted publishing phase must require owner reconciliation rather than authorize an automatic replay");
assert.equal((await igPublishingReplay.json()).error, "owner_reconciliation_required");
assert.equal(database.prepare("SELECT provider_phase FROM publication_attempts WHERE id = ?")
  .get(igReservationJson.reservation_id).provider_phase, "publishing",
  "owner reconciliation must not erase the persisted publishing checkpoint");
const igState = await call("/api/content/ig-crocodile-reel-001", "GET");
const igStateJson = await igState.json();
assert.equal(igStateJson.targets[0].platform, "instagram");
assert.equal(igStateJson.targets[0].account_id, "17841413164146618");
assert.equal(igStateJson.attempts[0].platform, "instagram");
assert.equal(igStateJson.attempts[0].provider_phase, "publishing");
const igAmbiguous = await call("/api/publication-attempts/" + igReservationJson.reservation_id + "/reconcile", "POST", {
  outcome: "ambiguous", error_code: "INSTAGRAM_REMOTE_TIMEOUT"
}, "publisher");
assert.equal(igAmbiguous.status, 200);
const igPublisherCannotRecover = await call("/api/publication-attempts/" + igReservationJson.reservation_id + "/reconcile", "POST", {
  outcome: "confirmed", platform_post_id: "instagram-media-123"
}, "publisher");
assert.equal(igPublisherCannotRecover.status, 403);
assert.equal(igAmbiguous.status, 200);
const igHeld = await call("/api/content/ig-crocodile-reel-001", "GET");
assert.equal((await igHeld.json()).item.status, "held");
const igRecoveryPath = "/api/publication-attempts/" + igReservationJson.reservation_id + "/reconcile";
let releaseOwnerRecoveryReads;
const ownerRecoveryReadsReady = new Promise((resolve) => { releaseOwnerRecoveryReads = resolve; });
ownerRecoveryReadBarrier = {
  attemptId: igReservationJson.reservation_id, reads: 0,
  promise: ownerRecoveryReadsReady, release: releaseOwnerRecoveryReads
};
const [igOwnerOneRecovery, igOwnerTwoRecovery] = await Promise.all([
  call(igRecoveryPath, "POST", { outcome: "confirmed", platform_post_id: "instagram-media-123" }, "owner"),
  call(igRecoveryPath, "POST", { outcome: "confirmed", platform_post_id: "instagram-media-456" }, roleTokens.ownerRecovery)
]);
assert.equal(ownerRecoveryReadBarrier.reads, 2, "both owners must observe the same ambiguous state before either can transition it");
ownerRecoveryReadBarrier = null;
assert.deepEqual([igOwnerOneRecovery.status, igOwnerTwoRecovery.status].sort((a, b) => a - b), [200, 409],
  "two distinct owner identities recovering one ambiguous attempt concurrently must yield one success and one conflict");
const igRecoveryWinner = igOwnerOneRecovery.status === 200 ? 0 : 1;
const igRecoveryWinnerActor = igRecoveryWinner === 0 ? env.PUBLISHER_OWNER_ID : env.PUBLISHER_OWNER_RECOVERY_ID;
const igRecoveryWinnerRemoteId = igRecoveryWinner === 0 ? "instagram-media-123" : "instagram-media-456";
const igRecoveryWinnerPayload = await (igRecoveryWinner === 0 ? igOwnerOneRecovery : igOwnerTwoRecovery).json();
assert.equal(igRecoveryWinnerPayload.state, "confirmed");
const igRecoveredAttempt = database.prepare("SELECT state, platform_post_id FROM publication_attempts WHERE id = ?").get(igReservationJson.reservation_id);
assert.equal(igRecoveredAttempt.state, "confirmed");
assert.equal(igRecoveredAttempt.platform_post_id, igRecoveryWinnerRemoteId);
const igRecoveryAudit = database.prepare("SELECT actor FROM audit_events WHERE content_id = ? AND event_type = 'publication.confirmed'")
  .all("ig-crocodile-reel-001");
assert.equal(igRecoveryAudit.length, 1, "only the winning owner transition may write a confirmation audit event");
assert.equal(igRecoveryAudit[0].actor, igRecoveryWinnerActor);
const igPublished = await call("/api/content/ig-crocodile-reel-001", "GET");
const igPublishedJson = await igPublished.json();
assert.equal(igPublishedJson.item.status, "published");
assert.equal(igPublishedJson.targets[0].platform_media_id, igRecoveryWinnerRemoteId,
  "the published target must retain the remote media ID returned by the winning concurrent owner");

const expiredCaption = "Expired licence test.";
const expiredCaptionHash = createHash("sha256").update(expiredCaption).digest("hex");
const expiredContent = await call("/api/content", "POST", {
  id: "expired-rights-001", content_type: "feed_post", caption: expiredCaption,
  media_url: "https://cdn.example.org/expired.jpg", media_sha256: "b".repeat(64)
});
assert.equal(expiredContent.status, 201);
const expiredRights = await call("/api/content/expired-rights-001/rights", "PUT", {
  media_sha256: "b".repeat(64), rights_status: "licensed", rights_holder: "Creator",
  source_url: "https://www.pexels.com/video/example/", license_reference: "Pexels License",
  verified_by: "forged-body-reviewer", verified_at: "2020-01-01T00:00:00.000Z",
  expires_at: "2020-01-02T00:00:00.000Z"
}, "reviewer");
assert.equal(expiredRights.status, 400);

// Content edits are creator-only, hash-bound and invalidate prior review/approval.
const editOriginalMediaHash = "9".repeat(64);
const editOriginalCaption = "Original editable caption. Footage: Creator via Pexels.";
const editOriginalCaptionHash = createHash("sha256").update(editOriginalCaption).digest("hex");
assert.equal((await call("/api/content", "POST", {
  id: "editable-content-001", content_type: "feed_post", caption: editOriginalCaption,
  media_url: "https://cdn.example.org/editable-original.jpg", media_sha256: editOriginalMediaHash
})).status, 201);
assert.equal((await call("/api/content/editable-content-001/rights", "PUT", {
  media_sha256: editOriginalMediaHash, rights_status: "licensed", rights_holder: "Creator",
  source_url: "https://www.pexels.com/video/example/", license_reference: "Pexels License"
}, "reviewer")).status, 200);
assert.equal((await call("/api/content/editable-content-001/media-evidence", "PUT", {
  media_sha256: editOriginalMediaHash, media_origin: "licensed_stock", stock_footage_used: true,
  synthetic_visuals: false, ai_generated_video: false, source_creator: "Creator",
  license_name: "Pexels License", license_evidence_url: "https://www.pexels.com/license/",
  provenance_review_passed: true, provenance_reviewer: "ignored",
  on_screen_disclosure_text: "Licensed stock footage — illustrative.",
  on_screen_disclosure_media_sha256: editOriginalMediaHash, caption_attribution: "Footage: Creator via Pexels."
}, "reviewer")).status, 200);
assert.equal((await call("/api/content/editable-content-001/review-evidence", "PUT", {
  ...reviewBody, content_sha256: editOriginalMediaHash, caption_sha256: editOriginalCaptionHash
}, "reviewer")).status, 200);
assert.equal((await call("/api/content/editable-content-001/submit-review", "POST", {})).status, 200);
assert.equal((await call("/api/content/editable-content-001/approval", "POST", {
  decision: "approved", content_sha256: editOriginalMediaHash, caption_sha256: editOriginalCaptionHash
}, "reviewer")).status, 200);

const deniedEdit = await call("/api/content/editable-content-001", "PUT", {
  content_type: "feed_post", caption: "forged edit", media_url: "https://cdn.example.org/forged.jpg",
  media_sha256: "7".repeat(64)
}, "reviewer");
assert.equal(deniedEdit.status, 403);
const editedCaption = "Updated editable caption. Footage: Creator via Pexels.";
const editedCaptionHash = createHash("sha256").update(editedCaption).digest("hex");
const editedMediaHash = "8".repeat(64);
const edited = await call("/api/content/editable-content-001", "PUT", {
  content_type: "reel", caption: editedCaption,
  media_url: "https://cdn.example.org/editable-updated.mp4", media_sha256: editedMediaHash
}, "creator");
assert.equal(edited.status, 200);
const editedStateResponse = await call("/api/content/editable-content-001", "GET");
const editedState = await editedStateResponse.json();
assert.equal(editedState.item.status, "draft");
assert.equal(editedState.item.caption, editedCaption);
assert.equal(editedState.item.caption_sha256, editedCaptionHash);
assert.equal(editedState.item.media_sha256, editedMediaHash);
assert.equal(editedState.rights, null, "new media hashes must not inherit old rights records");
assert.equal(editedState.evidence, null, "new media hashes must not inherit old provenance evidence");
assert.equal(editedState.review_evidence, null, "content edits must invalidate prior review evidence");
assert.equal(editedState.approvals.length, 1, "old approvals remain as immutable audit history");
assert.equal(editedState.approvals[0].caption_sha256, editOriginalCaptionHash);
assert.ok(database.prepare("SELECT COUNT(*) AS count FROM audit_events WHERE content_id = ? AND event_type = 'content.edited'").get("editable-content-001").count === 1);
const staleApprovalReservation = await call("/api/publication-reservations", "POST", {
  content_id: "editable-content-001", platform: "facebook", account_id: "1431329126735709",
  idempotency_key: "editable-stale-approval-001", media_sha256: editedMediaHash,
  caption_sha256: editedCaptionHash
}, "publisher");
assert.equal(staleApprovalReservation.status, 409, "an edit must not be publishable under its previous approval");

assert.equal((await call("/api/content/editable-content-001/rights", "PUT", {
  media_sha256: editedMediaHash, rights_status: "licensed", rights_holder: "Creator",
  source_url: "https://www.pexels.com/video/example/", license_reference: "Pexels License"
}, "reviewer")).status, 200);
assert.equal((await call("/api/content/editable-content-001/media-evidence", "PUT", {
  media_sha256: editedMediaHash, media_origin: "licensed_stock", stock_footage_used: true,
  synthetic_visuals: false, ai_generated_video: false, source_creator: "Creator",
  license_name: "Pexels License", license_evidence_url: "https://www.pexels.com/license/",
  provenance_review_passed: true, provenance_reviewer: "ignored",
  on_screen_disclosure_text: "Licensed stock footage — illustrative.",
  on_screen_disclosure_media_sha256: editedMediaHash, caption_attribution: "Footage: Creator via Pexels."
}, "reviewer")).status, 200);
const editedReviewBody = { ...reviewBody, content_sha256: editedMediaHash, caption_sha256: editedCaptionHash };
assert.equal((await call("/api/content/editable-content-001/review-evidence", "PUT", editedReviewBody, "reviewer")).status, 200);
assert.equal((await call("/api/content/editable-content-001/submit-review", "POST", {})).status, 200);
assert.equal((await call("/api/content/editable-content-001/approval", "POST", {
  decision: "approved", content_sha256: editedMediaHash, caption_sha256: editedCaptionHash
}, "reviewer")).status, 200);
const revokedRights = await call("/api/content/editable-content-001/rights", "PUT", {
  media_sha256: editedMediaHash, rights_status: "rejected"
}, "reviewer");
assert.equal(revokedRights.status, 200);
const revokedState = await (await call("/api/content/editable-content-001", "GET")).json();
assert.equal(revokedState.item.status, "held");
assert.equal(revokedState.rights.rights_status, "rejected");
assert.equal(revokedState.evidence, null);
assert.equal(revokedState.review_evidence, null);
const revokedReservation = await call("/api/publication-reservations", "POST", {
  content_id: "editable-content-001", platform: "facebook", account_id: "1431329126735709",
  idempotency_key: "editable-revoked-rights-001", media_sha256: editedMediaHash,
  caption_sha256: editedCaptionHash
}, "publisher");
assert.equal(revokedReservation.status, 409, "revoked rights must prevent a new reservation");

const list = await call("/api/content", "GET");
assert.equal(list.status, 200);
const listJson = await list.json();
assert.equal(listJson.items.length, 6);

const counts = database.prepare("SELECT event_type, COUNT(*) AS count FROM audit_events GROUP BY event_type ORDER BY event_type").all();
assert.ok(counts.some((row) => row.event_type === "publication.confirmed" && row.count === 2), "Facebook and Instagram confirmations must each be audited exactly once");
assert.equal(database.prepare("SELECT COUNT(*) AS count FROM publication_attempts").get().count, 3);
assert.equal(database.prepare("SELECT COUNT(*) AS count FROM audit_events WHERE event_type = 'content.edited'").get().count, 1);

console.log("PASS: authenticated D1 content, rights, exact-hash approval, fail-closed reservation, target identity, idempotency, ambiguous reconciliation and audit persistence");
database.close();
