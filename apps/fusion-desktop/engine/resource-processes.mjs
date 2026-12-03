/** Read-only native-work census for interrupted leases. Unknown ownership blocks takeover/cleanup. */
import{execFile}from'node:child_process';import{promisify}from'node:util';import{readdir,readFile,readlink,stat}from'node:fs/promises';
const run=promisify(execFile),normal=s=>String(s).replaceAll('\\','/').toLowerCase().replace(/\/$/,'');
export async function nativeProcessSnapshot(){
 if(process.platform==='win32')try{const script="Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine,Name,@{n='startedAt';e={if($_.CreationDate){$_.CreationDate.ToUniversalTime().ToString('o')}}} | ConvertTo-Json -Compress";const{stdout}=await run('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,timeout:8000,maxBuffer:8*1024**2});const parsed=JSON.parse(stdout),rows=Array.isArray(parsed)?parsed:[parsed];return rows.map(p=>({pid:p.ProcessId,parentPid:p.ParentProcessId,command:p.CommandLine??null,name:p.Name??'',startedAt:Date.parse(p.startedAt)}));}catch{return null;}
 if(process.platform==='linux'){const rows=[];for(const name of await readdir('/proc'))if(/^\d+$/.test(name))try{const p='/proc/'+name;if((await stat(p)).uid!==process.getuid())continue;const raw=await readFile(p+'/stat','utf8'),rest=raw.slice(raw.lastIndexOf(')')+2).split(/\s+/),command=(await readFile(p+'/cmdline','utf8')).replaceAll('\0',' ');const cwd=await readlink(p+'/cwd').catch(e=>{if(['ENOENT','ESRCH'].includes(e.code))return null;throw e});rows.push({pid:Number(name),parentPid:Number(rest[1]),name:raw.slice(raw.indexOf('(')+1,raw.lastIndexOf(')')),command,cwd});}catch(e){if(!['ENOENT','ESRCH'].includes(e.code))return null;}return rows;}
 return null;
}
export function classifyWorkspaceProcesses(rows,{workspace,aliases=[],ownerPid}){
 if(!Array.isArray(rows))return null;const paths=[workspace,...aliases].map(normal),descendants=new Set(Number.isSafeInteger(ownerPid)?[ownerPid]:[]);let changed=true;
 while(changed){changed=false;for(const row of rows)if(descendants.has(row.parentPid)&&!descendants.has(row.pid)){descendants.add(row.pid);changed=true;}}
 for(const row of rows){if(row.pid===process.pid)continue;const command=typeof row.command==='string'?normal(row.command):null,cwd=row.cwd?normal(row.cwd):null;if(paths.some(p=>cwd===p||cwd?.startsWith(p+'/')||command?.includes(p+'/')||command?.includes('"'+p+'"')||command?.endsWith(' '+p)))return true;
  if(descendants.has(row.pid)&&(!command||/^(python(?:3)?|cmd|ffmpeg|ffprobe|blender|gyroflow|pdal)(\.exe)?$/i.test(row.name)))return null;
 }
 return false;
}
export async function workspaceProcessIsActive(options){return classifyWorkspaceProcesses(await nativeProcessSnapshot(),options);}
export function processIsAlive(pid){if(!Number.isSafeInteger(pid)||pid<1)return null;try{process.kill(pid,0);return true}catch(e){return e.code==='ESRCH'?false:null}}
