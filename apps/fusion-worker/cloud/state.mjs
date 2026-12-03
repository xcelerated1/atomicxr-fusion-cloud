// Durable launch intent is written BEFORE a provider mutation. A lost POST response cannot trigger another POST.
import { mkdir,open,readFile,rename,rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import {spawn} from'node:child_process';
async function kernelLock(file,work){
 const child=spawn('flock',['-n',file,'sh','-c',"printf 'LOCKED\\n'; cat >/dev/null"],{stdio:['pipe','pipe','ignore']});
 const closed=new Promise(resolve=>child.once('close',resolve));
 try{await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('Cloud allocation lock did not respond')),5000);child.once('error',()=>{clearTimeout(timer);reject(Error('Control host kernel locking is unavailable; no provider mutation permitted'))});child.once('exit',code=>{clearTimeout(timer);reject(Error(code===1?'Cloud lifecycle reconciliation is already running; no duplicate launch attempted':'Cloud allocation lock failed'))});child.stdout.once('data',chunk=>{clearTimeout(timer);chunk.toString().startsWith('LOCKED')?resolve():reject(Error('Cloud allocation lock handshake failed'))})});return await work()}
 finally{child.stdin.end();await Promise.race([closed,new Promise(resolve=>{const timer=setTimeout(()=>{child.kill();resolve()},5000);timer.unref()})])}
}
export class FileState {
 constructor(file){this.file=path.resolve(file);this.lock=this.file+'.lock';}
 async exclusive(work){await mkdir(path.dirname(this.file),{recursive:true,mode:0o700});const transaction=()=>work({read:async()=>{try{return JSON.parse(await readFile(this.file,'utf8'))}catch(e){if(e.code==='ENOENT')return null;throw e}},write:async state=>{const tmp=this.file+'.'+randomUUID()+'.partial';const h=await open(tmp,'wx',0o600);try{await h.writeFile(JSON.stringify(state,null,2));await h.sync()}finally{await h.close()}await rename(tmp,this.file)}});
  // Production control host is Linux. Kernel lock follows the live pipe, so controller crash/reboot releases it.
  if(process.platform==='linux')return kernelLock(this.lock,transaction);
  // Private Windows mock-contract tests only; CLI prohibits actual provisioning from an office workstation.
  let handle;try{handle=await open(this.lock,'wx',0o600);await handle.writeFile(JSON.stringify({pid:process.pid,host:os.hostname()}));await handle.sync()}catch(e){if(e.code!=='EEXIST')throw e;throw Error('Cloud lifecycle reconciliation is already running; no duplicate launch attempted')}
  try{return await transaction()}finally{await handle.close();await rm(this.lock,{force:true})}
 }
}
