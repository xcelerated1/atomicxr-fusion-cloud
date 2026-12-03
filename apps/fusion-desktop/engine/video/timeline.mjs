/** Portable, non-destructive FUSION editing recipe; shared by Desktop and Cloud runners. */
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdir, stat, link, rm,realpath } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import{startStorageGuard}from'../resource-lifecycle.mjs';
import{estimateVideoWorkspace}from'../processing-estimates.mjs';

export function validateProject(input, sources) {
  if (input?.schema !== 'fusion-video-project/v1') throw Error('Unsupported editing project version.');
  if (!Array.isArray(input.clips) || !input.clips.length || input.clips.length > 100) throw Error('Choose between 1 and 100 clips.');
  const width = Number(input.width ?? 1280), height = Number(input.height ?? 720), fps = Number(input.fps ?? 30);
  if (![640,1280,1920].includes(width) || ![360,720,1080].includes(height) || width / height !== 16/9 || ![24,25,30].includes(fps)) throw Error('Choose a supported 16:9 export size and frame rate.');
  const clips = input.clips.map((c, i) => {
    const source = sources.find(s => s.id === c.sourceId);
    const start = Number(c.in), end = Number(c.out), speed = Number(c.speed ?? 1);
    if (!source || ![start,end,speed].every(Number.isFinite) || start < 0 || end <= start || end > source.duration + .02 || speed < .25 || speed > 4 || (end-start)/speed < .15) throw Error(`Clip ${i+1}: check its source, in/out points and speed (0.25–4×).`);
    const transition = c.transition === 'dissolve' ? 'dissolve' : c.transition === 'cut' || !c.transition ? 'cut' : null;
    if (!transition) throw Error(`Clip ${i+1}: unsupported transition.`);
    return { sourceId: source.id, in: start, out: Math.min(end, source.duration), speed, transition };
  });
  let duration = 0;
  clips.forEach((c,i) => { duration += (c.out-c.in)/c.speed; if (i && clips[i-1].transition === 'dissolve') duration -= overlap(clips[i-1],c); });
  if (duration > 3600) throw Error('This development editor supports assembled videos up to one hour.');
  return { schema: input.schema, name: String(input.name || 'Property video').slice(0,120), width,height,fps, branding: input.branding !== false, clips, duration };
}
const length = c => (c.out-c.in)/c.speed;
const overlap = (a,b) => Math.min(.5, length(a)/3, length(b)/3);
const num = n => Number(n.toFixed(6));
const tempo = speed => { const f=[]; while(speed>2){f.push('atempo=2');speed/=2;} while(speed<.5){f.push('atempo=0.5');speed/=.5;} f.push(`atempo=${num(speed)}`); return f.join(','); };

