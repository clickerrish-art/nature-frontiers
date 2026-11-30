import { createHash, randomUUID } from "node:crypto";

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

async function loadApprovedFacebookPhoto({ fetchImpl, item }) {
  if (item.content_type !== "feed_post") {
    throw new Error("Facebook media dispatch currently supports approved feed photos only; Reels remain disabled.");
  }
  let mediaUrl;
  try { mediaUrl = new URL(item.media_url); } catch { throw new Error("Approved Facebook media URL is invalid."); }
  if (mediaUrl.protocol !== "https:" || mediaUrl.username || mediaUrl.password ||
      mediaUrl.hostname === "localhost" || mediaUrl.hostname.endsWith(".localhost")) {
    throw new Error("Approved Facebook media must use a public HTTPS URL.");
  }
  const response = await fetchImpl(mediaUrl.href, { method: "GET", redirect: "error" });
  if (!response.ok) throw new Error(`Approved Facebook media could not be retrieved (HTTP ${response.status}).`);
  const mimeType = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (!["image/jpeg", "image/png"].includes(mimeType)) {
    throw new Error("Facebook feed media must be a validated JPEG or PNG image.");
  }
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > 10 * 1024 * 1024) {
    throw new Error("Facebook feed photo exceeds the 10 MB Page Photos limit.");
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!bytes.byteLength || bytes.byteLength > 10 * 1024 * 1024) {
    throw new Error("Facebook feed photo is empty or exceeds the 10 MB Page Photos limit.");
  }
  if (sha256(bytes) !== item.media_sha256) {
    throw new Error("Retrieved Facebook media bytes do not match the approved SHA-256 hash.");
  }
  return { bytes, mimeType };
}

async function readBackFacebookPost({ fetchImpl, graphVersion, accessToken, postId }) {
  const verifyUrl = new URL(`https://graph.facebook.com/${graphVersion}/${encodeURIComponent(postId)}`);
  verifyUrl.searchParams.set("fields", "id,created_time,permalink_url");
  const response = await fetchImpl(verifyUrl.href, {
    method: "GET",
    headers: { authorization: "Bearer " + accessToken, accept: "application/json" },
    redirect: "error"
  });
  if (!response.ok) throw new Error(`Facebook read-back failed (HTTP ${response.status}).`);
  const verified = await response.json();
  if (!verified || verified.id !== postId) throw new Error("Facebook remote post ID did not match the audited provider response.");
  return verified;
}

/**
 * Owner-only recovery for an ambiguous Facebook photo result. It performs a
 * read-only Graph lookup using the provider ID already persisted in the
 * provider-response audit, then asks the owner-scoped D1 API to reconcile.
 * It never creates or retries a provider post.
 */
