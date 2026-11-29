const fail=(code,message,status=409)=>Object.assign(new Error(message),{code,status});

async function decodeImage(bytes,mimeType,inspection,{ImageDecoderImpl=globalThis.ImageDecoder,createImageBitmapImpl=globalThis.createImageBitmap}={}){
 if(typeof ImageDecoderImpl==="function"){
  let decoder,frame;
  try{
   decoder=new ImageDecoderImpl({data:bytes,type:mimeType});
   await decoder.tracks.ready;
   if(!decoder.tracks.selectedTrack)throw new Error("Image has no decodable frame");
   const decoded=await decoder.decode({frameIndex:0});
   frame=decoded.image;
   const width=frame.displayWidth??frame.codedWidth??frame.width;
   const height=frame.displayHeight??frame.codedHeight??frame.height;
   if(width!==inspection.width||height!==inspection.height)throw new Error("Decoded image dimensions differ from inspected dimensions");
   return {decoded:true,method:"worker-image-decoder",frames:1,width,height};
  }catch(error){throw fail("MEDIA_IMAGE_DECODE_FAILED",error?.message||"Image decoder rejected the media");}
  finally{try{frame?.close?.();}catch{}try{decoder?.close?.();}catch{}}
 }
 if(typeof createImageBitmapImpl==="function"){
  let bitmap;
  try{
   bitmap=await createImageBitmapImpl(new Blob([bytes],{type:mimeType}));
   if(bitmap.width!==inspection.width||bitmap.height!==inspection.height)throw new Error("Decoded image dimensions differ from inspected dimensions");
   return {decoded:true,method:"createImageBitmap",frames:1,width:bitmap.width,height:bitmap.height};
  }catch(error){throw fail("MEDIA_IMAGE_DECODE_FAILED",error?.message||"Image bitmap decoder rejected the media");}
  finally{try{bitmap?.close?.();}catch{}}
 }
 throw fail("MEDIA_IMAGE_DECODER_UNAVAILABLE","No supported zero-cost full image decoder is available in this Worker runtime",503);
}

async function decodeVideo(bytes,inspection,mediaBinding){
 if(!mediaBinding||typeof mediaBinding.input!=="function")throw fail("MEDIA_VIDEO_DECODER_UNAVAILABLE","Cloudflare Media Transformations binding is required for full video decode",503);
 const duration=inspection.durationSeconds;
 if(!Number.isFinite(duration)||duration<=0||duration>600)throw fail("MEDIA_VIDEO_DURATION_UNSUPPORTED","Full video decode supports a known duration up to 10 minutes");
 const segments=[];
 for(let start=0;start<duration;start+=60){
  const seconds=Math.min(60,Math.max(1,duration-start));
  let response;
  try{
   const input=new Response(bytes).body;
   response=await mediaBinding.input(input).output({mode:"video",time:start+"s",duration:seconds+"s",audio:true}).response();
   if(!response?.ok)throw new Error("Media Transformations returned HTTP "+(response?.status??"unknown"));
   const type=(response.headers?.get("content-type")||"").toLowerCase();
   if(!type.includes("video/mp4"))throw new Error("Media Transformations returned an unexpected output type");
   const output=new Uint8Array(await response.arrayBuffer());
   if(output.byteLength<24)throw new Error("Decoded video segment output is empty or incomplete");
   segments.push({startSeconds:start,durationSeconds:seconds,outputByteLength:output.byteLength});
  }catch(error){throw fail("MEDIA_VIDEO_DECODE_FAILED",error?.message||"Cloudflare Media Transformations could not decode the video");}
 }
 return {decoded:true,method:"cloudflare-media-transformations",scope:"full-video-segment-transcode",segments};
}

export async function decodeApprovedMedia({bytes,mimeType,inspection,mediaBinding,imageDecoder,createImageBitmapImpl}={}){
 if(!(bytes instanceof Uint8Array)||!inspection?.validated)throw fail("MEDIA_DECODE_INPUT_INVALID","Validated media bytes and container inspection are required");
 if(mimeType==="video/mp4")return decodeVideo(bytes,inspection,mediaBinding);
 if(["image/jpeg","image/png","image/webp"].includes(mimeType))return decodeImage(bytes,mimeType,inspection,{ImageDecoderImpl:imageDecoder,createImageBitmapImpl});
 throw fail("MEDIA_DECODE_TYPE_UNSUPPORTED","No full decoder is configured for this media type",415);
}
