// Cancellation intent survives engine outages and worker restarts. No job files are deleted here.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rm } from "node:fs/promises";
import { renameWithRetry } from "./atomic-file.mjs";
import path from "node:path";
import { nodeodmRequest } from "./nodeodm-client.mjs";

export async function requestMappingCancellation({ workDir, jobId, uuid, engine }) {
  if (!jobId || !uuid || !/^https?:$/.test(new URL(engine).protocol)) throw new Error("Invalid mapping cancellation intent");
  const folder = path.join(workDir, ".mapping-cancellations");
  await mkdir(folder, { recursive: true });
  const key = createHash("sha256").update(JSON.stringify([jobId, uuid, engine])).digest("hex");
  const temp = path.join(folder, `${randomUUID()}.tmp`), file = await open(temp, "wx");
  try { await file.writeFile(JSON.stringify({ version: 1, jobId, uuid, engine })); await file.sync(); }
  finally { await file.close(); }
  await renameWithRetry(temp, path.join(folder, `${key}.json`));
  if (process.platform !== "win32") {
    const directory = await open(folder, "r");
    try { await directory.sync(); } finally { await directory.close(); }
  }
}

export async function drainMappingCancellations(workDir, { timeoutMs = 5000, log = () => {} } = {}) {
  const folder = path.join(workDir, ".mapping-cancellations");
  let pending = 0;
  for (const name of await readdir(folder).catch(error => { if (error.code === "ENOENT") return []; throw error; })) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const file = path.join(folder, name);
    try {
      const intent = JSON.parse(await readFile(file, "utf8"));
      const { uuid, engine, jobId } = intent;
      if (intent.version !== 1 || typeof uuid !== "string" || !uuid || typeof jobId !== "string" || !jobId || !/^https?:$/.test(new URL(engine).protocol)) throw new Error("Invalid saved cancellation");
      const policy = { retryForMs: 0, timeoutMs }, route = `/task/${encodeURIComponent(uuid)}/info`;
      const info = await nodeodmRequest(engine, route, {}, policy).catch(error => { if (error.notFound) return null; throw error; });
      if (info) {
        if (info.uuid !== uuid || ![10, 20, 30, 40, 50].includes(info.status?.code)) throw new Error("Unconfirmed cancellation task identity/state");
        if ([10, 20].includes(info.status.code)) {
          if (info.name !== `atomicxr-${jobId}`) throw new Error("Mapping task ownership does not match saved cancellation");
          const body = new URLSearchParams({ uuid });
          await nodeodmRequest(engine, "/task/cancel", { method: "POST", body }, policy);
          const after = await nodeodmRequest(engine, route, {}, policy);
          if (after.uuid !== uuid || ![30, 40, 50].includes(after.status?.code)) throw new Error("Mapping cancellation is still pending");
        }
      }
      await rm(file);
      log(`Mapping task cancellation confirmed for job ${jobId}`);
    } catch {
      pending++;
      log("A saved mapping cancellation awaits engine confirmation; retaining its intent");
    }
  }
  return { pending };
}
