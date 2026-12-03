/**
 * The office processing computer, run by FUSION Desktop: while the app is open it keeps NodeODM and the FUSION
 * Cloud worker running, so queued cloud jobs get processed. Quitting (or a Windows shutdown) during a job warns
 * first; a job that gets interrupted goes back in the queue and runs again the next time the app starts.
 *
 * Only starts when this computer has an office worker config (default D:\FUSION\worker\config.json).
 */
import { utilityProcess } from "electron";
import { execFile } from "node:child_process";
import { cpSync, createWriteStream, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.NoDefaultCurrentDirectoryInExePath; // breaks ODM's .bat files
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Ends a process and everything it started (NodeODM → ODM). */
function killTree(pid) {
  return new Promise((r) => {
    if (process.platform === "win32") execFile("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true }, () => r());
    else {
      try { process.kill(-pid, "SIGTERM"); } catch { try { process.kill(pid, "SIGTERM"); } catch {} }
      r();
    }
  });
}

export function createOffice({ configPath, workerScript, engineSource, onChange = () => {} }) {
  let cfg = null;
  let odmChild = null; // only a NodeODM we started ourselves
  let worker = null;
  let busy = null; // { jobId, captureId, at } while a cloud job runs
  let stopping = false;
  let odmStarting = null;
  let mappingHeld = false, holdRequest = 0, holdAck = null;
  let state = { configured: false, odm: "off", worker: "off", note: "" };
  const dir = () => path.dirname(configPath);
  const pidFile = () => path.join(dir(), "worker.pid");
  const set = (patch) => {
    state = { ...state, ...patch };
    onChange(status());
  };
  const log = (name) => createWriteStream(path.join(dir(), name), { flags: "a" });

  async function odmUp() {
    try {
      const response = await fetch(`${cfg.nodeodm}/info`, { signal: AbortSignal.timeout(3000) });
      const info = response.ok ? await response.json() : null;
      return info?.engine === "odm" && typeof info.version === "string" && typeof info.engineVersion === "string";
    } catch {
      return false;
    }
  }

  async function nativeIdle() {
    const read = async route => {
      const response = await fetch(`${cfg.nodeodm}${route}`, { signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error("The processing engine did not confirm its current task state.");
      return response.json();
    };
    const tasks = await read("/task/list");
    if (!Array.isArray(tasks)) throw new Error("The processing engine returned an unknown task list.");
    for (const task of tasks) {
      if (typeof task.uuid !== "string") throw new Error("The processing engine returned an unknown task identity.");
      const info = await read(`/task/${encodeURIComponent(task.uuid)}/info`);
      if (![30, 40, 50].includes(info?.status?.code)) return false;
    }
    return true;
  }

  async function ensureOdm() {
    if (stopping) return false;
    if (odmStarting) return odmStarting;
    odmStarting = startOdm();
    try { return await odmStarting; } finally { odmStarting = null; }
  }
  async function startOdm() {
    let endpoint;
    try { endpoint = new URL(cfg.nodeodm); } catch { set({ odm: "off", note: "The processing-engine address is invalid." }); return false; }
    const port = endpoint.port;
    // Port 3000 belongs to another app on this PC: never start NodeODM there.
    if (!/^https?:$/.test(endpoint.protocol) || !port || port === "3000") { set({ odm: "off", note: "NodeODM port must be set (and not 3000) in the worker config." }); return false; }
    if (await odmUp()) { if (stopping) return false; set({ odm: "running", note: "" }); return true; }
    if (stopping) return false;
    if (!["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname)) { set({ odm: "off", note: "The configured processing engine is unavailable." }); return false; }
    const occupied = await new Promise(resolve => {
      const socket = net.connect({ host: endpoint.hostname.replace(/^\[|\]$/g, ""), port: Number(port) });
      let done = false;
      const finish = value => { if (!done) { done = true; socket.destroy(); resolve(value); } };
      socket.once("connect", () => finish(true)); socket.once("error", () => finish(false)); socket.setTimeout(3000, () => finish(true));
    });
    if (occupied) { set({ odm: "off", note: "The configured processing port is occupied by an unrecognized service." }); return false; }
    if (stopping) return false;
    const exe = cfg.nodeodmExe || (cfg.odmPython ? path.resolve(path.dirname(cfg.odmPython), "..", process.platform === "win32" ? "nodeodm.exe" : "nodeodm") : null);
    if (!engineSource || !existsSync(path.join(engineSource, "fusion-launch.cjs")) || !existsSync(path.join(engineSource, "node_modules/express/package.json"))) { set({ odm: "off", note: "The bundled processing engine is missing. Repair the FUSION Desktop installation." }); return false; }
    const work = exe && existsSync(exe) ? path.dirname(exe) : path.join(dir(), "nodeodm");
    for (const folder of [work, path.join(work, "data"), path.join(work, "tmp")]) mkdirSync(folder, { recursive: true });
    // Native option discovery uses this relative helper. Keep any installed helper unchanged.
    cpSync(path.join(engineSource, "helpers"), path.join(work, "helpers"), { recursive: true, force: false });
    cpSync(path.join(engineSource, "package.json"), path.join(work, "package.json"), { force: false });
    const engineConfig = path.join(dir(), "nodeodm-runtime-config.json");
    // FUSION removes only its own tasks after checked local copies/receipts; don't expire unrelated legacy data.
    writeFileSync(engineConfig, JSON.stringify({ odm_path: cfg.odmPath, authorizedIps: ["127.0.0.1", "::1"], cleanupTasksAfter: 52560000, cleanupUploadsAfter: 52560000 }));
    set({ odm: "starting" });
    const out = log("nodeodm.log");
    const child = utilityProcess.fork(path.join(engineSource, "fusion-launch.cjs"), ["--config", engineConfig, "--port", port, "--parallel_queue_processing", "1"], {
      cwd: work, env: cleanEnv({ FUSION_NODEODM_ROOT: engineSource, ODM_PATH: cfg.odmPath }), stdio: "pipe", serviceName: "FUSION mapping engine",
    });
    odmChild = child;
    child.stdout?.pipe(out); child.stderr?.pipe(out);
    child.on("exit", () => {
      out.end();
      if (odmChild === child) odmChild = null;
      if (!stopping) { set({ odm: "off", note: "NodeODM stopped; restarting…" }); setTimeout(() => { if (!stopping) ensureOdm().then(ready => ready && startWorker()).catch(error => set({ odm: "off", note: error.message })); }, 10_000); }
    });
    for (let i = 0; ; i++) {
      await sleep(1000);
      if (stopping || odmChild !== child) return false;
      if (await odmUp()) { set({ odm: "running", note: "" }); return true; }
      if (i === 39) set({ odm: "starting", note: "NodeODM is slow to start." });
    }
  }

  function startWorker() {
    if (worker || stopping) return;
    // Another copy of the worker (another FUSION Desktop, or one started by hand) already runs here.
    try {
      const pid = Number(readFileSync(pidFile(), "utf8"));
      if (pid && pid !== process.pid && alive(pid)) return set({ worker: "elsewhere", note: `A worker is already running on this computer (process ${pid}).` });
    } catch {}
    const out = log("worker.log");
    worker = utilityProcess.fork(workerScript, [], { env: cleanEnv({ FUSION_WORKER_CONFIG: configPath, FUSION_HOLD_MAPPING: mappingHeld ? "1" : "0" }), stdio: "pipe", serviceName: "FUSION Cloud worker" });
    worker.stdout?.pipe(out);
    worker.stderr?.pipe(out);
    worker.on("spawn", () => {
      holdAck = null;
      worker?.postMessage({ type: "hold-mapping", on: mappingHeld, request: holdRequest });
      try { writeFileSync(pidFile(), String(worker?.pid ?? "")); } catch {}
      set({ worker: "running" });
    });
    worker.on("message", (m) => {
      if (m?.type === "mapping-reservation" && m.request === holdRequest) holdAck = m;
      if (m?.type === "busy") busy = { jobId: m.jobId, captureId: m.captureId, at: m.at };
      else if (m?.type === "idle" || m?.type === "stopped") busy = null;
      set({});
    });
    worker.on("exit", (code) => {
      worker = null;
      holdAck = null;
      busy = null;
      try { unlinkSync(pidFile()); } catch {}
      if (stopping) return set({ worker: "off" });
      set({ worker: "off", note: `Worker stopped (code ${code}); restarting…` });
      setTimeout(startWorker, 15_000);
    });
  }

  function status() {
    return { ...state, busy, server: cfg?.server ?? null, workerId: cfg?.workerId ?? null };
  }

  return {
    status,
    busy: () => busy,
    async start() {
      if (!existsSync(configPath)) return set({ configured: false, note: "This computer isn't set up as the office processing computer." });
      try {
        cfg = JSON.parse(readFileSync(configPath, "utf8"));
      } catch (e) {
        return set({ configured: false, note: `Worker config can't be read: ${e.message}` });
      }
      if (!cfg.token || !cfg.nodeodm) return set({ configured: false, note: "Worker config is missing its connection key or NodeODM address." });
      set({ configured: true });
      if (await ensureOdm()) startWorker();
    },
    /** While a FUSION Desktop project processes here, the worker leaves mapping jobs for other computers. */
    holdMapping(on) {
      if (mappingHeld === Boolean(on)) return;
      mappingHeld = Boolean(on); holdRequest++; holdAck = null;
      try { worker?.postMessage({ type: "hold-mapping", on: mappingHeld, request: holdRequest }); } catch {}
    },
    /** Acknowledged hold closes the in-flight claim race; an existing Cloud mapping job finishes first. */
    async reserveMapping(signal) {
      if (!state.configured) return;
      if (state.worker === "elsewhere") throw new Error("Another worker process owns this computer. Local processing cannot reserve the engine safely yet.");
      this.holdMapping(true);
      let unconfirmedSince = Date.now();
      for (;;) {
        signal?.throwIfAborted();
        if (stopping) throw new Error("The office processing engine is stopping.");
        if (holdAck?.held && holdAck.request === holdRequest && worker) {
          unconfirmedSince = Date.now();
          if (!holdAck.claiming && !holdAck.active && await nativeIdle() && holdAck?.held && !holdAck.claiming && !holdAck.active) return;
        }
        if (Date.now() - unconfirmedSince > 60_000) throw new Error("The Cloud worker did not confirm the local processing reservation. No local reconstruction was started.");
        await new Promise((resolve, reject) => {
          const abort = () => { clearTimeout(timer); reject(signal.reason); };
          const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, 100);
          signal?.addEventListener("abort", abort, { once: true });
        });
      }
    },
    /** Hands any running job back to the queue, then ends the worker and the NodeODM we started. */
    async stop() {
      stopping = true;
      if (worker) {
        const w = worker;
        const gone = new Promise((r) => w.once("exit", r));
        try { w.postMessage({ type: "stop" }); } catch {}
        await Promise.race([gone, sleep(6000)]);
        if (worker) try { worker.kill(); } catch {}
      }
      if (odmChild?.pid) await killTree(odmChild.pid);
      busy = null;
    },
  };
}
