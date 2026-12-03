/**
 * Split-merge point clouds without the doubled overlap.
 *
 * OpenDroneMap's merge stage joins the submodel point clouds with lasmerge, which simply concatenates them: every
 * place two submodels overlap appears twice (measured 2026-11-23 on B2 forced into 2 parts: 124.8 M + 133.2 M =
 * 257.9 M points vs 153.9 M for the same photos in one run; 1.7× density in the overlap, the two copies ~7 cm apart).
 *
 * Fix: each spot keeps the points of the submodel whose own (core) photos are nearest, the partition OpenDroneMap's
 * split stage recorded in submodels/opensfm/clusters.geojson. Every submodel's cloud is cropped to its region and
 * the pieces are merged into a new file next to ODM's (ODM's own merged file is left as it is).
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import{execFileTracked}from"./util.mjs";

const run = execFileTracked;

const CODE = String.raw`
import json, os, re, subprocess, sys
import numpy as np
import pyproj
import rasterio.features
from rasterio.transform import from_origin
from scipy.spatial import cKDTree
from shapely.geometry import shape
from shapely.ops import unary_union

proj, out, pdal = sys.argv[1:4]
sub = os.path.join(proj, "submodels")
cl = json.load(open(os.path.join(sub, "opensfm", "clusters.geojson")))
zone = re.match(r"WGS84 UTM (\d+)([NS])", open(os.path.join(proj, "odm_georeferencing", "coords.txt")).readline().strip())
epsg = (32600 if zone.group(2) == "N" else 32700) + int(zone.group(1))
tr = pyproj.Transformer.from_crs(4326, epsg, always_xy=True)
pts = np.array([tr.transform(*f["geometry"]["coordinates"][:2]) for f in cl["features"]])
lab = np.array([int(f["properties"]["submodel"]) for f in cl["features"]])
lazs, xs, ys = {}, [], []
for k in sorted(set(lab.tolist())):
    d = os.path.join(sub, "submodel_%04d" % k, "odm_georeferencing")
    laz, bnd = os.path.join(d, "odm_georeferenced_model.laz"), os.path.join(d, "odm_georeferenced_model.bounds.geojson")
    if not (os.path.exists(laz) and os.path.exists(bnd)): continue
    lazs[k] = laz
    for f in json.load(open(bnd))["features"]:
        b = shape(f["geometry"]).bounds
        xs += [b[0], b[2]]; ys += [b[1], b[3]]
if len(lazs) < 2: sys.exit("fewer than 2 submodel point clouds")
x0, x1, y0, y1 = min(xs) - 10, max(xs) + 10, min(ys) - 10, max(ys) + 10
res = max(1.0, ((x1 - x0) * (y1 - y0) / 4e6) ** 0.5)
w, h = int(np.ceil((x1 - x0) / res)), int(np.ceil((y1 - y0) / res))
gx, gy = np.meshgrid(x0 + (np.arange(w) + 0.5) * res, y1 - (np.arange(h) + 0.5) * res)
_, idx = cKDTree(pts).query(np.c_[gx.ravel(), gy.ravel()])
grid = lab[idx].reshape(h, w).astype(np.int32)
polys = {k: [] for k in lazs}
for geom, v in rasterio.features.shapes(grid, transform=from_origin(x0, y1, res, res)):
    if int(v) in polys: polys[int(v)].append(shape(geom))
stages = []
for k, ps in polys.items():
    if not ps: continue
    stages += [{"type": "readers.las", "filename": lazs[k], "tag": "r%d" % k}, {"type": "filters.crop", "polygon": unary_union(ps).wkt, "inputs": ["r%d" % k], "tag": "c%d" % k}]
stages += [{"type": "filters.merge", "inputs": ["c%d" % k for k in polys if polys[k]]}, {"type": "writers.las", "filename": out, "forward": "all", "extra_dims": "all", "offset_x": "auto", "offset_y": "auto", "offset_z": "auto", "scale_x": 0.001, "scale_y": 0.001, "scale_z": 0.001}]
pj = out + ".pipeline.json"
json.dump({"pipeline": stages}, open(pj, "w"))
subprocess.run([pdal, "pipeline", pj], check=True)
os.remove(pj)
print(json.dumps({"parts": len([k for k in polys if polys[k]]), "gridM": round(res, 2)}))
`;

/** Returns { laz, parts } for the de-duplicated cloud, or null when it isn't a split run or the step fails. */
export async function dedupSplitCloud(outDir, { python, pdal, odmPath, workDir, log = console.log,resource={} }) {
  resource.signal?.throwIfAborted();
  const clusters = path.join(outDir, "submodels", "opensfm", "clusters.geojson");
  if (!python || !pdal || !existsSync(clusters) || !existsSync(path.join(outDir, "odm_georeferencing", "coords.txt"))) return null;
  const out = path.join(outDir, "odm_georeferencing", "odm_georeferenced_model.fusion.laz");
  const merged = path.join(outDir, "odm_georeferencing", "odm_georeferenced_model.laz");
  // Already made for this result (processing makes it; publishing reuses it).
  if (existsSync(out) && existsSync(`${out}.json`) && (!existsSync(merged) || statSync(out).mtimeMs >= statSync(merged).mtimeMs)) {
    try {
      return { laz: out, ...JSON.parse(readFileSync(`${out}.json`, "utf8")) };
    } catch {}
  }
  const script = path.join(workDir, "split_cloud.py");
  await mkdir(workDir, { recursive: true });
  await writeFile(script, CODE);
  try {
    const bat = /\.bat$/i.test(python);
    const args = [script, outDir, out, pdal];
    const { stdout } = await run(bat ? "cmd.exe" : python, bat ? ["/d", "/c", python, ...args] : args, { signal:resource.signal,session:resource.session,timeout: 3 * 3_600_000, maxBuffer: 1 << 22, env: { ...process.env, ODM_PATH: odmPath ?? process.env.ODM_PATH ?? "" } });
    const r = JSON.parse(stdout.trim().split("\n").pop());
    if (!existsSync(out)) return null;
    await writeFile(`${out}.json`, JSON.stringify(r));
    return { laz: out, ...r };
  } catch (e) {
    resource.signal?.throwIfAborted();
    log("split point cloud de-duplication failed", e.message);
    return null;
  }
}
