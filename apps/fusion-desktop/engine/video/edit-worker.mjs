/** Existing VIDEO queue timeline runner, using exact originals and the shared non-destructive engine. */
import path from 'node:path';
import {mkdir,writeFile,stat,readFile,rm,realpath} from 'node:fs/promises';
import {isDeepStrictEqual} from 'node:util';
import {createReadStream,createWriteStream} from 'node:fs';
import {Readable,Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {createHash} from 'node:crypto';
import {probeSource,renderTimeline,validateProject} from './timeline.mjs';
import {publishOutputs} from '../outputs.mjs';
import{startStorageGuard}from'../resource-lifecycle.mjs';
import{estimateVideoWorkspace}from'../processing-estimates.mjs';
async function digest(file,signal){const h=createHash('sha256');for await(const c of createReadStream(file,{signal}))h.update(c);return h.digest('hex');}
async function original(source,file,signal){
 const cached=await stat(file).catch(()=>null);if(cached?.size===source.bytes&&await digest(file,signal)===source.sha256)return;
 // Only this worker's disposable cached copy can be replaced; remote originals are never modified.
 if(cached)await rm(file);let bytes=0;
 const response=await fetch(source.url,{headers:source.headers,signal});if(!response.ok||!response.body)throw Error('Original video download failed ('+response.status+'). Retry the saved job.');
 try{await pipeline(Readable.fromWeb(response.body),new Transform({transform(chunk,_encoding,next){bytes+=chunk.length;next(bytes>source.bytes?Error('Original exceeds its declared size.'):null,chunk);}}),createWriteStream(file,{flags:'wx'}),{signal});
 if(bytes!==source.bytes||await digest(file,signal)!==source.sha256)throw Error('Original video checksum differs from the saved project.');
 }catch(error){await rm(file,{force:true});throw error;}
}
export async function processVideoEdit(job,sources,{cfg,api,ffmpeg,ffprobe,logo,log=console.log,signal,resource={}}){
 signal?.throwIfAborted();
 const options=job.options||{};if(options.op!=='edit'||options.editorProtocol!==1)throw Error('Unsupported video editing job.');
 const dir=path.join(cfg.workDir,job.id,'video-edit-v1');await mkdir(dir,{recursive:true});const originals=[],control=new AbortController();let last=0,stopped=false,guard;const callerSignal=signal,relay=()=>control.abort(callerSignal.reason);callerSignal?.addEventListener('abort',relay,{once:true});if(callerSignal?.aborted)relay();
 const heartbeat=async(percent,stage)=>{const r=await api({action:'progress',jobId:job.id,progress:Math.round(percent),stage},{signal:control.signal});if(r.canceled||r.superseded){stopped=true;control.abort();throw Error('Video task canceled or reassigned; verified local files retained.');}};
 const timer=setInterval(()=>{void heartbeat(last,'Rendering the saved video sequence').catch(()=>{});},10000);timer.unref();
 try{
  const refs=options.sourceRefs;if(!Array.isArray(refs)||!refs.length||refs.length!==sources.length)throw Error('Original video inventory differs from the saved project.');
  const planned=validateProject(options.recipe,refs);let copies=0;for(const ref of refs){if(!/^[-a-zA-Z0-9_]{1,100}$/.test(ref.id)||!Number.isSafeInteger(ref.bytes)||ref.bytes<=0)throw Error('Invalid source identity/size for storage planning');const cached=await stat(path.join(dir,ref.id+'.mp4')).catch(()=>null);copies+=Math.max(0,ref.bytes-(cached?.size??0));}
  const estimate=estimateVideoWorkspace({...planned,copiedInputBytes:copies});
  guard=await startStorageGuard({workspace:await realpath(dir),engine:'video-editor',requiredWorkspaceBytes:resource.requiredWorkspaceBytes??estimate.bytes,policy:resource.policy,probe:resource.probe,signal:control.signal,onCritical:error=>control.abort(error),onSample:async sample=>{await resource.onSample?.(sample);log('[resources] '+(sample.availableBytes/1024**3).toFixed(2)+' GiB free; '+estimate.basis)}});signal=guard.signal;signal.throwIfAborted();
  for(const source of sources){
   const ref=refs.find(r=>r.id===source.fileId);
   if(!ref||!/^[-a-zA-Z0-9_]{1,100}$/.test(ref.id)||source.sha256!==ref.sha256||source.bytes!==ref.bytes||source.generation!==ref.generation)throw Error('Source identity differs from the saved project.');
   await heartbeat(2+originals.length/sources.length*20,'Downloading original clip '+(originals.length+1)+'/'+sources.length);
   const file=path.join(dir,ref.id+'.mp4');await original(source,file,signal);
   if((await stat(file)).size!==ref.bytes||await digest(file,signal)!==ref.sha256)throw Error('Original video checksum differs from the saved project; the source was not rendered.');
   const inspected=await probeSource(file,ffprobe,{signal,session:resource.session});if(Math.abs(inspected.duration-ref.duration)>.1)throw Error('Source duration differs from the saved editing project.');
   originals.push({...inspected,id:ref.id,sha256:ref.sha256});
  }
  if(stopped)throw Error('Video task canceled.');
  if(options.recipe.branding){if(!logo)throw Error('The FUSION branding asset is unavailable on this worker.');const materialized=path.join(dir,'fusion-brand.png');await writeFile(materialized,await readFile(logo));logo=materialized;}
  // Reuse a verified export on callback retry instead of downloading/encoding the same sequence again.
  const output=path.join(dir,'edited.mp4'),receiptFile=path.join(dir,'receipt.json');
  let receipt;
  try{const cached=JSON.parse(await readFile(receiptFile,'utf8'));if(cached.projectId===options.projectId&&cached.projectRevision===options.projectRevision&&isDeepStrictEqual(cached.sourceRefs,refs)&&cached.bytes===(await stat(output)).size&&cached.sha256===await digest(output,signal))receipt=cached;}catch{}
  const {requiredWorkspaceBytes,...renderResource}=resource;
  if(!receipt)receipt=await renderTimeline(options.recipe,originals,{ffmpeg,ffprobe,output,logo,signal,resource:renderResource,onProgress:p=>{last=25+(p.percent||0)*.65;void heartbeat(last,p.status==='verifying'?'Checking finished video':'Rendering saved video sequence').catch(()=>control.abort());}});
  await writeFile(receiptFile,JSON.stringify({...receipt,projectId:options.projectId,projectRevision:options.projectRevision,sourceRefs:refs},null,2));
  await heartbeat(92,'Delivering verified video for staff review');
  const publication=await publishOutputs({api,jobId:job.id,log,signal,onIntegrityProgress:(done,total)=>heartbeat(98,'Verifying stored checksums '+done+'/'+total),files:[['video-edit/edited.mp4',output],['video-edit/recipe.json',receiptFile]],layers:[{kind:'FLYTHROUGH',title:options.recipe.name||'Edited property video',file:'video-edit/edited.mp4',fileBytes:receipt.bytes,downloads:[{file:'video-edit/edited.mp4',name:'Property video.mp4',bytes:receipt.bytes,format:'mp4'}],meta:{videoEditor:1,reviewRequired:true,projectId:options.projectId,projectRevision:options.projectRevision,editReceipt:receipt}}],extra:{videoEdit:{projectId:options.projectId,projectRevision:options.projectRevision,sourceRefs:refs}},usage:{seconds:receipt.seconds,runner:cfg.mode,workerId:cfg.workerId}});
  return {ok:true,publication};
 }catch(error){if(guard?.error)throw guard.error;throw error;}finally{clearInterval(timer);callerSignal?.removeEventListener('abort',relay);await guard?.stop();}
}

