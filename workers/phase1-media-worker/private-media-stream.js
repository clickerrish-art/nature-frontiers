const MAX_CLOCK_SKEW_MS = 60_000;
const MAX_VIDEO_BYTES = 40 * 1024 * 1024;
const HEX_SHA256 = /^[a-f0-9]{64}$/;
const UUID = /^[0-9a-f-]{36}$/i;
const json = (body, status=200, headers={}) => new Response(JSON.stringify(body), { status, headers: { "Content-Type":"application/json; charset=utf-8", "Cache-Control":"no-store", "X-Content-Type-Options":"nosniff", ...headers } });
const fail = (message,status=400) => Object.assign(new Error(message),{status});
const sha256 = async bytes => [...new Uint8Array(await crypto.subtle.digest("SHA-256",bytes))].map(x=>x.toString(16).padStart(2,"0")).join("");
const hex = bytes => [...new Uint8Array(bytes)].map(x=>x.toString(16).padStart(2,"0")).join("");
async function hmac(secret,message) {
  const key=await crypto.subtle.importKey("raw",new TextEncoder().encode(secret),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  return hex(await crypto.subtle.sign("HMAC",key,new TextEncoder().encode(message)));
}
function equal(a,b) {
  if(typeof a!=="string"||typeof b!=="string"||a.length!==b.length)return false;
  let diff=0;for(let i=0;i<a.length;i++)diff|=a.charCodeAt(i)^b.charCodeAt(i);return diff===0;
}
function owner(session) {
  if(session?.user?.role!=="owner"||typeof session.user.id!=="string"||!session.user.id.trim())throw fail("Owner session required",403);
  return session.user.id;
}
async function body(request) {
  const text=await request.text();if(text.length>8192)throw fail("Request body too large",413);
  try{return JSON.parse(text);}catch{throw fail("Invalid JSON body");}
}

/** Owner-only, immutable approval for the exact plan and exact source bytes. */
export async function handlePrivateMediaApproval(request,env,session) {
  const url=new URL(request.url),match=url.pathname.match(/^\/api\/stock-media\/sources\/([0-9a-f-]{36})\/reel-plans\/([0-9a-f-]{36})\/approve$/i);
  if(!match||request.method!=="POST")return null;
  try {
    const actor=owner(session),[assetId,planId]=match.slice(1),input=await body(request);
    if(!env.DB?.prepare||typeof env.DB.batch!=="function")throw fail("D1 transactional storage is unavailable",503);
    if(input.confirmation!=="I APPROVE THIS EXACT REEL PLAN AND SOURCE HASH FOR PRIVATE PUBLISHER RETRIEVAL")throw fail("Explicit approval confirmation is required",422);
    if(!HEX_SHA256.test(input.planSha256||"")||!HEX_SHA256.test(input.mediaSha256||""))throw fail("Exact plan and media SHA-256 values are required",422);
    const row=await env.DB.prepare("SELECT a.id asset_id,a.rights_status,a.inspection_status,a.asset_status,a.storage_key,a.media_sha256,a.byte_length,p.id plan_id,p.plan_json,p.plan_sha256,p.status plan_status FROM licensed_stock_assets a JOIN licensed_stock_reel_plans p ON p.asset_id=a.id WHERE a.id=? AND p.id=?").bind(assetId,planId).first();
    if(!row)return json({error:"Asset or Reel plan not found"},404);
    if(row.rights_status!=="licensed"||row.inspection_status!=="passed"||row.asset_status!=="downloaded"||!row.storage_key)throw fail("Current licensed rights, passed inspection and private stored media are required",409);
    let plan;
    try { plan=JSON.parse(row.plan_json); } catch { throw fail("Stored Reel plan JSON is invalid",409); }
    if(await sha256(new TextEncoder().encode(row.plan_json))!==row.plan_sha256||plan.assetId!==assetId||plan.sourceSha256!==row.media_sha256||plan.originType!=="stock"||plan.provider!=="pexels")throw fail("Stored Reel plan integrity or source binding failed",409);
    if(row.plan_status!=="plan_only"||row.plan_sha256!==input.planSha256||row.media_sha256!==input.mediaSha256)throw fail("Approval hashes do not match the current plan and source bytes",409);
    if(!Number.isInteger(row.byte_length)||row.byte_length<1||row.byte_length>MAX_VIDEO_BYTES)throw fail("Registered media byte length is invalid",409);
    const now=new Date().toISOString(),id=crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO licensed_stock_reel_approvals(id,plan_id,asset_id,plan_sha256,media_sha256,approval_status,approved_by,approved_at) VALUES(?,?,?,?,?,'approved',?,?)").bind(id,planId,assetId,row.plan_sha256,row.media_sha256,actor,now),
      env.DB.prepare("INSERT INTO licensed_stock_events(id,asset_id,event_type,actor,details_json,created_at) VALUES(?,?,'reel.approved',?,?,?)").bind(crypto.randomUUID(),assetId,actor,JSON.stringify({planId,planSha256:row.plan_sha256,mediaSha256:row.media_sha256,approvalId:id}),now)
    ]);
    return json({approvalId:id,assetId,planId,planSha256:row.plan_sha256,mediaSha256:row.media_sha256,approvedBy:actor,approvedAt:now,publishingEnabled:false});
  } catch(error) { return json({error:error.message||"Approval failed"},error.status||500); }
}

