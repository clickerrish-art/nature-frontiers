const fail=(code,message,status=403)=>Object.assign(new Error(message),{code,status});
const HEX=/^[a-f0-9]{64}$/;
const UUID=/^[0-9a-f-]{36}$/i;
const MAX_TTL_SECONDS=300;
const enc=new TextEncoder();
const json=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store","X-Content-Type-Options":"nosniff"}});
const toBase64Url=bytes=>btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
function fromBase64Url(value){
 if(typeof value!=="string"||!/^[A-Za-z0-9_-]{43}$/.test(value))throw fail("MEDIA_DELIVERY_SIGNATURE_INVALID","Temporary media signature is invalid");
 const raw=atob(value.replace(/-/g,"+").replace(/_/g,"/")+"=");
 return Uint8Array.from(raw,c=>c.charCodeAt(0));
}
function payloadFor(job){
 try{return JSON.parse(job.payload_json||"{}")}catch{throw fail("MEDIA_DELIVERY_PAYLOAD_INVALID","Approved publisher payload is invalid");}
}
function signingMessage({jobId,payloadSha256,mediaSha256,objectKey,expiresAt}){
 return ["nf-instagram-media-v1",jobId,payloadSha256,mediaSha256,objectKey,String(expiresAt)].join("\n");
}
async function hmacKey(secret,usages){
 if(typeof secret!=="string"||enc.encode(secret).byteLength<32)throw fail("MEDIA_DELIVERY_SIGNING_UNAVAILABLE","Temporary media delivery signing secret is not configured",503);
 return crypto.subtle.importKey("raw",enc.encode(secret),{name:"HMAC",hash:"SHA-256"},false,usages);
}
function validJobMedia(job,media){
 if(!job||job.platform!=="instagram"||job.status!=="approved"||job.plan_only!==1)throw fail("MEDIA_DELIVERY_JOB_NOT_APPROVED","Only an approved plan-only Instagram job can receive a temporary media URL");
 const payload=payloadFor(job);
 if(payload.contentType!=="feed_post"||payload.mediaSha256!==media?.sha256)throw fail("MEDIA_DELIVERY_PAYLOAD_MISMATCH","Temporary delivery must match the exact approved Instagram feed-image payload");
 if(!media?.verified||media.platform!=="instagram"||media.contentType!=="feed_post"||media.mimeType!=="image/jpeg"||media.decode?.decoded!==true||!HEX.test(media.sha256)||typeof media.objectKey!=="string"||!media.objectKey.startsWith("private-media/"))throw fail("MEDIA_DELIVERY_MEDIA_INVALID","Only fully decoded, rights-verified private JPEG feed images can be delivered");
 if(media.rightsEvidenceSha256!==job.rights_evidence_sha256)throw fail("MEDIA_DELIVERY_RIGHTS_MISMATCH","Media rights evidence does not match the approved publisher job");
}
export async function createTemporaryInstagramMediaUrl({job,media,origin,secret,allowedHosts=[],now=Date.now(),ttlSeconds=300}={}){
 validJobMedia(job,media);
 if(!Number.isInteger(ttlSeconds)||ttlSeconds<30||ttlSeconds>MAX_TTL_SECONDS)throw fail("MEDIA_DELIVERY_TTL_INVALID","Temporary media URL lifetime must be between 30 and 300 seconds",400);
 let parsed;
 try{parsed=new URL(origin)}catch{throw fail("MEDIA_DELIVERY_ORIGIN_INVALID","Media delivery origin is invalid",400)}
 if(parsed.protocol!=="https:"||parsed.username||parsed.password||parsed.pathname!=="/"||parsed.search||parsed.hash)throw fail("MEDIA_DELIVERY_ORIGIN_INVALID","Temporary media delivery requires a clean HTTPS origin",400);
 const hosts=allowedHosts.filter(x=>typeof x==="string").map(x=>x.toLowerCase());
 if(!hosts.includes(parsed.hostname.toLowerCase()))throw fail("MEDIA_DELIVERY_HOST_NOT_ALLOWED","Media delivery origin is not on the exact hostname allowlist",403);
 const expiresAt=Math.floor(now/1000)+ttlSeconds;
 const message=signingMessage({jobId:job.id,payloadSha256:job.payload_sha256,mediaSha256:media.sha256,objectKey:media.objectKey,expiresAt});
 const key=await hmacKey(secret,["sign"]);
 const signature=toBase64Url(await crypto.subtle.sign("HMAC",key,enc.encode(message)));
 const url=new URL("/__temporary-media/instagram/"+job.id+"/"+media.sha256,parsed.origin);
 url.searchParams.set("exp",String(expiresAt));url.searchParams.set("sig",signature);
 return Object.freeze({url:url.toString(),expiresAt:new Date(expiresAt*1000).toISOString(),allowedDomains:[parsed.hostname.toLowerCase()],providerMutation:false});
}

