/**
 * Map tiles at the depth the data really has (ODM audit P2-3 / Stage 4, owner approval 2026-11-30).
 *
 * OpenDroneMap's `--tiles` picks the deepest zoom from the map's resolution as if the site were on the equator, so a
 * 3.6 cm map in Ohio was tiled to zoom 23 (1.4 cm/px there): that level alone was 74% of the tiles and up to 38% of the
 * whole job (audit §3c, Bellus), adding no detail. FUSION runs OpenDroneMap WITHOUT `--tiles` and makes the same tiles
 * itself with OpenDroneMap's own tiler (same gdal2tiles settings, same DEM colours and hillshade, same folders:
 * orthophoto_tiles, dsm_tiles, dtm_tiles), only with the latitude taken into account:
 *   deepest zoom = ceil(log2(ground pixel at zoom 0 × cos(latitude) / data resolution)), capped at 23
 * i.e. the first level whose pixels are at least as fine as the data. FUSION VIEWER zooms beyond the deepest tiles as
 * before (MapLibre over-zooms a raster source past its maxzoom), so customers lose no detail.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const validColorRange = range => range?.recipe === "percentile-2-98-v1" && Number.isFinite(range.min) && Number.isFinite(range.max) && range.min < range.max;

async function tileCount(directory) {
  let count = 0;
  for (const z of await readdir(directory, { withFileTypes: true })) if (z.isDirectory() && /^\d+$/.test(z.name))
    for (const x of await readdir(path.join(directory, z.name), { withFileTypes: true })) if (x.isDirectory() && /^\d+$/.test(x.name))
      for (const y of await readdir(path.join(directory, z.name, x.name), { withFileTypes: true })) if (y.isFile() && /^\d+\.png$/.test(y.name)) count++;
  return count;
}

/** Deepest useful zoom for a raster of `resolutionM` metres per pixel at `latDeg` (exported for tests). */
export function maxUsefulZoom(resolutionM, latDeg) {
  if (!Number.isFinite(resolutionM) || resolutionM <= 0 || !Number.isFinite(latDeg) || Math.abs(latDeg) > 85.05112878)
    throw new Error("Map tiles require a positive metre resolution and a valid Web Mercator latitude");
  const equator = (2 * Math.PI * 6378137) / 256; // metres per pixel at zoom 0 on the equator
  const z = Math.ceil(Math.log2((equator * Math.cos((latDeg * Math.PI) / 180)) / resolutionM));
  return Math.max(5, Math.min(23, z));
}

/** What OpenDroneMap itself would pick (no latitude), for the record. */
export function odmZoom(resolutionM) {
  return Math.max(5, Math.min(23, Math.ceil(Math.log2((2 * Math.PI * 637_813_700) / 256 / (resolutionM * 100)))));
}

const PY = String.raw`
import json, math, os, sys, shutil, tempfile
ODM = os.environ.get("ODM_PATH", "")
for d in (os.path.join(ODM, "SuperBuild", "install", "bin"),):
    if os.path.isdir(d) and hasattr(os, "add_dll_directory"):
        os.add_dll_directory(d)
for d in (ODM, os.path.join(ODM, "SuperBuild", "install", "lib", "python3.12", "dist-packages"), os.path.join(ODM, "SuperBuild", "install", "bin", "opensfm")):
    if os.path.isdir(d) and d not in sys.path:
        sys.path.append(d)
import rasterio
from rasterio.warp import transform as wtransform
from opendm.tiles.tiler import generate_tiles
from fusion_elevation import colorize
kind, tif, out_dir, conc = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4])
with rasterio.open(tif) as s:
    res_m = abs(s.transform.a)
    b = s.bounds
    xs, ys = wtransform(s.crs, "EPSG:4326", [(b.left + b.right) / 2], [(b.top + b.bottom) / 2])
lat = ys[0]
# OpenDroneMap's tiler computes its zoom from a resolution in cm at the equator: hand it the latitude-corrected one.
eff_cm = res_m * 100 / max(0.05, math.cos(math.radians(lat)))
# The convenience wrappers swallow tiler errors. Call the underlying generator so an interrupted
# process cannot turn an existing but incomplete directory into a successful result.
aux = None
color_range = None
try:
    image = tif
    if kind != "ortho":
        aux = tempfile.mkdtemp(prefix="fusion-dem-", dir=out_dir)
        image, color_range = colorize(tif, aux, ODM)
    generate_tiles(image, out_dir, conc, eff_cm)
finally:
    if aux:
        if not os.path.realpath(aux).startswith(os.path.realpath(out_dir) + os.sep): raise RuntimeError("Invalid temporary elevation directory")
        shutil.rmtree(aux)
tiles = 0
for root, dirs, files in os.walk(out_dir):
    for name in files:
        if name.endswith('.png'):
            file = os.path.join(root, name)
            with open(file, 'rb') as tile:
                if tile.read(8) != b'\x89PNG\r\n\x1a\n': raise RuntimeError("Invalid or unfinished map tile")
            tiles += 1
if not tiles or not os.path.isfile(os.path.join(out_dir, 'tilemapresource.xml')):
    raise RuntimeError("Tiling produced no complete map pyramid")
print("FUSIONJSON " + json.dumps({"ok": True, "tiles": tiles, "resolutionM": res_m, "lat": lat, "effectiveCm": eff_cm, "colorRange": color_range}))
`;