/** Signed server-to-server one-shot retrieval. Media is returned from private R2 only. */
export async function handlePrivateMediaStream(request,env) {
  const url=new URL(request.url),match=url.pathname.match(/^\/internal\/media-stream\/([0-9a-f-]{36})\/([0-9a-f-]{36})\/([a-f0-9]{64})$/i);
  if(!match)return null;
  try {
    if(request.method!=="GET")throw fail("Method not allowed",405);
    if(!env.DB?.prepare)throw fail("D1 storage is unavailable",503);
    if(typeof env.MEDIA_STREAM_HMAC_SECRET!=="string"||new TextEncoder().encode(env.MEDIA_STREAM_HMAC_SECRET).length<32)throw fail("Private media signing is not configured",503);
    const [,assetId,planId,mediaSha256]=match;
    const timestamp=request.headers.get("X-NF-Timestamp")||"",nonce=request.headers.get("X-NF-Nonce")||"",signature=request.headers.get("X-NF-Signature")||"";
    if(!/^\d{13}$/.test(timestamp)||! /^[a-f0-9-]{32,64}$/i.test(nonce)||!HEX_SHA256.test(signature))throw fail("Signed retrieval headers are invalid",401);
    const issued=Number(timestamp),now=Date.now();
    if(!Number.isSafeInteger(issued)||Math.abs(now-issued)>MAX_CLOCK_SKEW_MS)throw fail("Signed retrieval request has expired",401);
    const canonical=["GET",url.pathname,mediaSha256,timestamp,nonce].join("\n");
    if(!equal(await hmac(env.MEDIA_STREAM_HMAC_SECRET,canonical),signature.toLowerCase()))throw fail("Signed retrieval authentication failed",401);
    const nonceHash=await sha256(new TextEncoder().encode(nonce));
    try {
      const nonceWrite=await env.DB.prepare("INSERT INTO private_media_stream_nonces(nonce_sha256,asset_id,plan_id,media_sha256,expires_at,consumed_at) VALUES(?,?,?,?,?,?) ON CONFLICT(nonce_sha256) DO NOTHING")
        .bind(nonceHash,assetId,planId,mediaSha256,new Date(issued+MAX_CLOCK_SKEW_MS).toISOString(),new Date(now).toISOString()).run();
      if(Number(nonceWrite?.meta?.changes)!==1)throw fail("Signed retrieval nonce has already been used",409);
    } catch(error) { if(error?.status===409)throw error; throw fail("Nonce persistence is unavailable",503); }
    const row=await env.DB.prepare("SELECT a.provider,a.provider_asset_id,a.source_url,a.creator_name,a.creator_profile_url,a.license_url,a.license_checked_at,a.rights_verified_by,a.rights_verified_at,a.rights_note,a.rights_evidence_sha256,a.storage_key,a.media_sha256,a.byte_length,a.rights_status,a.inspection_status,a.asset_status,p.plan_json,p.plan_sha256,p.status plan_status,r.approval_status,r.approved_by,r.approved_at FROM licensed_stock_assets a JOIN licensed_stock_reel_plans p ON p.asset_id=a.id JOIN licensed_stock_reel_approvals r ON r.asset_id=a.id AND r.plan_id=p.id WHERE a.id=? AND p.id=? AND r.plan_sha256=p.plan_sha256 AND r.media_sha256=a.media_sha256 AND r.approval_status='approved' ORDER BY r.approved_at DESC LIMIT 1").bind(assetId,planId).first();
    if(!row||row.rights_status!=="licensed"||row.inspection_status!=="passed"||row.asset_status!=="downloaded"||row.plan_status!=="plan_only"||row.media_sha256!==mediaSha256||!row.storage_key||!row.approved_by||!row.approved_at)throw fail("Current rights, inspection, plan approval or exact source hash could not be verified",403);
    let plan;
    try { plan=JSON.parse(row.plan_json); } catch { throw fail("Stored Reel plan JSON is invalid",409); }
    if(await sha256(new TextEncoder().encode(row.plan_json))!==row.plan_sha256||plan.assetId!==assetId||plan.sourceSha256!==mediaSha256||plan.originType!=="stock"||plan.provider!=="pexels")throw fail("Stored Reel plan integrity or source binding failed",409);
    const rightsEvidence={provider:row.provider,providerAssetId:row.provider_asset_id,sourceUrl:row.source_url,creatorName:row.creator_name,creatorProfileUrl:row.creator_profile_url,licenseUrl:row.license_url,licenseCheckedAt:row.license_checked_at,reviewedAt:row.rights_verified_at,reviewedBy:row.rights_verified_by,rightsNote:row.rights_note};
    const rightsEvidenceSha256=await sha256(new TextEncoder().encode(JSON.stringify(rightsEvidence)));
    if(row.provider!=="pexels"||row.license_url!=="https://www.pexels.com/license/"||!row.rights_verified_by||!row.rights_verified_at||
       !HEX_SHA256.test(row.rights_evidence_sha256||"")||rightsEvidenceSha256!==row.rights_evidence_sha256)throw fail("Current D1 rights evidence is incomplete or its SHA-256 does not match",403);
    const rightsEvent=await env.DB.prepare("SELECT details_json FROM licensed_stock_events WHERE asset_id=? AND event_type='rights.verified' ORDER BY created_at DESC LIMIT 1").bind(assetId).first();
    let rightsDetails;
    try { rightsDetails=JSON.parse(rightsEvent?.details_json||"{}"); } catch { throw fail("Rights audit event is invalid",403); }
    if(rightsDetails.rightsEvidenceSha256!==row.rights_evidence_sha256||!Array.isArray(rightsDetails.platforms)||!rightsDetails.platforms.includes("facebook")||!rightsDetails.platforms.includes("instagram"))throw fail("Owner rights audit does not authorize both Facebook and Instagram",403);
    if(!Number.isInteger(row.byte_length)||row.byte_length<1||row.byte_length>MAX_VIDEO_BYTES)throw fail("Registered media byte length is invalid",409);
    if(!env.MEDIA_BUCKET?.get)throw fail("Private media object storage is unavailable",503);
    const object=await env.MEDIA_BUCKET.get(row.storage_key);
    if(!object)throw fail("Exact private R2 object is missing",404);
    if(object.size!==undefined&&object.size!==row.byte_length)throw fail("Private R2 object byte length does not match D1",422);
    const bytes=new Uint8Array(await object.arrayBuffer());
    if(bytes.byteLength!==row.byte_length||bytes.byteLength>MAX_VIDEO_BYTES)throw fail("Private R2 object byte length verification failed",422);
    if(await sha256(bytes)!==mediaSha256)throw fail("Private R2 object SHA-256 verification failed",422);
    return new Response(bytes,{status:200,headers:{
      "Content-Type":"video/mp4","Content-Length":String(bytes.byteLength),"Cache-Control":"no-store, private",
      "X-Content-Type-Options":"nosniff","X-NF-Asset-Id":assetId,"X-NF-Plan-Id":planId,
      "X-NF-Plan-SHA256":row.plan_sha256,"X-NF-Media-SHA256":mediaSha256
    }});
  } catch(error) { return json({error:error.message||"Private media retrieval failed"},error.status||500); }
}


