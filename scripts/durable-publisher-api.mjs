import { createHmac, randomUUID } from "node:crypto";

const AUDIENCE = "nature-frontiers-publisher-api";
const MAX_TOKEN_LIFETIME_SECONDS = 900;

function base64url(value) {
  return Buffer.from(value).toString("base64url");
}

function requiredSecret(value, label) {
  if (typeof value !== "string" || value.length < 32) {
    throw new Error(`${label} must be configured with at least 32 characters of high-entropy secret material.`);
  }
  return value;
}

function requiredIdentity(value, label) {
  if (typeof value !== "string" || !value.trim() || value.length > 200) {
    throw new Error(`${label} must be a non-empty configured actor identity.`);
  }
  return value;
}

function signRoleToken({ role, actor, secret, nowSeconds, lifetimeSeconds }) {
  if (!Number.isInteger(lifetimeSeconds) || lifetimeSeconds < 1 || lifetimeSeconds > MAX_TOKEN_LIFETIME_SECONDS) {
    throw new Error("Publisher API token lifetime must be between 1 and 900 seconds.");
  }
  const header = base64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const claims = {
    role,
    sub: actor,
    aud: AUDIENCE,
    iat: nowSeconds,
    exp: nowSeconds + lifetimeSeconds,
    jti: randomUUID()
  };
  const payload = base64url(JSON.stringify(claims));
  const signingInput = header + "." + payload;
  const signature = createHmac("sha256", secret).update(signingInput).digest("base64url");
  return signingInput + "." + signature;
}

