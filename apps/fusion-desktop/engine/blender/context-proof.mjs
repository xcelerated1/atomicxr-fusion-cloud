#!/usr/bin/env node
// Isolated proof runner for the existing FUSION Studio renderer. No server/job/upload APIs.
import {execFile}from'node:child_process';
import{startBlenderProcess}from'./process.mjs';
import{createHash}from'node:crypto';
import{createReadStream,createWriteStream,existsSync}from'node:fs';
import{mkdir,readFile,writeFile}from'node:fs/promises';
import path from'node:path';import{fileURLToPath}from'node:url';
const argv=process.argv.slice(2),arg=name=>{const i=argv.indexOf(name);return i<0?null:argv[i+1]};
if(argv.includes('--help')||!arg('--model')||!arg('--blender')||!arg('--out')){
 console.log('FUSION isolated render proof\nnode context-proof.mjs --model original.glb --blender blender.exe --out dedicated-folder [--context mapng.glb --provenance provenance.json] [--views saved-views.json]\nUses existing renderer, 36 frames/720p/4 CPU threads/3-minute timeout. No network, reconstruction or customer publication.');
 process.exit(argv.includes('--help')?0:2);
}
const model=path.resolve(arg('--model')),out=path.resolve(arg('--out')),blender=path.resolve(arg('--blender'));
if(out===path.parse(out).root||out===path.dirname(model))throw Error('Use a dedicated output folder separate from the original model');
const digest=async f=>{const h=createHash('sha256');for await(const b of createReadStream(f))h.update(b);return h.digest('hex')};
const sourceSha=await digest(model);await mkdir(out,{recursive:true});
const config={input:model,outDir:out,up:'odm',quality:'preview',planView:false,stills:2,clean:{minFaces:0},textureMax:2048,exportModel:false,video:{seconds:3,fps:12,width:2560,height:1440,path:'orbit',orbitDegrees:32}};
if(arg('--context')){
 if(!arg('--provenance'))throw Error('A context requires its provenance JSON');
 const provenance=path.resolve(arg('--provenance')),p=JSON.parse(await readFile(provenance,'utf8'));
 if(p.mode!=='offline-illustrative'||p.externalDataRequests!==0)throw Error('This isolated runner accepts only labelled offline illustrative context');
 config.context={input:path.resolve(arg('--context')),provenance,mode:'offline-illustrative',backplate:true};
}
if(arg('--views')){config.views=JSON.parse(await readFile(path.resolve(arg('--views')),'utf8'));config.mode='views';config.video=null}
const job=path.join(out,'render-proof-job.json');await writeFile(job,JSON.stringify(config,null,2),{flag:'wx'});
const log=createWriteStream(path.join(out,'render-proof.log'),{flags:'wx'}),script=path.join(path.dirname(fileURLToPath(import.meta.url)),'fusion_studio.py');
const task=await startBlenderProcess({blender,script,jobFile:job,workspace:out,config,threads:4,onResource:sample=>console.log('[resources] '+(sample.availableBytes/1024**3).toFixed(2)+' GiB free; reserve '+(sample.reserveBytes/1024**3).toFixed(2)+' GiB')});const child=task.child;
const started=Date.now();let timedOut=false;const timer=setTimeout(()=>{timedOut=true;void task.kill()},180_000);
const smi=path.join(process.env.SystemRoot??'C:/Windows','System32','nvidia-smi.exe');let probePending=null,gpuSamples=0,gpuOwnedProcess=null;
const gpuTimer=argv.includes('--verify-gpu')&&existsSync(smi)?setInterval(()=>{if(probePending)return;probePending=new Promise(resolve=>execFile(smi,['-q','-x'],{windowsHide:true,timeout:5000,maxBuffer:2**20},(error,xml)=>{if(!error){gpuSamples++;for(const m of xml.matchAll(/<process_info>([\s\S]*?)<\/process_info>/g)){if(Number(m[1].match(/<pid>(\d+)<\/pid>/)?.[1])===child.pid)gpuOwnedProcess={pid:child.pid,type:m[1].match(/<type>([^<]+)<\/type>/)?.[1]??null,process:path.basename(m[1].match(/<process_name>([^<]+)<\/process_name>/)?.[1]??'Blender'),meaning:'Owned Blender process observed in NVIDIA GPU process table; speedup and exclusive GPU utilization unmeasured'}}}resolve()})).finally(()=>probePending=null)},1000):null;
child.stdout.pipe(log,{end:false});child.stderr.pipe(log,{end:false});let code,resourceError=null;
try{({code}=await task.done)}catch(error){code=-1;resourceError=error.message;}finally{clearTimeout(timer);clearInterval(gpuTimer);if(probePending)await probePending;await new Promise(r=>log.end(r))}
const after=await digest(model);const receipt={code,timedOut,resourceError,seconds:(Date.now()-started)/1000,sourceSha256:sourceSha,originalUnchanged:sourceSha===after,output:out,publication:false,reconstruction:false,networkOperationsRequestedByRunner:0,gpu:{samples:gpuSamples,ownedProcess:gpuOwnedProcess,verified:!!gpuOwnedProcess}};await writeFile(path.join(out,'render-proof-receipt.json'),JSON.stringify(receipt,null,2));
console.log(JSON.stringify(receipt));if(code!==0||timedOut||sourceSha!==after)process.exitCode=1;