export async function handleInstagramMediaDelivery(request,env,now=Date.now()){
 const url=new URL(request.url);
 const match=url.pathname.match(/^\/__temporary-media\/instagram\/([0-9a-f-]{36})\/([a-f0-9]{64})$/i);
 if(!match)return null;
 if(request.method!=="GET")return json({error:"Not found"},404);
 const jobId=match[1],mediaSha256=match[2].toLowerCase(),expValues=url.searchParams.getAll("exp"),sigValues=url.searchParams.getAll("sig");
 if(expValues.length!==1||sigValues.length!==1||[...url.searchParams.keys()].some(k=>k!=="exp"&&k!=="sig"))return json({error:"Not found"},404);
 const expiresAt=Number(expValues[0]),nowSeconds=Math.floor(now/1000);
 if(!Number.isSafeInteger(expiresAt)||expiresAt<=nowSeconds||expiresAt>nowSeconds+MAX_TTL_SECONDS)return json({error:"Temporary media URL expired or invalid"},410);
 if(!env?.DB||!env?.MEDIA_BUCKET||typeof env.MEDIA_BUCKET.get!=="function")return json({error:"Media delivery unavailable"},503);
 try{
  const row=await env.DB.prepare("SELECT j.id,j.platform,j.status,j.plan_only,j.payload_sha256,j.source_payload_sha256,j.payload_json,j.approval_receipt_id,j.rights_evidence_sha256,ci.content_type,ci.media_sha256,ma.storage_provider,ma.object_key,ma.mime_type,ma.byte_length,ma.validation_status,mre.rights_status,mre.evidence_sha256,mre.permitted_platforms_json,mre.permitted_uses_json,mre.revoked_at,mre.expires_at FROM publisher_jobs j JOIN approval_receipts ar ON ar.id=j.approval_receipt_id AND ar.content_id=j.content_id AND ar.platform=j.platform AND ar.decision='approved' AND ar.payload_sha256=j.source_payload_sha256 AND ar.rights_evidence_sha256=j.rights_evidence_sha256 AND ar.revoked_at IS NULL AND (ar.expires_at IS NULL OR ar.expires_at>CURRENT_TIMESTAMP) JOIN content_items ci ON ci.id=j.content_id JOIN media_assets ma ON ma.media_sha256=ci.media_sha256 JOIN media_rights_evidence mre ON mre.media_sha256=ma.media_sha256 AND mre.evidence_sha256=j.rights_evidence_sha256 WHERE j.id=? LIMIT 1").bind(jobId).first();
  if(!row||row.platform!=="instagram"||row.status!=="approved"||Number(row.plan_only)!==1||row.content_type!=="feed_post"||row.media_sha256!==mediaSha256||row.mime_type!=="image/jpeg"||row.storage_provider!=="r2"||row.validation_status!=="passed"||!row.object_key?.startsWith("private-media/")||!Number.isInteger(Number(row.byte_length))||Number(row.byte_length)<1||Number(row.byte_length)>10*1024*1024)return json({error:"Not found"},404);
  const payload=payloadFor(row);
  if(payload.contentType!=="feed_post"||payload.mediaSha256!==mediaSha256)return json({error:"Not found"},404);
  if(!["owned","licensed","public_domain"].includes(row.rights_status)||row.revoked_at||(row.expires_at&&row.expires_at<=new Date(now).toISOString()))return json({error:"Not found"},404);
  let platforms=[],uses=[];try{platforms=JSON.parse(row.permitted_platforms_json||"[]");uses=JSON.parse(row.permitted_uses_json||"[]")}catch{return json({error:"Not found"},404)}
  if(!platforms.includes("instagram")||!uses.includes("social_media")||row.evidence_sha256!==row.rights_evidence_sha256)return json({error:"Not found"},404);
  const key=await hmacKey(env.MEDIA_DELIVERY_HMAC_SECRET,["verify"]);
  const message=signingMessage({jobId,payloadSha256:row.payload_sha256,mediaSha256,objectKey:row.object_key,expiresAt});
  const signature=fromBase64Url(sigValues[0]);
  const valid=await crypto.subtle.verify("HMAC",key,signature,enc.encode(message));
  if(!valid)return json({error:"Not found"},404);
  const object=await env.MEDIA_BUCKET.get(row.object_key);
  if(!object||Number(object.size)!==Number(row.byte_length))return json({error:"Media object unavailable"},404);
  const bytes=new Uint8Array(await object.arrayBuffer());
  if(bytes.byteLength!==Number(row.byte_length))return json({error:"Media object unavailable"},404);
  const digest=[...new Uint8Array(await crypto.subtle.digest("SHA-256",bytes))].map(x=>x.toString(16).padStart(2,"0")).join("");
  if(digest!==mediaSha256)return json({error:"Media integrity check failed"},422);
  return new Response(bytes,{status:200,headers:{
   "Content-Type":"image/jpeg","Content-Length":String(bytes.byteLength),"Cache-Control":"private, no-store, max-age=0, must-revalidate",
   "Pragma":"no-cache","X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer",
   "Cross-Origin-Resource-Policy":"cross-origin","Content-Disposition":"inline; filename=\"nature-frontiers.jpg\"","X-NF-Media-SHA256":digest
  }});
 }catch(error){return json({error:error?.status&&error.status<500?error.message:"Media delivery unavailable"},error?.status||503)}
}