/** Signed, replay-protected D1 rights manifest. This returns metadata only, never media bytes. */
export async function handlePrivateMediaManifest(request,env) {
  const url=new URL(request.url),match=url.pathname.match(/^\/internal\/media-manifest\/([0-9a-f-]{36})\/([0-9a-f-]{36})\/([a-f0-9]{64})\/([a-f0-9]{64})$/i);
  if(!match)return null;
  try {
    if(request.method!=="GET")throw fail("Method not allowed",405);
    if(!env.DB?.prepare)throw fail("D1 storage is unavailable",503);
    if(typeof env.MEDIA_STREAM_HMAC_SECRET!=="string"||new TextEncoder().encode(env.MEDIA_STREAM_HMAC_SECRET).length<32)throw fail("Private media signing is not configured",503);
    const [,assetId,planId,planSha256,mediaSha256]=match;
    const timestamp=request.headers.get("X-NF-Timestamp")||"",nonce=request.headers.get("X-NF-Nonce")||"",signature=request.headers.get("X-NF-Signature")||"";
    if(!/^\d{13}$/.test(timestamp)||! /^[a-f0-9-]{32,64}$/i.test(nonce)||!HEX_SHA256.test(signature))throw fail("Signed manifest headers are invalid",401);
    const issued=Number(timestamp),now=Date.now();
    if(!Number.isSafeInteger(issued)||Math.abs(now-issued)>MAX_CLOCK_SKEW_MS)throw fail("Signed manifest request has expired",401);
    const canonical=["GET",url.pathname,mediaSha256,timestamp,nonce].join("\n");
    if(!equal(await hmac(env.MEDIA_STREAM_HMAC_SECRET,canonical),signature.toLowerCase()))throw fail("Signed manifest authentication failed",401);
    const nonceHash=await sha256(new TextEncoder().encode(nonce));
    const nonceWrite=await env.DB.prepare("INSERT INTO private_media_stream_nonces(nonce_sha256,asset_id,plan_id,media_sha256,expires_at,consumed_at) VALUES(?,?,?,?,?,?) ON CONFLICT(nonce_sha256) DO NOTHING")
      .bind(nonceHash,assetId,planId,mediaSha256,new Date(issued+MAX_CLOCK_SKEW_MS).toISOString(),new Date(now).toISOString()).run();
    if(Number(nonceWrite?.meta?.changes)!==1)throw fail("Signed manifest nonce has already been used",409);
    const row=await env.DB.prepare("SELECT a.provider,a.provider_asset_id,a.source_url,a.creator_name,a.creator_profile_url,a.license_url,a.license_checked_at,a.rights_status,a.rights_verified_by,a.rights_verified_at,a.rights_note,a.rights_evidence_sha256,a.inspection_status,a.asset_status,a.media_sha256,a.byte_length,a.storage_key,p.id plan_id,p.plan_json,p.plan_sha256,p.status plan_status,r.approval_status,r.approved_by,r.approved_at FROM licensed_stock_assets a JOIN licensed_stock_reel_plans p ON p.asset_id=a.id JOIN licensed_stock_reel_approvals r ON r.asset_id=a.id AND r.plan_id=p.id WHERE a.id=? AND p.id=? AND r.plan_sha256=p.plan_sha256 AND r.media_sha256=a.media_sha256 AND r.approval_status='approved' ORDER BY r.approved_at DESC LIMIT 1").bind(assetId,planId).first();
    if(!row||row.provider!=="pexels"||row.rights_status!=="licensed"||row.inspection_status!=="passed"||row.asset_status!=="downloaded"||row.plan_status!=="plan_only"||row.media_sha256!==mediaSha256||row.plan_sha256!==planSha256||!row.storage_key||!row.approved_by||!row.approved_at)throw fail("Current rights, inspection, exact plan and owner approval could not be verified",403);
    let plan;
    try { plan=JSON.parse(row.plan_json); } catch { throw fail("Stored Reel plan JSON is invalid",409); }
    if(await sha256(new TextEncoder().encode(row.plan_json))!==row.plan_sha256||plan.assetId!==assetId||plan.sourceSha256!==mediaSha256||plan.originType!=="stock"||plan.provider!=="pexels")throw fail("Stored Reel plan integrity or source binding failed",409);
    const rightsEvidence={provider:row.provider,providerAssetId:row.provider_asset_id,sourceUrl:row.source_url,creatorName:row.creator_name,creatorProfileUrl:row.creator_profile_url,licenseUrl:row.license_url,licenseCheckedAt:row.license_checked_at,reviewedAt:row.rights_verified_at,reviewedBy:row.rights_verified_by,rightsNote:row.rights_note};
    const rightsEvidenceSha256=await sha256(new TextEncoder().encode(JSON.stringify(rightsEvidence)));
    if(!row.rights_verified_by||!row.rights_verified_at||!HEX_SHA256.test(row.rights_evidence_sha256||"")||rightsEvidenceSha256!==row.rights_evidence_sha256)throw fail("Stored D1 rights evidence is incomplete or its SHA-256 does not match",403);
    if(!Number.isInteger(row.byte_length)||row.byte_length<1||row.byte_length>MAX_VIDEO_BYTES)throw fail("Registered media byte length is invalid",409);
    const rightsEvent=await env.DB.prepare("SELECT details_json FROM licensed_stock_events WHERE asset_id=? AND event_type='rights.verified' ORDER BY created_at DESC LIMIT 1").bind(assetId).first();
    let rightsDetails;
    try { rightsDetails=JSON.parse(rightsEvent?.details_json||"{}"); } catch { throw fail("Rights audit event is invalid",403); }
    if(rightsDetails.rightsEvidenceSha256!==row.rights_evidence_sha256||!Array.isArray(rightsDetails.platforms)||!rightsDetails.platforms.includes("facebook")||!rightsDetails.platforms.includes("instagram"))throw fail("Owner rights audit does not authorize both Facebook and Instagram",403);
    return json({assetId,planId,planSha256,mediaSha256,byteLength:row.byte_length,rightsEvidenceSha256,rightsEvidence,rightsStatus:row.rights_status,inspectionStatus:row.inspection_status,assetStatus:row.asset_status,approvalStatus:row.approval_status,approvedBy:row.approved_by,approvedAt:row.approved_at,manifestVerified:true,publishingEnabled:false});
  } catch(error) { return json({error:error.message||"Private media manifest failed"},error.status||500); }
}
