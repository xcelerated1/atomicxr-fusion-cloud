/** Shared processing storage lifecycle. No original, deliverable, dependency or workspace is discovered for deletion. */
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {open,lstat,realpath,readFile,writeFile,rename,rm,statfs} from 'node:fs/promises';

export const PROCESSING_ENGINES=Object.freeze(['odm','mapng','blender','gyroflow','video-editor','video-encoding']);
export const RESOURCE_DEFAULTS=Object.freeze({diskWarningPercent:80,diskCriticalPercent:90,reserveBytes:1024**3,sampleIntervalMs:10_000,heartbeatTtlMs:120_000,failedCacheRetentionMs:7*86400_000,completedCacheRetentionMs:24*3600_000});
const finite=(v,name,min=0)=>{if(!Number.isSafeInteger(v)||v<min)throw Error('Invalid '+name);return v;};
const same=(a,b)=>process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b;
const inside=(root,p)=>{const r=path.relative(root,p);return r===''||!r.startsWith('..'+path.sep)&&r!=='..'&&!path.isAbsolute(r);};
export class StorageCapacityError extends Error {constructor(message,sample){super(message);this.name='StorageCapacityError';this.code='FUSION_DISK_CAPACITY';this.sample=sample;}}
export function resourcePolicy(input={}){
 const p={...RESOURCE_DEFAULTS,...input};
 for(const k of ['reserveBytes','sampleIntervalMs','heartbeatTtlMs','failedCacheRetentionMs','completedCacheRetentionMs'])finite(p[k],k);
 if(p.sampleIntervalMs<1000||p.heartbeatTtlMs<2*p.sampleIntervalMs||!Number.isFinite(p.diskWarningPercent)||!Number.isFinite(p.diskCriticalPercent)||p.diskWarningPercent<1||p.diskCriticalPercent>99||p.diskWarningPercent>=p.diskCriticalPercent)throw Error('Invalid resource warning/critical thresholds');
 return p;
}
export async function diskCapacity(workspace){const s=await statfs(workspace);return{totalBytes:Number(s.blocks)*Number(s.bsize),availableBytes:Number(s.bavail)*Number(s.bsize)};}
export function assessCapacity(sample,{requiredWorkspaceBytes=0,reserveBytes=RESOURCE_DEFAULTS.reserveBytes}={}){
 finite(requiredWorkspaceBytes,'working storage estimate');finite(reserveBytes,'disk reserve');
 const available=sample?.availableBytes,total=sample?.totalBytes;
 if(!Number.isSafeInteger(available)||available<0||!Number.isSafeInteger(total)||total<1||available>total)throw new StorageCapacityError('Working-disk capacity could not be verified. Originals and recovery files are retained; retry when the host can report capacity.',sample);
 const required=requiredWorkspaceBytes+reserveBytes;
 if(!Number.isSafeInteger(required)||available<required)throw new StorageCapacityError(`Insufficient working storage: ${(available/1024**3).toFixed(2)} GiB available; ${(required/1024**3).toFixed(2)} GiB required including reserve. Free eligible temporary files or use another processing host. Originals are retained.`,sample);
 return {...sample,requiredWorkspaceBytes,reserveBytes,usedPercent:100*(1-available/total)};
}
/** The caller supplies its existing planner estimate, including expected outputs; no guessed photograph-count limit. */
export async function startStorageGuard({workspace,engine,requiredWorkspaceBytes,policy={},probe=diskCapacity,onSample=()=>{},onCritical=()=>{},signal,now=Date.now,autoSample=true}){
 if(!PROCESSING_ENGINES.includes(engine))throw Error('A processing engine must declare its storage lifecycle');
 finite(requiredWorkspaceBytes,'working storage estimate',1);const p=resourcePolicy(policy),controller=new AbortController();let timer,busy=false,stopped=false,last,failed;
 signal?.throwIfAborted();
 const first=assessCapacity(await probe(workspace),{requiredWorkspaceBytes,reserveBytes:p.reserveBytes});
 signal?.throwIfAborted();const propagate=()=>{controller.abort(signal?.reason??Error('Processing canceled'));if(timer)clearInterval(timer);};signal?.addEventListener('abort',propagate,{once:true});
 const sample=async()=>{if(stopped||busy||controller.signal.aborted)return last;busy=true;try{
   const value=await probe(workspace);if(stopped)return last;last={at:new Date(now()).toISOString(),engine,...assessCapacity(value,{reserveBytes:p.reserveBytes}),consumedSinceStartBytes:Math.max(0,first.availableBytes-value.availableBytes)};
   await onSample(last);return last;
  }catch(error){if(stopped)return last;failed=error instanceof StorageCapacityError?error:new StorageCapacityError('Working-disk monitoring failed. Processing stopped before further writes; originals and recovery files are retained.',last);controller.abort(failed);if(timer)clearInterval(timer);await onCritical(failed);return last;
  }finally{busy=false;}};
 last={at:new Date(now()).toISOString(),engine,...first,consumedSinceStartBytes:0};try{await onSample(last);}catch(error){signal?.removeEventListener('abort',propagate);controller.abort(error);throw error;}
 if(autoSample){timer=setInterval(()=>{void sample().catch(()=>{});},p.sampleIntervalMs);timer.unref?.();}
 return{signal:controller.signal,sample,get last(){return last;},get error(){return failed;},async stop(){stopped=true;if(timer)clearInterval(timer);signal?.removeEventListener('abort',propagate);return last;}};
}

