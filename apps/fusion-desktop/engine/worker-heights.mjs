/**
 * True heights for jobs processed by the FUSION worker (website card uploads → office PC or cloud), the same checked
 * method FUSION Desktop uses (engine/heights.mjs, ODM audit P2-1/P2-2, owner 2026-12-02):
 *   - a property with a reference capture: every later capture is --aligned to it (6-DOF), checked;
 *   - otherwise USGS 3DEP lidar: area-sized jobs (≥ AREA_HA) are --aligned to it, checked; house-sized jobs get one
 *     vertical shift to USGS bare ground (feature alignment of small jobs gave 85–88 m false moves);
 *   - a rejected alignment (move > 10 m, rotation > 2°, scale, or poor open-ground agreement) is never published:
 *     the job is processed again without it, then only the height check runs.
 * NodeODM takes the reference as an uploaded file named align.laz (it moves it to the task's gcp folder and passes
 * --align itself; a user "align" option is dropped). Nothing here throws: a missing tool or reference leaves the
 * job with its own GPS heights and the record says why.
 */
import { existsSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { decideAgainstProperty, decideHeights, fetchPropertyReference, prepareReference, referenceCandidate, referenceCloud } from "./heights.mjs";
import { pdalPath } from "./outputs.mjs";

/** Python + PDAL from the OpenDroneMap install this worker uses, or null (then heights stay relative). */
export function heightTools({ odmPython, odmPath }) {
  const pdal = pdalPath(odmPath);
  return odmPython && pdal ? { python: odmPython, pdal, odmPath: odmPath ?? null } : null;
}

export const boundsCenter = (b) => (Array.isArray(b) && b.length === 4 && b.every(Number.isFinite) ? [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2] : null);

/**
 * Before processing (photos downloaded): the property reference and the lidar reference, and which one (if any) the
 * mapping engine aligns to. Saved in the job folder so a resumed job checks against the same plan.
 */
export async function planJobHeights({ dir, imgDir, api, jobId, tools, expectBounds = null, log = () => {} }) {
  const file = path.join(dir, "heights-plan.json");
  if (existsSync(file)) {
    try { return JSON.parse(readFileSync(file, "utf8")); } catch {}
  }
  let plan;
  if (!tools) plan = { ref: { ok: false, why: "reference tools not available on this worker" }, prop: { ok: false, why: "reference tools not available on this worker" }, align: null };
  else {
    const prop = await fetchPropertyReference({ api, jobId, dir: path.join(dir, "property_ref"), near: boundsCenter(expectBounds), log });
    const ref = await prepareReference({ imagesDir: imgDir, refDir: path.join(dir, "fusion_3dep"), ...tools, log });
    // Drone-to-drone alignment works even at house size (audit J14); lidar alignment only on area-sized jobs.
    const align = prop.ok ? prop.laz : ref.ok && ref.useAlign ? ref.align : null;
    plan = { ref, prop, align, alignRejected: null, submittedAlign: false };
  }
  await writeFile(file, JSON.stringify(plan));
  return plan;
}

export async function savePlan(dir, plan) {
  await writeFile(path.join(dir, "heights-plan.json"), JSON.stringify(plan));
}

/** The alignment file to upload with the photos for this submission, or null. */
export function alignUpload(plan) {
  return plan?.align && !plan.alignRejected && existsSync(plan.align) ? plan.align : null;
}

/**
 * After the mapping engine (dataset = its unpacked outputs): the checked heights record for packaging (opts.heights).
 * status "align-rejected" means: process again without alignment, then call this with the plan's alignRejected set.
 */
export async function decideJobHeights({ dataset, plan, tools, log = () => {} }) {
  if (!tools || !plan) return { status: "relative", why: plan?.ref?.why ?? "reference tools not available on this worker", heights: "relative to the drone's GPS (not true elevation)", horizontal: "drone GPS (typically 2–5 m)" };
  // OpenDroneMap skips an alignment it cannot compute (fewer than 4 keypoint matches) and still exits successfully:
  // no alignment_matrix.json means nothing was moved, so the outputs are checked as an unaligned run (no rerun needed).
  const submitted = Boolean(plan.submittedAlign && !plan.alignRejected);
  const aligned = submitted && existsSync(path.join(dataset, "odm_georeferencing", "alignment_matrix.json"));
  const skipped = submitted && !aligned ? "OpenDroneMap could not register the job to the reference: no alignment was applied" : null;
  if (skipped) log(skipped);
  const hp = { dataset, ref: plan.ref, ...tools, log };
  let h;
  if (!plan.prop?.ok) h = await decideHeights({ ...hp, aligned });
  else {
    const d = await decideAgainstProperty({ ...hp, prop: plan.prop, lidar: plan.ref, aligned });
    // Not lined up with the reference (e.g. little stable ground shared): fall back to lidar on its own.
    h = d.status === "relative" ? { ...(await decideHeights({ ...hp, aligned: false })), propertyRefRejected: d.why } : d;
  }
  if (skipped) h = { ...h, alignSkipped: skipped };
  return plan.alignRejected && h.status !== "align-rejected" ? { ...h, alignRejected: plan.alignRejected } : h;
}

/**
 * A property without a reference offers this capture's thinned, height-corrected cloud; atomicxr.com installs it
 * only if it qualifies (lidar-checked, tight, well reconstructed). → { file, extra } for publishOutputs, or null.
 */
export async function referenceOffer({ heights, plan, files, layers, tools, workDir }) {
  if (!tools || plan?.prop?.ok || !referenceCandidate(heights)) return null;
  const cloud = files.find((f) => f[2] === "POINT_CLOUD" && f[3] === "file");
  if (!cloud) return null;
  const out = await referenceCloud({ laz: cloud[1], out: path.join(workDir, "property_reference.laz"), ...tools, workDir });
  return out ? { file: ["reference/points.laz", out, "REFERENCE", "file"], extra: { reference: { rel: "reference/points.laz", heights, processing: layers[0]?.meta?.processing ?? null } } } : null;
}
