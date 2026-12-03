// Generated from tools/fusion-video-editor/server.mjs.
/** Isolated loopback editor; no production records, uploads or publication. */
import http from 'node:http';
import { readFile,writeFile,mkdir,stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID,createHash } from 'node:crypto';
import { probeSource,renderTimeline,assertSourceCurrent,runTool } from './timeline.mjs';
import {findGyroflow,inspectMotion,stabilizationCapability,stabilize} from './gyroflow.mjs';
import {normalizeRecipe,sourceRefs,fileProjectStore} from './project.mjs';
import {createPreviewProxy,readPreviewProxy} from './proxy.mjs';
const base=path.dirname(fileURLToPath(import.meta.url));
const repo=path.resolve(base,'../..');
export async function startVideoEditor(options={}) {
const work=path.resolve(options.work),port=Number(options.port??0),assets=options.assetsDir||base,logo=options.logo||path.join(repo,'LOGOS/FUSION/FUSION_wordmark_light.png');
const ffmpeg=options.ffmpeg||process.env.MISSION_FFMPEG||path.join(repo,'apps/fusion-mission/build/media-tools/node_modules/ffmpeg-static/ffmpeg.exe');
const ffprobe=options.ffprobe||process.env.MISSION_FFPROBE||path.join(repo,'apps/fusion-mission/build/media-tools/node_modules/ffprobe-static/bin/win32/x64/ffprobe.exe');
const projectStore=options.projectStore||fileProjectStore(path.join(work,'video-project.json'));
await mkdir(work,{recursive:true});
const approved=options.approved||JSON.parse(await readFile(path.resolve(options.manifest),'utf8'));
if(!Array.isArray(approved.sources)||approved.sources.length>100)throw Error('Invalid approved source manifest.');
const sources=[];
for(let at=0;at<approved.sources.length;at+=4) sources.push(...await Promise.all(approved.sources.slice(at,at+4).map(async s=>{
  const info=await stat(s.path),fingerprint=createHash('sha256').update(path.resolve(s.path).toLowerCase()+'|'+info.size+'|'+info.mtimeMs).digest('hex').slice(0,24);
  const id=s.id||'media-'+fingerprint;if(!/^[a-zA-Z0-9_-]{1,100}$/.test(id))throw Error('Invalid trusted source identifier.');
  return {...await probeSource(s.path,ffprobe),id,label:s.label||path.basename(s.path),provenance:s.provenance||'Authorized existing footage',...(s.sha256?{sha256:s.sha256,bytes:info.size}:{})};
})));
if(new Set(sources.map(s=>s.id)).size!==sources.length)throw Error('Source identifiers must be unique.');
const publicSource=({path:_,generation:__,...s})=>s;
const publicSources=sources.map(publicSource);
const gyroflow=findGyroflow(process.env.FUSION_GYROFLOW);
const motionChecks=new Map();
const proxyDirectory=path.join(work,'preview-proxies');
const publicProxy=entry=>entry?{ready:true,profile:entry.profile.version,width:entry.width,height:entry.height,duration:entry.duration,bytes:entry.bytes}:null;
let job={status:'idle',percent:0},abort=null,lastExport=null;
const json=(res,status,data)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(data));};
async function body(req){let b='';for await(const c of req){b+=c;if(b.length>262144)throw Error('Editing project exceeds 256 KiB.');}return JSON.parse(b);}
async function serveFile(req,res,file,type){const size=(await stat(file)).size;const range=req.headers.range;let start=0,end=size-1;
  if(range){const m=/^bytes=(\d+)-(\d*)$/.exec(range);if(!m)return res.writeHead(416).end();start=Number(m[1]);end=m[2]?Math.min(Number(m[2]),end):end;if(start>end||start>=size)return res.writeHead(416,{'Content-Range':`bytes */${size}`}).end();}
  res.writeHead(range?206:200,{'Content-Type':type,'Content-Length':end-start+1,'Accept-Ranges':'bytes','Cache-Control':'no-store',...(range?{'Content-Range':`bytes ${start}-${end}/${size}`}:{})});createReadStream(file,{start,end}).on('error',error=>res.destroy(error)).pipe(res);
}
let address;
const server=http.createServer(async(req,res)=>{
  try{
    if(req.headers.host!==address.host)return json(res,403,{error:'Use the loopback editor address.'});
    const url=new URL(req.url,address.origin);
    if(req.method==='POST'&&req.headers.origin!==address.origin)return json(res,403,{error:'Editor requests must come from its own window.'});
    res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('Cross-Origin-Resource-Policy','same-origin');
    if(req.method==='GET'&&url.pathname==='/'){res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; media-src 'self' blob:; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'");return serveFile(req,res,path.join(assets,'editor.html'),'text/html; charset=utf-8');}
    if(req.method==='GET'&&['/editor.js','/editor.css'].includes(url.pathname))return serveFile(req,res,path.join(assets,url.pathname.slice(1)),url.pathname.endsWith('js')?'application/javascript':'text/css');
    if(req.method==='GET'&&url.pathname==='/brand.png')return serveFile(req,res,logo,'image/png');
    if(req.method==='GET'&&url.pathname==='/api/sources')return json(res,200,{sources:await Promise.all(sources.map(async source=>({...publicSource(source),proxy:publicProxy(await readPreviewProxy(source,{directory:proxyDirectory}))}))) });
    if(req.method==='GET'&&url.pathname==='/api/project'){const saved=await projectStore.load();if(saved.sourceRefs?.some(ref=>{const source=sources.find(s=>s.id===ref.id);return !source||(ref.sha256?source.sha256!==ref.sha256||source.bytes!==ref.bytes:source.generation!==ref.generation);}))return json(res,409,{error:'Saved project sources changed. Reopen the matching originals before restoring edits.'});return json(res,200,saved);}
    if(req.method==='POST'&&url.pathname==='/api/project'){const input=await body(req),project=normalizeRecipe(input.project,sources);for(const source of sources.filter(s=>project.clips.some(c=>c.sourceId===s.id)))await assertSourceCurrent(source);return json(res,200,await projectStore.save(project,input.revision,sourceRefs(project,sources)));}
    if(req.method==='POST'&&['/api/render','/api/proxy','/api/gyroflow/stabilize'].includes(url.pathname)&&options.canStartTask){const reason=await options.canStartTask();if(reason)return json(res,409,{error:reason});}
    if(req.method==='GET'&&url.pathname==='/api/status')return json(res,200,{...job,lastExport});
    if(req.method==='GET'&&url.pathname.startsWith('/media/')){const source=sources.find(s=>s.id===url.pathname.slice(7));if(!source)return json(res,404,{error:'Unknown source.'});await assertSourceCurrent(source);return serveFile(req,res,source.path,'video/mp4');}
    if(req.method==='GET'&&url.pathname==='/export'&&lastExport)return serveFile(req,res,path.join(work,lastExport.file),'video/mp4');
    if(req.method==='POST'&&url.pathname==='/api/cancel'){abort?.abort();return json(res,200,{status:'canceling'});}
    if(req.method==='GET'&&url.pathname.startsWith('/preview/')){const source=sources.find(s=>s.id===url.pathname.slice(9));if(!source)return json(res,404,{error:'Unknown source.'});const proxy=await readPreviewProxy(source,{directory:proxyDirectory});if(!proxy)return json(res,404,{error:'Editing proxy is unavailable or changed. Create it again, or preview the original.'});return serveFile(req,res,proxy.file,'video/mp4');}
    if(req.method==='POST'&&url.pathname==='/api/proxy'){
      if(abort)return json(res,409,{error:'Another media task is running. Wait or cancel it first.'});
      abort=new AbortController();const taskAbort=abort;let input;try{input=await body(req);}catch(error){abort=null;throw error;}
      const source=sources.find(s=>s.id===input.sourceId);if(!source){abort=null;return json(res,404,{error:'Choose a registered source clip.'});}
      job={kind:'preview-proxy',sourceId:source.id,status:'proxying',percent:0};json(res,202,job);
      createPreviewProxy(source,{directory:proxyDirectory,ffmpeg,ffprobe,signal:taskAbort.signal,onProgress:p=>{job={...job,...p};}}).then(entry=>{job={...job,status:'proxy-ready',percent:100,proxy:publicProxy(entry),reused:entry.reused};}).catch(error=>{job={...job,status:taskAbort.signal.aborted?'canceled':'failed',percent:0,error:error.message,retry:'Original footage and final exports are unchanged. Create editing proxy to retry, or keep previewing the original.'};}).finally(()=>{if(abort===taskAbort)abort=null;});return;
    }
    if(req.method==='POST'&&['/api/gyroflow/inspect','/api/gyroflow/stabilize'].includes(url.pathname)){
      if(abort)return json(res,409,{error:'Another media task is running. Wait or cancel it first.'});
      abort=new AbortController();const taskAbort=abort;let input;
      try{input=await body(req);}catch(error){abort=null;throw error;}
      const source=sources.find(s=>s.id===input.sourceId);
      if(!source){abort=null;return json(res,404,{error:'Choose a registered source clip.'});}
      const creating=url.pathname.endsWith('/stabilize');
      job={kind:creating?'stabilization':'inspection',sourceId:source.id,status:creating?'stabilizing':'inspecting',percent:0};json(res,202,job);
      (async()=>{
        await assertSourceCurrent(source);
        const motion=gyroflow?await inspectMotion(source.path,{gyroflow,workDir:path.join(work,'motion-inspection'),signal:taskAbort.signal}):null;
        await assertSourceCurrent(source);const capability=stabilizationCapability(motion,Boolean(gyroflow));
        if(source.hdr){capability.supported=false;capability.reason='This H.264 editing preset needs a tone-mapped SDR viewing copy before stabilization. The HDR original is retained.';}
        motionChecks.set(source.id,capability);
        if(!creating){job={...job,status:'inspected',percent:100,capability};return;}
        if(!capability.supported)throw Error(capability.reason);
        if(taskAbort.signal.aborted)throw Error('Canceled.');
        const id='stabilized-'+randomUUID(),file=id+'.mp4',output=path.join(work,file);
        await stabilize(source.path,output,{gyroflow,preset:'web-1080',motion,allowOptical:false,signal:taskAbort.signal,onProgress:percent=>{job={...job,percent};}});
        try{
          await assertSourceCurrent(source);if(taskAbort.signal.aborted)throw Error('Canceled.');
          const derived={...await probeSource(output,ffprobe),id,label:source.label+' · stabilized copy',provenance:'Gyroflow gyro/lens-based copy of '+source.label+'. Original retained. Review stabilization before delivery.'};
          if(Math.abs(derived.duration-source.duration)>.25)throw Error('The stabilized copy does not preserve the original duration. The original is retained.');
          job={...job,status:'verifying',percent:99};await runTool(ffmpeg,['-v','error','-xerror','-nostdin','-threads','1','-i',output,'-f','null','-'],{signal:taskAbort.signal});
          const hash=createHash('sha256');for await(const chunk of createReadStream(output,{signal:taskAbort.signal}))hash.update(chunk);
          const receipt={sourceId:source.id,derivedId:id,capability,bytes:(await stat(output)).size,sha256:hash.digest('hex'),fullDecodeVerified:true,originalPreserved:true,acceptance:'Generated copy requires review; supported-camera stabilization quality is not demonstrated by synthetic tests.'};
          await assertSourceCurrent(source);if(taskAbort.signal.aborted)throw Error('Canceled.');
          await writeFile(path.join(work,id+'.receipt.json'),JSON.stringify(receipt,null,2));await assertSourceCurrent(source);if(taskAbort.signal.aborted)throw Error('Canceled.');sources.push(derived);publicSources.push(publicSource(derived));job={...job,status:'stabilized',percent:100,derived:publicSource(derived),capability};
        }catch(error){await import('node:fs/promises').then(async fs=>{await fs.rm(output,{force:true});await fs.rm(path.join(work,id+'.receipt.json'),{force:true});}).catch(()=>{});throw error;}
      })().catch(error=>{job={...job,status:taskAbort.signal.aborted?'canceled':'failed',percent:0,error:error.message,retry:'Originals are unchanged. Inspect the source again or retry after correcting motion/lens support.'};}).finally(()=>{if(abort===taskAbort)abort=null;});return;
    }
    if(req.method==='POST'&&url.pathname==='/api/render'){
      if(abort)return json(res,409,{error:'An export is already running. Wait or cancel it first.'});
      abort=new AbortController();let input;try{input=await body(req);}catch(e){abort=null;throw e;}job={kind:'export',status:'preparing',percent:0};const id=randomUUID(),file=`fusion-edit-${id}.mp4`;
      try { await writeFile(path.join(work,`fusion-edit-${id}.json`),JSON.stringify(input,null,2)); } catch(error) { abort=null;job={status:'failed',percent:0,error:'The export project could not be saved. Free working space and retry.',retry:'Originals are unchanged.'};return json(res,400,job); } json(res,202,job);
      renderTimeline(input,sources,{ffmpeg,ffprobe,output:path.join(work,file),logo,signal:abort.signal,onProgress:p=>{job={...job,...p};}}).then(async receipt=>{job={...job,...receipt,status:'completed',file};lastExport={...receipt,file};if(options.onExport){job={...job,status:'delivering'};const delivery=await options.onExport({output:path.join(work,file),receipt,project:input});job={...job,status:'completed',delivery};lastExport.delivery=delivery;}await writeFile(path.join(work,`fusion-edit-${id}.receipt.json`),JSON.stringify(receipt,null,2));}).catch(e=>{job={status:e.message==='Export canceled.'?'canceled':'failed',percent:0,error:e.message,retry:'Correct the highlighted edit or retry export. Originals are unchanged.'};}).finally(()=>{abort=null;});return;
    }
    json(res,404,{error:'Not found.'});
  }catch(e){json(res,400,{error:e.message});}
});
await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',()=>{const actual=server.address();address=new URL('http://127.0.0.1:'+actual.port);resolve();});});
return {url:address.origin,server,get busy(){return Boolean(abort);},async close(){abort?.abort();await new Promise(resolve=>server.close(resolve));}};
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const args=process.argv.slice(2),value=k=>args[args.indexOf(k)+1];
 if(!args.includes('--manifest')||!args.includes('--work'))throw Error('Pass --manifest approved-sources.json --work isolated-output-directory.');
 const editor=await startVideoEditor({manifest:value('--manifest'),work:value('--work'),port:Number(args.includes('--port')?value('--port'):3198)});
 console.log('FUSION editor: '+editor.url);process.once('SIGTERM',()=>editor.close());
}