export function createDurablePublisherApi({
  baseUrl,
  publisherSecret,
  publisherId,
  ownerSecret,
  ownerId,
  fetchImpl = fetch,
  now = () => Date.now(),
  tokenLifetimeSeconds = 300
}) {
  let origin;
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password ||
        parsed.pathname !== "/" || parsed.search || parsed.hash) {
      throw new Error("invalid");
    }
    origin = parsed.origin;
  } catch {
    throw new Error("NATURE_FRONTIERS_PUBLISHER_API_URL must be a trusted HTTPS Worker origin.");
  }
  if (typeof fetchImpl !== "function") throw new Error("A fetch implementation is required.");
  const roles = {
    publisher: {
      role: "publisher",
      actor: requiredIdentity(publisherId, "PUBLISHER_DISPATCH_ID"),
      secret: requiredSecret(publisherSecret, "PUBLISHER_DISPATCH_SECRET")
    }
  };
  if (ownerSecret !== undefined || ownerId !== undefined) {
    roles.owner = {
      role: "owner",
      actor: requiredIdentity(ownerId, "PUBLISHER_OWNER_ID"),
      secret: requiredSecret(ownerSecret, "PUBLISHER_OWNER_SECRET")
    };
    if (roles.publisher.actor === roles.owner.actor || roles.publisher.secret === roles.owner.secret) {
      throw new Error("Publisher and owner API identities and signing secrets must be distinct.");
    }
  }

  async function request(roleName, path, { method = "GET", body } = {}) {
    const role = roles[roleName];
    if (!role) throw new Error("Unsupported durable publisher API role.");
    const nowSeconds = Math.floor(now() / 1000);
    const token = signRoleToken({ ...role, nowSeconds, lifetimeSeconds: tokenLifetimeSeconds });
    const response = await fetchImpl(origin + path, {
      method,
      headers: {
        authorization: "Bearer " + token,
        accept: "application/json",
        ...(body === undefined ? {} : { "content-type": "application/json" })
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    let payload;
    try { payload = await response.json(); }
    catch { throw new Error(`Durable publisher API returned a non-JSON response (HTTP ${response.status}).`); }
    if (!response.ok || payload?.ok !== true) {
      const code = typeof payload?.error === "string" ? payload.error : "request_failed";
      throw new Error(`Durable publisher API rejected the request (HTTP ${response.status}, ${code}).`);
    }
    return payload;
  }

  return Object.freeze({
    getContent(contentId) {
      if (typeof contentId !== "string" || !contentId.trim()) throw new Error("A content ID is required.");
      return request("publisher", "/api/content/" + encodeURIComponent(contentId));
    },
    getContentAsOwner(contentId) {
      if (!roles.owner) throw new Error("A separately configured owner identity is required for recovery.");
      if (typeof contentId !== "string" || !contentId.trim()) throw new Error("A content ID is required.");
      return request("owner", "/api/content/" + encodeURIComponent(contentId));
    },
    reservePublication({ contentId, platform, accountId, idempotencyKey, mediaSha256, captionSha256 }) {
      return request("publisher", "/api/publication-reservations", {
        method: "POST",
        body: {
          content_id: contentId,
          platform,
          account_id: accountId,
          idempotency_key: idempotencyKey,
          media_sha256: mediaSha256,
          caption_sha256: captionSha256
        }
      });
    },
    getCircuitBreaker() {
      return request("publisher", "/api/meta/circuit-breaker");
    },
    openCircuitBreaker({ reason }) {
      return request("publisher", "/api/meta/circuit-breaker/open", { method: "POST", body: { reason } });
    },
    resetCircuitBreaker({ reason, manualReviewConfirmed }) {
      return request("owner", "/api/meta/circuit-breaker/reset", { method: "POST", body: { reason, manual_review_confirmed: manualReviewConfirmed === true } });
    },
    recordPublicationAudit({ eventType, reservationId, correlationId, requestSha256, httpStatus, providerObjectId, errorCode }) {
      return request("publisher", "/api/publication-audit-events", { method: "POST", body: {
        event_type: eventType, reservation_id: reservationId, correlation_id: correlationId,
        ...(requestSha256 === undefined ? {} : { request_sha256: requestSha256 }),
        ...(httpStatus === undefined ? {} : { http_status: httpStatus }),
        ...(providerObjectId === undefined ? {} : { provider_object_id: providerObjectId }),
        ...(errorCode === undefined ? {} : { error_code: errorCode })
      } });
    },
    updatePublicationProgress({ attemptId, expectedPhase, phase, providerContainerId }) {
      if (typeof attemptId !== "string" || !attemptId.trim()) throw new Error("A publication attempt ID is required.");
      return request("publisher", "/api/publication-attempts/" + encodeURIComponent(attemptId) + "/progress", {
        method: "POST",
        body: { expected_phase: expectedPhase, phase,
          ...(providerContainerId === undefined ? {} : { provider_container_id: providerContainerId }) }
      });
    },
    updateFacebookReelProgress({ attemptId, expectedPhase, phase, pageId, videoId, mediaSha256 }) {
      if (typeof attemptId !== "string" || !attemptId.trim()) throw new Error("A publication attempt ID is required.");
      if (typeof pageId !== "string" || !pageId.trim() || typeof videoId !== "string" || !videoId.trim() ||
          !/^[a-f0-9]{64}$/i.test(mediaSha256 || "")) throw new Error("Facebook Reel checkpoint identity and exact media hash are required.");
      return request("publisher", "/api/facebook-reel-progress/" + encodeURIComponent(attemptId), {
        method: "POST",
        body: { expected_phase: expectedPhase, phase, page_id: pageId, video_id: videoId, media_sha256: mediaSha256.toLowerCase() }
      });
    },
    reconcilePublication({ attemptId, outcome, platformPostId, errorCode }) {
      if (typeof attemptId !== "string" || !attemptId.trim()) throw new Error("A publication attempt ID is required.");
      return request("publisher", "/api/publication-attempts/" + encodeURIComponent(attemptId) + "/reconcile", {
        method: "POST",
        body: {
          outcome,
          ...(platformPostId === undefined ? {} : { platform_post_id: platformPostId }),
          ...(errorCode === undefined ? {} : { error_code: errorCode })
        }
      });
    },
    reconcilePublicationAsOwner({ attemptId, outcome, platformPostId, errorCode }) {
      if (!roles.owner) throw new Error("A separately configured owner identity is required for reconciliation.");
      if (typeof attemptId !== "string" || !attemptId.trim()) throw new Error("A publication attempt ID is required.");
      return request("owner", "/api/publication-attempts/" + encodeURIComponent(attemptId) + "/reconcile", {
        method: "POST",
        body: {
          outcome,
          ...(platformPostId === undefined ? {} : { platform_post_id: platformPostId }),
          ...(errorCode === undefined ? {} : { error_code: errorCode })
        }
      });
    }
  });
}
