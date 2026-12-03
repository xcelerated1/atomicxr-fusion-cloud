#!/usr/bin/env node
/**
 * ATOMICXR FUSION Cloud processing worker (also runs on an office PC as a fallback).
 *
 * Runs next to a NodeODM node (OpenDroneMap's processing API). It only makes OUTBOUND requests: atomicxr.com
 * hands it FUSION Cloud jobs (small projects whose photos were uploaded online) and short-lived signed URLs,
 * so the machine needs no open ports and no storage credentials. Large projects use FUSION Desktop instead.
 *
 *   loop: claim job → download mapping photos → NodeODM task (init/upload/commit) → poll progress
 *         → download all.zip → package layers → signed uploads → finish (atomicxr.com verifies every file)
 *
 * Config: config.json next to this file (or FUSION_WORKER_CONFIG / env):
 *   { server, token, nodeodm, workDir, workerId, odmPython?, odmPath?, mode? ("cloud" | "office"), blender? }
 * With Blender on this computer (config "blender", FUSION_BLENDER, or found under D:/FUSION/Blender) it also takes
 * FUSION 3D Studio jobs: a Blender presentation pass over an existing model (../fusion-desktop/engine/blender).
 * Shared engine code: ../fusion-desktop/engine (same packaging/upload FUSION Desktop uses).
 */
import { spawn, spawnSync } from "node:child_process";
import { cloudLifecycle } from "./cloud/worker-lifecycle.mjs";
import {processVideoEdit} from "../fusion-desktop/engine/video/edit-worker.mjs";
import { resourceReport, processingConcurrency } from "../fusion-desktop/engine/worker-resources.mjs";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, statfsSync } from "node:fs";
import { copyFile, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gpuReport, gpuSampler, odmStage, prepareOdmGpu } from "../fusion-desktop/engine/gpu.mjs";
import { nodeodmRequest } from "../fusion-desktop/engine/nodeodm-client.mjs";
import { mappingFingerprint, readMappingCache, readMappingTask, sealMappingArchive, sealMappingOutputs } from "../fusion-desktop/engine/mapping-cache.mjs";
import { requestMappingCancellation, drainMappingCancellations } from "../fusion-desktop/engine/mapping-cancel.mjs";
import { recoverMappingSubmission, submitMappingTask } from "../fusion-desktop/engine/mapping-submit.mjs";
import { makeTiles } from "../fusion-desktop/engine/tiles.mjs";
import { packageOutputs, publishOutputs, rasterStats, unzip } from "../fusion-desktop/engine/outputs.mjs";
import { apiClient, download, pool, sleep, walk } from "../fusion-desktop/engine/util.mjs";
import { alignUpload, boundsCenter, decideJobHeights, heightTools, planJobHeights, referenceOffer, savePlan } from "../fusion-desktop/engine/worker-heights.mjs";
import { fetchPropertyReference } from "../fusion-desktop/engine/heights.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const cfgFile = process.env.FUSION_WORKER_CONFIG || path.join(here, "config.json");
const cfg = { server: "https://atomicxr.com", nodeodm: "http://127.0.0.1:3001", workDir: path.join(here, "jobs"), workerId: `worker-${process.env.COMPUTERNAME || os.hostname() || "pc"}`, pollSeconds: 30, mode: "office", ...(existsSync(cfgFile) ? JSON.parse(readFileSync(cfgFile, "utf8")) : {}) };
const ENV = { token: "FUSION_WORKER_TOKEN", server: "FUSION_SERVER", nodeodm: "FUSION_NODEODM", workDir: "FUSION_WORK_DIR", workerId: "FUSION_WORKER_ID", mode: "FUSION_WORKER_MODE", odmPython: "FUSION_ODM_PYTHON", odmPath: "FUSION_ODM_PATH", maxPhotos: "FUSION_MAX_PHOTOS", maxGB: "FUSION_MAX_GB", blender: "FUSION_BLENDER", only: "FUSION_ONLY" };
for (const [k, e] of Object.entries(ENV)) if (process.env[e]) cfg[k] = process.env[e];
if (!cfg.token) throw new Error("No worker token (config.json token or FUSION_WORKER_TOKEN)");

// Some shells set this; it stops .bat files from calling their neighbours (ODM's run.bat → winrun.bat), and NodeODM
// / ODM helpers started from here would inherit it.
delete process.env.NoDefaultCurrentDirectoryInExePath;

const log = (...a) => console.log(new Date().toISOString(), ...a);

