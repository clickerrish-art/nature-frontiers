const MEDIA_PATH = /^\/media\/instagram\/media-([a-f0-9]{64})\.(jpg|jpeg|mp4)$/i;
const ALLOWED_TYPES = new Set(["image/jpeg", "video/mp4"]);
const MAX_WEBHOOK_BYTES = 1024 * 1024;
const MAX_MEDIA_ASSET_BYTES = 25 * 1024 * 1024;

function json(body, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function constantTimeEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string" || left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  return difference === 0;
}

function toHex(bytes) {
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(bytes) {
  return toHex(await crypto.subtle.digest("SHA-256", bytes));
}

async function verifyMetaSignature(rawBody, signature, appSecret) {
  if (typeof signature !== "string" || !/^sha256=[a-f0-9]{64}$/i.test(signature) || typeof appSecret !== "string" || !appSecret) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(appSecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const digest = await crypto.subtle.sign("HMAC", key, rawBody);
  return constantTimeEqual(signature.toLowerCase(), `sha256=${toHex(digest)}`);
}

async function readBoundedBody(request, limit) {
  if (!request.body) return new ArrayBuffer(0);
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        throw new Error("Webhook body too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body.buffer;
}

async function handleMetaWebhook(request, env) {
  const url = new URL(request.url);
  if (request.method === "GET") {
    const mode = url.searchParams.get("hub.mode");
    const token = url.searchParams.get("hub.verify_token");
    const challenge = url.searchParams.get("hub.challenge");
    if (mode !== "subscribe" || !constantTimeEqual(token, env.META_WEBHOOK_VERIFY_TOKEN) || !challenge || challenge.length > 2048) {
      return new Response("Webhook verification rejected", { status: 403, headers: { "Cache-Control": "no-store" } });
    }
    return new Response(challenge, { status: 200, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
  }
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST", "Cache-Control": "no-store" } });
  if (!env.META_APP_SECRET || !env.META_WEBHOOK_VERIFY_TOKEN || !env.DB) return json({ ok: false, error: "webhook_configuration_unavailable" }, 503);

  const declaredLength = Number(request.headers.get("content-length") || 0);
  if (declaredLength > MAX_WEBHOOK_BYTES) return new Response("Webhook body too large", { status: 413, headers: { "Cache-Control": "no-store" } });
  let rawBody;
  try { rawBody = await readBoundedBody(request, MAX_WEBHOOK_BYTES); }
  catch { return new Response("Webhook body too large", { status: 413, headers: { "Cache-Control": "no-store" } }); }
  const signature = request.headers.get("x-hub-signature-256");
  if (!(await verifyMetaSignature(rawBody, signature, env.META_APP_SECRET))) {
    return new Response("Webhook signature invalid", { status: 401, headers: { "Cache-Control": "no-store" } });
  }

  let event;
  try { event = JSON.parse(new TextDecoder().decode(rawBody)); }
  catch { return new Response("Webhook JSON invalid", { status: 400, headers: { "Cache-Control": "no-store" } }); }
  if (!event || typeof event !== "object" || Array.isArray(event) || typeof event.object !== "string" || !Array.isArray(event.entry)) {
    return new Response("Webhook event schema invalid", { status: 400, headers: { "Cache-Control": "no-store" } });
  }

  try {
    const eventId = await sha256Hex(rawBody);
    const result = await env.DB.prepare(
      "INSERT OR IGNORE INTO meta_webhook_events (event_id, received_at, object_type, entry_count) VALUES (?, ?, ?, ?)"
    ).bind(eventId, new Date().toISOString(), event.object, event.entry.length).run();
    if (result?.success !== true) throw new Error("D1 persistence failed");
  } catch {
    return new Response("Webhook persistence unavailable", { status: 503, headers: { "Cache-Control": "no-store" } });
  }
  return new Response("EVENT_RECEIVED", { status: 200, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
}


const API_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{2,127}$/;
const API_HASH = /^[a-f0-9]{64}$/i;

function safePublicHttps(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) return false;
    const host = url.hostname.toLowerCase();
    if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return false;
    if (/^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)) return false;
    if (host === "0.0.0.0" || host === "::1" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80:")) return false;
    return true;
  } catch { return false; }
}

function apiStatement(env, sql, params = []) {
  const statement = env.DB.prepare(sql);
  return params.length ? statement.bind(...params) : statement;
}

async function apiFirst(env, sql, params = []) {
  return apiStatement(env, sql, params).first();
}

async function apiAll(env, sql, params = []) {
  const result = await apiStatement(env, sql, params).all();
  return result?.results || [];
}

async function apiBatch(env, statements) {
  const results = await env.DB.batch(statements);
  if (!Array.isArray(results) || results.some((result) => result?.success !== true)) throw new Error("D1 batch persistence failed");
  return results;
}

function auditStatement(env, eventType, contentId, actor, details, timestamp) {
  return apiStatement(env,
    "INSERT INTO audit_events (id, event_type, content_id, actor, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    [crypto.randomUUID(), eventType, contentId || null, actor, JSON.stringify(details), timestamp]);
}

const API_ROLE_CONFIG = [
  { role: "creator", token: "PUBLISHER_CREATOR_SECRET", identity: "PUBLISHER_CREATOR_ID" },
  { role: "reviewer", token: "PUBLISHER_REVIEWER_SECRET", identity: "PUBLISHER_REVIEWER_ID" },
  { role: "publisher", token: "PUBLISHER_DISPATCH_SECRET", identity: "PUBLISHER_DISPATCH_ID" },
  { role: "owner", token: "PUBLISHER_OWNER_SECRET", identity: "PUBLISHER_OWNER_ID" }
];

function decodeBase64Url(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const base64 = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - value.length % 4) % 4);
    const binary = atob(base64);
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch { return null; }
}

async function verifyPublisherJwt(token, entry, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (typeof token !== "string" || token.length > 4096) return false;
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const headerBytes = decodeBase64Url(parts[0]);
  const payloadBytes = decodeBase64Url(parts[1]);
  const signature = decodeBase64Url(parts[2]);
  if (!headerBytes || !payloadBytes || !signature) return false;
  let header, claims;
  try {
    header = JSON.parse(new TextDecoder().decode(headerBytes));
    claims = JSON.parse(new TextDecoder().decode(payloadBytes));
  } catch { return false; }
  if (!header || header.alg !== "HS256" || header.typ !== "JWT" ||
      !claims || claims.role !== entry.role || claims.sub !== entry.actor ||
      claims.aud !== "nature-frontiers-publisher-api" ||
      !Number.isInteger(claims.iat) || !Number.isInteger(claims.exp) ||
      claims.iat > nowSeconds + 30 || claims.exp <= nowSeconds ||
      claims.exp <= claims.iat || claims.exp - claims.iat > 900 ||
      typeof claims.jti !== "string" || !/^[a-f0-9-]{36}$/i.test(claims.jti)) return false;
  try {
    const key = await crypto.subtle.importKey(
      "raw", new TextEncoder().encode(entry.secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    return await crypto.subtle.verify("HMAC", key, signature, new TextEncoder().encode(parts[0] + "." + parts[1]));
  } catch { return false; }
}

async function resolveApiPrincipal(request, env) {
  const authorization = request.headers.get("authorization") || "";
  const supplied = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  const configured = API_ROLE_CONFIG.map((entry) => ({
    ...entry, secret: env[entry.token], actor: env[entry.identity]
  }));
  const recoveryOwnerSecret = env.PUBLISHER_OWNER_RECOVERY_SECRET;
  const recoveryOwnerId = env.PUBLISHER_OWNER_RECOVERY_ID;
  if (recoveryOwnerSecret !== undefined || recoveryOwnerId !== undefined) {
    configured.push({ role: "owner", secret: recoveryOwnerSecret, actor: recoveryOwnerId });
  }
  if (configured.some((entry) => typeof entry.secret !== "string" || entry.secret.length < 32 ||
      typeof entry.actor !== "string" || !entry.actor.trim() || entry.actor.length > 200)) {
    return { error: "publisher_api_not_configured", status: 503 };
  }
  if (new Set(configured.map((entry) => entry.secret)).size !== configured.length ||
      new Set(configured.map((entry) => entry.actor)).size !== configured.length) {
    return { error: "publisher_api_identity_configuration_invalid", status: 503 };
  }
  const parts = supplied.split(".");
  const payloadBytes = parts.length === 3 ? decodeBase64Url(parts[1]) : null;
  if (!payloadBytes) return { error: "unauthorized", status: 401 };
  let claims;
  try { claims = JSON.parse(new TextDecoder().decode(payloadBytes)); }
  catch { return { error: "unauthorized", status: 401 }; }
  const candidates = configured.filter((candidate) => candidate.role === claims?.role);
  let entry = null;
  for (const candidate of candidates) {
    if (await verifyPublisherJwt(supplied, candidate)) {
      entry = candidate;
      break;
    }
  }
  if (!entry) return { error: "unauthorized", status: 401 };
  return { role: entry.role, actor: entry.actor, tokenId: claims.jti };
}

function requiredApiRoles(parts, method) {
  if (parts.length === 2 && parts[1] === "content" && method === "GET") return ["creator", "reviewer", "publisher", "owner"];
  if (parts.length === 3 && parts[1] === "content" && method === "GET") return ["creator", "reviewer", "publisher", "owner"];
  if (parts.length === 3 && parts[1] === "content" && method === "PUT") return ["creator"];
  if (parts.length === 2 && parts[1] === "content" && method === "POST") return ["creator"];
  if (parts.length === 4 && parts[1] === "content" && ["rights", "media-evidence", "review-evidence"].includes(parts[3]) && method === "PUT") return ["reviewer"];
  if (parts.length === 4 && parts[1] === "content" && parts[3] === "submit-review" && method === "POST") return ["creator"];
  if (parts.length === 4 && parts[1] === "content" && parts[3] === "approval" && method === "POST") return ["reviewer"];
  if (parts.length === 2 && parts[1] === "publication-reservations" && method === "POST") return ["publisher"];
  if (parts.length === 2 && parts[1] === "publication-audit-events" && method === "POST") return ["publisher"];
  if (parts.length === 3 && parts[1] === "meta" && parts[2] === "circuit-breaker" && method === "GET") return ["publisher", "owner"];
  if (parts.length === 4 && parts[1] === "meta" && parts[2] === "circuit-breaker" && parts[3] === "open" && method === "POST") return ["publisher"];
  if (parts.length === 4 && parts[1] === "meta" && parts[2] === "circuit-breaker" && parts[3] === "reset" && method === "POST") return ["owner"];
  if (parts.length === 4 && parts[1] === "publication-attempts" && parts[3] === "progress" && method === "POST") return ["publisher"];
  if (parts.length === 3 && parts[1] === "facebook-reel-progress" && method === "POST") return ["publisher"];
  if (parts.length === 4 && parts[1] === "publication-attempts" && parts[3] === "reconcile" && method === "POST") return ["publisher", "owner"];
  return [];
}

async function getDraftCreator(env, contentId) {
  const row = await apiFirst(env,
    "SELECT actor FROM audit_events WHERE content_id = ? AND event_type = 'content.draft_created' ORDER BY created_at ASC, rowid ASC LIMIT 1",
    [contentId]);
  return row?.actor || null;
}

function validRightsRecord(record, now = Date.now()) {
  if (!record || !["licensed", "owned", "public_domain"].includes(record.rights_status)) return false;
  if (!record.verified_by || !record.verified_at || !Number.isFinite(Date.parse(record.verified_at))) return false;
  if (record.expires_at && (!Number.isFinite(Date.parse(record.expires_at)) || Date.parse(record.expires_at) <= now)) return false;
  if (record.rights_status === "licensed" && (!record.rights_holder || !record.source_url || !safePublicHttps(record.source_url) || !record.license_reference)) return false;
  if (record.rights_status === "owned" && !record.rights_holder) return false;
  if (record.rights_status === "public_domain" && (!record.source_url || !safePublicHttps(record.source_url) || !record.license_reference)) return false;
  return true;
}

function validMediaEvidence(record, caption, mediaHash) {
  if (!record || record.media_sha256 !== mediaHash || record.synthetic_visuals !== 0 || record.ai_generated_video !== 0 ||
      record.provenance_review_passed !== 1 || !record.provenance_reviewer ||
      !record.provenance_reviewed_at || !Number.isFinite(Date.parse(record.provenance_reviewed_at))) return false;
  if (record.media_origin === "licensed_stock") {
    return record.stock_footage_used === 1 && !!record.source_creator && !!record.license_name &&
      !!record.license_evidence_url && safePublicHttps(record.license_evidence_url) &&
      typeof record.on_screen_disclosure_text === "string" && /licensed stock (?:footage|image|photo)/i.test(record.on_screen_disclosure_text) &&
      record.on_screen_disclosure_media_sha256 === mediaHash &&
      !!record.caption_attribution && caption.includes(record.caption_attribution);
  }
  if (record.media_origin === "original_camera_recording") {
    return record.stock_footage_used === 0 && !!record.source_recording_id &&
      record.original_camera_file_sha256 === mediaHash && record.original_recording_retained === 1;
  }
  return false;
}

function validReviewEvidence(record, contentId, mediaHash, captionHash) {
  if (!record || record.content_id !== contentId || record.content_sha256 !== mediaHash ||
      record.caption_sha256 !== captionHash || !record.reviewer ||
      !record.reviewed_at || !Number.isFinite(Date.parse(record.reviewed_at))) return false;
  return ["human_review_confirmed", "content_accuracy_confirmed", "wildlife_welfare_confirmed",
    "non_graphic_review_passed", "media_integrity_review_passed", "media_technical_review_passed",
    "watermark_scan_passed", "media_accessibility_confirmed", "script_originality_confirmed",
    "voiceover_originality_confirmed"].every((field) => record[field] === 1);
}

async function apiBody(request) {
  let bytes;
  try { bytes = await readBoundedBody(request, 64 * 1024); }
  catch { return { error: "body_too_large", status: 413 }; }
  if (!bytes.byteLength) return { error: "json_body_required", status: 400 };
  try {
    const value = JSON.parse(new TextDecoder().decode(bytes));
    if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "json_object_required", status: 400 };
    return { value };
  } catch { return { error: "invalid_json", status: 400 }; }
}

async function handlePublisherApi(request, env) {
  const principal = await resolveApiPrincipal(request, env);
  if (principal.error) return json({ ok: false, error: principal.error }, principal.status);
  if (!env.DB) return json({ ok: false, error: "database_unavailable" }, 503);

  const url = new URL(request.url);
  const parts = url.pathname.split("/").filter(Boolean);
  const method = request.method;
  const allowedRoles = requiredApiRoles(parts, method);
  if (!allowedRoles.length) return json({ ok: false, error: "not_found" }, 404);
  if (!allowedRoles.includes(principal.role)) return json({ ok: false, error: "forbidden_role" }, 403);
  const timestamp = new Date().toISOString();
  const bodyResult = ["POST", "PUT"].includes(method) ? await apiBody(request) : null;
  if (bodyResult?.error) return json({ ok: false, error: bodyResult.error }, bodyResult.status);
  const body = bodyResult?.value || {};

  try {
    if (parts.length === 2 && parts[1] === "content" && method === "GET") {
      const items = await apiAll(env, "SELECT id, content_type, caption, media_url, media_sha256, status, scheduled_at, created_at, updated_at FROM content_items ORDER BY created_at DESC LIMIT 100");
      return json({ ok: true, items });
    }

    if (parts.length === 2 && parts[1] === "content" && method === "POST") {
      const id = typeof body.id === "string" ? body.id : crypto.randomUUID();
      const mediaHash = typeof body.media_sha256 === "string" ? body.media_sha256.toLowerCase() : "";
      if (!API_ID.test(id) || !["feed_post", "reel"].includes(body.content_type) ||
          typeof body.caption !== "string" || !body.caption.trim() || body.caption.length > 10000 ||
          !safePublicHttps(body.media_url) || !API_HASH.test(mediaHash)) {
        return json({ ok: false, error: "invalid_content_record" }, 400);
      }
      const captionHash = await sha256Hex(new TextEncoder().encode(body.caption));
      const matchesContent = (row) => row && row.content_type === body.content_type &&
        row.caption === body.caption && row.caption_sha256 === captionHash &&
        row.media_url === body.media_url && row.media_sha256 === mediaHash;
      const existing = await apiFirst(env, "SELECT id, content_type, caption, caption_sha256, media_url, media_sha256, status FROM content_items WHERE id = ?", [id]);
      if (existing) {
        if (!matchesContent(existing)) return json({ ok: false, error: "content_id_payload_conflict" }, 409);
        return json({ ok: true, content_id: id, status: existing.status, idempotent_replay: true });
      }
      let results;
      try {
        results = await apiBatch(env, [
          apiStatement(env, "INSERT INTO content_items (id, content_type, caption, media_url, media_sha256, caption_sha256, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, ?)",
            [id, body.content_type, body.caption, body.media_url, mediaHash, captionHash, timestamp, timestamp]),
          auditStatement(env, "content.draft_created", id, principal.actor, { content_type: body.content_type, caption_sha256: captionHash, media_sha256: mediaHash }, timestamp)
        ]);
      } catch (error) {
        const raced = await apiFirst(env, "SELECT id, content_type, caption, caption_sha256, media_url, media_sha256, status FROM content_items WHERE id = ?", [id]);
        if (matchesContent(raced)) return json({ ok: true, content_id: id, status: raced.status, idempotent_replay: true });
        if (raced) return json({ ok: false, error: "content_id_payload_conflict" }, 409);
        throw error;
      }
      if (results[0]?.meta?.changes !== 1) return json({ ok: false, error: "content_not_created" }, 409);
      return json({ ok: true, content_id: id, status: "draft" }, 201);
    }

    if (parts.length === 3 && parts[1] === "content" && method === "GET") {
      const item = await apiFirst(env, "SELECT * FROM content_items WHERE id = ?", [parts[2]]);
      if (!item) return json({ ok: false, error: "content_not_found" }, 404);
      const [rights, evidence, reviewEvidence, approvals, targets, attempts] = await Promise.all([
        apiFirst(env, "SELECT * FROM media_rights WHERE media_sha256 = ?", [item.media_sha256]),
        apiFirst(env, "SELECT * FROM media_evidence WHERE media_sha256 = ?", [item.media_sha256]),
        apiFirst(env, "SELECT * FROM review_evidence WHERE content_id = ? AND content_sha256 = ?", [item.id, item.media_sha256]),
        apiAll(env, "SELECT id, reviewer, decision, content_sha256, caption_sha256, created_at FROM approvals WHERE content_id = ? ORDER BY created_at DESC, rowid DESC", [item.id]),
        apiAll(env, "SELECT platform, account_id, platform_media_id, published_at, status FROM content_targets WHERE content_id = ?", [item.id]),
        apiAll(env, "SELECT p.id, p.platform, p.account_id, p.idempotency_key, p.state, p.caption_sha256, p.media_sha256, p.provider_phase, p.platform_post_id, (SELECT a.provider_object_id FROM publisher_provider_audit a WHERE a.reservation_id = p.id AND a.event_type = 'provider.response' AND a.provider_object_id IS NOT NULL ORDER BY a.created_at DESC, a.rowid DESC LIMIT 1) AS provider_object_id, p.started_at, p.finished_at, p.error_code FROM publication_attempts p WHERE p.content_id = ? ORDER BY p.started_at DESC", [item.id])
      ]);
      return json({ ok: true, item, rights, evidence, review_evidence: reviewEvidence, approvals, targets, attempts });
    }

    if (parts.length === 3 && parts[1] === "content" && method === "PUT") {
      const item = await apiFirst(env, "SELECT * FROM content_items WHERE id = ?", [parts[2]]);
      if (!item) return json({ ok: false, error: "content_not_found" }, 404);
      const creator = await getDraftCreator(env, item.id);
      if (!creator || creator !== principal.actor) return json({ ok: false, error: "original_creator_required" }, 403);
      if (["publishing", "published"].includes(item.status)) {
        return json({ ok: false, error: "content_locked_after_publication_starts" }, 409);
      }
      const activeAttempt = await apiFirst(env,
        "SELECT id, state FROM publication_attempts WHERE content_id = ? AND state IN ('reserved','ambiguous','confirmed') LIMIT 1",
        [item.id]);
      if (activeAttempt) return json({ ok: false, error: "publication_attempt_requires_reconciliation" }, 409);

      const mediaHash = typeof body.media_sha256 === "string" ? body.media_sha256.toLowerCase() : "";
      if (![ "feed_post", "reel" ].includes(body.content_type) ||
          typeof body.caption !== "string" || !body.caption.trim() || body.caption.length > 10000 ||
          !safePublicHttps(body.media_url) || !API_HASH.test(mediaHash)) {
        return json({ ok: false, error: "invalid_content_record" }, 400);
      }
      const captionHash = await sha256Hex(new TextEncoder().encode(body.caption));
      const oldCaptionHash = await sha256Hex(new TextEncoder().encode(item.caption));
      if (item.caption_sha256 !== oldCaptionHash) {
        return json({ ok: false, error: "stored_content_hash_integrity_conflict" }, 409);
      }
      if (item.content_type === body.content_type && item.caption === body.caption &&
          item.media_url === body.media_url && item.media_sha256 === mediaHash) {
        return json({ ok: true, content_id: item.id, status: item.status, idempotent_replay: true,
          caption_sha256: captionHash, media_sha256: mediaHash });
      }

      const eventId = crypto.randomUUID();
      const results = await apiBatch(env, [
        apiStatement(env, "UPDATE content_items SET content_type = ?, caption = ?, media_url = ?, media_sha256 = ?, caption_sha256 = ?, status = 'draft', scheduled_at = NULL, updated_at = ? WHERE id = ? AND status = ? AND caption_sha256 = ? AND media_sha256 = ? AND NOT EXISTS (SELECT 1 FROM publication_attempts p WHERE p.content_id = content_items.id AND p.state IN ('reserved','ambiguous','confirmed'))",
          [body.content_type, body.caption, body.media_url, mediaHash, captionHash, timestamp,
            item.id, item.status, oldCaptionHash, item.media_sha256]),
        apiStatement(env, "DELETE FROM review_evidence WHERE content_id = ? AND changes() = 1", [item.id]),
        apiStatement(env, "INSERT INTO audit_events (id, event_type, content_id, actor, details_json, created_at) SELECT ?, 'content.edited', ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM content_items WHERE id = ? AND status = 'draft' AND updated_at = ? AND caption_sha256 = ? AND media_sha256 = ?)",
          [eventId, item.id, principal.actor,
            JSON.stringify({ previous_caption_sha256: oldCaptionHash, caption_sha256: captionHash,
              previous_media_sha256: item.media_sha256, media_sha256: mediaHash }),
            timestamp, item.id, timestamp, captionHash, mediaHash])
      ]);
      if (results[0]?.meta?.changes !== 1 || results[2]?.meta?.changes !== 1) {
        return json({ ok: false, error: "content_edit_state_conflict" }, 409);
      }
      // Approval rows are retained as immutable history. A changed hash and draft
      // status make every prior approval unusable until fresh review and approval.
      return json({ ok: true, content_id: item.id, status: "draft",
        caption_sha256: captionHash, media_sha256: mediaHash });
    }

    if (parts.length === 4 && parts[1] === "content" && parts[3] === "rights" && method === "PUT") {
      const item = await apiFirst(env, "SELECT id, media_sha256, status FROM content_items WHERE id = ?", [parts[2]]);
      if (!item) return json({ ok: false, error: "content_not_found" }, 404);
      if (item.status === "publishing") return json({ ok: false, error: "media_rights_locked_during_publication" }, 409);
      const mediaHash = typeof body.media_sha256 === "string" ? body.media_sha256.toLowerCase() : "";
      const status = body.rights_status;
      if (mediaHash !== item.media_sha256 || !["unverified", "licensed", "owned", "public_domain", "rejected"].includes(status)) {
        return json({ ok: false, error: "invalid_rights_record_or_media_hash_mismatch" }, 400);
      }
      const record = {
        rights_status: status, rights_holder: body.rights_holder || null, source_url: body.source_url || null,
        license_reference: body.license_reference || null, verified_by: principal.actor,
        verified_at: timestamp, expires_at: body.expires_at || null
      };
      if (["licensed", "owned", "public_domain"].includes(status) && !validRightsRecord(record)) {
        return json({ ok: false, error: "rights_evidence_incomplete_or_expired" }, 400);
      }
      if (record.source_url && !safePublicHttps(record.source_url)) return json({ ok: false, error: "rights_source_must_be_public_https" }, 400);
      const results = await apiBatch(env, [
        apiStatement(env, "INSERT INTO media_rights (media_sha256, rights_status, rights_holder, source_url, license_reference, verified_by, verified_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(media_sha256) DO UPDATE SET rights_status=excluded.rights_status, rights_holder=excluded.rights_holder, source_url=excluded.source_url, license_reference=excluded.license_reference, verified_by=excluded.verified_by, verified_at=excluded.verified_at, expires_at=excluded.expires_at",
          [mediaHash, record.rights_status, record.rights_holder, record.source_url, record.license_reference, record.verified_by, record.verified_at, record.expires_at]),
        apiStatement(env, "UPDATE content_items SET status = 'held', updated_at = ? WHERE id = ? AND status IN ('needs_review','approved','scheduled')", [timestamp, item.id]),
        apiStatement(env, "DELETE FROM media_evidence WHERE media_sha256 = ?", [mediaHash]),
        apiStatement(env, "DELETE FROM review_evidence WHERE content_id = ?", [item.id]),
        auditStatement(env, "media.rights_updated", item.id, principal.actor, { media_sha256: mediaHash, rights_status: status, verified_by: record.verified_by }, timestamp)
      ]);
      if (results.some((result) => result?.success !== true)) return json({ ok: false, error: "rights_persistence_failed" }, 503);
      return json({ ok: true, content_id: item.id, rights_status: status });
    }

    if (parts.length === 4 && parts[1] === "content" && parts[3] === "media-evidence" && method === "PUT") {
      const item = await apiFirst(env, "SELECT id, caption, media_sha256, status FROM content_items WHERE id = ?", [parts[2]]);
      if (!item) return json({ ok: false, error: "content_not_found" }, 404);
      if (["publishing", "published"].includes(item.status)) return json({ ok: false, error: "media_evidence_locked_after_publication_starts" }, 409);
      const mediaHash = typeof body.media_sha256 === "string" ? body.media_sha256.toLowerCase() : "";
      const origin = body.media_origin;
      const rights = await apiFirst(env, "SELECT * FROM media_rights WHERE media_sha256 = ?", [item.media_sha256]);
      if (mediaHash !== item.media_sha256 || body.synthetic_visuals !== false || body.ai_generated_video !== false ||
          body.provenance_review_passed !== true ||
          !validRightsRecord(rights)) {
        return json({ ok: false, error: "media_provenance_or_rights_evidence_invalid" }, 400);
      }
      const stock = origin === "licensed_stock";
      const original = origin === "original_camera_recording";
      if (!stock && !original) return json({ ok: false, error: "unsupported_media_origin" }, 400);
      if (stock && (body.stock_footage_used !== true || rights.rights_status !== "licensed" ||
          typeof body.source_creator !== "string" || !body.source_creator.trim() ||
          typeof body.license_name !== "string" || !body.license_name.trim() ||
          !safePublicHttps(body.license_evidence_url) ||
          typeof body.on_screen_disclosure_text !== "string" || !/licensed stock (?:footage|image|photo)/i.test(body.on_screen_disclosure_text) ||
          body.on_screen_disclosure_media_sha256 !== mediaHash ||
          typeof body.caption_attribution !== "string" || !body.caption_attribution.trim() || !item.caption.includes(body.caption_attribution))) {
        return json({ ok: false, error: "licensed_stock_source_license_provenance_or_disclosure_incomplete" }, 400);
      }
      if (original && (body.stock_footage_used !== false || rights.rights_status !== "owned" ||
          typeof body.source_recording_id !== "string" || !body.source_recording_id.trim() ||
          body.original_camera_file_sha256 !== mediaHash || body.original_recording_retained !== true)) {
        return json({ ok: false, error: "original_camera_provenance_incomplete" }, 400);
      }
      const results = await apiBatch(env, [
        apiStatement(env, "INSERT INTO media_evidence (media_sha256, media_origin, stock_footage_used, synthetic_visuals, ai_generated_video, source_creator, license_name, license_evidence_url, source_recording_id, original_camera_file_sha256, original_recording_retained, provenance_review_passed, provenance_reviewer, provenance_reviewed_at, on_screen_disclosure_text, on_screen_disclosure_media_sha256, caption_attribution, created_at) VALUES (?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?) ON CONFLICT(media_sha256) DO UPDATE SET media_origin=excluded.media_origin, stock_footage_used=excluded.stock_footage_used, synthetic_visuals=0, ai_generated_video=0, source_creator=excluded.source_creator, license_name=excluded.license_name, license_evidence_url=excluded.license_evidence_url, source_recording_id=excluded.source_recording_id, original_camera_file_sha256=excluded.original_camera_file_sha256, original_recording_retained=excluded.original_recording_retained, provenance_review_passed=1, provenance_reviewer=excluded.provenance_reviewer, provenance_reviewed_at=excluded.provenance_reviewed_at, on_screen_disclosure_text=excluded.on_screen_disclosure_text, on_screen_disclosure_media_sha256=excluded.on_screen_disclosure_media_sha256, caption_attribution=excluded.caption_attribution, created_at=excluded.created_at",
          [mediaHash, origin, stock ? 1 : 0, body.source_creator || null, body.license_name || null, body.license_evidence_url || null,
            body.source_recording_id || null, body.original_camera_file_sha256 || null, original ? 1 : null, principal.actor,
            timestamp, body.on_screen_disclosure_text || null, body.on_screen_disclosure_media_sha256 || null,
            body.caption_attribution || null, timestamp]),
        apiStatement(env, "UPDATE content_items SET status = 'held', updated_at = ? WHERE id = ? AND status IN ('needs_review','approved','scheduled')", [timestamp, item.id]),
        apiStatement(env, "DELETE FROM review_evidence WHERE content_id = ?", [item.id]),
        auditStatement(env, "media.provenance_reviewed", item.id, principal.actor, { media_sha256: mediaHash, media_origin: origin }, timestamp)
      ]);
      if (results[0]?.meta?.changes !== 1) return json({ ok: false, error: "media_evidence_persistence_failed" }, 503);
      return json({ ok: true, content_id: item.id, media_origin: origin, media_sha256: mediaHash });
    }

    if (parts.length === 4 && parts[1] === "content" && parts[3] === "review-evidence" && method === "PUT") {
      const item = await apiFirst(env, "SELECT id, caption, caption_sha256, media_sha256, status FROM content_items WHERE id = ?", [parts[2]]);
      if (!item) return json({ ok: false, error: "content_not_found" }, 404);
      if (["publishing", "published"].includes(item.status)) return json({ ok: false, error: "review_evidence_locked_after_publication_starts" }, 409);
      const mediaHash = typeof body.content_sha256 === "string" ? body.content_sha256.toLowerCase() : "";
      const captionHash = await sha256Hex(new TextEncoder().encode(item.caption));
      const fields = ["human_review_confirmed", "content_accuracy_confirmed", "wildlife_welfare_confirmed",
        "non_graphic_review_passed", "media_integrity_review_passed", "media_technical_review_passed",
        "watermark_scan_passed", "media_accessibility_confirmed", "script_originality_confirmed",
        "voiceover_originality_confirmed"];
      const creator = await getDraftCreator(env, item.id);
      const reviewer = principal.actor;
      if (!creator || creator === reviewer) return json({ ok: false, error: "independent_reviewer_required" }, 403);
      if (mediaHash !== item.media_sha256) {
        return json({ ok: false, error: "review_media_hash_mismatch" }, 400);
      }
      if (item.caption_sha256 !== captionHash || body.caption_sha256 !== captionHash) {
        return json({
          ok: false,
          error: "review_caption_hash_mismatch",
          stored_caption_hash_matches: item.caption_sha256 === captionHash,
          supplied_caption_hash_matches: body.caption_sha256 === captionHash
        }, 400);
      }
      if (fields.some((field) => body[field] !== true)) {
        return json({ ok: false, error: "review_checks_incomplete" }, 400);
      }
      const values = fields.map(() => 1);
      const results = await apiBatch(env, [
        apiStatement(env, "INSERT INTO review_evidence (content_id, content_sha256, caption_sha256, human_review_confirmed, content_accuracy_confirmed, wildlife_welfare_confirmed, non_graphic_review_passed, media_integrity_review_passed, media_technical_review_passed, watermark_scan_passed, media_accessibility_confirmed, script_originality_confirmed, voiceover_originality_confirmed, reviewer, reviewed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(content_id, content_sha256) DO UPDATE SET caption_sha256=excluded.caption_sha256, human_review_confirmed=excluded.human_review_confirmed, content_accuracy_confirmed=excluded.content_accuracy_confirmed, wildlife_welfare_confirmed=excluded.wildlife_welfare_confirmed, non_graphic_review_passed=excluded.non_graphic_review_passed, media_integrity_review_passed=excluded.media_integrity_review_passed, media_technical_review_passed=excluded.media_technical_review_passed, watermark_scan_passed=excluded.watermark_scan_passed, media_accessibility_confirmed=excluded.media_accessibility_confirmed, script_originality_confirmed=excluded.script_originality_confirmed, voiceover_originality_confirmed=excluded.voiceover_originality_confirmed, reviewer=excluded.reviewer, reviewed_at=excluded.reviewed_at",
          [item.id, mediaHash, captionHash, ...values, reviewer, timestamp]),
        apiStatement(env, "UPDATE content_items SET status = 'held', updated_at = ? WHERE id = ? AND status IN ('needs_review','approved','scheduled')", [timestamp, item.id]),
        auditStatement(env, "content.review_evidence_recorded", item.id, reviewer, { content_sha256: mediaHash, review_checks: fields.length }, timestamp)
      ]);
      if (results[0]?.meta?.changes !== 1) return json({ ok: false, error: "review_evidence_persistence_failed" }, 503);
      return json({ ok: true, content_id: item.id, content_sha256: mediaHash, review_checks: fields.length });
    }

    if (parts.length === 4 && parts[1] === "content" && parts[3] === "submit-review" && method === "POST") {
      const item = await apiFirst(env, "SELECT * FROM content_items WHERE id = ?", [parts[2]]);
      if (!item) return json({ ok: false, error: "content_not_found" }, 404);
      const rights = await apiFirst(env, "SELECT * FROM media_rights WHERE media_sha256 = ?", [item.media_sha256]);
      const evidence = await apiFirst(env, "SELECT * FROM media_evidence WHERE media_sha256 = ?", [item.media_sha256]);
      const reviewEvidence = await apiFirst(env, "SELECT * FROM review_evidence WHERE content_id = ? AND content_sha256 = ?", [item.id, item.media_sha256]);
      if (!validRightsRecord(rights) || !validMediaEvidence(evidence, item.caption, item.media_sha256) ||
          !validReviewEvidence(reviewEvidence, item.id, item.media_sha256, item.caption_sha256)) {
        return json({ ok: false, error: "verified_rights_media_evidence_and_human_review_required" }, 409);
      }
      const results = await apiBatch(env, [
        apiStatement(env, "UPDATE content_items SET status = 'needs_review', updated_at = ? WHERE id = ? AND status IN ('draft','held','failed')", [timestamp, item.id]),
        apiStatement(env, "INSERT INTO audit_events (id, event_type, content_id, actor, details_json, created_at) SELECT ?, 'content.submitted_for_review', ?, 'publisher_api', ?, ? WHERE EXISTS (SELECT 1 FROM content_items WHERE id = ? AND status = 'needs_review')",
          [crypto.randomUUID(), item.id, JSON.stringify({ media_sha256: item.media_sha256 }), timestamp, item.id])
      ]);
      if (results[0]?.meta?.changes !== 1) return json({ ok: false, error: "content_not_in_submittable_state" }, 409);
      return json({ ok: true, content_id: item.id, status: "needs_review" });
    }

    if (parts.length === 4 && parts[1] === "content" && parts[3] === "approval" && method === "POST") {
      const item = await apiFirst(env, "SELECT * FROM content_items WHERE id = ?", [parts[2]]);
      if (!item) return json({ ok: false, error: "content_not_found" }, 404);
      const decision = body.decision;
      const reviewer = principal.actor;
      const creator = await getDraftCreator(env, item.id);
      const mediaHash = typeof body.content_sha256 === "string" ? body.content_sha256.toLowerCase() : "";
      const captionHash = await sha256Hex(new TextEncoder().encode(item.caption));
      if (!creator || creator === reviewer) return json({ ok: false, error: "independent_reviewer_required" }, 403);
      if (!["approved", "rejected"].includes(decision) || mediaHash !== item.media_sha256 ||
          item.caption_sha256 !== captionHash || body.caption_sha256 !== captionHash) {
        return json({ ok: false, error: "approval_fields_or_media_hash_invalid" }, 400);
      }
      if (decision === "approved") {
        const rights = await apiFirst(env, "SELECT * FROM media_rights WHERE media_sha256 = ?", [item.media_sha256]);
        const evidence = await apiFirst(env, "SELECT * FROM media_evidence WHERE media_sha256 = ?", [item.media_sha256]);
        const reviewEvidence = await apiFirst(env, "SELECT * FROM review_evidence WHERE content_id = ? AND content_sha256 = ?", [item.id, item.media_sha256]);
        if (!validRightsRecord(rights) || !validMediaEvidence(evidence, item.caption, item.media_sha256) ||
            !validReviewEvidence(reviewEvidence, item.id, item.media_sha256, captionHash)) {
          return json({ ok: false, error: "verified_rights_media_evidence_and_human_review_required" }, 409);
        }
      }
      const approvalId = crypto.randomUUID();
      const results = await apiBatch(env, [
        apiStatement(env, "INSERT INTO approvals (id, content_id, reviewer, decision, content_sha256, caption_sha256, created_at) SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM content_items WHERE id = ? AND status = 'needs_review' AND media_sha256 = ? AND caption_sha256 = ?)",
          [approvalId, item.id, reviewer, decision, mediaHash, captionHash, timestamp, item.id, mediaHash, captionHash]),
        apiStatement(env, "UPDATE content_items SET status = ?, updated_at = ? WHERE id = ? AND status = 'needs_review' AND EXISTS (SELECT 1 FROM approvals WHERE id = ?)",
          [decision === "approved" ? "approved" : "held", timestamp, item.id, approvalId]),
        apiStatement(env, "INSERT INTO audit_events (id, event_type, content_id, actor, details_json, created_at) SELECT ?, 'content.approval_recorded', ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM approvals WHERE id = ?)",
          [crypto.randomUUID(), item.id, reviewer, JSON.stringify({ decision, media_sha256: mediaHash, approval_id: approvalId }), timestamp, approvalId])
      ]);
      if (results[0]?.meta?.changes !== 1 || results[1]?.meta?.changes !== 1) return json({ ok: false, error: "approval_state_or_hash_conflict" }, 409);
      return json({ ok: true, content_id: item.id, decision, status: decision === "approved" ? "approved" : "held", approval_id: approvalId });
    }

    if (parts.length === 3 && parts[1] === "meta" && parts[2] === "circuit-breaker" && method === "GET") {
      const state = await apiFirst(env, "SELECT is_open, reason, opened_at, opened_by, closed_at, closed_by, updated_at FROM publisher_circuit_breaker WHERE id = 1");
      return json({ ok: true, open: !state || state.is_open !== 0, reason: state?.reason || (!state ? "circuit_breaker_state_missing" : null),
        opened_at: state?.opened_at || null, opened_by: state?.opened_by || null,
        closed_at: state?.closed_at || null, closed_by: state?.closed_by || null,
        updated_at: state?.updated_at || null });
    }

    if (parts.length === 4 && parts[1] === "meta" && parts[2] === "circuit-breaker" && parts[3] === "open" && method === "POST") {
      const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 300) : "";
      if (!reason) return json({ ok: false, error: "circuit_breaker_reason_required" }, 400);
      const current = await apiFirst(env, "SELECT is_open FROM publisher_circuit_breaker WHERE id = 1");
      if (current?.is_open === 1) return json({ ok: true, open: true, idempotent_replay: true });
      await apiBatch(env, [
        apiStatement(env, "INSERT INTO publisher_circuit_breaker (id,is_open,reason,opened_at,opened_by,closed_at,closed_by,updated_at) VALUES (1,1,?,?,?,NULL,NULL,?) ON CONFLICT(id) DO UPDATE SET is_open=1,reason=excluded.reason,opened_at=excluded.opened_at,opened_by=excluded.opened_by,closed_at=NULL,closed_by=NULL,updated_at=excluded.updated_at WHERE publisher_circuit_breaker.is_open=0", [reason,timestamp,principal.actor,timestamp]),
        auditStatement(env, "publisher.circuit_breaker_opened", null, principal.actor, { reason }, timestamp)
      ]);
      const state = await apiFirst(env, "SELECT is_open, reason, opened_at, opened_by FROM publisher_circuit_breaker WHERE id = 1");
      if (state?.is_open !== 1) return json({ ok: false, error: "circuit_breaker_state_conflict" }, 409);
      return json({ ok: true, open: true, reason: state.reason, opened_at: state.opened_at, opened_by: state.opened_by });
    }

    if (parts.length === 4 && parts[1] === "meta" && parts[2] === "circuit-breaker" && parts[3] === "reset" && method === "POST") {
      const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 300) : "";
      if (body.manual_review_confirmed !== true || !reason) return json({ ok: false, error: "owner_manual_review_confirmation_required" }, 400);
      const current = await apiFirst(env, "SELECT is_open FROM publisher_circuit_breaker WHERE id = 1");
      if (current?.is_open !== 1) return json({ ok: false, error: "circuit_breaker_not_open" }, 409);
      const results = await apiBatch(env, [
        apiStatement(env, "UPDATE publisher_circuit_breaker SET is_open=0,reason=?,closed_at=?,closed_by=?,updated_at=? WHERE id=1 AND is_open=1", [reason,timestamp,principal.actor,timestamp]),
        auditStatement(env, "publisher.circuit_breaker_reset", null, principal.actor, { reason, manual_review_confirmed: true }, timestamp)
      ]);
      if (results[0]?.meta?.changes !== 1) return json({ ok: false, error: "circuit_breaker_state_conflict" }, 409);
      return json({ ok: true, open: false, closed_at: timestamp, closed_by: principal.actor });
    }

    if (parts.length === 2 && parts[1] === "publication-audit-events" && method === "POST") {
      const eventType = body.event_type;
      const reservationId = body.reservation_id;
      const correlationId = body.correlation_id;
      if (!["provider.request","provider.response","provider.ambiguous"].includes(eventType) ||
          typeof reservationId !== "string" || !API_ID.test(reservationId) ||
          typeof correlationId !== "string" || !/^[a-f0-9-]{36}$/i.test(correlationId)) {
        return json({ ok: false, error: "invalid_provider_audit_event" }, 400);
      }
      const attempt = await apiFirst(env, "SELECT id,content_id,platform,account_id,state FROM publication_attempts WHERE id = ?", [reservationId]);
      if (!attempt) return json({ ok: false, error: "publication_attempt_not_found" }, 404);
      const requestHash = body.request_sha256 == null ? null : String(body.request_sha256).toLowerCase();
      const httpStatus = body.http_status == null ? null : Number(body.http_status);
      const providerId = body.provider_object_id == null ? null : String(body.provider_object_id).slice(0,256);
      const errorCode = body.error_code == null ? null : String(body.error_code).slice(0,128);
      if ((requestHash !== null && !API_HASH.test(requestHash)) ||
          (httpStatus !== null && (!Number.isInteger(httpStatus) || httpStatus < 100 || httpStatus > 599)) ||
          (eventType === "provider.response" && httpStatus === null) ||
          (providerId !== null && !providerId.trim()) ||
          (errorCode !== null && !/^[A-Za-z0-9_.:-]{1,128}$/.test(errorCode))) {
        return json({ ok: false, error: "invalid_provider_audit_fields" }, 400);
      }
      const existing = await apiFirst(env, "SELECT id,reservation_id,event_type FROM publisher_provider_audit WHERE correlation_id=? AND event_type=?", [correlationId,eventType]);
      if (existing) return json({ ok: true, audit_event_id: existing.id, idempotent_replay: true });
      const eventId = crypto.randomUUID();
      await apiBatch(env, [
        apiStatement(env, "INSERT INTO publisher_provider_audit (id,correlation_id,event_type,reservation_id,content_id,platform,account_id,request_sha256,http_status,provider_object_id,error_code,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
          [eventId,correlationId,eventType,reservationId,attempt.content_id,attempt.platform,attempt.account_id,requestHash,httpStatus,providerId,errorCode,timestamp]),
        auditStatement(env, "provider." + eventType.slice("provider.".length), attempt.content_id, principal.actor,
          { reservation_id: reservationId, platform: attempt.platform, account_id: attempt.account_id, correlation_id: correlationId, http_status: httpStatus, error_code: errorCode }, timestamp)
      ]);
      return json({ ok: true, audit_event_id: eventId }, 201);
    }

    if (parts.length === 2 && parts[1] === "publication-reservations" && method === "POST") {
      const emergencyStopActive = env.PUBLISH_EMERGENCY_STOP !== "false";
      if (env.PUBLISH_ENABLED !== "true" || env.PUBLISH_DRY_RUN !== "false" || emergencyStopActive) {
        return json({ ok: false, error: "publication_reservations_disabled_by_safety_policy" }, 423);
      }
      const circuit = await apiFirst(env, "SELECT is_open FROM publisher_circuit_breaker WHERE id = 1");
      if (!circuit || circuit.is_open !== 0) return json({ ok: false, error: "meta_circuit_breaker_open_or_missing" }, 423);
      const platform = body.platform;
      const contentId = body.content_id;
      const accountId = body.account_id;
      const idempotencyKey = body.idempotency_key;
      if (!["facebook", "instagram"].includes(platform) || typeof contentId !== "string" || !API_ID.test(contentId) ||
          typeof accountId !== "string" || !accountId.trim() || typeof idempotencyKey !== "string" || idempotencyKey.length < 8 || idempotencyKey.length > 128 ||
          typeof body.media_sha256 !== "string" || !API_HASH.test(body.media_sha256) ||
          typeof body.caption_sha256 !== "string" || !API_HASH.test(body.caption_sha256)) {
        return json({ ok: false, error: "invalid_reservation_request" }, 400);
      }
      const configuredAccount = platform === "facebook" ? env.META_PAGE_ID : env.META_INSTAGRAM_USER_ID;
      const expectedAccount = platform === "facebook" ? env.META_EXPECTED_PAGE_ID : env.META_EXPECTED_INSTAGRAM_USER_ID;
      if (!configuredAccount || !expectedAccount || configuredAccount !== expectedAccount || accountId !== configuredAccount) {
        return json({ ok: false, error: "target_account_identity_not_verified" }, 409);
      }
      const existingKey = await apiFirst(env, "SELECT * FROM publication_attempts WHERE idempotency_key = ?", [idempotencyKey]);
      if (existingKey && (existingKey.content_id !== contentId || existingKey.platform !== platform ||
          existingKey.account_id !== accountId || existingKey.media_sha256 !== body.media_sha256.toLowerCase() ||
          existingKey.caption_sha256 !== body.caption_sha256.toLowerCase())) {
        return json({ ok: false, error: "idempotency_key_conflict" }, 409);
      }
      // A terminal/ambiguous replay is informational and cannot authorize a new provider call.
      // A still-reserved attempt may resume provider work, so revalidate all mutable evidence
      // before returning it to the publisher. In particular, rights may expire after an
      // Instagram container has been durably checkpointed.
      if (existingKey && existingKey.state !== "reserved") {
        return json({ ok: true, reservation_id: existingKey.id, state: existingKey.state, provider_phase: existingKey.provider_phase, provider_container_id: existingKey.provider_container_id, started_at: existingKey.started_at, idempotent_replay: true });
      }
      const item = await apiFirst(env, "SELECT * FROM content_items WHERE id = ?", [contentId]);
      const permittedStatus = item?.status === "approved" || (existingKey && item?.status === "publishing");
      if (!item || !permittedStatus || item.media_sha256 !== body.media_sha256.toLowerCase() ||
          item.caption_sha256 !== body.caption_sha256.toLowerCase()) {
        return json({ ok: false, error: "approved_content_or_exact_media_hash_required" }, 409);
      }
      const rights = await apiFirst(env, "SELECT * FROM media_rights WHERE media_sha256 = ?", [item.media_sha256]);
      const evidence = await apiFirst(env, "SELECT * FROM media_evidence WHERE media_sha256 = ?", [item.media_sha256]);
      const reviewEvidence = await apiFirst(env, "SELECT * FROM review_evidence WHERE content_id = ? AND content_sha256 = ?", [item.id, item.media_sha256]);
      const approval = await apiFirst(env, "SELECT id, decision, caption_sha256 FROM approvals WHERE content_id = ? AND content_sha256 = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", [contentId, item.media_sha256]);
      if (!validRightsRecord(rights) || !validMediaEvidence(evidence, item.caption, item.media_sha256) ||
          !validReviewEvidence(reviewEvidence, item.id, item.media_sha256, item.caption_sha256) ||
          approval?.decision !== "approved" || approval.caption_sha256 !== item.caption_sha256) {
        return json({ ok: false, error: "current_approval_verified_rights_and_media_evidence_required" }, 409);
      }
      const activeAttempt = await apiFirst(env, "SELECT id FROM publication_attempts WHERE content_id = ? AND platform = ? AND state IN ('reserved','confirmed','ambiguous') LIMIT 1", [contentId, platform]);
      if (activeAttempt && activeAttempt.id !== existingKey?.id) return json({ ok: false, error: "publication_already_reserved_or_unresolved" }, 409);
      if (existingKey) {
        return json({ ok: true, reservation_id: existingKey.id, state: existingKey.state, provider_phase: existingKey.provider_phase, provider_container_id: existingKey.provider_container_id, started_at: existingKey.started_at, idempotent_replay: true });
      }

      const reservationId = crypto.randomUUID();
      const results = await apiBatch(env, [
        apiStatement(env, "INSERT INTO publication_attempts (id, content_id, platform, idempotency_key, state, started_at, caption_sha256, media_sha256, account_id, provider_phase) SELECT ?, ?, ?, ?, 'reserved', ?, ?, ?, ?, 'reserved' WHERE EXISTS (SELECT 1 FROM content_items c WHERE c.id = ? AND c.status = 'approved' AND c.media_sha256 = ? AND c.caption_sha256 = ? AND EXISTS (SELECT 1 FROM approvals a WHERE a.content_id = c.id AND a.decision = 'approved' AND a.content_sha256 = c.media_sha256 AND a.caption_sha256 = c.caption_sha256 AND a.rowid = (SELECT a2.rowid FROM approvals a2 WHERE a2.content_id = c.id ORDER BY a2.created_at DESC, a2.rowid DESC LIMIT 1)) AND EXISTS (SELECT 1 FROM media_evidence e WHERE e.media_sha256 = c.media_sha256) AND EXISTS (SELECT 1 FROM review_evidence re WHERE re.content_id = c.id AND re.content_sha256 = c.media_sha256 AND re.caption_sha256 = c.caption_sha256 AND re.human_review_confirmed = 1 AND re.content_accuracy_confirmed = 1 AND re.wildlife_welfare_confirmed = 1 AND re.non_graphic_review_passed = 1 AND re.media_integrity_review_passed = 1 AND re.media_technical_review_passed = 1 AND re.watermark_scan_passed = 1 AND re.media_accessibility_confirmed = 1 AND re.script_originality_confirmed = 1 AND re.voiceover_originality_confirmed = 1) AND EXISTS (SELECT 1 FROM media_rights r WHERE r.media_sha256 = c.media_sha256 AND r.rights_status IN ('licensed','owned','public_domain') AND r.verified_by IS NOT NULL AND r.verified_at IS NOT NULL AND (r.expires_at IS NULL OR r.expires_at > ?))) AND NOT EXISTS (SELECT 1 FROM publication_attempts p WHERE p.content_id = ? AND p.platform = ? AND p.state IN ('reserved','confirmed','ambiguous'))",
          [reservationId, contentId, platform, idempotencyKey, timestamp, body.caption_sha256.toLowerCase(), body.media_sha256.toLowerCase(), accountId, contentId, body.media_sha256.toLowerCase(), body.caption_sha256.toLowerCase(), timestamp, contentId, platform]),
        apiStatement(env, "INSERT INTO content_targets (content_id, platform, account_id, status) SELECT ?, ?, ?, 'publishing' WHERE EXISTS (SELECT 1 FROM publication_attempts WHERE id = ? AND state = 'reserved') ON CONFLICT(content_id, platform) DO UPDATE SET account_id = excluded.account_id, status = 'publishing'",
          [contentId, platform, accountId, reservationId]),
        apiStatement(env, "UPDATE content_items SET status = 'publishing', updated_at = ? WHERE id = ? AND status = 'approved' AND EXISTS (SELECT 1 FROM publication_attempts WHERE id = ? AND state = 'reserved')",
          [timestamp, contentId, reservationId]),
        apiStatement(env, "INSERT INTO audit_events (id, event_type, content_id, actor, details_json, created_at) SELECT ?, 'publication.reserved', ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM publication_attempts WHERE id = ? AND state = 'reserved')",
          [crypto.randomUUID(), contentId, principal.actor, JSON.stringify({ platform, account_id: accountId, media_sha256: item.media_sha256, reservation_id: reservationId }), timestamp, reservationId])
      ]);
      if (results[0]?.meta?.changes !== 1 || results[1]?.meta?.changes !== 1 || results[2]?.meta?.changes !== 1) {
        return json({ ok: false, error: "reservation_state_or_concurrency_conflict" }, 409);
      }
      return json({ ok: true, reservation_id: reservationId, state: "reserved", platform, content_id: contentId }, 201);
    }

    if (parts.length === 4 && parts[1] === "publication-attempts" && parts[3] === "progress" && method === "POST") {
      const attemptId = parts[2], expectedPhase = body.expected_phase, phase = body.phase;
      const containerId = body.provider_container_id == null ? null : String(body.provider_container_id);
      const valid =
        (expectedPhase === "reserved" && phase === "container_creating" && containerId === null) ||
        (expectedPhase === "reserved" && phase === "publishing" && containerId === null) ||
        (expectedPhase === "container_creating" && phase === "container_created" && typeof containerId === "string" && /^[A-Za-z0-9_.:-]{1,256}$/.test(containerId)) ||
        (expectedPhase === "container_created" && phase === "publishing" && containerId === null);
      if (!API_ID.test(attemptId) || !valid) return json({ ok: false, error: "invalid_publication_progress_transition" }, 400);
      const attempt = await apiFirst(env, "SELECT id,content_id,platform,state,provider_phase,provider_container_id,caption_sha256,media_sha256,account_id FROM publication_attempts WHERE id = ?", [attemptId]);
      if (!attempt) return json({ ok: false, error: "publication_attempt_not_found" }, 404);
      if (!["facebook", "instagram"].includes(attempt.platform)) return json({ ok: false, error: "provider_progress_platform_not_supported" }, 409);
      if (attempt.state !== "reserved") return json({ ok: false, error: "owner_reconciliation_required" }, 409);
      if (attempt.provider_phase === phase) {
        if (phase === "publishing" || phase === "container_creating") {
          return json({ ok: false, error: "owner_reconciliation_required" }, 409);
        }
        if (phase === "container_created" && attempt.provider_container_id !== containerId) {
          return json({ ok: false, error: "provider_container_id_conflict" }, 409);
        }
        if (phase === "container_created" && attempt.provider_container_id === containerId) {
          return json({ ok: true, reservation_id: attemptId, provider_phase: phase,
            provider_container_id: attempt.provider_container_id, idempotent_replay: true });
        }
        return json({ ok: false, error: "publication_progress_state_conflict" }, 409);
      }
      if (attempt.provider_phase !== expectedPhase) return json({ ok: false, error: "publication_progress_state_conflict" }, 409);

      const item = await apiFirst(env, "SELECT id,caption,caption_sha256,media_sha256,status,content_type FROM content_items WHERE id = ?", [attempt.content_id]);
      if (!item) return json({ ok: false, error: "content_item_not_found" }, 409);
      if (attempt.platform === "facebook") {
        if ((phase === "container_creating" || phase === "container_created") && item.content_type !== "reel") {
          return json({ ok: false, error: "facebook_container_phase_requires_reel" }, 409);
        }
        if (phase === "publishing") {
          const allowedFacebookPublish =
            (item.content_type === "feed_post" && expectedPhase === "reserved" && attempt.provider_container_id == null) ||
            (item.content_type === "reel" && expectedPhase === "container_created" && typeof attempt.provider_container_id === "string");
          if (!allowedFacebookPublish) return json({ ok: false, error: "facebook_publish_phase_content_type_conflict" }, 409);
        }
      } else if (phase === "publishing" && (expectedPhase !== "container_created" || !attempt.provider_container_id)) {
        return json({ ok: false, error: "instagram_publish_phase_requires_container_checkpoint" }, 409);
      }

      const authorizationRequired = phase === "container_creating" || phase === "publishing";
      if (authorizationRequired) {
        const [rights, evidence, reviewEvidence, approval, target, circuit] = await Promise.all([
          apiFirst(env, "SELECT * FROM media_rights WHERE media_sha256 = ?", [attempt.media_sha256]),
          apiFirst(env, "SELECT * FROM media_evidence WHERE media_sha256 = ?", [attempt.media_sha256]),
          apiFirst(env, "SELECT * FROM review_evidence WHERE content_id = ? AND content_sha256 = ? AND caption_sha256 = ?", [attempt.content_id, attempt.media_sha256, attempt.caption_sha256]),
          apiFirst(env, "SELECT id, decision, content_sha256, caption_sha256 FROM approvals WHERE content_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", [attempt.content_id]),
          apiFirst(env, "SELECT account_id, status FROM content_targets WHERE content_id = ? AND platform = ?", [attempt.content_id, attempt.platform]),
          apiFirst(env, "SELECT is_open FROM publisher_circuit_breaker WHERE id = 1")
        ]);
        const configuredAccount = attempt.platform === "facebook" ? env.META_PAGE_ID : env.META_INSTAGRAM_USER_ID;
        const expectedAccount = attempt.platform === "facebook" ? env.META_EXPECTED_PAGE_ID : env.META_EXPECTED_INSTAGRAM_USER_ID;
        if (item.status !== "publishing" || item.media_sha256 !== attempt.media_sha256 ||
            item.caption_sha256 !== attempt.caption_sha256 ||
            !validRightsRecord(rights) ||
            !validMediaEvidence(evidence, item.caption, item.media_sha256) ||
            !validReviewEvidence(reviewEvidence, item.id, item.media_sha256, item.caption_sha256) ||
            approval?.decision !== "approved" || approval.content_sha256 !== item.media_sha256 ||
            approval.caption_sha256 !== item.caption_sha256 ||
            !configuredAccount || configuredAccount !== expectedAccount || attempt.account_id !== configuredAccount ||
            target?.account_id !== attempt.account_id || target.status !== "publishing") {
          return json({ ok: false, error: "current_approval_verified_rights_and_media_evidence_required" }, 409);
        }
        if (!circuit || circuit.is_open !== 0) return json({ ok: false, error: "meta_circuit_breaker_open_or_missing" }, 423);
      }

      const progressUpdateSql = authorizationRequired
        ? "UPDATE publication_attempts SET provider_phase = ?, provider_container_id = COALESCE(?, provider_container_id) WHERE id = ? AND platform = ? AND state = 'reserved' AND provider_phase = ? AND (? IS NULL OR provider_container_id IS NULL OR provider_container_id = ?) AND EXISTS (SELECT 1 FROM content_items c WHERE c.id = ? AND c.status = 'publishing' AND c.media_sha256 = ? AND c.caption_sha256 = ? AND c.content_type = ?) AND EXISTS (SELECT 1 FROM media_rights r WHERE r.media_sha256 = ? AND r.rights_status IN ('licensed','owned','public_domain') AND r.verified_by IS NOT NULL AND r.verified_at IS NOT NULL AND (r.expires_at IS NULL OR julianday(r.expires_at) > julianday('now'))) AND EXISTS (SELECT 1 FROM approvals a WHERE a.content_id = ? AND a.decision = 'approved' AND a.content_sha256 = ? AND a.caption_sha256 = ? AND a.rowid = (SELECT a2.rowid FROM approvals a2 WHERE a2.content_id = ? ORDER BY a2.created_at DESC, a2.rowid DESC LIMIT 1)) AND EXISTS (SELECT 1 FROM media_evidence e WHERE e.media_sha256 = ?) AND EXISTS (SELECT 1 FROM review_evidence re WHERE re.content_id = ? AND re.content_sha256 = ? AND re.caption_sha256 = ?) AND EXISTS (SELECT 1 FROM content_targets t WHERE t.content_id = ? AND t.platform = ? AND t.account_id = ? AND t.status = 'publishing') AND EXISTS (SELECT 1 FROM publisher_circuit_breaker b WHERE b.id = 1 AND b.is_open = 0)"
        : "UPDATE publication_attempts SET provider_phase = ?, provider_container_id = COALESCE(?, provider_container_id) WHERE id = ? AND platform = ? AND state = 'reserved' AND provider_phase = ? AND (? IS NULL OR provider_container_id IS NULL OR provider_container_id = ?)";
      const progressUpdateParams = authorizationRequired
        ? [phase, containerId, attemptId, attempt.platform, expectedPhase, containerId, containerId,
          attempt.content_id, attempt.media_sha256, attempt.caption_sha256, item.content_type,
          attempt.media_sha256,
          attempt.content_id, attempt.media_sha256, attempt.caption_sha256, attempt.content_id,
          attempt.media_sha256,
          attempt.content_id, attempt.media_sha256, attempt.caption_sha256,
          attempt.content_id, attempt.platform, attempt.account_id]
        : [phase, containerId, attemptId, attempt.platform, expectedPhase, containerId, containerId];
      const results = await apiBatch(env, [
        apiStatement(env, progressUpdateSql, progressUpdateParams),
        apiStatement(env, "INSERT INTO audit_events (id,event_type,content_id,actor,details_json,created_at) SELECT ?, ?, ?, ?, ?, ? WHERE changes() = 1",
          [crypto.randomUUID(), "publication.progress." + phase, attempt.content_id, principal.actor,
            JSON.stringify({ reservation_id: attemptId, platform: attempt.platform, provider_phase: phase,
              provider_container_id: containerId ?? attempt.provider_container_id ?? null }), timestamp])
      ]);
      if (results[0]?.meta?.changes !== 1 || results[1]?.meta?.changes !== 1) {
        return json({ ok: false, error: authorizationRequired ? "current_publish_authorization_changed" : "publication_progress_state_conflict" }, 409);
      }
      return json({ ok: true, reservation_id: attemptId, platform: attempt.platform, provider_phase: phase,
        provider_container_id: containerId ?? attempt.provider_container_id ?? null });
    }

    if (parts.length === 3 && parts[1] === "facebook-reel-progress" && method === "POST") {
      const attemptId = parts[2];
      const expectedPhase = body.expected_phase;
      const phase = body.phase;
      const pageId = body.page_id;
      const videoId = body.video_id;
      const mediaHash = typeof body.media_sha256 === "string" ? body.media_sha256.toLowerCase() : "";
      const transitions = {
        upload_pending: "session_created",
        uploaded: "upload_pending",
        finish_pending: "uploaded",
        published_unverified: "finish_pending",
        verified: "published_unverified"
      };
      if (!API_ID.test(attemptId) || !/^[a-f0-9]{64}$/.test(mediaHash) ||
          typeof pageId !== "string" || !API_ID.test(pageId) ||
          typeof videoId !== "string" || !/^[A-Za-z0-9_.:-]{1,256}$/.test(videoId) ||
          transitions[phase] !== expectedPhase) {
        return json({ ok: false, error: "invalid_facebook_reel_checkpoint" }, 400);
      }
      const attempt = await apiFirst(env,
        "SELECT p.id,p.content_id,p.platform,p.state,p.provider_phase,p.provider_container_id,p.account_id,p.media_sha256,c.content_type,c.media_sha256 AS content_media_sha256,c.status FROM publication_attempts p JOIN content_items c ON c.id = p.content_id WHERE p.id = ?",
        [attemptId]);
      if (!attempt) return json({ ok: false, error: "publication_attempt_not_found" }, 404);
      if (attempt.platform !== "facebook" || attempt.state !== "reserved" ||
          attempt.provider_phase !== "publishing" || attempt.provider_container_id !== videoId ||
          attempt.account_id !== pageId || attempt.media_sha256 !== mediaHash ||
          attempt.content_media_sha256 !== mediaHash || attempt.content_type !== "reel" ||
          attempt.status !== "publishing") {
        return json({ ok: false, error: "facebook_reel_checkpoint_binding_conflict" }, 409);
      }
      const target = await apiFirst(env,
        "SELECT account_id,status FROM content_targets WHERE content_id = ? AND platform = 'facebook'",
        [attempt.content_id]);
      if (!target || target.account_id !== pageId || target.status !== "publishing") {
        return json({ ok: false, error: "facebook_reel_target_not_publishing" }, 409);
      }
      const circuit = await apiFirst(env, "SELECT is_open FROM publisher_circuit_breaker WHERE id = 1");
      if (!circuit || circuit.is_open !== 0) return json({ ok: false, error: "meta_circuit_breaker_open_or_missing" }, 423);

      let updateSql, updateParams;
      if (phase === "upload_pending") {
        updateSql = "INSERT INTO facebook_reel_progress (reservation_id,content_id,page_id,video_id,media_sha256,phase,created_at,updated_at) SELECT ?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM publication_attempts p JOIN content_items c ON c.id=p.content_id WHERE p.id=? AND p.platform='facebook' AND p.state='reserved' AND p.provider_phase='publishing' AND p.provider_container_id=? AND p.account_id=? AND p.media_sha256=? AND c.content_type='reel' AND c.status='publishing' AND c.media_sha256=?)";
        updateParams = [attemptId,attempt.content_id,pageId,videoId,mediaHash,phase,timestamp,timestamp,attemptId,videoId,pageId,mediaHash,mediaHash];
      } else {
        updateSql = "UPDATE facebook_reel_progress SET phase=?,updated_at=? WHERE reservation_id=? AND content_id=? AND page_id=? AND video_id=? AND media_sha256=? AND phase=? AND EXISTS (SELECT 1 FROM publication_attempts p WHERE p.id=? AND p.state='reserved' AND p.platform='facebook' AND p.provider_phase='publishing')";
        updateParams = [phase,timestamp,attemptId,attempt.content_id,pageId,videoId,mediaHash,expectedPhase,attemptId];
      }
      const results = await apiBatch(env, [
        apiStatement(env, updateSql, updateParams),
        apiStatement(env, "INSERT INTO audit_events (id,event_type,content_id,actor,details_json,created_at) SELECT ?,?,?,?,?,? WHERE changes()=1",
          [crypto.randomUUID(), "publication.facebook_reel." + phase, attempt.content_id, principal.actor,
            JSON.stringify({ reservation_id: attemptId, page_id: pageId, video_id: videoId, media_sha256: mediaHash, phase }), timestamp])
      ]);
      if (results[0]?.meta?.changes !== 1 || results[1]?.meta?.changes !== 1) {
        return json({ ok: false, error: "facebook_reel_checkpoint_state_conflict" }, 409);
      }
      return json({ ok: true, reservation_id: attemptId, phase, video_id: videoId, media_sha256: mediaHash });
    }

    if (parts.length === 4 && parts[1] === "publication-attempts" && parts[3] === "reconcile" && method === "POST") {
      const attemptId = parts[2];
      if (!API_ID.test(attemptId) || !["confirmed", "ambiguous", "failed"].includes(body.outcome)) {
        return json({ ok: false, error: "invalid_reconciliation_request" }, 400);
      }
      const attempt = await apiFirst(env, "SELECT * FROM publication_attempts WHERE id = ?", [attemptId]);
      if (!attempt) return json({ ok: false, error: "publication_attempt_not_found" }, 404);
      if (attempt.state === "confirmed") {
        if (body.outcome === "confirmed" && body.platform_post_id === attempt.platform_post_id) {
          return json({ ok: true, reservation_id: attempt.id, state: "confirmed", idempotent_replay: true });
        }
        return json({ ok: false, error: "confirmed_publication_is_immutable" }, 409);
      }
      if (principal.role === "publisher" && attempt.state !== "reserved") return json({ ok: false, error: "owner_reconciliation_required" }, 403);
      if (!["reserved", "ambiguous"].includes(attempt.state)) return json({ ok: false, error: "publication_attempt_not_reconcilable" }, 409);
      const remoteId = body.platform_post_id || null;
      if (body.outcome === "confirmed" && (typeof remoteId !== "string" || !remoteId.trim() || remoteId.length > 256)) {
        return json({ ok: false, error: "remote_platform_post_id_required" }, 400);
      }
      const targetStatus = body.outcome === "confirmed" ? "published" : body.outcome === "failed" ? "failed" : "held";
      const contentStatus = body.outcome === "confirmed" ? "published" : body.outcome === "failed" ? "failed" : "held";
      const finishedAt = body.outcome === "ambiguous" ? null : timestamp;
      const results = await apiBatch(env, [
        apiStatement(env, "UPDATE publication_attempts SET state = ?, platform_post_id = ?, finished_at = ?, error_code = ? WHERE id = ? AND state IN ('reserved','ambiguous')",
          [body.outcome, remoteId, finishedAt, typeof body.error_code === "string" ? body.error_code.slice(0, 128) : null, attemptId]),
        apiStatement(env, "UPDATE content_targets SET status = ?, platform_media_id = ?, published_at = ? WHERE changes() = 1 AND content_id = ? AND platform = ? AND EXISTS (SELECT 1 FROM publication_attempts WHERE id = ? AND state = ?)",
          [targetStatus, remoteId, body.outcome === "confirmed" ? timestamp : null, attempt.content_id, attempt.platform, attemptId, body.outcome]),
        apiStatement(env, "UPDATE content_items SET status = ?, updated_at = ? WHERE changes() = 1 AND id = ? AND status IN ('publishing','held') AND EXISTS (SELECT 1 FROM publication_attempts WHERE id = ? AND state = ?)",
          [contentStatus, timestamp, attempt.content_id, attemptId, body.outcome]),
        apiStatement(env, "INSERT INTO audit_events (id, event_type, content_id, actor, details_json, created_at) SELECT ?, ?, ?, ?, ?, ? WHERE changes() = 1 AND EXISTS (SELECT 1 FROM publication_attempts WHERE id = ? AND state = ?)",
          [crypto.randomUUID(), "publication." + body.outcome, attempt.content_id, principal.actor, JSON.stringify({ reservation_id: attemptId, platform: attempt.platform, platform_post_id: remoteId, error_code: body.error_code || null }), timestamp, attemptId, body.outcome])
      ]);
      if (results[0]?.meta?.changes !== 1 || results[1]?.meta?.changes !== 1 ||
          results[2]?.meta?.changes !== 1 || results[3]?.meta?.changes !== 1) {
        return json({ ok: false, error: "reconciliation_state_conflict" }, 409);
      }
      return json({ ok: true, reservation_id: attemptId, state: body.outcome, content_status: contentStatus });
    }

    return json({ ok: false, error: "not_found" }, 404);
  } catch {
    return json({ ok: false, error: "publisher_state_persistence_failed" }, 503);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      if (request.method !== "GET") return json({ ok: false, error: "method_not_allowed" }, 405);
      try {
        const requiredTables = ["content_items", "approvals", "audit_events", "content_targets", "media_rights", "media_evidence", "review_evidence", "publication_attempts", "meta_webhook_events", "publisher_provider_audit", "publisher_circuit_breaker", "facebook_reel_progress"];
        const requiredColumns = {
          content_items: ["caption_sha256"],
          approvals: ["caption_sha256"],
          review_evidence: ["caption_sha256"],
          publication_attempts: ["caption_sha256", "media_sha256", "account_id", "provider_phase", "provider_container_id"]
        };
        const tableRows = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('content_items','approvals','audit_events','content_targets','media_rights','media_evidence','review_evidence','publication_attempts','meta_webhook_events','publisher_provider_audit','publisher_circuit_breaker','facebook_reel_progress')").all();
        const foundTables = new Set((tableRows?.results || []).map((row) => row.name));
        let schemaReady = requiredTables.every((name) => foundTables.has(name));
        if (schemaReady) {
          for (const [table, columns] of Object.entries(requiredColumns)) {
            const columnRows = await env.DB.prepare("PRAGMA table_info(" + table + ")").all();
            const foundColumns = new Set((columnRows?.results || []).map((row) => row.name));
            if (columns.some((column) => !foundColumns.has(column))) schemaReady = false;
          }
        }
        return Response.json({
          service: "nature-frontiers-publisher",
          status: schemaReady ? "online" : "degraded",
          database: schemaReady ? "connected" : "schema_incomplete",
          publishingEnabled: false,
          dryRun: true,
          emergencyStop: true,
          timestamp: new Date().toISOString()
        }, { status: schemaReady ? 200 : 503, headers: { "Cache-Control": "no-store" } });
      } catch {
        return json({ service: "nature-frontiers-publisher", status: "degraded", database: "unavailable", publishingEnabled: false, dryRun: true, emergencyStop: true }, 503);
      }
    }

    if (url.pathname === "/webhooks/meta") return handleMetaWebhook(request, env);
    if (url.pathname.startsWith("/api/")) return handlePublisherApi(request, env);

    const mediaMatch = MEDIA_PATH.exec(url.pathname);
    if (mediaMatch) {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD", "Cache-Control": "no-store" } });
      }
      if (!env.ASSETS || typeof env.ASSETS.fetch !== "function") {
        return json({ ok: false, error: "media_assets_binding_unavailable" }, 503);
      }
      // Fetch the complete object even for HEAD so the hash in the public URL is verified.
      const response = await env.ASSETS.fetch(new Request(request.url, { method: "GET" }));
      if (!response.ok) return new Response("Media not found", { status: response.status === 404 ? 404 : 502, headers: { "Cache-Control": "no-store" } });
      const contentType = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
      if (!ALLOWED_TYPES.has(contentType)) return new Response("Unsupported media type", { status: 415, headers: { "Cache-Control": "no-store" } });
      const expectedExtension = contentType === "image/jpeg" ? /\.(jpg|jpeg)$/i : /\.mp4$/i;
      if (!expectedExtension.test(url.pathname)) return new Response("Media extension and content type mismatch", { status: 415, headers: { "Cache-Control": "no-store" } });
      const declaredLength = Number(response.headers.get("content-length") || 0);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_MEDIA_ASSET_BYTES) {
        return new Response("Media asset exceeds the 25 MiB static-asset limit", { status: 413, headers: { "Cache-Control": "no-store" } });
      }
      let bytes;
      try { bytes = await response.arrayBuffer(); }
      catch { return new Response("Media asset could not be read", { status: 502, headers: { "Cache-Control": "no-store" } }); }
      if (bytes.byteLength > MAX_MEDIA_ASSET_BYTES) {
        return new Response("Media asset exceeds the 25 MiB static-asset limit", { status: 413, headers: { "Cache-Control": "no-store" } });
      }
      const actualHash = await sha256Hex(bytes);
      if (actualHash !== mediaMatch[1].toLowerCase()) {
        return new Response("Media asset SHA-256 does not match its URL", { status: 502, headers: { "Cache-Control": "no-store" } });
      }
      const headers = new Headers(response.headers);
      headers.set("Content-Type", contentType);
      headers.set("Content-Length", String(bytes.byteLength));
      headers.set("X-Content-SHA256", actualHash);
      headers.set("Cache-Control", "public, max-age=31536000, immutable");
      headers.set("X-Content-Type-Options", "nosniff");
      headers.delete("Set-Cookie");
      return new Response(request.method === "HEAD" ? null : bytes, { status: 200, headers });
    }

    return json({ ok: false, error: "not_found" }, 404);
  }
};
