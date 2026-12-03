import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import { fullSha256, photoMeta } from "./meta.mjs";
import { renameWithRetry } from "./atomic-file.mjs";

const run = promisify(execFile);
export async function developProjectRaw(project, raw, runtime) {
  if (!runtime || !existsSync(path.join(runtime, "python.exe"))) throw new Error("The private RAW decoder is missing. Repair the FUSION Desktop installation.");
  const descriptor = JSON.parse(await readFile(path.join(runtime, "fusion-runtime.json"), "utf8"));
  const source = path.join(project.dir, raw.rel), sourceSha = raw.contentSha256 || raw.sha256;
  if (await fullSha256(source) !== sourceSha) throw new Error(`The original RAW checksum changed: ${raw.name}. Existing media has been retained.`);
  const cache = path.join(project.dir, "Viewer/RAW"); await mkdir(cache, { recursive: true });
  const key = createHash("sha256").update(sourceSha + descriptor.helperSha256).digest("hex").slice(0, 32);
  const rel = `Viewer/RAW/${key}.jpg`, destination = path.join(project.dir, rel), receipt = path.join(cache, `${key}.json`);
  let developed;
  try {
    const previous = JSON.parse(await readFile(receipt, "utf8"));
    if (previous.sourceSha === sourceSha && previous.helperSha256 === descriptor.helperSha256 && previous.fullResolution === true && previous.bytes === (await stat(destination)).size && previous.sha256 === await fullSha256(destination)) developed = previous;
  } catch {}
  if (!developed) {
    const stage = await mkdtemp(path.join(cache, "develop-")), output = path.join(stage, "image.jpg");
    const env = { ...process.env, OMP_NUM_THREADS: "1", PYTHONNOUSERSITE: "1" }; delete env.PYTHONPATH; delete env.PYTHONHOME;
    const result = await run(path.join(runtime, "python.exe"), ["-I", "-B", path.join(runtime, "develop_raw.py"), source, output], { timeout: 300000, maxBuffer: 1 << 20, env, windowsHide: true });
    const report = JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
    if (report.fullResolution !== true || report.originalPreserved !== true || !Number.isFinite(report.width) || !Number.isFinite(report.height) || report.width <= 0 || report.height <= 0 || report.sha256 !== await fullSha256(output)) throw new Error("RAW development did not confirm a full-resolution representation");
    if (existsSync(destination)) {
      const rejected = path.join(cache, `unconfirmed-${randomUUID()}.jpg`);
      // Both absolute move targets are within this project's derived RAW cache, never Originals/.
      if (!path.resolve(destination).startsWith(path.resolve(cache) + path.sep) || !path.resolve(rejected).startsWith(path.resolve(cache) + path.sep)) throw new Error("Invalid derived RAW cache move");
      await renameWithRetry(destination, rejected);
    }
    await renameWithRetry(output, destination);
    developed = { ...report, sourceSha, helperSha256: descriptor.helperSha256, bytes: (await stat(destination)).size };
    const temp = `${receipt}.${randomUUID()}.tmp`; await writeFile(temp, JSON.stringify(developed)); await renameWithRetry(temp, receipt);
  }
  const old = raw.rawRepresentation;
  const meta = { ...raw.meta, ...await photoMeta(destination), extra: { ...raw.meta?.extra, desktopRawSourceSha256: sourceSha, desktopRawRecipe: descriptor.helperSha256,
    rawDevelopment: { fullResolution: true, width: developed.width, height: developed.height, rawpy: developed.rawpy, libraw: developed.libraw, gainMapsApplied: developed.gainMapsApplied } } };
  raw.rawRepresentation = { rel, name: raw.name.replace(/\.dng$/i, "__developed.jpg"), area: raw.area, kind: "photo", sha256: developed.sha256, bytes: developed.bytes, mtime: raw.mtime, meta,
    rawSource: { rel: raw.rel, name: raw.name, sha256: sourceSha, bytes: raw.bytes },
    ...(old?.sha256 === developed.sha256 ? { fileId: old.fileId, online: old.online, onlineAt: old.onlineAt } : { fileId: null, online: null }) };
  return raw.rawRepresentation;
}