export function compileTimeline(project, sources, { logo } = {}) {
  const args = [], filters = [], rate = project.fps;
  project.clips.forEach((c,i) => {
    const s=sources.find(x=>x.id===c.sourceId);
    args.push('-ss',String(c.in),'-t',String(c.out-c.in),'-i',s.path);
    filters.push(`[${i}:v:0]setpts=(PTS-STARTPTS)/${c.speed},scale=${project.width}:${project.height}:force_original_aspect_ratio=decrease,pad=${project.width}:${project.height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${rate},trim=duration=${num(length(c))},setpts=PTS-STARTPTS,format=yuv420p,settb=AVTB[v${i}]`);
    const audio = s.audio ? `[${i}:a:0]atrim=duration=${num(c.out-c.in)},asetpts=PTS-STARTPTS,${tempo(c.speed)},aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad,atrim=duration=${num(length(c))}` : `anullsrc=r=48000:cl=stereo,atrim=duration=${num(length(c))}`;
    filters.push(`${audio}[a${i}]`);
  });
  let v='v0',a='a0',duration=length(project.clips[0]);
  for(let i=1;i<project.clips.length;i++) {
    const prev=project.clips[i-1],curr=project.clips[i],nv=`joinedv${i}`,na=`joineda${i}`;
    if(prev.transition==='dissolve') {
      const d=overlap(prev,curr);
      filters.push(`[${v}][v${i}]xfade=transition=fade:duration=${num(d)}:offset=${num(duration-d)}[${nv}]`);
      filters.push(`[${a}][a${i}]acrossfade=d=${num(d)}:c1=tri:c2=tri[${na}]`);
      duration+=length(curr)-d;
    } else {
      filters.push(`[${v}][${a}][v${i}][a${i}]concat=n=2:v=1:a=1[${nv}][${na}]`);duration+=length(curr);
    }
    v=nv;a=na;
  }
  if (project.branding && logo) {
    const i=project.clips.length;
    args.push('-i',logo);
    filters.push(`[${i}:v]scale=${Math.round(project.width*.19/2)*2}:-1,format=rgba,colorchannelmixer=aa=.88[brand]`);
    filters.push(`[${v}][brand]overlay=W-w-24:H-h-24:format=auto,format=yuv420p[branded]`);v='branded';
  }
  return { args: [...args,'-filter_complex',filters.join(';'),'-map',`[${v}]`,'-map',`[${a}]`], duration };
}