export async function recoverFacebookPublication({
  ownerApi, fetchImpl = fetch, graphVersion, accessToken, contentId, reservationId
}) {
  if (!ownerApi || typeof ownerApi.getContentAsOwner !== "function" ||
      typeof ownerApi.reconcilePublicationAsOwner !== "function") {
    throw new Error("A separately authenticated owner API is required for Facebook recovery.");
  }
  if (!/^v\\d+\\.\\d+$/.test(graphVersion || "") || !accessToken || !contentId || !reservationId) {
    throw new Error("Facebook recovery requires the configured Graph version, Page token, content and reservation IDs.");
  }
  const response = await ownerApi.getContentAsOwner(contentId);
  const item = response?.item;
  const attempt = item?.attempts?.find((entry) => entry.id === reservationId);
  if (!item || item.id !== contentId || item.status !== "held" || !attempt ||
      attempt.platform !== "facebook" || attempt.state !== "ambiguous" ||
      !/^[a-f0-9]{64}$/i.test(attempt.media_sha256 || "") ||
      attempt.media_sha256 !== item.media_sha256 || attempt.caption_sha256 !== item.caption_sha256 ||
      typeof attempt.provider_object_id !== "string" || !attempt.provider_object_id.trim()) {
    throw new Error("No exact ambiguous Facebook attempt with an audited provider post ID is eligible for owner read-back recovery.");
  }
  const verified = await readBackFacebookPost({
    fetchImpl, graphVersion, accessToken, postId: attempt.provider_object_id
  });
  const result = await ownerApi.reconcilePublicationAsOwner({
    attemptId: reservationId, outcome: "confirmed", platformPostId: attempt.provider_object_id
  });
  return {
    ...result, reservation_id: reservationId, platform_post_id: attempt.provider_object_id,
    permalink_url: typeof verified.permalink_url === "string" ? verified.permalink_url : undefined
  };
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
  if (!/^v\d+\.\d+$/.test(graphVersion || "") || !pageId || !accessToken || !contentId || !message) {
    throw new Error("Facebook provider configuration and approved durable content are required.");
  }
  const content = await api.getContent(contentId);
  const item = content?.item;
  if (!item || item.id !== contentId || item.status !== "approved" || item.caption !== message ||
      !/^[a-f0-9]{64}$/i.test(item.media_sha256 || "") ||
      sha256(item.caption) !== item.caption_sha256 || typeof item.media_url !== "string") {
    throw new Error("Durable Facebook content must be approved and match the exact caption, media URL and media hashes.");
  }
  const circuit = await api.getCircuitBreaker();
  if (circuit?.open === true) throw new Error("Meta circuit breaker is open; manual owner review is required.");

  // Verify the exact approved photo bytes before reserving or contacting Meta.
  const media = await loadApprovedFacebookPhoto({ fetchImpl, item });
  const correlationId = randomUUID();
  const requestHash = sha256(Buffer.concat([
    Buffer.from(item.caption_sha256, "utf8"), Buffer.from("\n"), Buffer.from(item.media_sha256, "utf8")
  ]));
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
    await api.recordPublicationAudit({ ...auditBase, eventType: "provider.request", requestSha256: requestHash });
  } catch {
    await api.reconcilePublication({ attemptId, outcome: "failed", errorCode: "AUDIT_REQUEST_FAILED" });
    throw new Error("Provider request was not sent because durable request audit failed.");
  }

  let response;
  try {
    const form = new FormData();
    form.set("caption", message);
    form.set("published", "true");
    form.set("source", new Blob([media.bytes], { type: media.mimeType }), media.mimeType === "image/png" ? "approved.png" : "approved.jpg");
    form.set("access_token", accessToken);
    response = await fetchImpl(
      `https://graph.facebook.com/${graphVersion}/${encodeURIComponent(pageId)}/photos`,
      { method: "POST", body: form }
    );
  } catch {
    try { await api.recordPublicationAudit({ ...auditBase, eventType: "provider.ambiguous", errorCode: "TRANSPORT_TIMEOUT" }); } catch {}
    try { await api.reconcilePublication({ attemptId, outcome: "ambiguous", errorCode: "TRANSPORT_TIMEOUT" }); } catch {}
    throw new Error("Facebook result is ambiguous. Reservation is held for owner reconciliation; no retry was attempted.");
  }

  let payload = {};
  try { payload = await response.json(); } catch {}
  // Page Photos returns both a photo object ID and a Page post ID. Only
  // post_id identifies the published Page post that can be read back.
  const providerId = typeof payload?.post_id === "string" ? payload.post_id : undefined;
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
    let readBack;
    try {
      readBack = await readBackFacebookPost({ fetchImpl, graphVersion, accessToken, postId: providerId });
      const verified = readBack;
      const result = await api.reconcilePublication({ attemptId, outcome: "confirmed", platformPostId: providerId });
      return {
        ...result, reservation_id: attemptId, platform_post_id: providerId,
        permalink_url: typeof verified.permalink_url === "string" ? verified.permalink_url : undefined,
        completed_at: now()
      };
    } catch {
      try { await api.recordPublicationAudit({ ...auditBase, eventType: "provider.ambiguous", errorCode: "REMOTE_READBACK_FAILED" }); } catch {}
      try { await api.reconcilePublication({ attemptId, outcome: "ambiguous", errorCode: "REMOTE_READBACK_FAILED" }); } catch {}
      throw new Error("Facebook created a post but remote read-back could not verify it. The provider ID is retained for owner recovery; no retry was attempted.");
    }
  }
  if (response.status >= 500 || !payload?.error) {
    try { await api.reconcilePublication({ attemptId, outcome: "ambiguous", errorCode: errorCode || "PROVIDER_RESULT_UNCLEAR" }); } catch {}
    throw new Error("Facebook result is ambiguous. Reservation is held for owner reconciliation; no retry was attempted.");
  }
  await api.reconcilePublication({ attemptId, outcome: "failed", errorCode: errorCode || `HTTP_${response.status}` });
  throw new Error(`Facebook rejected the request (HTTP ${response.status}, code ${errorCode || "unknown"}); durable failure recorded and no retry attempted.`);
}
