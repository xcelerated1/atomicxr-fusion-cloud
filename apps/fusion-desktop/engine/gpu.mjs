/**
 * OpenMVS (dense reconstruction, half or more of every job) on the NVIDIA GPU.
 *
 * ODM for Windows ships a stand-in nvcuda.dll in SuperBuild\install\bin so OpenMVS can start on PCs without an NVIDIA
 * driver. Windows loads that stand-in before the real driver, so on a PC with a real GPU OpenMVS silently runs on the
 * CPU (ODM capability audit 2026-11-30, G1–G3: jobs 30–37% slower, same accuracy).
 *
 * Before every run: a working NVIDIA driver → the stand-in is set aside (renamed to nvcuda.dll.fusion-cpu-stub, never
 * deleted); no working driver → it is put back, so OpenMVS still starts and runs on the CPU. A reinstalled or updated
 * ODM brings the stand-in back and the next run sets it aside again. If OpenMVS fails on the GPU, ODM itself reruns
 * that step on the CPU (stages/openmvs.py, "Falling back to CPU").
 */
import { execFile, execFileSync } from "node:child_process";
import { copyFileSync, existsSync, renameSync, statSync } from "node:fs";
import path from "node:path";

/** ODM 3.6.2's stand-in is 19,968 bytes; the real driver is megabytes. Anything bigger is never touched. */
const STUB_MAX = 1024 * 1024;
export const STUB_BACKUP = "nvcuda.dll.fusion-cpu-stub";

/** Last native stage in a line or output batch, used by direct ODM and NodeODM GPU measurements. */
export function odmStage(output) {
  const lines = Array.isArray(output) ? output : [output];
  for (let i = lines.length - 1; i >= 0; i--) {
    const stage = /Running (\w+) stage/.exec(String(lines[i]))?.[1];
    if (stage) return stage;
  }
  return null;
}

const smiPaths = () => {
  const sys = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  return [path.join(sys, "nvidia-smi.exe"), "C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe"].filter((f) => existsSync(f));
};

let cached = null;
/** The NVIDIA GPU with a working driver ({ name, driver, memoryMB }), or null. Cached for a minute. */
export function detectNvidia() {
  if (process.platform !== "win32" || process.env.FUSION_NO_GPU) return null; // FUSION_NO_GPU=1: treat as no GPU (tests, a faulty card)
  if (cached && Date.now() - cached.at < 60_000) return cached.gpu;
  let gpu = null;
  const driver = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "nvcuda.dll");
  if (existsSync(driver) && statSync(driver).size > STUB_MAX) {
    for (const exe of smiPaths()) {
      try {
        const line = execFileSync(exe, ["--query-gpu=name,driver_version,memory.total", "--format=csv,noheader,nounits"], { encoding: "utf8", timeout: 15_000, windowsHide: true }).trim().split(/\r?\n/)[0];
        const [name, version, mem] = line.split(",").map((s) => s.trim());
        if (name) {
          gpu = { name, driver: version, memoryMB: Number(mem) || null };
          break;
        }
      } catch {}
    }
  }
  cached = { at: Date.now(), gpu };
  return gpu;
}

/**
 * Sets ODM up for this computer before a run. Returns { mode: "gpu" | "cpu", gpu, action }.
 * action: "stub set aside" | "stub restored" | null (nothing to change) | "error: …" (e.g. the DLL is in use by a
 * running job; the next run tries again).
 */
export function prepareOdmGpu(odmPath, { detect = detectNvidia, log = () => {} } = {}) {
  if (!odmPath) return { mode: "cpu", gpu: null, action: null };
  const bin = path.join(odmPath, "SuperBuild", "install", "bin");
  const dll = path.join(bin, "nvcuda.dll");
  const backup = path.join(bin, STUB_BACKUP);
  const isStub = (f) => existsSync(f) && statSync(f).size <= STUB_MAX;
  const gpu = detect();
  let action = null;
  try {
    if (gpu && isStub(dll)) {
      renameSync(dll, backup); // replaces an older backup: the backup always matches the installed ODM
      action = "stub set aside";
    } else if (!gpu && !existsSync(dll) && existsSync(backup)) {
      copyFileSync(backup, dll); // the backup stays too
      action = "stub restored";
    }
  } catch (e) {
    action = `error: ${e.message}`;
  }
  const mode = gpu && !isStub(dll) ? "gpu" : "cpu";
  if (action) log(`Dense reconstruction: ${mode === "gpu" ? `GPU (${gpu.name})` : "CPU"} (${action}).`);
  return { mode, gpu, action };
}

/**
 * Samples GPU utilization every few seconds while a job runs. stage(name) tags the following samples; stop() →
 * { peakPct, busySharePct, stages: { [stage]: peakPct } } or null without an NVIDIA GPU.
 */
export function gpuSampler({ intervalSec = 5 } = {}) {
  const exe = process.platform === "win32" ? smiPaths()[0] : null;
  if (!exe) return { stage() {}, async stop() { return null; } };
  let stage = "start";
  let peak = 0;
  let n = 0;
  let busy = 0;
  const stages = {};
  const timer = setInterval(() => {
    execFile(exe, ["--query-gpu=utilization.gpu", "--format=csv,noheader,nounits"], { timeout: 10_000, windowsHide: true }, (err, out) => {
      const u = err ? NaN : Number(String(out).trim().split(/\r?\n/)[0]);
      if (!Number.isFinite(u)) return;
      n++;
      if (u > 10) busy++;
      peak = Math.max(peak, u);
      stages[stage] = Math.max(stages[stage] ?? 0, u);
    });
  }, intervalSec * 1000);
  return {
    stage(name) {
      stage = name;
    },
    async stop() {
      clearInterval(timer);
      return n ? { peakPct: peak, busySharePct: Math.round((100 * busy) / n), stages } : null;
    },
  };
}

/**
 * What a finished run really used for dense reconstruction, from the setup, the samples and ODM's log:
 * { mode, gpu, denseOnGpu, densePeakPct, cpuFallback }. Low sampled utilization is inconclusive: a short/light
 * dense workload can use CUDA without crossing the activity threshold. Only explicit CPU setup/fallback means false.
 */
export function gpuReport(setup, samples, { cpuFallback = false } = {}) {
  const densePeakPct = samples?.stages?.openmvs ?? null;
  const expected = setup?.mode === "gpu" && !cpuFallback;
  return {
    mode: setup?.mode ?? "cpu",
    gpu: setup?.gpu?.name ?? null,
    densePeakPct,
    denseOnGpu: !expected ? false : densePeakPct != null && densePeakPct >= 30 ? true : null,
    cpuFallback,
    peakPct: samples?.peakPct ?? null,
    busySharePct: samples?.busySharePct ?? null,
  };
}
