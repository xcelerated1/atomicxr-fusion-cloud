/**
 * Run OpenDroneMap directly (no NodeODM) on a project folder — what FUSION Desktop uses for large jobs.
 *   <projectPath>/<name>/images/*.JPG   (hard links to the project's Originals: no second copy on disk)
 * ODM keeps every stage's output in that folder and skips stages that already finished, so running the
 * same command again resumes after a crash, a reboot or a cancel. rerunAll starts over.
 */
import { spawn, execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { writeFile,realpath } from "node:fs/promises";
import path from "node:path";
import{startStorageGuard}from"./resource-lifecycle.mjs";
import{estimateOdmWorkspace}from"./odm-resource-estimate.mjs";
import { gpuReport, gpuSampler, odmStage, prepareOdmGpu } from "./gpu.mjs";
import { inspectOdmImageCache, recordOdmImageCacheStart, confirmOdmImageCache } from "./odm-cache-policy.mjs";

/** ODM's pipeline stages and roughly where each sits in a typical run (for the progress bar). */
export const STAGES = [
  ["dataset", 2, "Reading photos"],
  ["split", 4, "Planning"],
  ["merge", 5, "Planning"],
  ["opensfm", 6, "Matching photos and solving camera positions"],
  ["openmvs", 38, "Building the dense point cloud"],
  ["odm_filterpoints", 58, "Cleaning the point cloud"],
  ["odm_meshing", 61, "Building the 3D mesh"],
  ["mvs_texturing", 66, "Texturing the 3D model"],
  ["odm_georeferencing", 75, "Georeferencing"],
  ["odm_dem", 80, "Making elevation models"],
  ["odm_orthophoto", 87, "Making the 2D map"],
  ["odm_report", 94, "Writing the processing report"],
  ["odm_postprocess", 97, "Finishing (tiles, exports)"],
];

/** Preset options ({ dsm: true, "pc-quality": "medium", … }) → ODM command-line flags. */
export function odmArgs(options = {}) {
  const a = [];
  for (const [k, v] of Object.entries(options)) {
    if (!/^[a-z0-9-]+$/.test(k) || v === false || v == null || v === "") continue;
    if (v === true || v === "true") a.push(`--${k}`);
    else if (/^[\w.:\\/-]+$/.test(String(v))) a.push(`--${k}`, String(v)); // plain values and plain-character paths (--align)
  }
  return a;
}

/**
 * OpenSfM's C++ code can't open paths with non-English characters (and some steps dislike spaces), so ODM always
 * runs through a plain-ASCII directory junction to the project's Processing folder: <drive>\FUSION-runs\<key>.
 * Junctions need no admin rights; removing one later never touches the folder it points to.
 */
export async function asciiPath(target, key) {
  if (/^[A-Za-z]:\\[\x21-\x7e\\]*$/.test(target) && !/\s/.test(target)) return { path: target, release: async () => {} };
  const { lstat, mkdir, readlink, symlink, unlink } = await import("node:fs/promises");
  const drives = [path.parse(target).root, path.parse(process.env.LOCALAPPDATA ?? "C:\\").root, "C:\\"];
  for (const d of [...new Set(drives)]) {
    const base = path.join(d, "FUSION-runs");
    const j = path.join(base, key.replace(/[^\w-]/g, "_"));
    try {
      await mkdir(base, { recursive: true });
      const st = await lstat(j).catch(() => null);
      if (st) {
        const to = await readlink(j).catch(() => "");
        if (path.resolve(to) !== path.resolve(target)) await unlink(j);
      }
      if (!(await lstat(j).catch(() => null))) await symlink(target, j, "junction");
      return {
        path: j,
        release: async () => {
          const s = await lstat(j).catch(() => null);
          if (s?.isSymbolicLink()) await unlink(j).catch(() => {});
        },
      };
    } catch {}
  }
  throw new Error(`Couldn't make a plain-character path for processing ${target}. Move the project to a folder without special characters.`);
}

export function odmInstalled(odmPath) {
  return Boolean(odmPath && existsSync(path.join(odmPath, "run.bat")) && existsSync(path.join(odmPath, "win32env.bat")));
}

/** A helper that runs ODM's Python with ODM's environment (same as NodeODM's helpers/odm_python.bat). */
export async function writePythonHelper(dir) {
  const bat = path.join(dir, "odm_python.bat");
  await (await import("node:fs/promises")).mkdir(dir, { recursive: true });
  await writeFile(bat, '@echo off\r\nsetlocal\r\ncall "%ODM_PATH%\\win32env.bat"\r\npython %*\r\nendlocal\r\n');
  return bat;
}

/**
 * Starts ODM. Returns { done: Promise<{ code }>, kill() }.
 * onLine(text) gets every output line; onStage({ stage, percent, label }) each time a stage starts.
 */
/**
 * OpenDroneMap 3.6 split-merge starts each submodel with `python3 <odm>/run` (Linux names). On Windows there is no
 * python3 and no extensionless run script, so every split run failed after aligning its submodels (measured
 * 2026-11-23 on B2). Two small files in the engine folder (ODM runs from there, and its environment replaces PATH)
 * map that call to the engine's own Python and run.py. Additive: nothing of OpenDroneMap is changed.
 */
export function ensureSplitMergeShim(odmPath) {
  if (process.platform !== "win32") return;
  const cmd = path.join(odmPath, "python3.cmd");
  const py = path.join(odmPath, "fusion_py3shim.py");
  const cmdBody = [
    "@echo off",
    "rem FUSION compatibility shim: OpenDroneMap split-merge starts submodels with python3 and a Linux-style run path.",
    "rem On Windows that is this folder's Python running run.py.",
    `python -X utf8 "%~dp0fusion_py3shim.py" %*`,
    "",
  ].join("\r\n");
  const pyBody = [
    "# FUSION compatibility shim (see python3.cmd): maps OpenDroneMap's Linux-style submodel command to Windows.",
    "import os",
    "import subprocess",
    "import sys",
    "",
    "args = sys.argv[1:]",
    "if args and not os.path.exists(args[0]) and os.path.exists(args[0] + \".py\"):",
    "    args[0] = args[0] + \".py\"",
    "sys.exit(subprocess.call([sys.executable, \"-X\", \"utf8\"] + args))",
    "",
  ].join("\n");
  const same = (f, body) => existsSync(f) && readFileSync(f, "utf8") === body;
  if (!same(cmd, cmdBody)) writeFileSync(cmd, cmdBody);
  if (!same(py, pyBody)) writeFileSync(py, pyBody);
}

export function runOdm({ odmPath, projectPath, name, options, rerunAll = false, onLine = () => {}, onStage = () => {}, signal, resource={}, nativeRunner }) {
  if (!odmInstalled(odmPath)) throw new Error(`OpenDroneMap isn't installed at ${odmPath}`);
  const projectRoot = path.resolve(projectPath), dataset = path.resolve(projectPath, name);
  if (dataset !== projectRoot && !dataset.startsWith(projectRoot + path.sep)) throw new Error("ODM dataset escapes the selected processing workspace");
  const imageCache = inspectOdmImageCache({ dataset, options, rerunAll });
  recordOdmImageCacheStart(imageCache);
  if (imageCache.source === "ordinary-unconfirmed-resume") onLine("[INFO] Resuming incomplete native image preparation; cached images remain unconfirmed until OpenSfM finishes.");
  const control=new AbortController();let native=null,guard=null,resolveStarted;const started=new Promise(resolve=>resolveStarted=resolve);
  const abort=()=>control.abort(signal?.reason??Error('Processing canceled'));signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();
  const done=(async()=>{
    try{
      const estimate=resource.requiredWorkspaceBytes?{bytes:resource.requiredWorkspaceBytes,basis:'Existing processing planner estimate'}:await estimateOdmWorkspace(dataset,{preset:resource.preset,history:resource.history,options});
      guard=await startStorageGuard({workspace:await realpath(dataset),engine:'odm',requiredWorkspaceBytes:estimate.bytes,policy:resource.policy,probe:resource.probe,signal:control.signal,autoSample:resource.autoSample,onSample:async sample=>{await resource.onSample?.(sample);onLine('[resource] '+(sample.availableBytes/1024**3).toFixed(2)+' GiB free; '+(sample.reserveBytes/1024**3).toFixed(2)+' GiB reserve; '+estimate.basis);}});
      guard.signal.throwIfAborted();
      native=(nativeRunner||launchOdm)({odmPath,projectPath,name,options,rerunAll,onLine,onStage,imageCache,signal:guard.signal});resolveStarted(native.pid??null);
      const nativeDone=native.done;nativeDone.catch(()=>{});
      let childRecord=null;if(resource.session&&native.pid)try{childRecord=await resource.session.recordChild({kind:'native',pid:native.pid,identity:'odm:'+native.pid+':'+Date.now()});}catch(error){await native.kill();await native.closed;throw error;}
      const cancel=()=>{void native.kill();};guard.signal.addEventListener('abort',cancel,{once:true});if(guard.signal.aborted)cancel();
      try{const result=await nativeDone;if(guard.error)throw guard.error;return result;}finally{guard.signal.removeEventListener('abort',cancel);if(childRecord){const closed=await native.closed;if(closed)await resource.session.settleChild(childRecord,guard.signal.aborted?'canceled':closed.code===0?'completed':'failed');}}
    }finally{signal?.removeEventListener('abort',abort);resolveStarted(null);await guard?.stop();}
  })();
  return{done,started,get pid(){return native?.pid;},kill:async()=>{control.abort(Error('Processing canceled'));await native?.kill();}};
}
function launchOdm({odmPath,projectPath,name,options,rerunAll,onLine,onStage,imageCache}){
  if (options?.split) ensureSplitMergeShim(odmPath);
  // Dense reconstruction on the NVIDIA GPU when this computer has one (engine/gpu.mjs); CPU otherwise.
  const gpuSetup = prepareOdmGpu(odmPath, { log: onLine });
  const sampler = gpuSampler();
  let cpuFallback = false;
  for (const p of [projectPath, name]) if (/["%^&|<>]/.test(p)) throw new Error(`Unsupported character in path: ${p}`);
  const args = ["--project-path", `"${projectPath}"`, ...odmArgs(options), ...(rerunAll ? ["--rerun-all"] : []), `"${name}"`];
  const env = { ...process.env, PYTHONUNBUFFERED: "1", ...(gpuSetup.mode === "cpu" ? { ODM_NO_GPU: "1" } : {}) };
  // Some shells set this; it stops ODM's run.bat from calling winrun.bat next to it.
  delete env.NoDefaultCurrentDirectoryInExePath;
  // cmd /s /c "<line>": cmd strips only the outer quotes, so quoted paths with spaces survive.
  const child = spawn("cmd.exe", ["/d", "/s", "/c", `"run.bat ${args.join(" ")}"`], { cwd: odmPath, env, windowsVerbatimArguments: true, windowsHide: true });
  const closed=new Promise(resolve=>child.once("close",code=>resolve({code})));
  let buf = "";
  const feed = (chunk) => {
    buf += chunk.toString("utf8");
    const lines = buf.split(/\r?\n/);
    buf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      onLine(line);
      if (/Finished opensfm stage/i.test(line)) {
        try { confirmOdmImageCache(imageCache); }
        catch (error) { onLine(`[WARNING] Image-cache generation receipt was not sealed: ${error.message}`); }
      }
      if (/OpenMVS failed with GPU.*Falling back to CPU/i.test(line)) cpuFallback = true;
      const nativeStage = odmStage(line);
      if (nativeStage) {
        sampler.stage(nativeStage);
        const s = STAGES.find(([k]) => k === nativeStage);
        if (s) onStage({ stage: s[0], percent: s[1], label: s[2] });
      }
    }
  };
  child.stdout.on("data", feed);
  child.stderr.on("data", feed);
  const done = new Promise((resolve, reject) => {
    child.on("error", (e) => {
      sampler.stop();
      reject(e);
    });
    child.on("close", async (code) => {
      if (buf.trim()) onLine(buf);
      // { mode, gpu, densePeakPct, denseOnGpu, cpuFallback, … }: stored with the run's usage, not shown to the operator.
      const gpu = gpuReport(gpuSetup, await sampler.stop(), { cpuFallback });
      resolve({ code, gpu });
    });
  });
  return {
    done,closed,
    pid: child.pid,
    kill: () => new Promise((r) => execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], () => r())),
  };
}
