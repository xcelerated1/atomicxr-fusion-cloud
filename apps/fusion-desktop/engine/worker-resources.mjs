// Fresh host/container capacity for the existing worker claim protocol. No credentials or signed URLs.
import os from "node:os";
import path from "node:path";
import { readFileSync, readdirSync, statSync, statfsSync } from "node:fs";

const number = value => value != null && value !== "" && Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : null;
const read = file => { try { return readFileSync(file,"utf8").trim(); } catch { return null; } };
export function containerResources({ totalMemory, availableMemory, cpuCores }, readText=read) {
  const limit=number(readText("/sys/fs/cgroup/memory.max"))??number(readText("/sys/fs/cgroup/memory/memory.limit_in_bytes"));
  const used=number(readText("/sys/fs/cgroup/memory.current"))??number(readText("/sys/fs/cgroup/memory/memory.usage_in_bytes"));
  if(limit!=null&&limit>0&&limit<totalMemory){totalMemory=limit;availableMemory=Math.min(availableMemory,Math.max(0,limit-(used??limit)));}
  const cpu=readText("/sys/fs/cgroup/cpu.max")?.split(/\s+/),quota=number(cpu?.[0])??number(readText("/sys/fs/cgroup/cpu/cpu.cfs_quota_us")),period=number(cpu?.[1])??number(readText("/sys/fs/cgroup/cpu/cpu.cfs_period_us"));
  if(quota!=null&&quota>0&&period!=null&&period>0)cpuCores=Math.min(cpuCores,quota/period);
  return {totalMemory,availableMemory,cpuCores};
}
function bytesIn(root) {
  let bytes=0;
  try {for(const entry of readdirSync(root,{withFileTypes:true})){const file=path.join(root,entry.name);if(entry.isDirectory())bytes+=bytesIn(file);else if(entry.isFile())bytes+=statSync(file).size;}}catch{}
  return bytes;
}
export function resourceReport(config) {
  const memory=containerResources({totalMemory:os.totalmem(),availableMemory:os.freemem(),cpuCores:os.availableParallelism?.()??os.cpus().length});
  let freeDiskBytes=null;
  try {const stat=statfsSync(config.workDir);freeDiskBytes=stat.bavail*stat.bsize;}catch{}
  if(config.mode==="cloud"&&freeDiskBytes!=null){
    // Existing Bunny standard container has a 10 GiB writable-layer quota; host statfs can report much more.
    // Keep 10% for logs/runtime writes and count both worker and NodeODM copies. This never buys storage.
    const quota=Number(config.workDiskLimitGB)>0?Number(config.workDiskLimitGB)*1024**3:10*1024**3;
    const roots=[path.resolve(config.workDir),path.resolve(config.engineDataDir??"/var/www/data")];
    const distinct=roots.filter((root,n)=>!roots.some((other,m)=>m!==n&&root.startsWith(other+path.sep)));
    const used=distinct.reduce((sum,root)=>sum+bytesIn(root),0);
    freeDiskBytes=Math.min(freeDiskBytes,Math.max(0,quota*0.9-used));
  }
  return {...memory,freeDiskBytes};
}
export function processingConcurrency(resources,configured) {
  const cpus=Number(resources?.cpuCores),requested=Number(configured);
  const available=Number.isFinite(cpus)&&cpus>0?Math.max(1,Math.floor(cpus)):1;
  return Number.isFinite(requested)&&requested>0?Math.min(available,Math.max(1,Math.floor(requested))):available;
}
