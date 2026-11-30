import { handleDurablePublisherLifecycle, runDurablePublisherMaintenance, runDurablePublisherPlanner } from "./durable-publisher-lifecycle.js";

const json=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store","X-Content-Type-Options":"nosniff"}});
function equal(a,b){
 if(typeof a!=="string"||typeof b!=="string"||a.length!==b.length)return false;
 let mismatch=0;for(let i=0;i<a.length;i++)mismatch|=a.charCodeAt(i)^b.charCodeAt(i);
 return mismatch===0;
}
export default {
 async fetch(request,env){
  const url=new URL(request.url);
  if(url.pathname==="/health"&&request.method==="GET"){
   if(env.NF_DURABLE_PUBLISHER_PLAN_ONLY!=="true"||env.NF_PUBLISHER_REHEARSAL_TARGET_ID!=="nf-phase2-publisher-lifecycle-20261129"||!env.DB)
    return json({status:"blocked",planOnly:true,providerMutation:false},503);
   try{
    const row=await env.DB.prepare("SELECT (SELECT COUNT(*) FROM d1_migrations) migrations,(SELECT COUNT(*) FROM pragma_foreign_key_check) fk_violations,(SELECT enabled FROM system_controls WHERE key='publishing_enabled') publishing_enabled,(SELECT enabled FROM system_controls WHERE key='dry_run') dry_run,(SELECT enabled FROM system_controls WHERE key='emergency_stop') emergency_stop").first();
    if(row.migrations!==19||row.fk_violations!==0||row.publishing_enabled!==0||row.dry_run!==1||row.emergency_stop!==1)
     return json({status:"blocked",database:"connected",planOnly:true,providerMutation:false},503);
    return json({status:"ready",database:"connected",migrations:row.migrations,planOnly:true,providerMutation:false,dispatchEnabled:false});
   }catch{return json({status:"degraded",database:"unavailable",planOnly:true,providerMutation:false},503);}
  }
  if(!url.pathname.startsWith("/api/publisher/"))return json({error:"Not found"},404);
  const header=request.headers.get("Authorization")||"",provided=header.startsWith("Bearer ")?header.slice(7):"";
  const expected=env.NF_PUBLISHER_REHEARSAL_OWNER_TOKEN||"";
  if(!expected)return json({error:"Rehearsal owner token is not provisioned"},503);
  if(!equal(provided,expected))return json({error:"Owner authentication required"},401);
  if(url.pathname==="/api/publisher/planner"&&request.method==="POST"){
   const result=await runDurablePublisherPlanner(env);
   return json(result);
  }
  if(url.pathname==="/api/publisher/maintenance"&&request.method==="POST"){
   const result=await runDurablePublisherMaintenance(env);
   return json(result);
  }
  const localTestPrincipal=env.NF_PUBLISHER_LOCAL_D1_TESTS==="true"?request.headers.get("X-Local-Test-Principal"):null;
  const session={user:{id:localTestPrincipal||env.NF_PUBLISHER_REHEARSAL_OWNER_ID||"",role:"owner"}};
  const response=await handleDurablePublisherLifecycle(request,env,session);
  return response||json({error:"Not found"},404);
 }
};
