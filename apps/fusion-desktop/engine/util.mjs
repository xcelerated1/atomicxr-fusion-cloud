/**
 * Shared FUSION engine helpers (used by FUSION Desktop, the FUSION Cloud/office worker and the PC importer).
 * Plain Node (20+), no npm dependencies.
 */
import { createReadStream, createWriteStream, existsSync, statSync } from "node:fs";
import { readdir, rename,rm,readFile } from "node:fs/promises";
import{randomUUID}from"node:crypto";
import{execFile}from"node:child_process";import{promisify}from"node:util";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export const sleep = (ms,{signal}={}) => new Promise((resolve,reject)=>{signal?.throwIfAborted();const abort=()=>{clearTimeout(timer);reject(signal.reason??Error('Canceled'))};const timer=setTimeout(()=>{signal?.removeEventListener('abort',abort);resolve()},ms);signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();});

const exec=promisify(execFile);
async function groupActive(pid){try{process.kill(-pid,0)}catch(e){if(e.code==='ESRCH')return false;return null;}if(process.platform!=='linux')return true;for(const name of await readdir('/proc'))if(/^\d+$/.test(name))try{const raw=await readFile('/proc/'+name+'/stat','utf8'),v=raw.slice(raw.lastIndexOf(')')+2).split(/\s+/);if(Number(v[2])===pid&&v[0]!=='Z')return true;}catch(e){if(e.code!=='ENOENT'&&e.code!=='ESRCH')return null;}return false;}
/** Buffered native helper with actual process-tree settlement and optional durable session tracking. */
export async function execFileTracked(program,args,{signal,session,timeout=0,maxBuffer=1024**2,...options}={}){
 signal?.throwIfAborted();const task=exec(program,args,{...options,maxBuffer:Infinity,detached:process.platform!=='win32'});task.catch(()=>{});const child=task.child,closed=new Promise(resolve=>child.once('close',resolve));let record,timer,reason,termination,stopError,rejectStop;const stopFailure=new Promise((_,reject)=>{rejectStop=reject});stopFailure.catch(()=>{});
 const stop=error=>{reason??=error;if(termination||child.exitCode!==null||child.signalCode!==null||!child.pid)return;
  termination=process.platform==='win32'?new Promise((resolve,reject)=>execFile('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,timeout:8000},error=>error?reject(error):resolve())):Promise.resolve().then(()=>{try{process.kill(-child.pid,'SIGTERM')}catch(e){if(e.code!=='ESRCH')throw e;}});termination.catch(error=>{stopError=Object.assign(Error('Native process-tree stop could not be confirmed; recovery files retained'),{childrenUncertain:true,cause:error});rejectStop(stopError);});child.stdout?.pause();child.stderr?.pause();
 };
 const sizes={stdout:0,stderr:0};for(const name of['stdout','stderr'])child[name]?.on('data',chunk=>{sizes[name]+=Buffer.byteLength(chunk);if(sizes[name]>maxBuffer)stop(Object.assign(Error('Native output exceeded its configured buffer; recovery files retained'),{code:'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'}));});
 const abort=()=>stop(signal.reason??Error('Native operation canceled'));signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();if(timeout>0)timer=setTimeout(()=>stop(Object.assign(Error('Native operation timed out; recovery files retained'),{code:'ETIMEDOUT'})),timeout);
 try{if(session&&child.pid)record=await session.recordChild({kind:'native',pid:child.pid,identity:path.basename(program)+':'+child.pid+':'+Date.now()});}catch(error){stop(error);await Promise.race([Promise.allSettled([task,closed,termination]),stopFailure]).catch(()=>{});clearTimeout(timer);signal?.removeEventListener('abort',abort);throw error;}
 let failure;try{const result=await Promise.race([task,stopFailure]);if(reason)throw reason;return result;}catch(error){failure=reason??error;throw failure;}finally{
  if(stopError){clearTimeout(timer);signal?.removeEventListener('abort',abort);child.stdout?.destroy();child.stderr?.destroy();throw stopError;}
  const code=await closed;clearTimeout(timer);signal?.removeEventListener('abort',abort);let settled=true;
  try{await termination;if(termination&&process.platform!=='win32'&&await groupActive(child.pid)!==false){try{process.kill(-child.pid,'SIGKILL')}catch(e){if(e.code!=='ESRCH')throw e;}for(let i=0;i<20&&await groupActive(child.pid)!==false;i++)await sleep(25);if(await groupActive(child.pid)!==false)settled=false;}}catch{settled=false;}
  if(!settled)throw Object.assign(Error('Native process-tree stop could not be confirmed; recovery files retained'),{childrenUncertain:true});
  if(record)await session.settleChild(record,signal?.aborted?'canceled':code===0&&!failure?'completed':'failed');
 }
}

/** Runs fn over items with n in flight. */
export async function pool(items, n, fn) {
  let i=0,failed=false,failure;
  await Promise.all(Array.from({length:Math.min(n,items.length)},async()=>{while(!failed&&i<items.length){const k=i++;try{await fn(items[k],k)}catch(error){if(!failed){failed=true;failure=error;}break;}}}));
  if(failed)throw failure;
}

export async function walk(dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(p)));
    else out.push(p);
  }
  return out;
}

