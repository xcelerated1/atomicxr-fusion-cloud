// Reconcile ambiguous task submission through the pinned engine's durable, loopback-only submission journal.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { sealMappingTask } from "./mapping-cache.mjs";

const waiting = message => Object.assign(new Error(message), { nodeodm: true, transient: true, readOnly: true });
async function journal(odm, uuid) {
  try {
    const result = await odm(`/fusion/submission/${uuid}`, {}, { retryForMs: 0 });
    if (result.protocol !== 1 || result.uuid !== uuid || typeof result.epoch !== "string") throw new Error("Invalid mapping submission journal response");
    return result;
  } catch (error) { if (error.status === 404 || error.status === 403) return null; throw error; }
}
export async function recoverMappingSubmission(odm, previous, fingerprint) {
  if (!previous?.submission) return null;
  const state = await journal(odm, previous.uuid);
  if (!state) throw waiting("The mapping engine's submission journal is unavailable; retaining this attempt");
  if (state.fingerprint && state.fingerprint !== fingerprint) throw new Error("Mapping submission fingerprint mismatch; files retained");
  if (["initializing", "committing", "task"].includes(state.phase)) throw waiting("Waiting for the mapping engine to settle its existing submission");
  if (state.phase === "uploading" && previous.submission.stage === "init") return { uuid: previous.uuid, epoch: state.epoch };
  if (["uploading", "interrupted", "missing", "failed"].includes(state.phase)) return null;
  throw waiting("The mapping engine cannot yet confirm its submission state");
}

export async function submitMappingTask({ odm, dir, fingerprint, name, options, names, imgDir, resume, onIdentity = () => {}, onUpload = async () => {}, shouldStop = () => false }) {
  let uuid = resume?.uuid, enabled = Boolean(resume), epoch = resume?.epoch;
  if (!uuid) {
    const proposed = randomUUID(), capability = await journal(odm, proposed); enabled = Boolean(capability); epoch = capability?.epoch;
    if (enabled) { uuid = proposed; await sealMappingTask(dir, fingerprint, uuid, { stage: "init", epoch }); onIdentity(uuid); }
    const data = new FormData(); data.set("name", name); data.set("options", JSON.stringify(options)); data.set("skipPostProcessing", "false");
    let init;
    try { init = await odm("/task/new/init", { method: "POST", body: data, ...(enabled ? { headers: { "set-uuid": uuid, "x-fusion-submission": fingerprint } } : {}) }); }
    catch (error) { if (enabled && error.transient) error.readOnly = true; throw error; }
    if (typeof init.uuid !== "string" || !init.uuid || enabled && init.uuid !== uuid) throw new Error("The mapping engine did not confirm the requested task identity");
    uuid = init.uuid; onIdentity(uuid);
    await sealMappingTask(dir, fingerprint, uuid, enabled ? { stage: "init", epoch } : undefined);
  }
  await writeFile(path.join(dir, "nodeodm-task.txt"), uuid);
  if (shouldStop()) throw waiting("Mapping submission stopped before upload");
  await sealMappingTask(dir, fingerprint, uuid, enabled ? { stage: "uploading", epoch } : undefined);
  const headers = enabled ? { "x-fusion-submission": fingerprint } : undefined;
  try {
    await onUpload(uuid);
    for (let i = 0; i < names.length; i += 20) {
      if (shouldStop()) throw waiting("Mapping submission stopped during upload");
      const data = new FormData(); for (const name of names.slice(i, i + 20)) data.append("images", new Blob([readFileSync(path.join(imgDir, name))]), name);
      await odm(`/task/new/upload/${uuid}`, { method: "POST", body: data, headers });
    }
    await sealMappingTask(dir, fingerprint, uuid, enabled ? { stage: "committing", epoch } : undefined);
    if (shouldStop()) throw waiting("Mapping submission stopped before commit");
    await odm(`/task/new/commit/${uuid}`, { method: "POST", headers });
    await sealMappingTask(dir, fingerprint, uuid, enabled ? { stage: "committed", epoch } : undefined);
    return uuid;
  } catch (error) { if (enabled && error.transient) error.readOnly = true; throw error; }
}
