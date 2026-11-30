import { createHash, randomUUID } from "node:crypto";

const sha256 = (value) => createHash("sha256").update(value, "utf8").digest("hex");

function safeErrorCode(value) {
  const code = String(value ?? "INSTAGRAM_PUBLISH_FAILED").replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 128);
  return code || "INSTAGRAM_PUBLISH_FAILED";
}

/**
 * Wraps the existing two-phase Instagram container/publish lifecycle in the
 * shared D1-backed reservation, audit and reconciliation contract.
 *
 * D1 is the sole reservation and provider-progress authority. Only a confirmed
 * container_created checkpoint can resume; interrupted provider calls require owner review.
 */
export async function executeInstagramDurablePublication({
  durableApi, contentId, accountId, campaign, gate, runCampaign, shouldOpenCircuit = () => false, now = () => new Date().toISOString()
}) {
  if (!durableApi || typeof durableApi.getContent !== "function" ||
      typeof durableApi.getCircuitBreaker !== "function" ||
      typeof durableApi.reservePublication !== "function" ||
      typeof durableApi.updatePublicationProgress !== "function" ||
      typeof durableApi.recordPublicationAudit !== "function" ||
      typeof durableApi.reconcilePublication !== "function" ||
      typeof durableApi.openCircuitBreaker !== "function" ||
      typeof runCampaign !== "function") {
    throw new Error("Complete durable Instagram publisher lifecycle is required.");
  }
  if (!contentId || !/^\d+$/.test(String(accountId ?? "")) ||
      !campaign || !gate?.ok || !/^[a-f0-9]{64}$/i.test(gate.caption_sha256 ?? "") ||
      !Array.isArray(gate.media_sha256) || gate.media_sha256.length !== 1 ||
      !/^[a-f0-9]{64}$/i.test(gate.media_sha256[0] ?? "")) {
    throw new Error("Approved Instagram content, target identity and exact media/caption hashes are required.");
  }

  const caption = campaign.caption.trim();
  const fingerprint = sha256(JSON.stringify({
    contentId, accountId: String(accountId), captionSha256: gate.caption_sha256,
    mediaSha256: gate.media_sha256[0].toLowerCase()
  }));
  const idempotencyKey = "instagram-" + contentId + "-" + fingerprint;
  const contentResponse = await durableApi.getContent(contentId);
  const item = contentResponse?.item;
  const matchingAttempt = item?.attempts?.find((attempt) =>
    attempt.idempotency_key === idempotencyKey && attempt.platform === "instagram" &&
    attempt.account_id === String(accountId) && attempt.caption_sha256 === gate.caption_sha256 &&
    attempt.media_sha256 === gate.media_sha256[0].toLowerCase());
  const recoverable = item?.status === "approved" ||
    (item?.status === "publishing" && matchingAttempt?.state === "reserved");
  if (!item || item.id !== contentId || !recoverable ||
      item.caption !== caption || item.caption_sha256 !== gate.caption_sha256 ||
      item.media_sha256 !== gate.media_sha256[0].toLowerCase()) {
    throw new Error("Durable Instagram content must be approved or have the exact matching reserved attempt with exact caption and media hashes.");
  }
  const circuit = await durableApi.getCircuitBreaker();
  if (circuit?.open === true) throw new Error("Meta circuit breaker is open; manual owner review is required.");
  const reservation = await durableApi.reservePublication({
    contentId, platform: "instagram", accountId: String(accountId),
    idempotencyKey, mediaSha256: gate.media_sha256[0].toLowerCase(),
    captionSha256: gate.caption_sha256
  });
  if (!reservation?.reservation_id || reservation.state !== "reserved") throw new Error("Existing or unresolved Instagram reservation requires owner reconciliation; no provider request was repeated.");
  const providerPhase = reservation.provider_phase ?? (reservation.idempotent_replay ? "legacy_unknown" : "reserved");
  if (!["reserved", "container_created"].includes(providerPhase) ||
      (providerPhase === "container_created" && (typeof reservation.provider_container_id !== "string" || !reservation.provider_container_id))) {
    try { await durableApi.recordPublicationAudit({ reservationId: reservation.reservation_id, correlationId: randomUUID(), eventType: "provider.ambiguous", errorCode: "INSTAGRAM_PROGRESS_REQUIRES_OWNER_REVIEW" }); } catch {}
    try { await durableApi.reconcilePublication({ attemptId: reservation.reservation_id, outcome: "ambiguous", errorCode: "INSTAGRAM_PROGRESS_REQUIRES_OWNER_REVIEW" }); } catch {}
    throw new Error("Instagram provider progress is ambiguous or legacy and requires owner reconciliation; no provider request was repeated.");
  }

  const attemptId = reservation.reservation_id;
  const correlationId = randomUUID();
  const auditBase = { reservationId: attemptId, correlationId };
  const requestHash = sha256(JSON.stringify({
    platform: "instagram", contentId, accountId: String(accountId),
    captionSha256: gate.caption_sha256, mediaSha256: gate.media_sha256[0].toLowerCase()
  }));

  // If this audit write fails, the provider workflow is never entered.
  try {
    await durableApi.recordPublicationAudit({
      ...auditBase, eventType: "provider.request", requestSha256: requestHash
    });
  } catch {
    try { await durableApi.reconcilePublication({ attemptId, outcome: "failed", errorCode: "INSTAGRAM_REQUEST_AUDIT_FAILED" }); } catch {}
    throw new Error("Instagram provider request was not started because durable request audit failed.");
  }

  const onProviderError = async (error) => {
    if (!shouldOpenCircuit({
      status: error?.status, code: error?.code, message: error?.metaMessage ?? error?.message,
      headers: error?.usageHeaders
    })) return;
    await durableApi.openCircuitBreaker({
      reason: `Instagram Meta safety signal: HTTP ${error?.status ?? "unknown"}, code ${error?.code ?? "unknown"}`
    });
  };

  let result;
  try {
    result = await runCampaign({
      onProviderError, reservation,
      updateProgress: ({ expectedPhase, phase, providerContainerId }) =>
        durableApi.updatePublicationProgress({ attemptId, expectedPhase, phase, providerContainerId })
    });
  } catch (error) {
    let errorCode = "INSTAGRAM_EXECUTION_INTERRUPTED";
    try { await onProviderError(error); }
    catch { errorCode = "INSTAGRAM_CIRCUIT_PERSISTENCE_FAILED"; }
    try {
      await durableApi.recordPublicationAudit({
        ...auditBase, eventType: "provider.ambiguous", errorCode
      });
    } catch {}
    try {
      await durableApi.reconcilePublication({
        attemptId, outcome: "ambiguous", errorCode
      });
    } catch {}
    throw new Error("Instagram publication outcome is ambiguous; the durable reservation is held for owner reconciliation and no retry was attempted.");
  }

  if (result?.ok === true && typeof result.mediaId === "string" && result.mediaId) {
    try {
      await durableApi.recordPublicationAudit({
        ...auditBase, eventType: "provider.response", httpStatus: 200, providerObjectId: result.mediaId
      });
      const reconciled = await durableApi.reconcilePublication({
        attemptId, outcome: "confirmed", platformPostId: result.mediaId
      });
      return { ...result, durableReservationId: attemptId, durableState: reconciled?.state ?? "confirmed" };
    } catch {
      try {
        await durableApi.reconcilePublication({
          attemptId, outcome: "ambiguous", errorCode: "INSTAGRAM_DURABLE_CONFIRMATION_FAILED"
        });
      } catch {}
      throw new Error("Instagram provider result exists but durable confirmation failed; owner reconciliation is required and no retry was attempted.");
    }
  }

  if (result?.retryable === true) return { ...result, durableReservationId: attemptId, durableState: "reserved", checkedAt: now() };
  const code = safeErrorCode(result?.code);
  const ambiguous = /AMBIGUOUS|UNKNOWN|REMOTE_VERIFICATION|UNVERIFIED|CONTAINER_CREATE/i.test(code);
  try {
    await durableApi.recordPublicationAudit({
      ...auditBase, eventType: ambiguous ? "provider.ambiguous" : "provider.response",
      ...(ambiguous ? { errorCode: code } : { httpStatus: 400, errorCode: code })
    });
  } catch {
    try { await durableApi.reconcilePublication({ attemptId, outcome: "ambiguous", errorCode: "INSTAGRAM_AUDIT_FAILED" }); } catch {}
    throw new Error("Instagram result could not be durably audited; reservation is held for owner reconciliation.");
  }
  try {
    await durableApi.reconcilePublication({
      attemptId, outcome: ambiguous ? "ambiguous" : "failed", errorCode: code
    });
  } catch {
    throw new Error("Instagram result could not be durably reconciled; owner intervention is required.");
  }
  return { ...result, durableReservationId: attemptId, durableState: ambiguous ? "ambiguous" : "failed", checkedAt: now() };
}
