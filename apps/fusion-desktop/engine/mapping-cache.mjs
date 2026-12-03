// Durable local receipts bridge engine cleanup and confirmed server delivery.
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { renameWithRetry } from "./atomic-file.mjs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";

const run = promisify(execFile);
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])])) : value;
export function mappingFingerprint(job, images) {
  return createHash("sha256").update(JSON.stringify(canonical({ job: { id: job.id, captureId: job.captureId, type: job.type, preset: job.preset, options: job.options }, images: images.map(({ fileId, name, bytes, sha256 }) => ({ fileId, name, bytes, sha256 })).sort((a, b) => a.name.localeCompare(b.name)) }))).digest("hex");
}
const digest = async file => { const h = createHash("sha256"); for await (const chunk of createReadStream(file)) h.update(chunk); return h.digest("hex"); };
const receiptPath = dir => path.join(dir, "mapping-results.json");
const local = (root, rel) => {
  const file = path.resolve(root, rel);
  if (!rel || path.isAbsolute(rel) || !file.startsWith(path.resolve(root) + path.sep)) throw new Error("Invalid mapping receipt path");
  return file;
};
async function save(dir, receipt) {
  const temp = path.join(dir, `mapping-results.${randomUUID()}.tmp`);
  const file = await open(temp, "wx");
  try { await file.writeFile(JSON.stringify({ version: 1, ...receipt })); await file.sync(); }
  finally { await file.close(); }
  await renameWithRetry(temp, receiptPath(dir));
  if (process.platform !== "win32") {
    const directory = await open(dir, "r");
    try { await directory.sync(); } finally { await directory.close(); }
  }
}
async function matches(root, file) {
  if (!Number.isSafeInteger(file.bytes) || file.bytes < 0 || !/^[a-f0-9]{64}$/.test(file.sha256)) return false;
  const abs = local(root, file.rel);
  return (await stat(abs)).size === file.bytes && await digest(abs) === file.sha256;
}

export async function readMappingTask(dir) {
  try {
    const receipt = JSON.parse(await readFile(receiptPath(dir), "utf8"));
    if (receipt.version !== 1 || typeof receipt.uuid !== "string" || !receipt.uuid || !/^[a-f0-9]{64}$/.test(receipt.fingerprint)) throw new Error("Mapping task receipt is invalid; local files retained");
    return receipt;
  } catch (error) { if (error.code === "ENOENT") return null; throw error; }
}
export async function sealMappingTask(dir, fingerprint, uuid, submission = undefined) {
  await save(dir, { phase: "task", fingerprint, uuid, ...(submission ? { submission } : {}) });
}

export async function readMappingCache(dir, fingerprint, log = () => {}) {
  let receipt;
  try { receipt = JSON.parse(await readFile(receiptPath(dir), "utf8")); }
  catch (error) { if (error.code !== "ENOENT") log("Mapping receipt unreadable; retaining files for recovery"); return null; }
  if (receipt.version !== 1 || receipt.fingerprint !== fingerprint) return null;
  if (receipt.phase === "task") return null;
  try {
    if (receipt.phase === "outputs" && Array.isArray(receipt.files) && receipt.files.length) {
      let valid = true;
      for (const file of receipt.files) if (!await matches(path.join(dir, "out"), file)) { valid = false; break; }
      if (valid) return receipt;
    }
    // If unpacking or later packaging was interrupted, the verified archive may still be available.
    if (receipt.archive && await matches(dir, receipt.archive)) return { ...receipt, phase: "archive" };
  } catch {}
  log("Mapping receipt failed its content check; retaining existing files and recovering from the engine");
  return null;
}

export async function sealMappingArchive({ dir, fingerprint, uuid, info, python = "python3", odmPath }) {
  const zip = path.join(dir, "all.zip");
  // Validate CRCs and extraction paths before the engine's working copy can be freed.
  const code = `import sys,zipfile,pathlib,stat
with zipfile.ZipFile(sys.argv[1]) as z:
 for i in z.infolist():
  p=pathlib.PurePosixPath(i.filename.replace('\\\\','/'))
  if p.is_absolute() or '..' in p.parts or ':' in i.filename or stat.S_ISLNK(i.external_attr >> 16): raise ValueError('Unsafe archive entry')
 if not z.infolist() or z.testzip() is not None: raise ValueError('Invalid archive contents')
`;
  const script = path.join(dir, "mapping-archive-check.py");
  await writeFile(script, code);
  const bat = process.platform === "win32" && /\.(bat|cmd)$/i.test(python);
  await run(bat ? "cmd.exe" : python, bat ? ["/d", "/c", python, script, zip] : [script, zip], { timeout: 3_600_000, maxBuffer: 1 << 20, windowsHide: true, env: { ...process.env, ODM_PATH: odmPath ?? process.env.ODM_PATH ?? "" } });
  const archive = { rel: "all.zip", bytes: (await stat(zip)).size, sha256: await digest(zip) };
  const receipt = { phase: "archive", fingerprint, uuid, info, archive };
  await save(dir, receipt);
  return receipt;
}

export async function sealMappingOutputs(dir, receipt) {
  const root = path.join(dir, "out"), files = [];
  async function scan(folder) {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const abs = path.join(folder, entry.name);
      if (entry.isDirectory()) await scan(abs);
      else if (entry.isFile()) files.push({ rel: path.relative(root, abs).split(path.sep).join("/"), bytes: (await stat(abs)).size, sha256: await digest(abs) });
      else throw new Error("Unexpected link or special file in mapping results");
    }
  }
  await scan(root);
  if (!files.length || !files.some(f => /^(odm_orthophoto|odm_dem|odm_texturing(?:_25d)?|odm_georeferencing|submodels)\//.test(f.rel))) throw new Error("No mapping artifacts to preserve");
  const next = { ...receipt, phase: "outputs", files };
  await save(dir, next);
  return next;
}
