/**
 * Measures what a processing run really uses: memory and CPU of the OpenDroneMap process tree (not the whole
 * computer), the computer's memory, free disk on the processing drive, and all of it per ODM stage.
 *
 * Windows: one long-lived PowerShell loop samples every process once per interval (Win32_Process: parent, working
 * set, CPU time) and Node sums the tree under the ODM root process. Elsewhere: os totals only.
 * Samples go to <file>.jsonl so a run can be examined later; summary() is stored with the run.
 */
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { statfs } from "node:fs/promises";
import os from "node:os";

const GB = 1024 ** 3;
const r2 = (x) => Math.round(x * 100) / 100;

const PS = (sec) => `
$ErrorActionPreference = 'SilentlyContinue'
while ($true) {
  $p = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,WorkingSetSize,KernelModeTime,UserModeTime
  $rows = foreach ($x in $p) { "{0},{1},{2},{3}" -f $x.ProcessId, $x.ParentProcessId, $x.WorkingSetSize, ([int64]$x.KernelModeTime + [int64]$x.UserModeTime) }
  [Console]::Out.WriteLine("S " + ($rows -join ';'))
  [Console]::Out.Flush()
  Start-Sleep -Seconds ${sec}
}`;

/**
 * startMonitor({ rootPid, diskPath, file, intervalSec }) → { stage(name), stop() → summary }
 * summary: { seconds, peakTreeRamGB, peakSystemUsedGB, baseSystemUsedGB, totalRamGB, avgCpuPct, peakCpuPct, cores,
 *            diskUsedGB (free-space drop on the processing drive), samples, stages: [{ stage, seconds, peakTreeRamGB, avgCpuPct }] }
 */
export function startMonitor({ rootPid, diskPath, file = null, intervalSec = 10 }) {
  const cores = os.cpus().length;
  const t0 = Date.now();
  const baseUsed = os.totalmem() - os.freemem();
  let baseFree = null;
  let minFree = null;
  statfs(diskPath).then((s) => (baseFree = minFree = s.bavail * s.bsize)).catch(() => {});
  const stages = [];
  let cur = { stage: "start", t: t0, peak: 0, cpuSum: 0, n: 0 };
  let peakTree = 0;
  let peakSys = baseUsed;
  let cpuSum = 0;
  let cpuN = 0;
  let peakCpu = 0;
  let samples = 0;
  let last = null; // { t, cpu100ns }
  let ps = null;
  let buf = "";

  const record = (treeBytes, cpu100ns) => {
    const t = Date.now();
    const sys = os.totalmem() - os.freemem();
    peakSys = Math.max(peakSys, sys);
    let cpuPct = null;
    if (cpu100ns != null && last && t > last.t) {
      cpuPct = Math.max(0, Math.min(100, ((cpu100ns - last.cpu100ns) / 1e4 / (t - last.t) / cores) * 100));
      cpuSum += cpuPct;
      cpuN++;
      peakCpu = Math.max(peakCpu, cpuPct);
      cur.cpuSum += cpuPct;
      cur.n++;
    }
    if (cpu100ns != null) last = { t, cpu100ns };
    if (treeBytes != null) {
      peakTree = Math.max(peakTree, treeBytes);
      cur.peak = Math.max(cur.peak, treeBytes);
    }
    samples++;
    statfs(diskPath).then((s) => { const f = s.bavail * s.bsize; minFree = minFree == null ? f : Math.min(minFree, f); }).catch(() => {});
    if (file) {
      try {
        appendFileSync(file, JSON.stringify({ t: new Date(t).toISOString(), stage: cur.stage, treeGB: treeBytes != null ? r2(treeBytes / GB) : null, sysUsedGB: r2(sys / GB), cpuPct: cpuPct != null ? Math.round(cpuPct) : null, freeGB: minFree != null ? r2(minFree / GB) : null }) + "\n");
      } catch {}
    }
  };

  const onSample = (line) => {
    const procs = new Map();
    const kids = new Map();
    for (const row of line.slice(2).split(";")) {
      const [pid, ppid, ws, cpu] = row.split(",").map(Number);
      if (!pid) continue;
      procs.set(pid, { ws, cpu });
      if (!kids.has(ppid)) kids.set(ppid, []);
      kids.get(ppid).push(pid);
    }
    if (!procs.has(rootPid)) return record(null, null);
    let ws = 0;
    let cpu = 0;
    const stack = [rootPid];
    const seen = new Set();
    while (stack.length) {
      const id = stack.pop();
      if (seen.has(id)) continue;
      seen.add(id);
      const p = procs.get(id);
      if (p) (ws += p.ws || 0), (cpu += p.cpu || 0);
      for (const c of kids.get(id) ?? []) stack.push(c);
    }
    record(ws, cpu);
  };

  let timer = null;
  if (process.platform === "win32" && rootPid) {
    ps = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", PS(intervalSec)], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    ps.stdout.on("data", (d) => {
      buf += d.toString();
      const lines = buf.split(/\r?\n/);
      buf = lines.pop();
      for (const l of lines) if (l.startsWith("S ")) onSample(l);
    });
    ps.on("error", () => (ps = null));
  } else {
    timer = setInterval(() => record(null, null), intervalSec * 1000);
  }

  const closeStage = (t) => {
    stages.push({ stage: cur.stage, seconds: Math.round((t - cur.t) / 1000), peakTreeRamGB: r2(cur.peak / GB), avgCpuPct: cur.n ? Math.round(cur.cpuSum / cur.n) : null });
  };

  return {
    stage(name) {
      const t = Date.now();
      if (name === cur.stage) return;
      closeStage(t);
      cur = { stage: name, t, peak: 0, cpuSum: 0, n: 0 };
    },
    async stop() {
      const t = Date.now();
      closeStage(t);
      if (ps) ps.kill();
      if (timer) clearInterval(timer);
      await statfs(diskPath).then((s) => { const f = s.bavail * s.bsize; minFree = minFree == null ? f : Math.min(minFree, f); }).catch(() => {});
      return {
        seconds: Math.round((t - t0) / 1000),
        peakTreeRamGB: peakTree ? r2(peakTree / GB) : null,
        peakSystemUsedGB: r2(peakSys / GB),
        baseSystemUsedGB: r2(baseUsed / GB),
        totalRamGB: r2(os.totalmem() / GB),
        avgCpuPct: cpuN ? Math.round(cpuSum / cpuN) : null,
        peakCpuPct: cpuN ? Math.round(peakCpu) : null,
        cores,
        diskUsedGB: baseFree != null && minFree != null ? r2(Math.max(0, baseFree - minFree) / GB) : null,
        samples,
        stages: stages.filter((s) => s.seconds > 0),
      };
    },
  };
}
