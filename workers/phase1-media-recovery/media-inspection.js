/**
 * Bounded Worker-native media inspection for JPEG, PNG, WebP and ISO-BMFF MP4.
 * No subprocesses, filesystem access, remote calls, or third-party parsers.
 */
const fail=(code,message)=>Object.assign(new Error(message),{code});
const viewOf=value=>{
 if(!(value instanceof Uint8Array)||value.byteLength===0)throw fail("MEDIA_BYTES_INVALID","Media must be a non-empty Uint8Array");
 return new DataView(value.buffer,value.byteOffset,value.byteLength);
};
const ascii=(bytes,start,length)=>String.fromCharCode(...bytes.subarray(start,start+length));
const u32=(view,offset)=>{if(offset<0||offset+4>view.byteLength)throw fail("MEDIA_TRUNCATED","Media metadata is truncated");return view.getUint32(offset,false);};
const u16=(view,offset)=>{if(offset<0||offset+2>view.byteLength)throw fail("MEDIA_TRUNCATED","Media metadata is truncated");return view.getUint16(offset,false);};
const le16=(view,offset)=>{if(offset<0||offset+2>view.byteLength)throw fail("MEDIA_TRUNCATED","Media metadata is truncated");return view.getUint16(offset,true);};
const le32=(view,offset)=>{if(offset<0||offset+4>view.byteLength)throw fail("MEDIA_TRUNCATED","Media metadata is truncated");return view.getUint32(offset,true);};

