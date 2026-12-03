/** Existing native Blender renderer boundary; no job creation, downloads, publication or original cleanup. */
import{spawn,execFile}from'node:child_process';
import{realpath}from'node:fs/promises';
import{startStorageGuard}from'../resource-lifecycle.mjs';
import{estimateBlenderWorkspace}from'../processing-estimates.mjs';
export async function startBlenderProcess({blender,script,jobFile,workspace,config,signal,onResource=()=>{},resource={},spawnImpl=spawn,terminateChild,threads}){
 const estimate=await estimateBlenderWorkspace(config),control=new AbortController();
 const guard=await startStorageGuard({workspace:await realpath(workspace),engine:'blender',requiredWorkspaceBytes:resource.requiredWorkspaceBytes??estimate.bytes,policy:resource.policy,probe:resource.probe,signal,autoSample:resource.autoSample,onSample:sample=>onResource({...sample,estimate:estimate.basis})});
 let child;try{guard.signal.throwIfAborted();child=spawnImpl(blender,['-b','--factory-startup',...(threads?['--threads',String(threads)]:[]),'--python-exit-code','1','-P',script,'--',jobFile],{cwd:workspace,windowsHide:true,detached:process.platform!=='win32',stdio:['ignore','pipe','pipe']});}catch(error){await guard.stop();throw error;}
 const kill=async()=>{if(!control.signal.aborted)control.abort(Error('Blender render canceled; captured input retained'));if(terminateChild){await terminateChild(child);return;}if(process.platform==='win32')await new Promise(r=>execFile('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{windowsHide:true},()=>r()));else{try{process.kill(-child.pid,'SIGTERM')}catch{child.kill('SIGTERM')}}};
 const abort=()=>{void kill()};guard.signal.addEventListener('abort',abort,{once:true});if(guard.signal.aborted)abort();
 const record=resource.session&&child.pid?resource.session.recordChild({kind:'native',pid:child.pid,identity:'blender:'+child.pid+':'+Date.now()}):Promise.resolve(null);record.catch(()=>void kill());let launchError=null;
 const done=new Promise((resolve,reject)=>{child.once('error',error=>launchError=error);child.once('close',async code=>{try{const tracked=await record;if(tracked)await resource.session.settleChild(tracked,guard.signal.aborted||control.signal.aborted?'canceled':code===0&&!launchError?'completed':'failed');}catch(error){reject(error);return;}if(launchError){reject(launchError);return;}if(guard.error)reject(guard.error);else if(guard.signal.aborted||control.signal.aborted)reject(guard.signal.reason??control.signal.reason);else resolve({code,resources:guard.last,estimate:estimate.basis})});}).finally(async()=>{guard.signal.removeEventListener('abort',abort);await guard.stop()});
 return{child,done,kill,guard};
}
