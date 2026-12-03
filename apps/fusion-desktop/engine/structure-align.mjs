/**
 * Puts a separately processed structure model at the same height as its area's map.
 *
 * Every OpenDroneMap run fixes its own heights from the photos' GPS. Runs over the same place agree well sideways
 * but not in height: measured 2026-11-23 on VAL-C1 (Sand Key), a structure run sat 2.82 m below the area run's
 * elevation map while its horizontal offset was 0.12 m. A structure shown with (or measured against) the area
 * would float or sink by that much.
 *
 * measureOffset: the structure run's own point cloud (same frame as its model) → highest point per 0.5 m cell,
 * compared with the area run's elevation (DSM) over the cells both cover: median difference = the height offset,
 * plus its spread. shiftGlb: writes a copy of the GLB with the offset removed (CESIUM_RTC centre height), leaving
 * OpenDroneMap's file untouched. Horizontal position is not changed (it agrees to ~0.1 m).
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

const CODE = String.raw`
import json, os, subprocess, sys, tempfile
import numpy as np
import rasterio
from rasterio.enums import Resampling
from rasterio.windows import from_bounds
laz, dsm, pdal = sys.argv[1:4]
res = 0.5
out = tempfile.mktemp(suffix=".tif")
pj = out + ".json"
json.dump({"pipeline": [laz, {"type": "writers.gdal", "filename": out, "resolution": res, "radius": res * 0.71, "output_type": "max", "data_type": "float32", "nodata": -9999}]}, open(pj, "w"))
subprocess.run([pdal, "pipeline", pj], check=True)
with rasterio.open(out) as s:
    top = s.read(1).astype(np.float64); b = s.bounds; h, w = top.shape
top[top < -9000] = np.nan
with rasterio.open(dsm) as s:
    ref = s.read(1, out_shape=(h, w), window=from_bounds(b.left, b.bottom, b.right, b.top, s.transform), boundless=True, fill_value=-9999, resampling=Resampling.average).astype(np.float64)
ref[ref < -9000] = np.nan
os.remove(out); os.remove(pj)
m = np.isfinite(top) & np.isfinite(ref)
if m.sum() < 400:
    print(json.dumps({"ok": False, "why": "too little overlap with the area map", "cells": int(m.sum())})); sys.exit(0)
d = top[m] - ref[m]
med = float(np.median(d))
print(json.dumps({"ok": True, "dz": round(med, 3), "spread": round(float(np.median(np.abs(d - med))), 3), "p90": round(float(np.percentile(np.abs(d - med), 90)), 3), "cells": int(m.sum()), "overlapM2": round(float(m.sum() * res * res))}))
`;

/** { ok, dz (structure minus area, m), spread, p90, cells } or { ok: false, why }. */
export async function measureOffset({ structureDir, areaDir, python, pdal, odmPath, workDir, log = console.log }) {
  const laz = [path.join(structureDir, "odm_georeferencing", "odm_georeferenced_model.laz")].find(existsSync);
  const dsm = [path.join(areaDir, "odm_dem", "dsm.tif")].find(existsSync);
  if (!laz || !dsm || !python || !pdal) return { ok: false, why: !dsm ? "the area run has no elevation map" : "no point cloud for the structure" };
  const script = path.join(workDir, "structure_align.py");
  await mkdir(workDir, { recursive: true });
  await writeFile(script, CODE);
  try {
    const bat = /\.bat$/i.test(python);
    const args = [script, laz, dsm, pdal];
    const { stdout } = await run(bat ? "cmd.exe" : python, bat ? ["/d", "/c", python, ...args] : args, { timeout: 3_600_000, maxBuffer: 1 << 22, env: { ...process.env, ODM_PATH: odmPath ?? process.env.ODM_PATH ?? "" } });
    return JSON.parse(stdout.trim().split("\n").pop());
  } catch (e) {
    log("structure height alignment failed", e.message);
    return { ok: false, why: "measurement failed" };
  }
}

/** Copy of an OpenDroneMap GLB raised by -dz metres (dz = structure minus area). Returns the new path. */
export function shiftGlb(src, dst, dz) {
  const buf = readFileSync(src);
  if (buf.readUInt32LE(0) !== 0x46546c67) throw new Error("not a GLB");
  const jsonLen = buf.readUInt32LE(12);
  const g = JSON.parse(buf.subarray(20, 20 + jsonLen).toString("utf8"));
  // A translation on the scene's root nodes (file axes: east, north, up) is applied by every glTF viewer (three.js,
  // Blender, Cesium); the CESIUM_RTC centre alone is ignored by most of them.
  const roots = g.scenes?.[g.scene ?? 0]?.nodes ?? [];
  if (!roots.length) throw new Error("GLB has no scene nodes");
  for (const i of roots) {
    const n = g.nodes[i];
    if (n.matrix) throw new Error("GLB node uses a matrix");
    const t = n.translation ?? [0, 0, 0];
    t[2] = Math.round((t[2] - dz) * 1000) / 1000;
    n.translation = t;
  }
  g.extras = { ...(g.extras ?? {}), fusionHeightShiftM: Math.round(-dz * 1000) / 1000 };
  let js = Buffer.from(JSON.stringify(g), "utf8");
  const pad = (4 - (js.length % 4)) % 4;
  js = Buffer.concat([js, Buffer.alloc(pad, 0x20)]);
  const rest = buf.subarray(20 + jsonLen);
  const head = Buffer.alloc(20);
  head.writeUInt32LE(0x46546c67, 0);
  head.writeUInt32LE(2, 4);
  head.writeUInt32LE(12 + 8 + js.length + rest.length, 8);
  head.writeUInt32LE(js.length, 12);
  head.writeUInt32LE(0x4e4f534a, 16);
  writeFileSync(dst, Buffer.concat([head, js, rest]));
  return dst;
}