function inspectJpeg(bytes){
 const v=viewOf(bytes);
 if(bytes.length<4||bytes[0]!==0xff||bytes[1]!==0xd8||bytes.at(-2)!==0xff||bytes.at(-1)!==0xd9)throw fail("IMAGE_INVALID","JPEG markers are incomplete");
 let p=2,dimensions=null,scans=0;
 while(p<bytes.length){
  if(bytes[p]!==0xff){p++;continue;}
  while(p<bytes.length&&bytes[p]===0xff)p++;
  if(p>=bytes.length)break;
  const marker=bytes[p++];
  if(marker===0xd9)break;
  if(marker===0xda){const scanLength=u16(v,p);if(scanLength<6||p+scanLength>bytes.length)throw fail("IMAGE_INVALID","JPEG scan header is invalid");p+=scanLength;if(p>=bytes.length-2)throw fail("IMAGE_INVALID","JPEG scan has no image data");scans++;break;}
  if(marker===0x01||(marker>=0xd0&&marker<=0xd7))continue;
  const length=u16(v,p);if(length<2||p+length>bytes.length)throw fail("IMAGE_INVALID","JPEG segment length is invalid");
  if([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker)){
   if(length<8)throw fail("IMAGE_INVALID","JPEG frame header is truncated");
   const height=u16(v,p+3),width=u16(v,p+5);
   if(!width||!height)throw fail("IMAGE_DIMENSIONS_INVALID","JPEG dimensions are invalid");
   dimensions={width,height,precision:bytes[p+2],components:bytes[p+7]};
  }
  p+=length;
 }
 if(!dimensions||!scans)throw fail("IMAGE_UNSUPPORTED","JPEG must contain a frame header and image scan");
 return {format:"jpeg",...dimensions};
}
function crc32(bytes,start,end){
 let crc=0xffffffff;
 for(let i=start;i<end;i++){crc^=bytes[i];for(let bit=0;bit<8;bit++)crc=(crc>>>1)^((crc&1)?0xedb88320:0);}
 return (crc^0xffffffff)>>>0;
}
function inspectPng(bytes){
 const v=viewOf(bytes),sig=[137,80,78,71,13,10,26,10];
 if(bytes.length<33||!sig.every((x,i)=>bytes[i]===x)||ascii(bytes,12,4)!=="IHDR")throw fail("IMAGE_INVALID","PNG signature or IHDR is invalid");
 const width=u32(v,16),height=u32(v,20),depth=bytes[24],color=bytes[25];
 if(!width||!height||![1,2,4,8,16].includes(depth)||![0,2,3,4,6].includes(color))throw fail("IMAGE_DIMENSIONS_INVALID","PNG header dimensions or color model are invalid");
 let p=8,hasEnd=false,hasData=false,chunkIndex=0;
 while(p+12<=bytes.length){
  const n=u32(v,p);if(n>bytes.length-p-12)throw fail("IMAGE_INVALID","PNG chunk exceeds file bounds");
  const type=ascii(bytes,p+4,4),crcOffset=p+8+n,stored=u32(v,crcOffset),actual=crc32(bytes,p+4,crcOffset);
  if(stored!==actual)throw fail("IMAGE_CRC_MISMATCH","PNG chunk CRC does not match its contents");
  if(chunkIndex===0&&(type!=="IHDR"||n!==13))throw fail("IMAGE_INVALID","PNG IHDR must be the first 13-byte chunk");
  if(type==="IDAT")hasData=true;
  p+=12+n;chunkIndex++;
  if(type==="IEND"){if(n!==0)throw fail("IMAGE_INVALID","PNG IEND chunk must be empty");hasEnd=true;break;}
 }
 if(!hasEnd||!hasData)throw fail("IMAGE_INVALID","PNG requires image data and a terminal IEND chunk");
 return {format:"png",width,height,bitDepth:depth,colorType:color};
}
function inspectWebp(bytes){
 if(bytes.length<30||ascii(bytes,0,4)!=="RIFF"||ascii(bytes,8,4)!=="WEBP")throw fail("IMAGE_INVALID","WebP RIFF signature is invalid");
 const v=viewOf(bytes),riffSize=le32(v,4)+8;if(riffSize!==bytes.length)throw fail("IMAGE_INVALID","WebP RIFF length is inconsistent");
 let p=12,dimensions=null,hasImageData=false;
 while(p+8<=Math.min(riffSize,bytes.length)){
  const type=ascii(bytes,p,4),n=le32(v,p+4),start=p+8,end=start+n;
  if(end>bytes.length)throw fail("IMAGE_INVALID","WebP chunk exceeds file bounds");
  if(type==="VP8X"&&n>=10)dimensions={width:1+bytes[start+4]+(bytes[start+5]<<8)+(bytes[start+6]<<16),height:1+bytes[start+7]+(bytes[start+8]<<8)+(bytes[start+9]<<16)};
  if(type==="VP8 "&&n>=10&&bytes[start+3]===0x9d&&bytes[start+4]===0x01&&bytes[start+5]===0x2a){dimensions={width:le16(v,start+6)&0x3fff,height:le16(v,start+8)&0x3fff};hasImageData=true;}
  if(type==="VP8L"&&n>=5&&bytes[start]===0x2f){const b1=bytes[start+1],b2=bytes[start+2],b3=bytes[start+3],b4=bytes[start+4];dimensions={width:1+(((b2&0x3f)<<8)|b1),height:1+(((b4&0x0f)<<10)|(b3<<2)|((b2&0xc0)>>6))};hasImageData=true;}
  p=end+(n&1);
 }
 if(!dimensions?.width||!dimensions?.height||!hasImageData)throw fail("IMAGE_UNSUPPORTED","WebP must contain dimensions and a VP8/VP8L image-data chunk");
 return {format:"webp",...dimensions};
}
function boxes(bytes,start,end){
 const v=viewOf(bytes),out=[];let p=start;
 while(p<end){
  if(p+8>end)throw fail("VIDEO_INVALID","MP4 box header is truncated");
  let size=u32(v,p),header=8;const type=ascii(bytes,p+4,4);
  if(size===1){if(p+16>end)throw fail("VIDEO_INVALID","MP4 extended box header is truncated");const high=u32(v,p+8),low=u32(v,p+12);if(high!==0)throw fail("VIDEO_UNSUPPORTED","MP4 box exceeds supported 32-bit size");size=low;header=16;}
  else if(size===0)size=end-p;
  if(size<header||size>end-p)throw fail("VIDEO_INVALID","MP4 box size is invalid");
  out.push({type,start:p,payload:p+header,end:p+size,size});
  p+=size;
 }
 return out;
}
const child=(list,type)=>list.find(x=>x.type===type);
function inspectMp4(bytes){
 const top=boxes(bytes,0,bytes.length),ftyp=child(top,"ftyp"),moov=child(top,"moov");
 if(!ftyp||!moov||!child(top,"mdat")||top.some(x=>x.type==="moof"))throw fail("VIDEO_UNSUPPORTED","Only complete, non-fragmented ISO-BMFF MP4 files are supported");
 const moovBoxes=boxes(bytes,moov.payload,moov.end),tracks=moovBoxes.filter(x=>x.type==="trak");
 const v=viewOf(bytes),videos=[];
 for(const track of tracks){
  const tb=boxes(bytes,track.payload,track.end),mdia=child(tb,"mdia");if(!mdia)continue;
  const mb=boxes(bytes,mdia.payload,mdia.end),hdlr=child(mb,"hdlr"),mdhd=child(mb,"mdhd"),minf=child(mb,"minf"),tkhd=child(tb,"tkhd");
  if(!hdlr||!mdhd||!minf||!tkhd)continue;
  if(ascii(bytes,hdlr.payload+8,4)!=="vide")continue;
  const mdhdVersion=bytes[mdhd.payload],tkhdVersion=bytes[tkhd.payload];
  if(![0,1].includes(mdhdVersion)||![0,1].includes(tkhdVersion))throw fail("VIDEO_UNSUPPORTED","MP4 track header version is unsupported");
  const mdhdOffset=mdhdVersion===1?20:12;
  const timescale=u32(v,mdhd.payload+mdhdOffset),duration=mdhdVersion===1?
   (u32(v,mdhd.payload+mdhdOffset+4)*4294967296+u32(v,mdhd.payload+mdhdOffset+8)):u32(v,mdhd.payload+mdhdOffset+4);
  const dimOffset=tkhd.end-8;
  const widthRaw=u32(v,dimOffset),heightRaw=u32(v,dimOffset+4),width=widthRaw>>>16,height=heightRaw>>>16;
  const minfBoxes=boxes(bytes,minf.payload,minf.end),stbl=child(minfBoxes,"stbl");
  if(!stbl)continue;
  const sb=boxes(bytes,stbl.payload,stbl.end),stts=child(sb,"stts"),stsz=child(sb,"stsz"),stsd=child(sb,"stsd");
  if(!stts||!stsz||!stsd||!timescale||!duration||!width||!height)continue;
  const sampleEntryCount=u32(v,stsd.payload+4);
  if(sampleEntryCount<1||stsd.payload+16>stsd.end)continue;
  const codec=ascii(bytes,stsd.payload+12,4);
  if(!["avc1","avc3","hvc1","hev1","mp4v","av01"].includes(codec))continue;
  const durationSeconds=duration/timescale;
  const fixedSampleSize=u32(v,stsz.payload+4),sampleCount=u32(v,stsz.payload+8),entryCount=u32(v,stts.payload+4);
  if(sampleCount<1||sampleCount>250000)throw fail("VIDEO_UNSUPPORTED","MP4 video sample count is outside the safe inspection limit");
  let timingSamples=0,timingTicks=0,offset=stts.payload+8;
  if(entryCount<1||entryCount>100000)throw fail("VIDEO_UNSUPPORTED","MP4 sample timing table is empty or too large");
  for(let i=0;i<entryCount;i++){const count=u32(v,offset),delta=u32(v,offset+4);offset+=8;timingSamples+=count;timingTicks+=count*delta;}
  if(!sampleCount||timingSamples!==sampleCount)throw fail("VIDEO_INVALID","MP4 sample timing and sample-size counts disagree");
  let totalSampleBytes=fixedSampleSize*sampleCount;
  if(fixedSampleSize===0){if(stsz.payload+12+sampleCount*4>stsz.end)throw fail("VIDEO_INVALID","MP4 per-sample size table is truncated");totalSampleBytes=0;for(let i=0;i<sampleCount;i++)totalSampleBytes+=u32(v,stsz.payload+12+i*4);}
  const mediaBytes=top.filter(x=>x.type==="mdat").reduce((sum,x)=>sum+x.size-8,0);
  if(totalSampleBytes<1||totalSampleBytes>mediaBytes)throw fail("VIDEO_INVALID","MP4 sample sizes exceed available media data");
  const frameRate=timingTicks>0?timingSamples*timescale/timingTicks:sampleCount/durationSeconds;
  if(!Number.isFinite(durationSeconds)||!Number.isFinite(frameRate)||durationSeconds<=0||frameRate<=0)continue;
  videos.push({width,height,durationSeconds,frameRate,frameCount:sampleCount,codec});
 }
 if(videos.length!==1)throw fail("VIDEO_UNSUPPORTED","MP4 must contain exactly one inspectable video track");
 return {format:"mp4",...videos[0]};
}
export function inspectWorkerMedia(bytes,{platform,contentType,mimeType}={}){
 const v=viewOf(bytes),kind=platform+":"+contentType;let result;
 if(contentType==="feed_post"){
  if(mimeType==="image/jpeg")result=inspectJpeg(bytes);
  else if(mimeType==="image/png")result=inspectPng(bytes);
  else if(mimeType==="image/webp")result=inspectWebp(bytes);
  else throw fail("MEDIA_MIME_MISMATCH","Feed image MIME type is unsupported");
  if(platform==="instagram"&&(result.format!=="jpeg"||result.width<320||result.width>1440||result.height<320||result.height>1800||result.width/result.height<0.8||result.width/result.height>1.91))throw fail("IMAGE_DIMENSIONS_INVALID","Instagram feed JPEG must be 320–1440 px wide, 320–1800 px high, and aspect ratio 0.8–1.91");
  return Object.freeze({...result,platform,contentType,validated:true,validationLevel:"container-metadata",decoded:false});
 }
 if(contentType!=="reel"||mimeType!=="video/mp4"||!["facebook:reel","instagram:reel"].includes(kind))throw fail("MEDIA_TYPE_UNSUPPORTED","No Worker media inspector exists for this destination and content type");
 result=inspectMp4(bytes);
 const maxDuration=platform==="facebook"?60:90;
 if(result.durationSeconds<4||result.durationSeconds>maxDuration)throw fail("VIDEO_DURATION_INVALID","Reel duration is outside the destination's supported 4–"+maxDuration+" second range");
 if(result.width<540||result.height<960||Math.abs(result.width/result.height-9/16)>0.005)throw fail("VIDEO_DIMENSIONS_INVALID","Reel must be portrait 9:16 and at least 540x960 pixels");
 if(result.frameRate<23)throw fail("VIDEO_FRAME_RATE_INVALID","Reel frame rate must be at least 23 fps");
 return Object.freeze({...result,platform,contentType,validated:true,validationLevel:"container-metadata",decoded:false});
}