export const typeFor = (f) =>
  ({ png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", tif: "image/tiff", tiff: "image/tiff", glb: "model/gltf-binary", laz: "application/octet-stream", pdf: "application/pdf", json: "application/json", mp4: "video/mp4", mov: "video/quicktime", srt: "text/plain", dng: "image/x-adobe-dng" })[f.split(".").pop().toLowerCase()] ?? "application/octet-stream";

/**
 * atomicxr.com worker API client (x-worker-token). Retries network/5xx errors; a 409 (upload check found
 * missing files) is returned to the caller, not retried.
 */
/** Calls whose loss would throw away finished work: keep trying through long outages (up to ~30 min). */
const PATIENT = new Set(["finish", "presign", "desktop-job"]);
export function apiClient(cfg) {
  return async function api(body,{signal=cfg.signal}={}) {
    const patient = PATIENT.has(body?.action);
    const t0 = Date.now();
    for (let attempt = 0; ; attempt++) {
      try {
        signal?.throwIfAborted();const r = await fetch(`${cfg.server}/api/fusion/worker`, { method: "POST",signal, headers: { "content-type": "application/json", "x-worker-token": cfg.token }, body: JSON.stringify({ workerId: cfg.workerId, mode: cfg.mode, ...body }) });
        const j = await r.json().catch(() => ({}));
        if (r.status === 409) return { ...j, status: 409 };
        if (r.status === 401) throw Object.assign(new Error("atomicxr.com didn't accept the connection key."), { fatal: true });
        if (r.status >= 400 && r.status < 500) throw Object.assign(new Error(j.error || `server ${r.status}`), { fatal: true });
        if (!r.ok) throw new Error(`server ${r.status}: ${j.error ?? ""}`);
        return j;
      } catch (e) {
        if (e.fatal) throw e;signal?.throwIfAborted();
        if (patient ? Date.now() - t0 > 30 * 60_000 : attempt >= 4) throw e;
        await sleep(Math.min(60_000, 2000 * 2 ** attempt),{signal});
      }
    }
  };
}

export async function download(url, file, bytes, headers = undefined,{signal}={}) {
  signal?.throwIfAborted();
  if (existsSync(file) && (!bytes || statSync(file).size === bytes)) return;
  for (let attempt = 0; ; attempt++) {
    const partial=`${file}.part.${randomUUID()}`;
    try {
      const r = await fetch(url,{headers,signal});
      if (!r.ok || !r.body) throw new Error(`download ${r.status}`);
      await pipeline(Readable.fromWeb(r.body), createWriteStream(partial,{flags:'wx'}),{signal});
      if (bytes && statSync(partial).size !== bytes) throw new Error(`size mismatch for ${path.basename(file)}`);
      signal?.throwIfAborted();await rename(partial, file);
      return;
    } catch (e) {
      await rm(partial,{force:true});signal?.throwIfAborted();
      if (attempt >= 3) throw e;
      await sleep(3000 * (attempt + 1),{signal});
    }
  }
}

/** PUT a file (path) or buffer to a signed URL, with retries. Returns bytes sent. */
export async function upload(url, body, type,{signal}={}) {
  for (let attempt = 0; ; attempt++) {
    let source;
    try {
      signal?.throwIfAborted();
      const isPath = typeof body === "string";
      const size = isPath ? statSync(body).size : body.length;
      source=isPath?createReadStream(body,{signal}):null;
      const r = await fetch(url, { method: "PUT",signal, body: isPath ? Readable.toWeb(source) : body, duplex: "half", headers: { "content-length": String(size), "content-type": type ?? (isPath ? typeFor(body) : "application/octet-stream") } });
      if (!r.ok) throw new Error(`upload ${r.status} ${(await r.text()).slice(0, 120)}`);
      await r.body?.cancel();return size;
    } catch (e) {
      source?.destroy();signal?.throwIfAborted();
      // Uploads come at the end of long jobs: ride out network drops for up to ~30 minutes.
      if (attempt >= 12) throw e;
      await sleep(Math.min(60_000, 2000 * 2 ** attempt),{signal});
    }
  }
}
