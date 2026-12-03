/**
 * FUSION Video Studio: Gyroflow (gyroflow.xyz, GPL-3, runs in Desktop or an independent processing worker,
 * not the production website request process). Detects whether a clip carries motion data (DJI Avata / Avata 2 / O3 / O4 embed gyro + quaternions in
 * the MP4) and stabilizes it in batch. Originals are never modified: output goes to a new file; timestamps and
 * names of the original are kept by the caller.
 *
 *   findGyroflow()                       → path to Gyroflow.exe or null
 *   inspectMotion(video, { workDir })    → { hasMotion, source, camera, lensProfile, imuSamples, quaternions, readoutMs }
 *   stabilize(video, out, { preset, onProgress, workDir }) → { ok, out, bytes, seconds, mode }
 */
import { randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, rm, mkdtemp,realpath } from "node:fs/promises";
import path from "node:path";
import{startStorageGuard}from"../resource-lifecycle.mjs";
import{estimateVideoWorkspace}from"../processing-estimates.mjs";
import { promisify } from "node:util";

const run = promisify(execFile);
async function runTracked(exe,args,options,session){
 const task=run(exe,args,options);task.catch(()=>{});const child=task.child,closed=child?new Promise(resolve=>child.once('close',resolve)):Promise.resolve(null);let record;
 try{if(session&&child?.pid)record=await session.recordChild({kind:'native',pid:child.pid,identity:'gyro-inspection:'+child.pid+':'+Date.now()});}catch(error){child?.kill();await Promise.allSettled([task,closed]);throw error;}
 try{return await task;}finally{const code=await closed;if(record)await session.settleChild(record,options.signal?.aborted?'canceled':code===0?'completed':'failed');}
}

export function findGyroflow(configured) {
  if (configured) return existsSync(configured) ? configured : null;
  for (const root of ["D:/FUSION/Gyroflow", "C:/FUSION/Gyroflow"]) {
    try {
      for (const d of readdirSync(root).filter((x) => /^v\d/.test(x)).sort().reverse()) {
        const exe = path.join(root, d, "Gyroflow.exe");
        if (existsSync(exe)) return exe;
      }
    } catch {}
  }
  return null;
}

/** Accept only the calibration Gyroflow itself resolved for this exact camera mode. */
export function resolvedMotionSummary(metadata,project) {
  const original=motionSummary(metadata),id=metadata?.camera_identifier?.identifier,lens=project?.calibration_data;
  if(original.lensUsable||!original.hasMotion)return original;
  if(typeof id!=='string'||!id||lens?.identifier!==id||project?.gyro_source?.file_metadata?.camera_identifier?.identifier!==id)return original;
  const resolved=motionSummary({...metadata,lens_profile:lens});
  return resolved.lensUsable?{...resolved,lensOrigin:'Gyroflow native calibration database',lensIdentifier:id}:original;
}

