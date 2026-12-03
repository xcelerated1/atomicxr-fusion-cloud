/** Disposable SDR editing representations. Recipes and final renders always reference original source IDs. */
import {createHash,randomUUID} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {mkdir,readFile,writeFile,stat,link,rm,realpath} from 'node:fs/promises';
import path from 'node:path';
import{startStorageGuard}from'../resource-lifecycle.mjs';
import {assertSourceCurrent,sourceGeneration,probeSource,runTool} from './timeline.mjs';

export const PREVIEW_PROFILE=Object.freeze({version:'fusion-preview-h264-540p-v1',width:960,height:540,fps:30,crf:28,gop:15,threads:2,maxDuration:3600,maxBytesPerSecond:400000});
const pending=new Map();
const canceled=signal=>{if(signal?.aborted)throw Error('Preview proxy canceled.');};
export function previewProxyKey(source,profile=PREVIEW_PROFILE){if(!source?.generation)throw Error('Inspect the original before creating a preview proxy.');return createHash('sha256').update(JSON.stringify({source:path.resolve(source.path),generation:source.generation,profile})).digest('hex');}
const names=(directory,key)=>({file:path.join(path.resolve(directory),key+'.mp4'),receipt:path.join(path.resolve(directory),key+'.json')});
export async function readPreviewProxy(source,{directory}){
 await assertSourceCurrent(source);if(source.hdr)return null;const key=previewProxyKey(source),where=names(directory,key);
 try{const receipt=JSON.parse(await readFile(where.receipt,'utf8'));
  if(receipt.schema!=='fusion-preview-proxy/v1'||receipt.key!==key||receipt.sourceGeneration!==source.generation||JSON.stringify(receipt.profile)!==JSON.stringify(PREVIEW_PROFILE)||receipt.proxyGeneration!==await sourceGeneration(where.file)||(await stat(where.file)).size!==receipt.bytes)return null;
  return {...receipt,file:where.file};
 }catch(error){if(['ENOENT','ENOTDIR'].includes(error.code)||error instanceof SyntaxError)return null;throw error;}
}
async function digest(file,signal){const hash=createHash('sha256');for await(const chunk of createReadStream(file,{signal}))hash.update(chunk);return hash.digest('hex');}
export async function createPreviewProxy(source,{directory,ffmpeg,ffprobe,signal,onProgress=()=>{},resource={}}){
 canceled(signal);await assertSourceCurrent(source);
 if(source.hdr)throw Error('HDR footage needs an approved tone-mapped viewing representation. No automatic HDR conversion is applied; the original is retained.');
 if(!Number.isFinite(source.duration)||source.duration<=0||source.duration>PREVIEW_PROFILE.maxDuration)throw Error('Automatic preview proxies support clips up to60minutes. Split longer footage before proxying; originals remain available.');
 const key=previewProxyKey(source),where=names(directory,key),inflight=pending.get(where.file);
 if(inflight){const shared=await inflight;canceled(signal);return {...shared,reused:true};}
 const task=(async()=>{
  const cached=await readPreviewProxy(source,{directory});canceled(signal);if(cached)return {...cached,reused:true};
  await mkdir(directory,{recursive:true});let resourcePercent=0,resourceStatus='checking-resources';
  const required=Math.ceil(source.duration*PREVIEW_PROFILE.maxBytesPerSecond*2+64*1024**2);
  if(path.resolve(source.path).toLowerCase()===where.file.toLowerCase())throw Error('A preview proxy must never replace an original.');
  const guard=await startStorageGuard({workspace:await realpath(directory),engine:'video-encoding',requiredWorkspaceBytes:resource.requiredWorkspaceBytes??required,policy:resource.policy,probe:resource.probe,signal,autoSample:resource.autoSample,onSample:async sample=>{await resource.onSample?.(sample);onProgress({status:resourceStatus,percent:resourcePercent,resources:sample});}});signal=guard.signal;
  const partial=path.join(path.resolve(directory),'.proxy-'+randomUUID()+'.mp4'),receiptPartial=where.receipt+'.'+randomUUID()+'.tmp';let published=false;
  try{
   resourceStatus='proxying';onProgress({status:'proxying',percent:0});
   await runTool(ffmpeg,['-v','error','-nostdin','-y','-threads','2','-filter_threads','1','-i',source.path,'-map','0:v:0','-map','0:a:0?',
    '-vf',"scale=w='min(960,iw)':h='min(540,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1,fps=30",'-c:v','libx264','-threads','2','-preset','veryfast','-crf','28','-maxrate','2500k','-bufsize','5000k','-g','15','-keyint_min','15','-sc_threshold','0','-pix_fmt','yuv420p','-c:a','aac','-b:a','64k','-ac','2','-ar','48000','-map_metadata','-1','-movflags','+faststart','-fs',String(Math.ceil(source.duration*PREVIEW_PROFILE.maxBytesPerSecond)),'-progress','pipe:1',partial],{signal,session:resource.session,onLine:line=>{if(line.startsWith('out_time_us=')){const seconds=Number(line.split('=')[1])/1e6;resourcePercent=Math.min(95,seconds/source.duration*95);onProgress({status:'proxying',percent:resourcePercent});}}});
   canceled(signal);resourceStatus='verifying';resourcePercent=96;onProgress({status:'verifying',percent:96});const info=await probeSource(partial,ffprobe,{signal,session:resource.session});
   if(info.hdr||info.width>PREVIEW_PROFILE.width||info.height>PREVIEW_PROFILE.height||Math.abs(info.duration-source.duration)>.2)throw Error('The preview proxy did not preserve source timing or supported dimensions. Retry; original footage is unchanged.');
   await runTool(ffmpeg,['-v','error','-xerror','-nostdin','-threads','1','-i',partial,'-f','null','-'],{signal,session:resource.session});
   const sha256=await digest(partial,signal),bytes=(await stat(partial)).size;await assertSourceCurrent(source);canceled(signal);
   // Only fixed, editor-owned cache paths are retired; source paths are never destinations.
   await rm(where.file,{force:true});await rm(where.receipt,{force:true});await link(partial,where.file);published=true;await rm(partial);
   const receipt={schema:'fusion-preview-proxy/v1',key,profile:PREVIEW_PROFILE,sourceGeneration:source.generation,proxyGeneration:await sourceGeneration(where.file),duration:info.duration,width:info.width,height:info.height,audio:info.audio,bytes,sha256,fullDecodeVerified:true,originalPreserved:true};
   await writeFile(receiptPartial,JSON.stringify(receipt,null,2),{flag:'wx'});await assertSourceCurrent(source);canceled(signal);await link(receiptPartial,where.receipt);await rm(receiptPartial);
   return {...receipt,file:where.file,reused:false};
  }catch(error){await rm(partial,{force:true});await rm(receiptPartial,{force:true});if(published){await rm(where.file,{force:true});await rm(where.receipt,{force:true});}if(guard.error)throw guard.error;if(signal?.aborted)throw Error('Preview proxy canceled.');throw error;}finally{await guard.stop();}
 })();pending.set(where.file,task);try{return await task;}finally{if(pending.get(where.file)===task)pending.delete(where.file);}
}
