const DEFAULT_ASSET="a6a6b7c8-9d10-4e11-8f12-131415161718";
const DEFAULT_PLAN="b7b7c8d9-0e11-4f22-9a23-242526272829";
const DEFAULT_MEDIA="7727e98800c129598eb92cfbe3bd85d5d0f7543209166d11ea3b933d6ac5cd76";
const DEFAULT_KEY="phase1-test-only/a6a6b7c8-9d10-4e11-8f12-131415161718/synthetic-corruption-recovery.mp4";
const ROUTE="/__phase1-test/recovery";
const sha=async bytes=>[...new Uint8Array(await crypto.subtle.digest("SHA-256",bytes))].map(x=>x.toString(16).padStart(2,"0")).join("");
const equal=(a,b)=>{
 if(typeof a!=="string"||typeof b!=="string"||a.length!==b.length)return false;
 let mismatch=0;for(let i=0;i<a.length;i++)mismatch|=a.charCodeAt(i)^b.charCodeAt(i);
 return mismatch===0;
};
const safeHeaders=response=>{
 const out={};
 for(const name of ["content-type","content-length","cache-control","x-content-type-options","x-content-sha256","retry-after"]){
  const value=response.headers.get(name);if(value!==null)out[name]=value;
 }
 return out;
};
const base64=bytes=>{
 let binary="";
 for(let i=0;i<bytes.length;i+=0x8000)binary+=String.fromCharCode(...bytes.subarray(i,i+0x8000));
 return btoa(binary);
};
async function captureResponse(response){
 const bytes=new Uint8Array(await response.arrayBuffer());
 return {status:response.status,statusText:response.statusText,headers:safeHeaders(response),bodyByteLength:bytes.byteLength,bodySha256:await sha(bytes),bodyBase64:base64(bytes),bytes};
}
async function signature(path,ts,nonce,secret,mediaHash){
 const key=await crypto.subtle.importKey("raw",new TextEncoder().encode(secret),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
 return [...new Uint8Array(await crypto.subtle.sign("HMAC",key,new TextEncoder().encode(["GET",path,mediaHash,ts,nonce].join("\n"))))].map(x=>x.toString(16).padStart(2,"0")).join("");
}
async function signed(path,env,mediaHash,opts={}){
 const ts=String(opts.ts??Date.now()),nonce=opts.nonce??crypto.randomUUID();
 const sig=await signature(path,ts,nonce,env.MEDIA_STREAM_HMAC_SECRET,mediaHash);
 const headers={"X-NF-Timestamp":ts,"X-NF-Nonce":nonce,"X-NF-Signature":sig};
 const response=await env.MEDIA_WORKER.fetch(new Request("https://media-worker"+path,{method:"GET",headers,signal:opts.signal}));
 return {response,headers,nonce};
}
export function createPhase1RecoveryHandler(config={}){
 const asset=config.assetId||DEFAULT_ASSET;
 const plan=config.planId||DEFAULT_PLAN;
 const media=config.expectedSha256||DEFAULT_MEDIA;
 const key=config.key||DEFAULT_KEY;
 const path="/internal/media-stream/"+asset+"/"+plan+"/"+media;
 return {
  async fetch(request,env){
   const url=new URL(request.url);
   if(url.pathname!==ROUTE)return new Response("Not found",{status:404});
   if(request.method!=="POST")return new Response("Method not allowed",{status:405,headers:{Allow:"POST","Cache-Control":"no-store"}});
   if(url.search!=="")return new Response("Query parameters are not accepted",{status:400,headers:{"Cache-Control":"no-store"}});
   const expected=env.NF_PUBLISHER_REHEARSAL_OWNER_TOKEN||"";
   if(expected.length<32)return new Response("Rehearsal owner authentication unavailable",{status:503,headers:{"Cache-Control":"no-store"}});
   const authorization=request.headers.get("authorization")||"";
   const supplied=authorization.startsWith("Bearer ")?authorization.slice(7):"";
   if(!equal(supplied,expected))return new Response("Owner authentication required",{status:401,headers:{"Cache-Control":"no-store"}});
   const explicitNonce=request.headers.get("X-NF-Run-Nonce")||"";
   if(!/^[a-f0-9]{32}$/.test(explicitNonce))return new Response("One explicit 32-character hexadecimal nonce header is required",{status:400,headers:{"Cache-Control":"no-store"}});
   const out={fixture:{assetId:asset,planId:plan,key,expectedSha256:media},request:{method:"POST",nonceHeader:"X-NF-Run-Nonce",queryCredentials:false}};
   let original=null,restored=false;
   try{
    const obj=await env.MEDIA_BUCKET.get(key);if(!obj)throw new Error("recovery fixture missing");
    original=new Uint8Array(await obj.arrayBuffer());
    out.fixture.originalByteLength=original.length;
    out.fixture.originalSha256=await sha(original);
    if(original.length!==24||out.fixture.originalSha256!==media)throw new Error("pre-test fixture integrity mismatch");
    const corrupt=original.slice();corrupt[23]^=1;
    await env.MEDIA_BUCKET.put(key,corrupt,{httpMetadata:{contentType:"video/mp4"}});
    try{
     const bad=await signed(path,env,media,{nonce:explicitNonce});
     const captured=await captureResponse(bad.response);
     const text=new TextDecoder().decode(captured.bytes);
     out.explicitNonce={accepted:true,nonce:explicitNonce,usedFor:"corruption-rejection",status:captured.status};
     out.corruption={status:captured.status,statusText:captured.statusText,headers:captured.headers,bodyByteLength:captured.bodyByteLength,bodySha256:captured.bodySha256,bodyBase64:captured.bodyBase64,rejected:captured.status===422,response:text.slice(0,240)};
    }finally{
     await env.MEDIA_BUCKET.put(key,original,{httpMetadata:{contentType:"video/mp4"}});
     const check=await env.MEDIA_BUCKET.get(key),restoredBytes=new Uint8Array(await check.arrayBuffer());
     const restoredHash=await sha(restoredBytes);
     out.restoration={byteLength:restoredBytes.length,sha256:restoredHash,restored:restoredBytes.length===24&&restoredHash===media};
     restored=out.restoration.restored;
    }
    if(!restored)throw new Error("fixture restore check failed");
    const recovered=await signed(path,env,media);
    const recoveredCapture=await captureResponse(recovered.response);
    out.recovery={status:recoveredCapture.status,byteLength:recoveredCapture.bodyByteLength,sha256:recoveredCapture.bodySha256,passed:recoveredCapture.status===200&&recoveredCapture.bodyByteLength===24&&recoveredCapture.bodySha256===media,httpResponse:{status:recoveredCapture.status,statusText:recoveredCapture.statusText,headers:recoveredCapture.headers,bodyByteLength:recoveredCapture.bodyByteLength,bodySha256:recoveredCapture.bodySha256,bodyBase64:recoveredCapture.bodyBase64}};
    const interrupted=await signed(path,env,media);
    out.interruption={responseStatus:interrupted.response.status,responseHeaders:safeHeaders(interrupted.response)};
    const reader=interrupted.response.body?.getReader();
    if(reader)await reader.cancel("synthetic client interruption");
    out.interruption.bodyCancelled=Boolean(reader);
    const replay=await env.MEDIA_WORKER.fetch(new Request("https://media-worker"+path,{headers:interrupted.headers}));
    const replayCapture=await captureResponse(replay);
    out.interruption.replayStatus=replayCapture.status;
    out.interruption.replayBlocked=replayCapture.status===409;
    out.interruption.replayResponse={status:replayCapture.status,statusText:replayCapture.statusText,headers:replayCapture.headers,bodyByteLength:replayCapture.bodyByteLength,bodySha256:replayCapture.bodySha256,bodyBase64:replayCapture.bodyBase64};
    const fresh=await signed(path,env,media);
    const freshCapture=await captureResponse(fresh.response);
    out.interruption.freshStatus=freshCapture.status;
    out.interruption.freshSha256=freshCapture.bodySha256;
    out.interruption.freshByteLength=freshCapture.bodyByteLength;
    out.interruption.freshResponse={status:freshCapture.status,statusText:freshCapture.statusText,headers:freshCapture.headers,bodyByteLength:freshCapture.bodyByteLength,bodySha256:freshCapture.bodySha256,bodyBase64:freshCapture.bodyBase64};
    out.interruption.recovered=freshCapture.status===200&&freshCapture.bodyByteLength===24&&freshCapture.bodySha256===media;
    out.assertions=[
     {name:"corruption_rejected",passed:out.corruption.rejected},
     {name:"exact_byte_restoration_and_sha256",passed:out.restoration.restored},
     {name:"fresh_nonce_exact_byte_retrieval",passed:out.recovery.passed},
     {name:"interrupted_response_fresh_nonce_recovery",passed:out.interruption.bodyCancelled&&out.interruption.recovered},
     {name:"replay_rejected",passed:out.interruption.replayBlocked}
    ];
    out.passed=out.assertions.every(item=>item.passed);
    return Response.json(out,{headers:{"Cache-Control":"no-store","X-Content-Type-Options":"nosniff"}});
   }catch(error){
    out.error=String(error);
    if(original&&!restored){
     try{
      await env.MEDIA_BUCKET.put(key,original,{httpMetadata:{contentType:"video/mp4"}});
      const check=await env.MEDIA_BUCKET.get(key),bytes=new Uint8Array(await check.arrayBuffer()),hash=await sha(bytes);
      out.emergencyRestore={restored:bytes.length===24&&hash===media,byteLength:bytes.length,sha256:hash};
     }catch(restoreError){out.emergencyRestore={restored:false,error:String(restoreError)};}
    }
    return Response.json(out,{status:500,headers:{"Cache-Control":"no-store","X-Content-Type-Options":"nosniff"}});
   }
  }
 };
}
export default createPhase1RecoveryHandler();
