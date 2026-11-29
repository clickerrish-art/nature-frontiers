const json=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store","X-Content-Type-Options":"nosniff"}});
const fail=(message,status=400)=>Object.assign(new Error(message),{status});
const FACEBOOK_READ_ONLY_REQUIRED=["pages_show_list","pages_read_engagement"];
const GRAPH_VERSION="v27.0";
function rejectRedirect(response){if(response.status>=300&&response.status<400)throw fail("Meta endpoint returned an unexpected redirect ("+response.status+")",502);}
const hex=bytes=>[...new Uint8Array(bytes)].map(x=>x.toString(16).padStart(2,"0")).join("");
const digest=async value=>hex(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(value)));
const unb64=value=>Uint8Array.from(atob(value),c=>c.charCodeAt(0));
function config(env){
 if(!env.NF_META_TOKEN_ENCRYPTION_KEY||String(env.NF_META_TOKEN_ENCRYPTION_KEY).length<32)throw fail("Read-only Meta identity verification requires the existing token-encryption key",503);
 return {version:env.NF_META_GRAPH_API_VERSION||GRAPH_VERSION,keySecret:env.NF_META_TOKEN_ENCRYPTION_KEY};
}
async function encryptionKey(secret){
 const material=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(secret));
 return crypto.subtle.importKey("raw",material,{name:"AES-GCM"},false,["encrypt","decrypt"]);
}

export async function decryptMetaPageToken(ciphertext,nonce,secret,aad){
 if(!ciphertext||!nonce)throw fail("Encrypted Meta token is unavailable; reconnect the Page",503);
 try{const key=await encryptionKey(secret),plain=await crypto.subtle.decrypt({name:"AES-GCM",iv:unb64(nonce),additionalData:new TextEncoder().encode(aad)},key,unb64(ciphertext));return new TextDecoder().decode(plain)}catch{throw fail("Meta token decryption failed; rotate the encryption key only after reconnecting affected Pages",503)}
}
export async function metaGraphRead(path,token,version,params={}){
 const url=new URL("https://graph.facebook.com/"+version+"/"+path.replace(/^\/+/, ""));
 for(const [k,v] of Object.entries(params))if(v!==undefined&&v!==null)url.searchParams.set(k,String(v));
 const response=await fetch(url,{method:"GET",redirect:"manual",headers:{Authorization:"Bearer "+token,Accept:"application/json"}});
 rejectRedirect(response);
 const data=await response.json().catch(()=>({}));
 if(!response.ok||data.error)throw fail("Meta verification request failed ("+String(data.error?.code||response.status)+")",502);
 return data;
}
async function parseBody(request){const raw=await request.text();if(raw.length>8192)throw fail("Request body too large",413);try{return JSON.parse(raw)}catch{throw fail("Invalid JSON body")}}
async function audit(db,actor,eventType,details){
 const now=new Date().toISOString();
 await db.prepare("INSERT INTO audit_events(id,event_type,content_id,actor,details_json,created_at) VALUES(?,?,NULL,?,?,?)").bind(crypto.randomUUID(),eventType,actor,JSON.stringify(details),now).run();
}
function safeConnection(row){
 return {id:row.id,pageId:row.page_id,pageName:row.page_name,instagramAccountId:row.instagram_business_account_id,grantedPermissions:JSON.parse(row.granted_permissions_json||"[]"),pageTasks:JSON.parse(row.page_tasks_json||"[]"),status:row.status,facebookIdentityVerified:Boolean(row.identity_verified_at),permissionsVerified:Boolean(row.permissions_verified_at),instagramIdentityVerified:Boolean(row.instagram_identity_verified_at),tokenExpiresAt:row.token_expires_at,createdAt:row.created_at,updatedAt:row.updated_at};
}
export async function handleMetaOAuth(request,env,session){
 const path=new URL(request.url).pathname,method=request.method;
 if((path==="/api/meta/oauth/start"&&method==="POST")||(path==="/api/meta/oauth/callback"&&method==="GET")){
  return json({error:"oauth_write_flow_disabled_by_account_policy",providerMutations:false,publishingEnabled:false},423);
 }
 if(path==="/api/meta/connections"&&method==="GET"){
  const rows=await env.DB.prepare("SELECT id,page_id,page_name,instagram_business_account_id,granted_permissions_json,page_tasks_json,status,identity_verified_at,permissions_verified_at,instagram_identity_verified_at,token_expires_at,created_at,updated_at FROM meta_connections WHERE provider='meta' ORDER BY updated_at DESC").all();
  return json({items:(rows.results||[]).map(safeConnection),publishingEnabled:false});
 }
 const match=path.match(/^\/api\/meta\/connections\/([a-f0-9-]{36})\/verify$/i);
 if(match&&method==="POST"){
  const cfg=config(env),body=await parseBody(request);
  const row=await env.DB.prepare("SELECT * FROM meta_connections WHERE id=? AND provider='meta'").bind(match[1]).first();
  if(!row)return json({error:"Meta connection not found"},404);
  if(body.confirmation!=="VERIFY NATURE FRONTIERS PAGE"||String(body.expectedPageId||"")!==String(row.page_id))throw fail("Confirm the exact Page ID displayed in the operator console before verification",403);
  const token=await decryptMetaPageToken(row.access_token_ciphertext,row.access_token_nonce,cfg.keySecret,row.id+":"+row.page_id);
  const page=await metaGraphRead(row.page_id,token,cfg.version,{fields:"id,name,instagram_business_account{id,username,account_type}"});
  if(String(page.id)!==String(row.page_id))throw fail("Meta Page identity did not match the stored Page ID",409);
  const tasks=JSON.parse(row.page_tasks_json||"[]");
  if(!tasks.includes("ANALYZE"))throw fail("The selected Page token lacks read-only ANALYZE task access",403);
  const permissions=JSON.parse(row.granted_permissions_json||"[]"),missing=FACEBOOK_READ_ONLY_REQUIRED.filter(x=>!permissions.includes(x));
  if(missing.length)throw fail("Required Meta permissions are not granted: "+missing.join(", "),409);
  const verifiedAt=new Date().toISOString();
  await env.DB.prepare("UPDATE meta_connections SET page_name=?,instagram_business_account_id=NULL,status='verified',identity_verified_at=?,permissions_verified_at=?,instagram_identity_verified_at=NULL,updated_at=? WHERE id=? AND page_id=?").bind(String(page.name||row.page_name||""),verifiedAt,verifiedAt,verifiedAt,row.id,row.page_id).run();
  await audit(env.DB,session.user.id,"meta.facebook.identity.verified",{connectionId:row.id,pageId:row.page_id,pageName:page.name||null,instagramVerified:false,permissions});
  return json({facebook:{verified:true,pageId:row.page_id,pageName:page.name||null},instagram:{verified:false,reason:"separate_instagram_login_required"},permissionsVerified:true,publishingEnabled:false,dryRun:true,emergencyStop:true});
 }
 return null;
}