async function ownedDirectory(p){const s=await lstat(p);if(!s.isDirectory()||s.isSymbolicLink()||!same(await realpath(p),p))throw Error('Managed workspace is not a real owned directory');return s;}
async function safeChild(root,relative){if(typeof relative!=='string'||!relative||path.isAbsolute(relative)||relative.includes('\\')||relative.split('/').some(p=>!p||p==='.'||p==='..'||/^(originals?|credentials?|signing|deliverables?|outputs?)$/i.test(p)))throw Error('Unsafe disposable workspace path');
 const target=path.resolve(root,...relative.split('/'));if(!inside(root,target)||same(root,target))throw Error('Disposable path escapes its workspace');
 for(let p=target;!same(p,root);p=path.dirname(p)){try{const s=await lstat(p);if(s.isSymbolicLink()||!same(await realpath(p),p))throw Error('Linked disposable path retained');}catch(e){if(e.code!=='ENOENT')throw e;}}
 return target;
}
const marker=root=>path.join(root,'.fusion-resource-lease.json');
const leaseWriters=new Map();
async function atomicJson(file,data){const tmp=file+'.'+randomUUID()+'.partial';try{await writeFile(tmp,JSON.stringify(data,null,2),{flag:'wx',mode:0o600});await rename(tmp,file);}finally{await rm(tmp,{force:true});}}
async function metadataLock(file){
 const acquire=async()=>{const handle=await open(file,'wx',0o600);try{await handle.writeFile(JSON.stringify({schema:'fusion-metadata-lock/v1',pid:process.pid,id:randomUUID(),at:Date.now()}));return handle;}catch(e){await handle.close();throw e;}};
 try{return await acquire();}catch(error){if(error.code!=='EEXIST')throw error;const first=await lstat(file);if(!first.isFile()||first.isSymbolicLink()||first.nlink!==1||Date.now()-first.mtimeMs<120000)throw error;const owner=JSON.parse(await readFile(file,'utf8'));if(owner.schema!=='fusion-metadata-lock/v1'||!Number.isSafeInteger(owner.pid)||owner.pid<1||typeof owner.id!=='string')throw error;try{process.kill(owner.pid,0);throw error;}catch(e){if(e.code!=='ESRCH')throw error;}const latest=await lstat(file);if(latest.ino!==first.ino||latest.mtimeMs!==first.mtimeMs||latest.size!==first.size)throw error;await rm(file);return acquire();}
}
async function withLeaseLock(root,work){const previous=leaseWriters.get(root)??Promise.resolve(),task=previous.catch(()=>{}).then(async()=>{const name=path.join(root,'.fusion-resource-lease.lock');let handle;try{handle=await metadataLock(name);}catch(e){if(e.code==='EEXIST')throw Error('Workspace ownership is being updated; retry without deleting recovery files');throw e;}try{return await work();}finally{await handle.close();await rm(name);}});leaseWriters.set(root,task);try{return await task;}finally{if(leaseWriters.get(root)===task)leaseWriters.delete(root);}}
async function loadLease(root){await ownedDirectory(root);const file=marker(root),s=await lstat(file);if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1)throw Error('Workspace lease is not an owned regular file');const x=JSON.parse(await readFile(file,'utf8'));if(x.schema!=='fusion-resource-lease/v1'||x.workspace!==root||!PROCESSING_ENGINES.includes(x.engine)||typeof x.id!=='string'||!Array.isArray(x.disposable)||!Array.isArray(x.protectedPaths))throw Error('Workspace ownership lease is invalid');if(x.children!==undefined&&(!Array.isArray(x.children)||x.children.length>64||x.children.some(c=>!c||!['native','nodeodm','cloud-task'].includes(c.kind)||!['active','settled'].includes(c.state)||typeof c.identity!=='string'||!c.identity||typeof c.id!=='string'||!c.id)))throw Error('Workspace child ownership is invalid');if(x.nativeState!==undefined&&!['uncertain','settled'].includes(x.nativeState))throw Error('Workspace native ownership is invalid');return x;}
export async function registerProcessingWorkspace({workspace,engine,jobId,requiredWorkspaceBytes,disposable=[],protectedPaths=[],owner={pid:process.pid},now=Date.now()}){
 const root=path.resolve(workspace);await ownedDirectory(root);if(!PROCESSING_ENGINES.includes(engine)||typeof jobId!=='string'||!jobId||!Number.isSafeInteger(owner.pid)||owner.pid<1)throw Error('Explicit engine/job/process ownership is required');finite(requiredWorkspaceBytes,'working storage estimate',1);return withLeaseLock(root,async()=>{
 try{await lstat(marker(root));throw Error('Workspace already has an ownership lease; resume it explicitly');}catch(e){if(e.code!=='ENOENT')throw e;}
 const protectedRoots=protectedPaths.map(p=>path.resolve(p));for(const p of disposable){const target=await safeChild(root,p);if(protectedRoots.some(p=>inside(target,p)||inside(p,target)))throw Error('A disposable path overlaps a protected original or deliverable');}
 const lease={schema:'fusion-resource-lease/v1',id:randomUUID(),workspace:root,engine,jobId,owner,requiredWorkspaceBytes,disposable:[...new Set(disposable)],protectedPaths:protectedRoots,state:'active',startedAt:now,heartbeatAt:now,outputs:[]};await atomicJson(marker(root),lease);return lease;});
}
async function mutateLease(lease,mutate){return withLeaseLock(lease.workspace,async()=>{const current=await loadLease(lease.workspace);if(current.id!==lease.id||current.state!=='active')throw Error('Workspace lease changed or is no longer active');const next=await mutate(current);await atomicJson(marker(lease.workspace),next);return next;});}
async function updateLease(lease,change){return mutateLease(lease,current=>({...current,...change}));}
export async function heartbeatProcessingWorkspace(lease,now=Date.now()){return updateLease(lease,{heartbeatAt:now});}
export async function recordProcessingChild(lease,{id=randomUUID(),kind,pid=null,taskId=null,identity,now=Date.now()}){
 if(!['native','nodeodm','cloud-task'].includes(kind)||typeof id!=='string'||!id||typeof identity!=='string'||!identity||identity.length>500||kind==='native'&&(!Number.isSafeInteger(pid)||pid<1)||kind!=='native'&&(typeof taskId!=='string'||!taskId||taskId.length>200))throw Error('A native process/task requires an exact stable child identity');
 const child={id,kind,pid,taskId,identity,state:'active',startedAt:now};await mutateLease(lease,current=>{const children=current.children??[];if(!Array.isArray(children)||children.length>=64||children.some(c=>c.id===id))throw Error('Duplicate or excessive processing child identity');return{...current,nativeState:'uncertain',children:[...children,child]};});return child;
}
export async function settleProcessingChild(lease,{id,identity,outcome,now=Date.now()}){if(!['completed','failed','canceled'].includes(outcome))throw Error('Actual native/task settlement is required');return mutateLease(lease,current=>{const child=(current.children??[]).find(c=>c.id===id);if(!child||child.identity!==identity)throw Error('Child settlement does not match its registered identity');return{...current,children:current.children.map(c=>c.id===id?{...c,state:'settled',outcome,settledAt:now}:c)};});}
export async function markProcessingWorkSettled(lease,now=Date.now()){return mutateLease(lease,current=>{if((current.children??[]).some(c=>c.state!=='settled'))throw Error('A registered native child/task is still active or unverified');return{...current,nativeState:'settled',nativeSettledAt:now};});}
export async function markProcessingWorkUncertain(lease){return updateLease(lease,{nativeState:'uncertain'});}
async function childrenActive(lease,childIsActive){for(const child of lease.children??[]){if(child.state==='settled')continue;if(child.state!=='active'||typeof childIsActive!=='function'||await childIsActive(child,lease)!==false)return true;}return false;}
/** Explicit takeover of an inactive interrupted/failed job; old callbacks cannot mutate the new lease ID. */
export async function resumeProcessingWorkspace({workspace,expectedLeaseId,engine,jobId,ownerIsActive,childIsActive,workspaceIsActive,adoptNodeOdmTask,owner={pid:process.pid},requiredWorkspaceBytes,allowCompletedRestart=false,now=Date.now()}){
 const root=path.resolve(workspace);await ownedDirectory(root);if(typeof ownerIsActive!=='function'||!Number.isSafeInteger(owner.pid)||owner.pid<1)throw Error('Verified inactive owner and new process identity are required');finite(requiredWorkspaceBytes,'working storage estimate',1);
 return withLeaseLock(root,async()=>{const old=await loadLease(root);if(old.id!==expectedLeaseId||old.engine!==engine||old.jobId!==jobId)throw Error('Resume must identify the exact existing engine, job and lease');if(await ownerIsActive(old.owner,old)!==false)throw Error('Previous workspace owner is active or unverified; recovery files retained');const adopted=[];for(const child of old.children??[]){if(child.state==='settled')continue;const running=typeof childIsActive==='function'?await childIsActive(child,old):null;if(running===false)continue;const witness=running===true&&child.kind==='nodeodm'&&typeof adoptNodeOdmTask==='function'?await adoptNodeOdmTask(child,old):null;if(!witness||witness.ownerVerified!==true||witness.jobId!==jobId||witness.taskId!==child.taskId||witness.identity!==child.identity)throw Error('Previous workspace child/task is active or unverified; recovery files retained');adopted.push({...child,adoptedFromLease:old.id});}if(old.nativeState==='uncertain'&&(typeof workspaceIsActive!=='function'||await workspaceIsActive(old)!==false))throw Error('Interrupted native work requires an actual workspace/task census before takeover');if(old.state==='persisted'&&!allowCompletedRestart)throw Error('Completed deliverables require a separate explicit restart; no automatic reconstruction rerun');
  const next={...old,children:adopted,nativeState:'uncertain',nativeSettledAt:null,id:randomUUID(),owner,requiredWorkspaceBytes,state:'active',startedAt:now,heartbeatAt:now,finishedAt:null,retainUntil:null,recoveryUntil:null,outputs:[],priorLeases:[...(old.priorLeases??[]),{id:old.id,state:old.state,owner:old.owner,finishedAt:old.finishedAt??null,children:old.children??[]}].slice(-8)};await atomicJson(marker(root),next);return next;
 });
}
export async function finishProcessingWorkspace(lease,{outputs,verifyPersistent,now=Date.now(),retainUntil=null}){
 if(!Array.isArray(outputs)||!outputs.length||typeof verifyPersistent!=='function')throw Error('Persistent deliverable verification is required before temporary cleanup');
 const verified=[];for(const out of outputs){if(typeof out.key!=='string'||!out.key||!/^[a-f0-9]{64}$/.test(out.sha256??'')||!Number.isSafeInteger(out.bytes)||out.bytes<1)throw Error('Invalid persistent output identity');const remote=await verifyPersistent(out);if(!remote||remote.bytes!==out.bytes||remote.sha256!==out.sha256||typeof remote.version!=='string'||!remote.version)throw Error('Persistent output checksum/length/version was not confirmed; recovery workspace retained');verified.push({...out,version:remote.version});}
 return mutateLease(lease,current=>{if(current.nativeState==='uncertain'||(current.children??[]).some(c=>c.state!=='settled'))throw Error('Native children/tasks must actually settle before delivery certification');return{...current,state:'persisted',finishedAt:now,heartbeatAt:now,retainUntil,outputs:verified};});
}
export async function failProcessingWorkspace(lease,{reason,canDiscardCaches=false,now=Date.now(),recoveryUntil=now+RESOURCE_DEFAULTS.failedCacheRetentionMs}){finite(recoveryUntil,'recovery deadline');return updateLease(lease,{state:'failed',finishedAt:now,heartbeatAt:now,error:String(reason||'Processing interrupted').slice(0,500),canDiscardCaches:canDiscardCaches===true,recoveryUntil});}
/** Deletion is limited to registered cache paths. Diagnostics, leases and unregistered files remain. */
export async function cleanupProcessingWorkspace({workspace,expectedLeaseId,ownerIsActive,childIsActive,workspaceIsActive,verifyPersistent,execute=false,now=Date.now(),policy={}}){
 const root=path.resolve(workspace),lease=await loadLease(root),p=resourcePolicy(policy);if(lease.id!==expectedLeaseId||typeof ownerIsActive!=='function')throw Error('Exact lease and active-owner check are required');
 const active=await ownerIsActive(lease.owner,lease);if(active!==false||await childrenActive(lease,childIsActive))return{eligible:false,reason:'Active or unverified owner/child/task; workspace retained',paths:[]};if(lease.nativeState==='uncertain'&&(typeof workspaceIsActive!=='function'||await workspaceIsActive(lease)!==false))return{eligible:false,reason:'Interrupted native work requires an actual workspace/task census',paths:[]};
 if(lease.state==='active')return{eligible:false,reason:'Interrupted active lease requires explicit recovery classification',paths:[]};
 if(lease.retainUntil&&now<lease.retainUntil)return{eligible:false,reason:'Intentional recovery retention',paths:[]};
 if(lease.state==='persisted'){
  if(now<lease.finishedAt+p.completedCacheRetentionMs)return{eligible:false,reason:'Completed-cache retention window',paths:[]};
  if(typeof verifyPersistent!=='function'||!lease.outputs.length)throw Error('Persistent outputs must be rechecked before deleting caches');
  for(const out of lease.outputs){const remote=await verifyPersistent(out);if(!remote||remote.bytes!==out.bytes||remote.sha256!==out.sha256||remote.version!==out.version)throw Error('Persistent output changed or is unavailable; recovery workspace retained');}
 }else if(lease.state!=='failed'||lease.canDiscardCaches!==true||now<lease.recoveryUntil)return{eligible:false,reason:'Failed-job recovery files retained',paths:[]};
 const paths=[];for(const rel of lease.disposable){const target=await safeChild(root,rel);if(lease.protectedPaths.some(p=>inside(target,p)||inside(p,target)))throw Error('Protected content overlaps cleanup');try{await lstat(target);paths.push(target)}catch(e){if(e.code!=='ENOENT')throw e;}}
 const deleted=[];if(execute)await withLeaseLock(root,async()=>{for(const target of paths){const current=await loadLease(root);if(JSON.stringify(current)!==JSON.stringify(lease)||await ownerIsActive(current.owner,current)!==false||await childrenActive(current,childIsActive))throw Error('Workspace ownership changed; remaining caches retained');await safeChild(root,path.relative(root,target).split(path.sep).join('/'));await rm(target,{recursive:true,force:false});deleted.push(target);}await atomicJson(marker(root),{...lease,cacheCleanedAt:now,deletedCaches:deleted});});
 return{eligible:true,paths,deleted,execute,leaseId:lease.id,diagnosticsRetained:true,originalsRetained:true};
}