/**
 * Tiles for every map OpenDroneMap made (orthophoto, DSM, DTM), recovering interrupted/stale pyramids.
 * Returns [{ kind, maxZoom, odmWouldUse, resolutionM, lat }]. A failure preserves prior outputs and prevents
 * processing completion; normal worker/Resume retries reuse completed ODM stages and pyramids.
 */
export async function makeTiles({ dataset, python, odmPath, workDir, concurrency = 8, log = () => {}, runHelper = run }) {
  if (!python) return [];
  await mkdir(workDir, { recursive: true });
  const script = path.join(workDir, "fusion_tiles.py");
  await writeFile(script, PY);
  await writeFile(path.join(workDir, "fusion_elevation.py"), await readFile(new URL("./elevation.py", import.meta.url)));
  const bat = /\.bat$/i.test(python);
  const out = [], failures = [];
  for (const [kind, tif, dir] of [["ortho", "odm_orthophoto/odm_orthophoto.tif", "orthophoto_tiles"], ["dem", "odm_dem/dsm.tif", "dsm_tiles"], ["dem", "odm_dem/dtm.tif", "dtm_tiles"]]) {
    const src = path.join(dataset, tif), dst = path.join(dataset, dir);
    if (!existsSync(src)) continue;
    let staging = null, previous = null;
    try {
      const source = await stat(src), fingerprint = { bytes: source.size, modifiedMs: source.mtimeMs };
      try {
        const saved = JSON.parse(await readFile(path.join(dst, ".fusion-tiles.json"), "utf8"));
        if (saved.version === 1 && (kind === "ortho" || validColorRange(saved.result.colorRange)) && saved.source.bytes === fingerprint.bytes && saved.source.modifiedMs === fingerprint.modifiedMs && saved.result.kind === dir && Number.isInteger(saved.result.tiles) && saved.result.tiles > 0 && maxUsefulZoom(saved.result.resolutionM, saved.result.lat) === saved.result.maxZoom && existsSync(path.join(dst, "tilemapresource.xml")) && await tileCount(dst) === saved.result.tiles) {
          out.push({ ...saved.result, cached: true }); continue;
        }
      } catch {}
      staging = await mkdtemp(path.join(path.resolve(dataset), `.${dir}.fusion-`));
      const args = [script, kind, src, staging, String(concurrency)];
      const { stdout } = await runHelper(bat ? "cmd.exe" : python, bat ? ["/d", "/c", python, ...args] : args, { timeout: 6 * 3_600_000, maxBuffer: 1 << 24, windowsHide: true, env: { ...process.env, ODM_PATH: odmPath ?? process.env.ODM_PATH ?? "" } });
      const line = String(stdout).split(/\r?\n/).reverse().find((l) => l.startsWith("FUSIONJSON "));
      const r = line ? JSON.parse(line.slice(11)) : { ok: false };
      if (r.ok !== true || !Number.isInteger(r.tiles) || r.tiles <= 0 || !existsSync(path.join(staging, "tilemapresource.xml"))) throw new Error("Tiler did not confirm a complete map pyramid");
      if (kind === "dem" && !validColorRange(r.colorRange)) throw new Error("Elevation tiles did not confirm their display color range");
      const z = maxUsefulZoom(r.resolutionM, r.lat);
      const result = { kind: dir, maxZoom: z, odmWouldUse: odmZoom(r.resolutionM), resolutionM: r.resolutionM, lat: r.lat, tiles: r.tiles, ...(kind === "dem" ? { colorRange: r.colorRange } : {}) };
      const current = await stat(src);
      if (current.size !== fingerprint.bytes || current.mtimeMs !== fingerprint.modifiedMs) throw new Error("Source raster changed while tiles were being generated");
      await writeFile(path.join(staging, ".fusion-tiles.json"), JSON.stringify({ version: 1, source: fingerprint, result }));
      if (existsSync(dst)) {
        previous = `${staging}.previous`;
        await rename(dst, previous); // Preserve prior output, including interrupted/legacy pyramids.
      }
      try { await rename(staging, dst); staging = null; }
      catch (error) { if (previous && !existsSync(dst)) await rename(previous, dst); throw error; }
      out.push(result);
      log(`${dir}: tiles to zoom ${z} (${(r.resolutionM * 100).toFixed(1)} cm data at ${r.lat.toFixed(2)}°; OpenDroneMap alone would go to ${odmZoom(r.resolutionM)})`);
    } catch (e) {
      failures.push(`${dir}: ${String(e.message).slice(0, 200)}`);
      log(`Tiles for ${dir} failed: ${String(e.message).slice(0, 200)}`);
    } finally {
      // Only the uniquely created staging directory is disposable. Never remove the source or prior output.
      if (staging && path.dirname(staging) === path.resolve(dataset)) await rm(staging, { recursive: true, force: true }).catch(error => log(`Temporary tile cleanup pending: ${error.message}`));
    }
  }
  if (failures.length) throw new Error(`Map tiling did not finish; preserved outputs can be resumed. ${failures.join("; ")}`);
  return out;
}