/** What motion data the clip carries, straight from Gyroflow's own parser (telemetry-parser). */
export function motionSummary(m) {
  const imu=Array.isArray(m?.raw_imu)?m.raw_imu.filter(v=>Number.isFinite(v?.timestamp_ms)&&Array.isArray(v.gyro)&&v.gyro.length===3&&v.gyro.every(Number.isFinite)).length:0;
  const quats=m?.quaternions&&typeof m.quaternions==='object'?Object.entries(m.quaternions).filter(([time,v])=>Number.isFinite(Number(time))&&Array.isArray(v)&&v.length===4&&v.every(Number.isFinite)&&v.some(n=>n!==0)).length:0;
  const lens=m?.lens_profile,params=lens?.fisheye_params,matrix=params?.camera_matrix;
  const lensUsable=Boolean(lens&&Number.isFinite(lens.calib_dimension?.w)&&lens.calib_dimension.w>0&&Number.isFinite(lens.calib_dimension?.h)&&lens.calib_dimension.h>0
    &&Array.isArray(matrix)&&matrix.length===3&&matrix.every(row=>Array.isArray(row)&&row.length===3&&row.every(Number.isFinite))&&matrix[0][0]>0&&matrix[1][1]>0
    &&Array.isArray(params.distortion_coeffs)&&params.distortion_coeffs.length>=4&&params.distortion_coeffs.every(Number.isFinite));
  const camera=m?.camera_identifier;
  return {hasMotion:imu>=2||quats>=2,source:m?.detected_source??null,camera:typeof camera==='string'?camera:camera?[camera.brand,camera.model].filter(Boolean).join(' ')||null:null,
    lensProfile:lens?[lens.camera_brand,lens.camera_model,lens.lens_model].filter(Boolean).join(' ')||'Embedded profile':null,
    lensUsable,imuSamples:imu,quaternions:quats,readoutMs:m?.frame_readout_time??null,frameRate:m?.frame_rate??null,accurateTimestamps:m?.has_accurate_timestamps===true};
}
export function stabilizationCapability(motion,installed=true) {
  const reason=!installed?'Gyroflow is not installed on this computer.':!motion?.hasMotion?'No usable embedded gyro or orientation samples were found. Generated renders and typical gimbal-drone clips cannot use gyro stabilization.':!motion.lensUsable?'Motion data were found, but no usable calibrated lens profile was reported. Supply footage with its matching calibration; no profile is guessed.':!motion.accurateTimestamps?'Motion and lens data were found, but automatic synchronization is not confirmed. A synchronized Gyroflow project is required before automatic rendering.':null;
  return {...motion,supported:!reason,reason:reason||'Embedded motion, calibrated lens and accurate timing are available. Create a separate stabilized copy, then review it.'};
}
export async function inspectMotion(video, { gyroflow = findGyroflow(), workDir, signal,resource={},onResource=()=>{} }) {
  if (!gyroflow) throw new Error("Gyroflow isn't installed on this computer.");
  if(signal?.aborted)throw new Error('Canceled.');
  await mkdir(workDir,{recursive:true});const out=path.join(workDir,'motion-'+randomUUID()+'.json');
  const guard=await startStorageGuard({workspace:await realpath(workDir),engine:'gyroflow',requiredWorkspaceBytes:64*1024**2,policy:resource.policy,probe:resource.probe,signal,autoSample:resource.autoSample,onSample:onResource});signal=guard.signal;
  try {
    signal?.throwIfAborted();
    await runTracked(gyroflow,[video,'--export-metadata','2:'+out],{timeout:45000,maxBuffer:2<<20,cwd:path.dirname(gyroflow),windowsHide:true,signal},resource.session);
    if(!existsSync(out))throw new Error('Gyroflow did not produce motion metadata for this file.');
    if(statSync(out).size>32*1024*1024)throw new Error('Motion metadata exceeds the bounded inspection size; inspect this clip in Gyroflow.');
    const metadata=JSON.parse(readFileSync(out,'utf8')),summary=motionSummary(metadata);
    if(!summary.hasMotion||summary.lensUsable)return summary;
    // Parsed telemetry omits native database profiles. Export into a private directory,
    // never an original sidecar; no guessed profile or optical fallback.
    const projectDir=await mkdtemp(path.join(workDir,'calibration-'));
    try {
      await runTracked(gyroflow,[video,'--export-project','1','-p',JSON.stringify({output_folder:path.resolve(projectDir),output_filename:'profile.mp4'})],{timeout:45000,maxBuffer:2<<20,cwd:path.dirname(gyroflow),windowsHide:true,signal},resource.session);
      const projectFile=path.join(projectDir,'profile.gyroflow');
      if(!existsSync(projectFile)||statSync(projectFile).size>32*1024*1024)return summary;
      return resolvedMotionSummary(metadata,JSON.parse(readFileSync(projectFile,'utf8')));
    }finally{await rm(projectDir,{recursive:true,force:true}).catch(()=>{});}
  }catch(error){if(guard.error)throw guard.error;if(signal?.aborted)throw new Error('Canceled.');throw new Error(error.message?.startsWith('Motion metadata')?error.message:'Gyroflow could not inspect this clip. Retry or open the original in Gyroflow to check format support.');}
  finally {await rm(out,{force:true}).catch(()=>{});await guard.stop();}
}

/**
 * Output presets (codec/size only; Gyroflow's own default smoothing is used and recorded).
 *   web-1080  H.264 1920×1080, 20 Mbps, audio kept: review copy, Bunny Stream, TV apps
 *   master    H.265 at source size, 60 Mbps, audio kept: archive / editing
 */
export const PRESETS = {
  "web-1080": { codec: "H.264/AVC", output_width: 1920, output_height: 1080, bitrate: 20, audio: true, audio_codec: "AAC", use_gpu: true },
  master: { codec: "H.265/HEVC", bitrate: 60, audio: true, audio_codec: "Copy", use_gpu: true },
};

