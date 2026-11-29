import { createHash, randomUUID } from "node:crypto";

function sha256(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export async function executeFacebookPublication({
  api, fetchImpl = fetch, graphVersion, pageId, accessToken, contentId, message,
  idempotencyKey, shouldOpenCircuit = () => false, now = () => new Date().toISOString()
}) {
  if (!api || typeof api.getContent !== "function" || typeof api.reservePublication !== "function" ||
      typeof api.recordPublicationAudit !== "function" || typeof api.reconcilePublication !== "function" ||
      typeof api.getCircuitBreaker !== "function" || typeof api.openCircuitBreaker !== "function") {
    throw new Error("Complete durable publisher API lifecycle is required.");
  }
  if (!/^v\\d+\\.\\d+$/.test(graphVersion || "") || !pageId || !accessToken || !contentId || !message) {
    throw new Error("Facebook provider configuration and approved durable content are required.");
  }
  const content = await api.getContent(contentId);
  const item = content?.item;
  if (!item || item.id !== contentId || item.status !== "approved" || item.caption !== message ||
      !/^[a-f0-9]{64}$/i.test(item.media_sha256 || "") ||
      sha256(item.caption) !== item.caption_sha256) {
    throw new Error("Durable Facebook content must be approved and match the exact caption and media hashes.");
  }
  const circuit = await api.getCircuitBreaker();
  if (circuit?.open === true) throw new Error("Meta circuit breaker is open; manual owner review is required.");
  const correlationId = randomUUID();
  const messageHash = sha256(message);
  const reservation = await api.reservePublication({
    contentId, platform: "facebook", accountId: pageId, idempotencyKey,
    mediaSha256: item.media_sha256, captionSha256: item.caption_sha256
  });
  if (!reservation?.reservation_id || reservation.state !== "reserved" || reservation.idempotent_replay === true) {
    throw new Error("Existing or unresolved Facebook reservation will not be retried automatically.");
  }
  const attemptId = reservation.reservation_id;
  const auditBase = { reservationId: attemptId, correlationId };
  try {
    await api.recordPublicationAudit({ ...auditBase, eventType: "provider.request", requestSha256: messageHash });
  } catch (error) {
    await api.reconcilePublication({ attemptId, outcome: "failed", errorCode: "AUDIT_REQUEST_FAILED" });
    throw new Error("Provider request was not sent because durable request audit failed.");
  }

  let response;
  try {
    response = await fetchImpl(
      `https://graph.facebook.com/${graphVersion}/${encodeURIComponent(pageId)}/feed`,
      { method: "POST", body: new URLSearchParams({ message, access_token: accessToken }) }
    );
  } catch (error) {
    try { await api.recordPublicationAudit({ ...auditBase, eventType: "provider.ambiguous", errorCode: "TRANSPORT_TIMEOUT" }); } catch {}
    try { await api.reconcilePublication({ attemptId, outcome: "ambiguous", errorCode: "TRANSPORT_TIMEOUT" }); } catch {}
    throw new Error("Facebook result is ambiguous. Reservation is held for owner reconciliation; no retry was attempted.");
  }

  let payload = {};
  try { payload = await response.json(); } catch {}
  const providerId = typeof payload?.id === "string" ? payload.id : undefined;
  const errorCode = Number.isInteger(Number(payload?.error?.code)) ? String(payload.error.code) : undefined;
  try {
    await api.recordPublicationAudit({
      ...auditBase, eventType: "provider.response", httpStatus: response.status,
      ...(providerId ? { providerObjectId: providerId } : {}),
      ...(errorCode ? { errorCode } : {})
    });
  } catch {
    try { await api.reconcilePublication({ attemptId, outcome: "ambiguous", errorCode: "AUDIT_RESPONSE_FAILED" }); } catch {}
    throw new Error("Provider responded but durable response audit failed. Result requires owner reconciliation; no retry was attempted.");
  }

  if (shouldOpenCircuit({ status: response.status, code: payload?.error?.code, message: payload?.error?.message, headers: response.headers })) {
    try { await api.openCircuitBreaker({ reason: `Meta provider safety signal: HTTP ${response.status}, code ${errorCode || "unknown"}` }); } catch {
      try { await api.reconcilePublication({ attemptId, outcome: "ambiguous", errorCode: "CIRCUIT_PERSISTENCE_FAILED" }); } catch {}
      throw new Error("Meta safety signal detected but durable circuit state could not be confirmed; result held for manual review.");
    }
  }

  if (response.ok && providerId) {
    const result = await api.reconcilePublication({ attemptId, outcome: "confirmed", platformPostId: providerId });
    return { ...result, reservation_id: attemptId, platform_post_id: providerId, completed_at: now() };
  }
  if (response.status >= 500 || !payload?.error) {
    try { await api.reconcilePublication({ attemptId, outcome: "ambiguous", errorCode: errorCode || "PROVIDER_RESULT_UNCLEAR" }); } catch {}
    throw new Error("Facebook result is ambiguous. Reservation is held for owner reconciliation; no retry was attempted.");
  }
  await api.reconcilePublication({ attemptId, outcome: "failed", errorCode: errorCode || `HTTP_${response.status}` });
  throw new Error(`Facebook rejected the request (HTTP ${response.status}, code ${errorCode || "unknown"}); durable failure recorded and no retry attempted.`);
}