/** Blender for FUSION 3D Studio: configured path, or the newest portable install under D:/FUSION/Blender. */
function findBlender() {
  if (cfg.blender) return existsSync(cfg.blender) ? cfg.blender : null;
  if (cfg.mode === "cloud") return null;
  for (const root of ["D:/FUSION/Blender", "C:/FUSION/Blender"]) {
    try {
      const dirs = readdirSync(root).filter((d) => /^blender-/i.test(d)).sort().reverse();
      for (const d of dirs) {
        const exe = path.join(root, d, process.platform === "win32" ? "blender.exe" : "blender");
        if (existsSync(exe)) return exe;
      }
    } catch {}
  }
  return null;
}
const BLENDER = findBlender();
/** Gyroflow for FUSION Video Studio jobs (office PC only; never the cloud container). */
function findGyroflowExe() {
  if (cfg.mode === "cloud") return null;
  if (cfg.gyroflow) return existsSync(cfg.gyroflow) ? cfg.gyroflow : null;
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
const GYROFLOW = findGyroflowExe();
function findVideoTools(){
 const suffix=process.platform==="win32"?".exe":"",runtime=process.resourcesPath&&path.join(process.resourcesPath,"video");
 const pairs=[[cfg.ffmpeg||process.env.FUSION_FFMPEG,cfg.ffprobe||process.env.FUSION_FFPROBE],runtime&&[path.join(runtime,"ffmpeg"+suffix),path.join(runtime,"ffprobe"+suffix)],process.platform==="win32"&&[path.resolve(here,"../fusion-mission/build/media-tools/node_modules/ffmpeg-static/ffmpeg.exe"),path.resolve(here,"../fusion-mission/build/media-tools/node_modules/ffprobe-static/bin/win32/x64/ffprobe.exe")],["ffmpeg","ffprobe"]];
 for(const pair of pairs){if(!pair||pair.some(p=>!p))continue;if(pair.every(exe=>spawnSync(exe,["-version"],{windowsHide:true,timeout:4000,stdio:"ignore"}).status===0))return {ffmpeg:pair[0],ffprobe:pair[1]};}return null;
}
const VIDEO_TOOLS=findVideoTools();
const VIDEO_BRAND=path.join(here,"../fusion-desktop/engine/video/editor-assets/brand.png");
const COMPARE_SCRIPT = path.join(here, "../fusion-desktop/engine/video/compare.py");
const STUDIO_SCRIPT = path.join(here, "../fusion-desktop/engine/blender/fusion_studio.py");
const request = apiClient(cfg);
const api = body => request({ ...body, workerProtocol: 2, ...(body.action === "claim" ? { resources: resourceReport(cfg) } : {}), ...(current && body.jobId === current.id ? { attempt: current.attempt } : {}) });

// Inside FUSION Desktop the worker runs as a utility process: tell the app when a job is running (so it can warn
// before quitting or a Windows shutdown), and hand a running job back to the queue when the app asks us to stop.
const parent = process.parentPort ?? null;
let current = null;
const lifecycle=cloudLifecycle({mode:process.env.FUSION_LIFECYCLE_MODE,runId:process.env.FUSION_WORKER_RUN_ID,workerId:cfg.workerId,idleSeconds:process.env.FUSION_WORKER_IDLE_SECONDS,report:body=>api({action:"cloud-lifecycle",...body})});
const tellParent = (m) => { try { parent?.postMessage(m); } catch {} };
let holdMapping = process.env.FUSION_HOLD_MAPPING === "1", claiming = false, holdRequest = null;
const mappingReservation = () => tellParent({ type: "mapping-reservation", request: holdRequest, held: holdMapping, claiming, active: Boolean(current && !["STUDIO", "VIDEO"].includes(current.type)) });
parent?.on("message", async (e) => {
  if (e?.data?.type === "hold-mapping") {
    if (holdMapping !== Boolean(e.data.on)) log(e.data.on ? "holding mapping jobs: this computer is processing a FUSION Desktop project" : "taking mapping jobs again");
    holdMapping = Boolean(e.data.on);
    holdRequest = e.data.request; mappingReservation();
    return;
  }
  if (e?.data?.type !== "stop") return;
  if (current) {
    log(`job ${current.id}: stopping (FUSION Desktop closing); it goes back in the queue`);
    await api({ action: "finish", jobId: current.id, ok: false, retryable: true, error: "Interrupted: FUSION Desktop was closed or the PC shut down. It runs again automatically the next time FUSION Desktop starts." }).catch(() => {});
  }
  tellParent({ type: "stopped" });
  process.exit(0);
});

async function odm(pathname, init = {}, policy = {}) {
  return nodeodmRequest(cfg.nodeodm, pathname, init, policy);
}

async function dirBytes(dir) {
  let t = 0;
  for (const f of await walk(dir)) try { t += statSync(f).size; } catch {}
  return t;
}

// ── one job ──────────────────────────────────────────────────────────────────
async function processJob(job, images, expectBounds) {
  const dir = path.join(cfg.workDir, job.id);
  const imgDir = path.join(dir, "images");
  await mkdir(imgDir, { recursive: true });
  const started = Date.now();
  let canceled = false;
  // Peak memory in use on this machine while the job runs (to size FUSION Cloud limits from real numbers).
  const baseUsed = os.totalmem() - os.freemem();
  let peakUsed = baseUsed;
  // Peak disk in use on the work filesystem (cloud containers have 10 GiB): measured, so limits come from data.
  const diskUsed = () => { try { const st = statfsSync(cfg.workDir); return (st.blocks - st.bfree) * st.bsize; } catch { return 0; } };
  const baseDisk = diskUsed();
  let peakDisk = baseDisk;
  const memTimer = setInterval(() => { peakUsed = Math.max(peakUsed, os.totalmem() - os.freemem()); peakDisk = Math.max(peakDisk, diskUsed()); }, 5000);
  let sampler = null; // GPU use while the mapping engine runs (office PC)
  const tools = heightTools(cfg);
  let plan = null; // checked height reference and alignment decision (engine/worker-heights.mjs), saved with the job
  let activeUuid = null;
  const cancelTask = async () => {
    if (!activeUuid) return;
    await requestMappingCancellation({ workDir: cfg.workDir, jobId: job.id, uuid: activeUuid, engine: cfg.nodeodm });
    await drainMappingCancellations(cfg.workDir, { log });
  };
  const progress = async (p, stage, extra = {}) => {
    const r = await api({ action: "progress", jobId: job.id, progress: p, stage, ...extra }).catch(() => ({}));
    if (r.canceled) canceled = true;
    return !canceled;
  };
  const enginePolicy = { shouldStop: () => canceled, onWait: () => progress(13, "Waiting for the mapping engine to reconnect") };
  try {
    log(`job ${job.id}: ${images.length} photos, preset ${job.preset}`);
    // Crash recovery: if the mapping engine already has this job's task (running or finished), attach to it
    // instead of starting hours of processing again.
    const name = `atomicxr-${job.id}`;
    const taskFile = path.join(dir, "nodeodm-task.txt");
    const fingerprint = mappingFingerprint(job, images);
    let cache = await readMappingCache(dir, fingerprint, log);
    const previousTask = await readMappingTask(dir);
    const compatible = !previousTask || previousTask.fingerprint === fingerprint;
    if (!compatible) {
      await requestMappingCancellation({ workDir: cfg.workDir, jobId: job.id, uuid: previousTask.uuid, engine: cfg.nodeodm });
      if ((await drainMappingCancellations(cfg.workDir, { log })).pending) throw Object.assign(new Error("Waiting for the prior mapping task to stop before processing changed inputs"), { nodeodm: true, transient: true, readOnly: true });
    }
    let uuid = cache?.uuid ?? null, info = cache?.info, gpuSetup = null, cpuFallback = false, uploadResume = null;
    activeUuid = uuid;
    const outDir = path.join(dir, "out"), zip = path.join(dir, "all.zip");
    if (existsSync(path.join(dir, "heights-plan.json"))) plan = await planJobHeights({ dir, imgDir, api, jobId: job.id, tools, log });
    if (!cache) {
      if (compatible && (previousTask?.uuid || existsSync(taskFile))) {
        const saved = previousTask?.uuid || readFileSync(taskFile, "utf8").trim();
        activeUuid = saved; // Cancellation can arrive while this first status read is offline.
        const i = await odm(`/task/${saved}/info`, {}, enginePolicy).catch(error => { if (error.notFound) return null; throw error; });
        if (i && (i.uuid !== saved || i.name !== name)) throw Object.assign(new Error("Mapping task ownership does not match this job; existing files retained"), { retryable: false });
        if (i && [10, 20, 40].includes(i.status?.code) && i.imagesCount === images.length) uuid = saved;
        else if (!i && previousTask?.submission) uploadResume = await recoverMappingSubmission(odm, previousTask, fingerprint);
        activeUuid = uuid;
      }
      // Office PC: dense reconstruction on the NVIDIA GPU when there is one (engine/gpu.mjs); NodeODM runs the same ODM.
      gpuSetup = cfg.mode === "office" ? prepareOdmGpu(cfg.odmPath, { log }) : null;
      if (uuid) {
        log(`job ${job.id}: reusing mapping-engine task ${uuid}`);
        await progress(13, "Resuming in the mapping engine", { log: `NodeODM task ${uuid} (resumed)` });
      } else {
        let done = 0;
        await pool(images, 4, async (im) => {
          await download(im.url, path.join(imgDir, im.name), im.bytes);
          if (++done % 10 === 0 || done === images.length) await progress(Math.round((done / images.length) * 12), `Downloading photos ${done}/${images.length}`);
        });
        if (canceled) return { canceled: true };

        // True heights (engine/worker-heights.mjs): the property's reference capture or USGS lidar for these photos,
        // checked; fetched now because cloud containers delete the photos once the engine has them. NodeODM aligns the
        // reconstruction to an uploaded file named align.laz (6-DOF, OpenDroneMap --align); the result is checked after.
        await progress(12, "Getting the height reference (property reference / USGS lidar)");
        plan = await planJobHeights({ dir, imgDir, api, jobId: job.id, tools, expectBounds, log });
        const align = alignUpload(plan);
        plan.submittedAlign = Boolean(align);
        await savePlan(dir, plan);
        if (align) await copyFile(align, path.join(imgDir, "align.laz"));

        // NodeODM task: options are ODM's own names.
        // In the cloud container disk is small (10 GiB): let ODM delete heavy intermediate files as it goes.
        // Office PC with OpenDroneMap's Python: map tiles are made by FUSION afterwards at the useful depth (Stage 4);
        // the cloud image keeps OpenDroneMap's own tiles.
        const fusionTiles = Boolean(cfg.odmPython) && Boolean(job.options?.tiles);
        const opts = { ...(job.options || {}), "max-concurrency": processingConcurrency(resourceReport(cfg), job.options?.["max-concurrency"]), ...(cfg.mode === "cloud" ? { "optimize-disk-space": true } : {}), ...(fusionTiles ? { tiles: false } : {}) };
        const options = Object.entries(opts).map(([k, value]) => ({ name: k, value }));
        await odm("/info", {}, enginePolicy);
        // Only the current job manifest, never stale cache files (+ the checked alignment reference).
        const names = [...images.map(im => im.name), ...(plan.submittedAlign ? ["align.laz"] : [])];
        try {
          uuid = await submitMappingTask({ odm, dir, fingerprint, name, options, names, imgDir, resume: uploadResume,
            onIdentity: id => { activeUuid = id; }, shouldStop: () => canceled,
            onUpload: id => progress(13, "Sending photos to the mapping engine", { log: `NodeODM task ${id}` }) });
        } catch (error) { if (canceled) { await cancelTask(); return { canceled: true }; } throw error; }
        // The engine has its own copy now.
        if (cfg.mode === "cloud") await rm(imgDir, { recursive: true, force: true }).catch(() => {});
      }

      sampler = cfg.mode === "office" ? gpuSampler() : null;
      for (;;) {
        await sleep(15_000);
        info = await odm(`/task/${uuid}/info`, {}, enginePolicy);
        const code = info.status?.code;
        if (info.uuid !== uuid || info.name !== name || info.imagesCount !== images.length || ![10, 20, 30, 40, 50].includes(code)) throw new Error("The mapping engine returned a mismatched or incomplete task status");
        const out = await odm(`/task/${uuid}/output?line=-40`, {}, { retryForMs: 0, timeoutMs: 10000 }).catch(() => []);
        if (sampler && Array.isArray(out)) {
          const st = odmStage(out);
          if (st) sampler.stage(st);
          if (out.some((l) => /OpenMVS failed with GPU/i.test(l))) cpuFallback = true;
        }
        await progress(15 + Math.round((info.progress || 0) * 0.7), code === 10 ? "Queued in the mapping engine" : `Processing (${Math.round(info.progress || 0)}%)`, { log: Array.isArray(out) ? out.join("\n") : "" });
        if (canceled) {
          await cancelTask();
          return { canceled: true };
        }
        if (code === 40) break;
        if (code === 30 || code === 50) {
          const tail = await odm(`/task/${uuid}/output?line=-25`).catch(() => []);
          throw Object.assign(new Error(`Mapping engine failed: ${info.status?.errorMessage || (Array.isArray(tail) ? tail.slice(-6).join(" | ") : "unknown")}`), { retryable: false });
        }
      }

      await progress(86, "Downloading results");
      if (existsSync(zip)) await rename(zip, path.join(dir, `unconfirmed-${Date.now()}-${randomUUID()}.zip`));
      await download(`${cfg.nodeodm}/task/${uuid}/download/all.zip`, zip);
      cache = await sealMappingArchive({ dir, fingerprint, uuid, info, python: cfg.odmPython || "python3", odmPath: cfg.odmPath });
    }
    if (cache.phase !== "outputs") {
      // Free the engine only after a durable, CRC-checked local archive; free the archive only after hashed artifacts.
      if (cfg.mode === "cloud") await odm("/task/remove", { method: "POST", body: new URLSearchParams({ uuid }) }).catch((e) => log("task remove failed:", e.message));
      if (existsSync(outDir)) await rename(outDir, path.join(dir, `previous-out-${Date.now()}-${randomUUID()}`));
      await mkdir(outDir, { recursive: true });
      await unzip(zip, outDir, log);
      cache = await sealMappingOutputs(dir, cache);
      if (cfg.mode === "cloud") await rm(zip, { force: true }).catch(() => {});
    } else log(`job ${job.id}: resuming verified local mapping artifacts`);

    // Heights (engine/worker-heights.mjs): check the alignment / measure the height shift before anything is packaged.
    // A rejected alignment is never published: its results are discarded and the job is processed again without it.
    if (!plan) plan = await planJobHeights({ dir, imgDir, api, jobId: job.id, tools, expectBounds, log });
    else if (tools && !(plan.submittedAlign && !plan.alignRejected)) {
      // Not aligned to anything: each publishing attempt uses the property's current reference for the height check.
      plan = { ...plan, prop: await fetchPropertyReference({ api, jobId: job.id, dir: path.join(dir, "property_ref"), near: boundsCenter(expectBounds), log }) };
    }
    await progress(87, plan.prop?.ok ? "Lining up with the property's reference capture" : "Checking heights against USGS lidar");
    const heights = await decideJobHeights({ dataset: outDir, plan, tools, log: (m) => log(`job ${job.id}: ${m}`) });
    if (heights.status === "align-rejected") {
      log(`job ${job.id}: alignment rejected (${heights.why}); processing again without it`);
      await progress(15, "Alignment rejected: processing again without it", { log: heights.why });
      await savePlan(dir, { ...plan, alignRejected: heights.why, submittedAlign: false });
      for (const f of ["mapping-results.json", "all.zip", "out", "nodeodm-task.txt"]) await rm(path.join(dir, f), { recursive: true, force: true }).catch(() => {});
      await odm("/task/remove", { method: "POST", body: new URLSearchParams({ uuid }) }).catch(() => {});
      sampler?.stop(); sampler = null;
      clearInterval(memTimer);
      return processJob(job, images, expectBounds);
    }

    const stats = (f, preview) => rasterStats(f, { python: cfg.odmPython, odmPath: cfg.odmPath, workDir: cfg.workDir, log, preview });
    if (cfg.odmPython && job.options?.tiles) {
      await progress(87, "Making map tiles");
      await makeTiles({ dataset: outDir, python: cfg.odmPython, odmPath: cfg.odmPath, workDir: path.join(outDir, "fusion_previews"), concurrency: processingConcurrency(resourceReport(cfg)), log });
    }
    const { layers, files } = await packageOutputs(outDir, expectBounds, stats, { cloudPreview: true, odmPath: cfg.odmPath, python: cfg.odmPython, log, heights });
    // Stage 3: a property without a reference offers this capture's thinned, height-corrected cloud; the server decides.
    const offer = await referenceOffer({ heights, plan, files, layers, tools, workDir: path.join(outDir, "fusion_previews") }).catch((e) => (log("reference offer failed:", e.message), null));
    if (offer) files.push(offer.file);
    const referenceExtra = offer?.extra ?? {};
    const workBytes = await dirBytes(dir);
    await publishOutputs({
      api,
      jobId: job.id,
      layers,
      files,
      log,
      extra: referenceExtra,
      onProgress: (sent, total) => progress(88 + Math.round((sent / total) * 10), `Uploading results ${sent}/${total}`),
      usage: {
        seconds: Math.round((Date.now() - started) / 1000),
        photos: images.length,
        photoBytes: images.reduce((t, im) => t + (im.bytes || 0), 0),
        outputFiles: files.length,
        odmVersion: info?.odmVersion ?? null,
        gpu: sampler ? gpuReport(gpuSetup, await sampler.stop(), { cpuFallback }) : null,
        processingTimeMs: info?.processingTime ?? null,
        runner: cfg.mode,
        workerId: cfg.workerId,
        peakMemGB: +((peakUsed - baseUsed) / 1024 ** 3).toFixed(2),
        peakDiskGB: +((peakDisk - baseDisk) / 1024 ** 3).toFixed(2),
        workDirGB: +(workBytes / 1024 ** 3).toFixed(2),
        cpus: os.cpus().length,
      },
    });
    log(`job ${job.id}: done, ${layers.length} layers, ${files.length} files (verified by atomicxr.com)`);
    if (!cfg.keepJobFiles) await rm(dir, { recursive: true, force: true }).catch(() => {});
    await odm("/task/remove", { method: "POST", body: new URLSearchParams({ uuid }) }).catch(() => {});
    await rm(taskFile, { force: true });
    return { ok: true };
  } catch (error) {
    if (!canceled) throw error;
    await cancelTask();
    return { canceled: true };
  } finally {
    clearInterval(memTimer);
    sampler?.stop();
  }
}

// ── FUSION Video Studio job (Gyroflow) ─────────────────────────────────────────
async function processVideo(job, sources) {
  if(job.options?.op==="edit"){if(!VIDEO_TOOLS)throw Error("Video rendering tools are not available.");return processVideoEdit(job,sources,{cfg,api,...VIDEO_TOOLS,logo:VIDEO_BRAND,log});}
  const g = await import("../fusion-desktop/engine/video/gyroflow.mjs");
  const { createHash } = await import("node:crypto");
  const { createReadStream } = await import("node:fs");
  const { execFile } = await import("node:child_process");
  const dir = path.join(cfg.workDir, job.id);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const o = job.options || {};
  let canceled = false;
  const progress = async (p, stage, extra = {}) => {
    const r = await api({ action: "progress", jobId: job.id, progress: p, stage, ...extra }).catch(() => ({}));
    if (r.canceled) canceled = true;
    return !canceled;
  };
  const sha = (f) => new Promise((res, rej) => { const h = createHash("sha256"); createReadStream(f).on("data", (d) => h.update(d)).on("end", () => res(h.digest("hex"))).on("error", rej); });
  // compare.py may sit inside FUSION Desktop's app archive: Python needs a real file.
  const compare = path.join(dir, "compare.py");
  await writeFile(compare, readFileSync(COMPARE_SCRIPT));
  const py = cfg.odmPython;
  const runPy = (args) => new Promise((res) => {
    const bat = /\.bat$/i.test(py ?? "");
    execFile(bat ? "cmd.exe" : py, bat ? ["/d", "/c", py, compare, ...args] : [compare, ...args], { timeout: 1_800_000, maxBuffer: 8 << 20, env: { ...process.env, ODM_PATH: cfg.odmPath ?? process.env.ODM_PATH ?? "" }, windowsHide: true }, (e, out) => res(e ? null : out));
  });
  const files = [];
  const results = [];
  let n = 0;
  for (const src of sources) {
    n++;
    const base = Math.round(((n - 1) / sources.length) * 90);
    const local = path.join(dir, `${src.fileId}${path.extname(src.name) || ".mp4"}`);
    await progress(base + 2, `Downloading original ${n}/${sources.length} (${src.name})`);
    try {
      await download(src.url, local, src.bytes || undefined, src.headers);
      const motion = await g.inspectMotion(local, { gyroflow: GYROFLOW, workDir: dir });
      if (!motion.hasMotion && !o.allowOptical) {
        results.push({ fileId: src.fileId, status: "skipped", reason: "No gyro data in the file: left as shot (optical-only stabilization wasn't requested).", motion });
        continue;
      }
      await progress(base + 10, `Stabilizing ${n}/${sources.length} (${motion.hasMotion ? `gyro: ${motion.source ?? "detected"}` : "optical, experimental"})`);
      const outDir = path.join(dir, "out", src.fileId);
      const outFile = path.join(outDir, "stabilized.mp4");
      const ac = new AbortController();
      // "master+web": a full-resolution master (archive / editing / download) AND a 1080p viewing copy, kept separate.
      const both = o.preset === "master+web";
      let master = null;
      if (both) {
        const mf = path.join(outDir, "master.mp4");
        const rMaster = await g.stabilize(local, mf, { gyroflow: GYROFLOW, preset: "master", motion, allowOptical: Boolean(o.allowOptical), signal: ac.signal, onProgress: (p) => void progress(base + 10 + Math.round((p / 100) * (35 / sources.length)), `Master ${n}/${sources.length}: ${Math.round(p)}%`).then((go) => go || ac.abort()) });
        master = { file: mf, bytes: rMaster.bytes, seconds: rMaster.seconds };
      }
      const r = await g.stabilize(local, outFile, { gyroflow: GYROFLOW, preset: both ? "web-1080" : o.preset, motion, allowOptical: Boolean(o.allowOptical), signal: ac.signal, onProgress: (p) => void progress(base + 10 + (both ? Math.round(35 / sources.length) : 0) + Math.round((p / 100) * ((both ? 35 : 70) / sources.length)), `${both ? "Viewing copy" : "Stabilizing"} ${n}/${sources.length}: ${Math.round(p)}%`).then((go) => go || ac.abort()) });
      await progress(base + 80 / sources.length, `Measuring before/after ${n}/${sources.length}`);
      const out = await runPy([local, outFile, outDir]);
      const metrics = out ? JSON.parse(String(out).trim().split("\n").pop()) : null;
      const rel = (f) => `video/${src.fileId}/${f}`;
      files.push([rel("stabilized.mp4"), outFile]);
      if (master) files.push([rel("master.mp4"), master.file]);
      if (existsSync(path.join(outDir, "compare.jpg"))) files.push([rel("compare.jpg"), path.join(outDir, "compare.jpg")]);
      if (existsSync(path.join(outDir, "thumb.jpg"))) files.push([rel("thumb.jpg"), path.join(outDir, "thumb.jpg")]);
      results.push({ fileId: src.fileId, status: "ok", motion, mode: r.mode, preset: r.preset, gyroflow: r.gyroflowVersion, seconds: r.seconds, metrics, out: rel("stabilized.mp4"), compare: existsSync(path.join(outDir, "compare.jpg")) ? rel("compare.jpg") : null, thumb: existsSync(path.join(outDir, "thumb.jpg")) ? rel("thumb.jpg") : null, bytes: statSync(outFile).size, sha256: await sha(outFile), master: master ? { out: rel("master.mp4"), bytes: master.bytes, sha256: await sha(master.file), seconds: master.seconds } : null });
    } catch (e) {
      results.push({ fileId: src.fileId, status: "failed", reason: String(e.message).slice(0, 300) });
    } finally {
      await rm(local, { force: true }).catch(() => {});
    }
    if (canceled) return { canceled: true };
  }
  // Every clip failed: that's a failed job (retried once by the server), never a quiet "success".
  if (!results.some((r) => r.status === "ok" || r.status === "skipped")) throw Object.assign(new Error(`Video Studio: every clip failed. ${results.map((r) => r.reason).filter(Boolean).slice(0, 3).join(" | ")}`), { retryable: true });
  if (!files.length) {
    await api({ action: "finish", jobId: job.id, ok: true, layers: [], usage: {}, video: { results } });
  } else {
    await publishOutputs({ api, jobId: job.id, layers: [], files, extra: { video: { results } }, log, onProgress: (sent, total) => progress(92 + Math.round((sent / total) * 6), `Uploading ${sent}/${total}`), usage: { files: sources.length, ok: results.filter((r) => r.status === "ok").length, runner: cfg.mode, workerId: cfg.workerId } });
  }
  log(`video job ${job.id}: ${results.map((r) => r.status).join(", ")}`);
  if (!cfg.keepJobFiles) await rm(dir, { recursive: true, force: true }).catch(() => {});
  return { ok: true };
}

// ── FUSION 3D Studio job (Blender) ─────────────────────────────────────────────
async function processStudio(job, source) {
  const dir = path.join(cfg.workDir, job.id);
  const out = path.join(dir, "out");
  await rm(dir, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  const started = Date.now();
  let canceled = false;
  const progress = async (p, stage, extra = {}) => {
    const r = await api({ action: "progress", jobId: job.id, progress: p, stage, ...extra }).catch(() => ({}));
    if (r.canceled) canceled = true;
    return !canceled;
  };
  if (job.options?.sourceModelKey && job.options.sourceModelKey !== source.fileKey) throw Error("Source model changed after Studio views were queued");
  if (job.options?.sourceModelVersion && job.options.sourceModelVersion !== source.modelVersion) throw Error("Model object generation changed after queueing");
  const input = path.join(dir, "source.glb");
  await progress(3, `Downloading the 3D model (${source.title ?? "model"})`);
  await download(source.url, input, source.bytes || undefined);
  // The script may sit inside FUSION Desktop's app archive: Blender needs a real file, so copy it next to the job.
  const script = path.join(dir, "fusion_studio.py");
  await writeFile(script, readFileSync(STUDIO_SCRIPT));
  const contextHelper = path.join(path.dirname(STUDIO_SCRIPT), "fusion_context.py");
  if (existsSync(contextHelper)) await writeFile(path.join(dir, "fusion_context.py"), readFileSync(contextHelper));
  const o = job.options || {};
  const jobFile = path.join(dir, "job.json");
  await writeFile(jobFile, JSON.stringify({ ...o, input, outDir: out }, null, 1));
  const frames = Math.round((o.video?.seconds || 12) * (o.video?.fps || 30));
  const lines = [];
  const errs = [];
  let lastFrame = null;
  const code = await new Promise((resolve) => {
    const p = spawn(BLENDER, ["-b", "--factory-startup", "-P", script, "--", jobFile], { cwd: dir, windowsHide: true });
    let buf = "";
    let last = 0;
    const onData = (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        if (line.startsWith("[fusion-studio]")) lines.push(line);
        else if (/Traceback|Error|EXCEPTION|out of memory|failed/i.test(line)) errs.push(line.slice(0, 300));
        const fr = /^Fra:(\d+)/.exec(line);
        if (fr) lastFrame = Number(fr[1]);
        const now = Date.now();
        if (now - last < 10_000) continue;
        const fra = /^Fra:(\d+)/.exec(line);
        const step = /^\[fusion-studio\] (\w+)/.exec(line);
        const stage = fra ? `Rendering video frame ${fra[1]}/${frames}` : step ? `3D Studio: ${step[1]}` : null;
        if (!stage) continue;
        last = now;
        progress(fra ? 30 + Math.round((Number(fra[1]) / frames) * 55) : 15, stage, { log: lines.slice(-30).join("\n") }).then((go) => {
          if (!go) p.kill();
        });
      }
    };
    p.stdout.on("data", onData);
    p.stderr.on("data", onData);
    p.on("error", (e) => {
      lines.push(`Blender failed to start: ${e.message}`);
      resolve(-1);
    });
    p.on("close", resolve);
  });
  if (canceled) return { canceled: true };
  // A crash can be transient (GPU driver, memory): the server retries once (maxAttempts 2), then reports the error.
  if (code !== 0) {
    const where = lastFrame ? `while rendering frame ${lastFrame}/${frames}` : lines.length ? `after "${lines.at(-1).replace("[fusion-studio] ", "").split(" ")[0]}"` : "while starting";
    const msg = errs.length
      ? `Blender failed ${where}: ${errs.slice(-3).join(" | ")}`
      : `Blender stopped unexpectedly ${where} (exit ${code}) without an error message: it crashed (graphics driver or memory) or was closed.`;
    throw Object.assign(new Error(msg), { retryable: true });
  }
  const report = JSON.parse(readFileSync(path.join(out, "report.json"), "utf8"));
  const has = (n) => existsSync(path.join(out, n));
  const files = [];
  const add = (rel, name) => {
    if (has(name)) files.push([rel, path.join(out, name)]);
  };
  const stills = readdirSync(out).filter((n) => /^still_\d+\.jpg$/.test(n)).sort();
  add("model/model_web.glb", "model_web.glb");
  add("model/preview.jpg", stills[0] ?? "plan.jpg");
  add("video/flythrough.mp4", "flythrough.mp4");
  stills.forEach((n) => add(`video/${n}`, n));
  add("video/plan.jpg", "plan.jpg");
  add("video/report.json", "report.json");
  const size = (rel) => {
    const f = files.find(([r]) => r === rel);
    return f ? statSync(f[1]).size : null;
  };
  const clean = report.steps?.find((x) => x.step === "clean") ?? {};
  const studio = {
    facesIn: report.facesIn,
    facesOut: report.facesOut,
    fragmentsRemoved: clean.fragments_removed ?? null,
    fragmentFacesRemoved: clean.fragment_faces_removed ?? null,
    blender: report.blender,
    seconds: report.seconds,
    camera: report.camera,
    planView: report.planView ?? null,
    offsetBlender: report.offsetBlender,
    sourceLayerId: o.sourceLayerId, sourceModelKey: source.fileKey ?? null,
    target: o.target ?? null,
    radius: o.radius ?? null,
    label: o.label ?? null,
  };
  studio.coverage = report.coverage ?? null;
  const what = o.label || (o.target ? "selected building" : "whole site");
  const layers = [];
  const mode = o.mode || "present";
  let extra = {};
  if (mode === "inspect") {
    // Evidence about the SOURCE model (coverage + plan + two looks): attached to it, no new outputs.
    files.length = 0;
    add("inspect/plan.jpg", "plan.jpg");
    stills.forEach((n) => add(`inspect/${n}`, n));
    if (report.web) add("inspect/model_web.glb", "model_web.glb");
    const web = report.web && size("inspect/model_web.glb") ? { file: "inspect/model_web.glb", bytes: report.web.bytes, faces: report.web.faces, facesFull: report.web.facesFull } : null;
    extra = { studio: { mode, sourceLayerId: o.sourceLayerId, coverage: report.coverage ?? null, facesIn: report.facesIn, blender: report.blender, plan: "inspect/plan.jpg", stills: stills.map((n) => `inspect/${n}`), web, planView: report.planView ?? null } };
  } else if (mode === "views") {
    files.length = 0;
    const views = report.views ?? [];
    for (const v of views) add(v.file, v.file);
    add("video/tour.mp4", "tour.mp4");
    add("video/still_1.jpg", "still_1.jpg");
    if (size("video/tour.mp4"))
      layers.push({ kind: "FLYTHROUGH", title: `Tour flythrough (${o.label || "saved views"})`, file: "video/tour.mp4", fileBytes: size("video/tour.mp4"), meta: { studio: { ...studio, mode, tourId: o.tourId ?? null }, tourId: o.tourId ?? null, preview: "video/still_1.jpg", seconds: report.tourVideo?.seconds, width: o.video?.width ?? 1920, height: o.video?.height ?? 1080, stills: [] } });
    extra = { studio: { mode, sourceLayerId: o.sourceLayerId, sourceModelKey: source.fileKey ?? null, sourceModelVersion: source.modelVersion ?? null, views } };
  }
  if (mode === "present" && o.quality !== "preview" && size("model/model_web.glb")) layers.push({ kind: "MODEL_3D", title: `3D Studio model (${what}, web/TV)`, file: "model/model_web.glb", fileBytes: size("model/model_web.glb"), meta: { studio, preview: "model/preview.jpg", format: "glb" } });
  if (mode === "present" && size("video/flythrough.mp4"))
    layers.push({
      kind: "FLYTHROUGH",
      title: `${o.video?.path === "flyin" ? "Fly-in" : o.video?.path === "reveal" ? "Overview reveal" : "Orbit"} video (${what})${o.quality === "preview" ? " · quick preview" : o.quality === "high" ? " · high quality" : ""}`,
      file: "video/flythrough.mp4",
      fileBytes: size("video/flythrough.mp4"),
      meta: { studio, preview: `video/${stills[0] ?? "plan.jpg"}`, seconds: o.video?.seconds, fps: o.video?.fps, width: o.video?.width, height: o.video?.height, stills: stills.map((n) => `video/${n}`) },
      downloads: [
        ...stills.map((n, i) => ({ file: `video/${n}`, name: `still-${i + 1}.jpg`, bytes: size(`video/${n}`), format: "jpg" })),
        ...(size("video/plan.jpg") ? [{ file: "video/plan.jpg", name: "plan-view.jpg", bytes: size("video/plan.jpg"), format: "jpg" }] : []),
      ],
    });
  if (!layers.length && mode === "present") throw Object.assign(new Error("Blender finished but produced no model or video."), { retryable: false });
  if (!files.length) throw Object.assign(new Error("Blender finished but produced nothing to upload."), { retryable: false });
  await publishOutputs({
    api,
    jobId: job.id,
    layers,
    files,
    extra,
    log,
    onProgress: (sent, total) => progress(88 + Math.round((sent / total) * 10), `Uploading results ${sent}/${total}`),
    usage: { seconds: Math.round((Date.now() - started) / 1000), blender: report.blender, renderSeconds: report.seconds, outputFiles: files.length, runner: cfg.mode, workerId: cfg.workerId },
  });
  log(`studio job ${job.id}: done, ${layers.length} layers`);
  if (!cfg.keepJobFiles) await rm(dir, { recursive: true, force: true }).catch(() => {});
  return { ok: true };
}

async function main() {
  await lifecycle.started();
  await mkdir(cfg.workDir, { recursive: true });
  log(`FUSION worker ${cfg.workerId} (${cfg.mode}) → ${cfg.server}, NodeODM ${cfg.nodeodm}`);
  const info = await odm("/info").catch((e) => ({ error: e.message }));
  log("NodeODM:", JSON.stringify(info));
  log(BLENDER ? `Blender: ${BLENDER} (3D Studio jobs enabled)` : "Blender: not installed (3D Studio jobs go to another computer)");
  log(GYROFLOW ? `Gyroflow: ${GYROFLOW} (Video Studio jobs enabled)` : "Gyroflow: not installed (Video Studio jobs go to another computer)");
  for (;;) {
    const cancellations = await drainMappingCancellations(cfg.workDir, { log });
    if (cancellations.pending) {
      log("Waiting for prior mapping cancellation confirmation before taking another job");
      await sleep(cfg.pollSeconds * 1000);
      continue;
    }
    let claim;
    try {
      claiming = true; mappingReservation();
      // Optional capacity (the Bunny container sets it; the office PC takes any size).
      claim = await api({ action: "claim", engine: `NodeODM ${info.version ?? "?"} / ODM ${info.engineVersion ?? "?"}`, maxPhotos: Number(cfg.maxPhotos) || undefined, maxGB: Number(cfg.maxGB) || undefined, caps: [...(BLENDER ? ["blender", "annotation-anchor-v1"] : []), ...(GYROFLOW ? ["gyroflow"] : []), ...(VIDEO_TOOLS ? ["video-editor-v1"] : [])], only: cfg.only || (holdMapping ? "studio" : undefined) });
    } catch (e) {
      claiming = false; mappingReservation();
      log("claim failed:", e.message);
      if(await lifecycle.idle()){await lifecycle.exiting();return;}
      await sleep(cfg.pollSeconds * 1000);
      continue;
    }
    if (!claim.job) {
      claiming = false; mappingReservation();
      const idleExpired=await lifecycle.idle();if (process.argv.includes("--once")||idleExpired){await lifecycle.exiting();return;}
      await sleep(cfg.pollSeconds * 1000);
      continue;
    }
    current = claim.job;
    await lifecycle.claimed(current);
    claiming = false; mappingReservation();
    tellParent({ type: "busy", jobId: claim.job.id, captureId: claim.job.captureId ?? null, at: Date.now() });
    for (;;) {
      try {
        const r = claim.job.type === "STUDIO" ? await processStudio(claim.job, claim.source) : claim.job.type === "VIDEO" ? await processVideo(claim.job, claim.sources ?? []) : await processJob(claim.job, claim.images, claim.expectBounds ?? null);
        if (r.canceled) log(`job ${claim.job.id}: canceled`);
      } catch (e) {
        if (e.nodeodm && e.transient && e.readOnly) {
          log(`job ${claim.job.id}: mapping engine unavailable; retaining the current task for automatic reconnection`);
          await sleep(cfg.pollSeconds * 1000);
          continue;
        }
        log(`job ${claim.job.id} failed:`, e.message);
        await api({ action: "finish", jobId: claim.job.id, ok: false, error: e.message, retryable: e.retryable !== false }).catch(() => {});
      }
      break;
    }
    current = null;
    await lifecycle.settled();
    mappingReservation();
    tellParent({ type: "idle", at: Date.now() });
    if (process.argv.includes("--once")){await lifecycle.exiting();return;}
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