export async function stabilize(video, out, { gyroflow = findGyroflow(), preset = "web-1080", motion = null, allowOptical = false, signal = undefined, onProgress = () => {}, log = console.log,resource={},onResource=()=>{},durationSeconds }) {
  if (!gyroflow) throw new Error("Gyroflow isn't installed on this computer.");
  if(signal?.aborted)throw new Error("Cancelled.");
  const source=path.resolve(video),destination=path.resolve(out),key=value=>process.platform==='win32'?value.toLowerCase():value;
  if (key(destination) === key(source)) throw new Error("Refusing to overwrite the original.");
  const original=statSync(source,{bigint:true});
  try{const existing=statSync(destination,{bigint:true});if(existing.dev===original.dev&&existing.ino===original.ino)throw new Error('Refusing to overwrite the original through a linked path.');throw new Error('The stabilized output already exists. Choose a new file; the existing export is retained.');}catch(error){if(error.code!=='ENOENT')throw error;}
  await mkdir(path.dirname(out),{recursive:true});
  const estimate=Number.isFinite(durationSeconds)&&durationSeconds>0?estimateVideoWorkspace({duration:durationSeconds,bitrateMbps:preset==='master'?60:20}):{bytes:Math.ceil(Number(original.size)*8+64*1024**2),basis:'Conservative file-size estimate: eight source extents; duration unavailable. Runtime reserve guard remains active.'};
  const guard=await startStorageGuard({workspace:await realpath(path.dirname(out)),engine:'gyroflow',requiredWorkspaceBytes:resource.requiredWorkspaceBytes??estimate.bytes,policy:resource.policy,probe:resource.probe,signal,autoSample:resource.autoSample,onSample:sample=>onResource({...sample,estimate:estimate.basis})});signal=guard.signal;
  try{
  signal?.throwIfAborted();
  if(!motion)motion=await inspectMotion(video,{gyroflow,workDir:path.join(path.dirname(out),'.fusion-motion-inspection'),signal,resource,onResource});
  if(motion.hasMotion&&!stabilizationCapability(motion).supported)throw new Error(stabilizationCapability(motion).reason);
  await mkdir(path.dirname(out), { recursive: true });
  const params = { ...(PRESETS[preset] ?? PRESETS["web-1080"]), output_path: out.replace(/\\/g, "/") };
  // Gyroflow's -p takes a JS-object-like string; JSON is accepted.
  const args = [video, "-p", JSON.stringify(params), "-f", "--stdout-progress"];
  // No motion data in the file: measure the motion optically from the picture instead (slower, less exact).
  const mode = motion && !motion.hasMotion ? "optical" : "gyro";
  // Tested 2026-11-22 on DJI Mini 4 Pro gimbal footage (no gyro data): optical-only made 2 of 3 clips shakier and
  // cropped ~2x. So optical mode only runs when explicitly asked for, and its result must be measured before use.
  if (mode === "optical" && !allowOptical) throw new Error("This clip has no gyro data (gimbal drones like the Mini 4 Pro don't record it). Gyroflow needs gyro data for reliable results; optical-only stabilization is an opt-in experiment.");
  if (mode === "optical") args.push("--ignore-file-motion");
  const t0 = Date.now();
  const code = await new Promise((resolve,reject) => {
    const p = spawn(gyroflow, args, { cwd: path.dirname(gyroflow), windowsHide: true,detached:process.platform!=='win32' });
    let launchError=null;const record=resource.session&&p.pid?resource.session.recordChild({kind:'native',pid:p.pid,identity:'gyro-render:'+p.pid+':'+Date.now()}):Promise.resolve(null);record.catch(error=>{launchError=error;p.kill()});
    // Cancelled from FUSION: stop Gyroflow now (the partial output is removed below).
    const cancel=()=>{if(process.platform==='win32')execFile('taskkill.exe',['/PID',String(p.pid),'/T','/F'],{windowsHide:true},()=>{});else{try{process.kill(-p.pid,'SIGTERM')}catch{p.kill()}}};
    signal?.addEventListener("abort",cancel,{once:true});
    if(signal?.aborted)cancel();
    p.once("close",()=>signal?.removeEventListener("abort",cancel));
    let buf = "";
    const tail = [];
    const onData = (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        tail.push(line);
        if (tail.length > 30) tail.shift();
        const pct = /(\d+(?:\.\d+)?)\s*%/.exec(line);
        if (pct) onProgress(Number(pct[1]));
      }
    };
    p.stdout.on("data", onData);
    p.stderr.on("data", onData);
    p.on("error",e=>{launchError=e;log(`Gyroflow failed to start: ${e.message}`)});
    p.on("close", async (c) => {
      try{const tracked=await record;if(tracked)await resource.session.settleChild(tracked,signal?.aborted?"canceled":c===0&&!launchError?"completed":"failed");}catch(error){reject(error);return;}
      if (c !== 0) log(tail.slice(-8).join("\n"));
      resolve(c);
    });
  });
  if (signal?.aborted) {
    await rm(out, { force: true }).catch(() => {});
    if(guard.error)throw guard.error;
    throw new Error("Cancelled.");
  }
  if (code !== 0 || !existsSync(out)) {
    await rm(out, { force: true }).catch(() => {});
    // A killed or crashed process exits with null / 0xFFFFFFFF on Windows: say so plainly.
    const crashed = code == null || code < 0 || code > 255;
    throw new Error(crashed ? "Gyroflow stopped unexpectedly (it crashed or was closed) before the clip was finished. The original is unchanged." : `Gyroflow couldn't render this clip (exit ${code}). The original is unchanged.`);
  }
  return { ok: true, out, bytes: statSync(out).size, seconds: Math.round((Date.now() - t0) / 1000), mode, preset, gyroflowVersion: path.basename(path.dirname(gyroflow)) };
  }finally{await guard.stop();}
}