export async function runTool(exe,args,{signal,onLine=()=>{},maxTail=24000,session}={}) {
 if(signal?.aborted)throw Error('Export canceled.');
 return await new Promise((resolve,reject)=>{
  const p=spawn(exe,args,{windowsHide:true,stdio:['ignore','pipe','pipe']});let tail='',buf='',launchError=null;
  const record=session&&p.pid?session.recordChild({kind:'native',pid:p.pid,identity:path.basename(exe)+':'+p.pid+':'+Date.now()}):Promise.resolve(null);
  record.catch(error=>{launchError=error;p.kill();});
  const abort=()=>p.kill();signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();
  const data=chunk=>{const text=chunk.toString();tail=(tail+text).slice(-maxTail);buf+=text;let n;while((n=buf.indexOf('\n'))>=0){onLine(buf.slice(0,n).trim());buf=buf.slice(n+1);}};
  p.stdout.on('data',data);p.stderr.on('data',data);p.once('error',error=>{launchError=error});
  p.once('close',async code=>{
   signal?.removeEventListener('abort',abort);
   try{const child=await record;if(child)await session.settleChild(child,signal?.aborted?'canceled':code===0&&!launchError?'completed':'failed');}catch(error){reject(error);return;}
   if(launchError)reject(launchError);else if(signal?.aborted)reject(Error('Export canceled.'));else if(code!==0)reject(Error('Media tool failed ('+code+'). '+tail.slice(-3000)));else resolve(tail);
  });
 });
}
export async function probeSource(file, ffprobe,{signal,session}={}) {
  const generation=await sourceGeneration(file);
  const info=JSON.parse(await runTool(ffprobe,['-v','error','-show_streams','-show_format','-of','json',file],{signal,session}));
  const video=info.streams?.find(s=>s.codec_type==='video'&&!s.disposition?.attached_pic),duration=Number(info.format?.duration ?? video?.duration);
  if(!video||!Number.isFinite(duration)||duration<=0)throw Error('This file has no readable video.');
  if(await sourceGeneration(file)!==generation)throw Error('Source footage changed during inspection. Reload it before editing.');
  return {path:path.resolve(file),generation,name:path.basename(file),duration,width:video.width,height:video.height,audio:info.streams.some(s=>s.codec_type==='audio'),codec:video.codec_name,hdr:['smpte2084','arib-std-b67'].includes(video.color_transfer)};
}
export async function sourceGeneration(file){const s=await stat(file,{bigint:true});if(!s.isFile())throw Error('Source footage is not a regular file.');return [s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':');}
export async function assertSourceCurrent(source){if(!source.generation||await sourceGeneration(source.path)!==source.generation)throw Error('Source footage changed on disk. Reload the source before retrying export. Originals are unchanged by the editor.');}
async function digest(file,signal){const h=createHash('sha256');for await(const c of createReadStream(file,{signal}))h.update(c);return h.digest('hex');}
export async function renderTimeline(input,sources,{ffmpeg,ffprobe,output,logo,signal,onProgress=()=>{},resource={}}) {
  if(signal?.aborted)throw Error('Export canceled.');
  const project=validateProject(input,sources);
  const used=sources.filter(s=>project.clips.some(c=>c.sourceId===s.id));
  if(sources.some(s=>s.hdr&&project.clips.some(c=>c.sourceId===s.id))) throw Error('HDR footage needs the existing tone-mapped viewing proxy before editing. The original remains untouched.');
  const dest=path.resolve(output);
  if(sources.some(s=>path.resolve(s.path).toLowerCase()===dest.toLowerCase()))throw Error('Export must use a new file, never an original.');
  try{await stat(dest);throw Error('That export already exists. Choose a new output name.');}catch(e){if(e.code!=='ENOENT')throw e;}
  for(const source of used)await assertSourceCurrent(source);
  await mkdir(path.dirname(dest),{recursive:true});
  const estimate=estimateVideoWorkspace(project);let stage='rendering',percent=0;
  const guard=await startStorageGuard({workspace:await realpath(path.dirname(dest)),engine:'video-editor',requiredWorkspaceBytes:resource.requiredWorkspaceBytes??estimate.bytes,policy:resource.policy,probe:resource.probe,signal,autoSample:resource.autoSample,onSample:async sample=>{await resource.onSample?.(sample);onProgress({status:stage,percent,resources:sample,estimate:estimate.basis});}});signal=guard.signal;
  const partial=path.join(path.dirname(dest),`.fusion-${randomUUID()}.mp4`),compiled=compileTimeline(project,sources,{logo});
  const began=Date.now();onProgress({status:'rendering',percent:0});
  try{
    await runTool(ffmpeg,['-hide_banner','-v','warning','-nostdin','-n','-threads','2','-filter_complex_threads','1',...compiled.args,'-c:v','libx264','-threads','2','-preset','veryfast','-crf','21','-c:a','aac','-b:a','160k','-movflags','+faststart','-map_metadata','-1','-progress','pipe:1',partial],{signal,session:resource.session,onLine:line=>{if(line.startsWith('out_time_us=')){const seconds=Number(line.split('=')[1])/1e6,progress=Math.min(99,seconds/compiled.duration*100),elapsed=(Date.now()-began)/1000;percent=progress;onProgress({status:'rendering',percent,seconds,eta:seconds>0?Math.max(0,elapsed*(compiled.duration/seconds-1)):null});}}});
    stage='verifying';percent=99;onProgress({status:'verifying',percent:99});
    const info=await probeSource(partial,ffprobe,{signal,session:resource.session});
    if(Math.abs(info.duration-compiled.duration)>Math.max(.18,3/project.fps))throw Error(`Export duration mismatch: expected ${compiled.duration}, got ${info.duration}.`);
    await runTool(ffmpeg,['-v','error','-xerror','-nostdin','-threads','1','-i',partial,'-f','null','-'],{signal,session:resource.session});
    const receipt={project,duration:info.duration,bytes:(await stat(partial)).size,sha256:await digest(partial,signal),seconds:(Date.now()-began)/1000,codec:info.codec,sourceGenerations:used.map(s=>({sourceId:s.id,generation:s.generation}))};
    for(const source of used)await assertSourceCurrent(source);
    if(signal?.aborted)throw Error('Export canceled.');await link(partial,dest);await rm(partial);onProgress({status:'completed',percent:100,...receipt});return receipt;
  }catch(e){await rm(partial,{force:true});if(guard.error)throw guard.error;throw e;}finally{await guard.stop();}
}
