// Stream and seal property-reference downloads without buffering a whole LAZ in RAM.
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, readFile, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { renameWithRetry } from './atomic-file.mjs';

const pending=new Map();
const sha=async file=>{const h=createHash('sha256');for await(const chunk of createReadStream(file))h.update(chunk);return h.digest('hex')};
const length=value=>{if(value==null||value==='')return null;const n=Number(value);return Number.isSafeInteger(n)&&n>0?n:null};
async function checkHeader(file,bytes){
 if(bytes<227)throw Error('Reference is smaller than a LAS/LAZ header');
 const h=await open(file,'r');const b=Buffer.alloc(128);
 try{await h.read(b,0,b.length,0)}finally{await h.close()}
 if(b.toString('ascii',0,4)!=='LASF'||b[24]!==1||b[25]>4||b.readUInt16LE(94)<227||b.readUInt32LE(96)<b.readUInt16LE(94)||b.readUInt32LE(96)>bytes)throw Error('Reference is not a valid LAS/LAZ container');
}
export async function cachedPropertyReference({dir,reference,fetchImpl=fetch,stallMs=60_000,reserveFreeBytes=1024**3,statfsImpl=statfs}){
 if(!Number.isSafeInteger(reference?.v)||reference.v<1||typeof reference.key!=='string'||!reference.key||typeof reference.url!=='string')throw Error('Property reference identity is incomplete');
 const file=path.join(path.resolve(dir),`property_ref_v${reference.v}.laz`);
 // Concurrent callers of this same immutable reference share one transfer.
 const identity=JSON.stringify({v:reference.v,key:reference.key,captureId:reference.captureId??null});
 if(pending.has(file)){
  const active=pending.get(file);
  if(active.identity!==identity)throw Error('A different property reference with the same version is already downloading');
  const result=await active.work;
  // Sharing a transfer must not discard stricter content evidence from this caller.
  const expectedBytes=length(reference.bytes??reference.fileBytes),expectedSha=/^[a-f0-9]{64}$/i.test(reference.sha256??'')?reference.sha256.toLowerCase():null;
  if(expectedBytes&&result.bytes!==expectedBytes)throw Error('Reference file size changed for this caller; shared verified cache retained');
  if(expectedSha&&result.sha256!==expectedSha)throw Error('Reference checksum mismatch for this caller; shared verified cache retained');
  return result;
 }
 const work=download({file,identity,reference,fetchImpl,stallMs,reserveFreeBytes,statfsImpl});pending.set(file,{identity,work});
 try{return await work}finally{pending.delete(file)}
}
async function download({file,identity,reference,fetchImpl,stallMs,reserveFreeBytes,statfsImpl}){
 await mkdir(path.dirname(file),{recursive:true});
 const receipt=file+'.json',expectedBytes=length(reference.bytes??reference.fileBytes),expectedSha=/^[a-f0-9]{64}$/i.test(reference.sha256??'')?reference.sha256.toLowerCase():null;
 try{
  const saved=JSON.parse(await readFile(receipt,'utf8'));
  const info=await stat(file);
  if(saved.version===1&&saved.identity===identity&&saved.bytes===info.size&&(!expectedBytes||expectedBytes===info.size)&&(!expectedSha||expectedSha===saved.sha256)&&/^[a-f0-9]{64}$/.test(saved.sha256)){
   await checkHeader(file,info.size);
   if(await sha(file)===saved.sha256)return {laz:file,bytes:info.size,sha256:saved.sha256,cached:true};
  }
 }catch{}
 if(!Number.isSafeInteger(reserveFreeBytes)||reserveFreeBytes<0)throw Error('Invalid reference workspace reserve');
 const free=async()=>{const s=await statfsImpl(path.dirname(file));const n=Number(s.bavail)*Number(s.bsize);if(!Number.isFinite(n)||n<0)throw Error('Could not verify free reference workspace capacity');return n};
 let available;try{available=await free()-reserveFreeBytes}catch{throw Error('Could not verify free reference workspace capacity; retry after checking the processing disk')}
 if(available<=0||expectedBytes&&expectedBytes>available)throw Error('Not enough free processing disk for the reference and recovery reserve; free space or route to another worker');
 const temp=file+`.${randomUUID()}.partial`,receiptTemp=receipt+`.${randomUUID()}.partial`;
 const abort=new AbortController();let timer;
 const touch=()=>{clearTimeout(timer);timer=setTimeout(()=>abort.abort(Error('Property reference download stalled; retry will preserve prior data')),stallMs)};
 let bytes=0;const hash=createHash('sha256');
 try{
  touch();const r=await fetchImpl(reference.url,{signal:abort.signal});
  if(!r.ok)throw Error(`Reference download failed (${r.status}); retry when the worker reconnects`);
  if(!r.body)throw Error('Reference download returned no data');
  const stated=(!r.headers.get('content-encoding')||r.headers.get('content-encoding')==='identity')?length(r.headers.get('content-length')):null;
  if(expectedBytes&&stated&&expectedBytes!==stated)throw Error('Reference file size changed; retain the original and refresh its reference');
  if(stated&&stated>available)throw Error('Not enough free processing disk for the declared reference and recovery reserve; free space or route to another worker');
  let checkedAt=0;
  const count=new Transform({transform(chunk,_encoding,callback){touch();bytes+=chunk.length;if((expectedBytes&&bytes>expectedBytes)||(stated&&bytes>stated))return callback(Error('Reference exceeded its declared size'));if(bytes>available)return callback(Error('Reference exceeded available processing disk budget; prior data retained'));
   const accept=()=>{hash.update(chunk);callback(null,chunk)};
   if(Date.now()-checkedAt>=1000){checkedAt=Date.now();free().then(n=>{if(n-chunk.length<reserveFreeBytes)callback(Error('Processing disk is running low during reference download; prior data retained'));else accept()},callback)}else accept();
  }});
  await pipeline(Readable.fromWeb(r.body),count,createWriteStream(temp,{flags:'wx'}),{signal:abort.signal});
  if((expectedBytes&&bytes!==expectedBytes)||(stated&&bytes!==stated))throw Error('Reference download is incomplete; retry will start a fresh verified transfer');
  await checkHeader(temp,bytes);const digest=hash.digest('hex');
  if(expectedSha&&digest!==expectedSha)throw Error('Reference checksum mismatch; prior data retained for retry');
  const handle=await open(temp,'r+');try{await handle.sync()}finally{await handle.close()}
  await writeFile(receiptTemp,JSON.stringify({version:1,identity,bytes,sha256:digest}));
  // A legacy/unverified or damaged cache is retained, never silently trusted or deleted.
  try{await stat(file);await rename(file,file+`.previous-${randomUUID()}`)}catch(e){if(e.code!=='ENOENT')throw e}
  await renameWithRetry(temp,file);await renameWithRetry(receiptTemp,receipt);
  return {laz:file,bytes,sha256:digest,cached:false};
 }catch(error){
  if(abort.signal.aborted)throw abort.signal.reason??error;
  throw error;
 }finally{
  clearTimeout(timer);
  abort.abort();
  // Only uniquely created owned partial files are disposable; retain completed prior files.
  await rm(temp,{force:true}).catch(()=>{});await rm(receiptTemp,{force:true}).catch(()=>{});
 }
}
