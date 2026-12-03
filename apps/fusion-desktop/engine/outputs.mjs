/**
 * OpenDroneMap results → FUSION layers, and the verified upload to atomicxr.com.
 * Packages ODM outputs for upload (tiles + GeoTIFF + GLB + LAZ + report). Packaging only: says nothing about output quality.
 */
import { execFile } from "node:child_process";
import { mkdirSync, existsSync, readFileSync, statSync, readdirSync,createReadStream } from "node:fs";
import { mkdir, readdir, rm, writeFile,stat } from "node:fs/promises";
import {createHash}from"node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import { pool, upload, walk,execFileTracked } from "./util.mjs";
import { dedupSplitCloud } from "./split-cloud.mjs";
import { shiftGlb } from "./structure-align.mjs";
import { glbFromAlignedObj, shiftRaster } from "./heights.mjs";

const run = execFileTracked;
const nativeOptions=resource=>({signal:resource?.signal,session:resource?.session});

// ── tiles → bounds ───────────────────────────────────────────────────────────
const tile2lon = (x, z) => (x / 2 ** z) * 360 - 180;
const tile2lat = (y, z) => { const n = Math.PI - (2 * Math.PI * y) / 2 ** z; return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n))); };

export async function tileInfo(dir, expect) {
  const zs = (await readdir(dir).catch(() => [])).filter((z) => /^\d+$/.test(z)).map(Number).sort((a, b) => a - b);
  if (!zs.length) return null;
  const z = zs[zs.length - 1];
  const xs = (await readdir(path.join(dir, String(z)))).filter((x) => /^\d+$/.test(x)).map(Number);
  const ys = [];
  for (const x of xs) for (const y of await readdir(path.join(dir, String(z), String(x)))) if (/^\d+\.png$/.test(y)) ys.push(Number(y.replace(".png", "")));
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs) + 1, Math.min(...ys), Math.max(...ys) + 1];
  const xyz = [tile2lon(x0, z), tile2lat(y1, z), tile2lon(x1, z), tile2lat(y0, z)];
  const flip = (y) => 2 ** z - y;
  const tms = [tile2lon(x0, z), tile2lat(flip(y0), z), tile2lon(x1, z), tile2lat(flip(y1), z)];
  // gdal2tiles writes TMS unless told otherwise: decide by which box contains the photos.
  const inside = (b) => expect && expect[0] >= b[0] - 0.01 && expect[2] <= b[2] + 0.01 && expect[1] >= b[1] - 0.01 && expect[3] <= b[3] + 0.01;
  const scheme = existsSync(path.join(dir, "tilemapresource.xml")) && !inside(xyz) ? "tms" : inside(tms) && !inside(xyz) ? "tms" : "xyz";
  return { minZoom: zs[0], maxZoom: z, bounds: scheme === "tms" ? tms : xyz, scheme };
}

/** Unzip with Windows' own tar (bsdtar reads zip), falling back to PowerShell. Never Git Bash's GNU tar: it reads "D:" as a host. */
export async function unzip(zip, outDir, log = console.log,resource={}) {
  resource.signal?.throwIfAborted();
  // Linux (the cloud container): GNU tar can't read zip files, so use `unzip` if present, else Python's zipfile
  // (the OpenDroneMap image always has python3).
  if (process.platform !== "win32") {
    try {
      await run("unzip", ["-q", "-o", zip, "-d", outDir], { ...nativeOptions(resource),timeout: 3_600_000, maxBuffer: 1 << 24 });
    } catch (e) {
      resource.signal?.throwIfAborted();
      log("unzip unavailable or failed, using python zipfile:", String(e.message).split("\n")[0]);
      await run("python3", ["-c", "import sys,zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])", zip, outDir], { ...nativeOptions(resource),timeout: 3_600_000, maxBuffer: 1 << 24 });
    }
    return;
  }
  // Windows: its own bsdtar (System32) reads zip; PowerShell as a fallback.
  const tar = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
  try {
    await run(tar, ["-xf", zip, "-C", outDir], { ...nativeOptions(resource),timeout: 3_600_000, maxBuffer: 1 << 24 });
  } catch (e) {
      resource.signal?.throwIfAborted();
    log("tar failed, using Expand-Archive:", e.message.split("\n")[0]);
    await run("powershell.exe", ["-NoProfile", "-Command", `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${outDir}' -Force`], { ...nativeOptions(resource),timeout: 7_200_000, maxBuffer: 1 << 24 });
  }
}

/**
 * Elevation/raster statistics with GDAL from ODM's own Python — only measured values go to the viewer.
 * python: a .bat that sets up ODM's environment (NodeODM's helpers/odm_python.bat, or FUSION Desktop's copy).
 */
export async function rasterStats(file, { python, odmPath, workDir, log = console.log, preview = null,resource={} }) {
  resource.signal?.throwIfAborted();
  if (!python || !existsSync(python) || !existsSync(file)) return null;
  // validShare = share of pixels that have data (GDAL mask band, read downsampled to ≤1024 px wide).
  // With a preview ({ out, kind: "ortho" | "dem" }) it also writes an image for visual review and measures:
  //   ortho → sharpness = variance of the Laplacian over pixels with data (higher = crisper; relative, not calibrated)
  //   dem   → hillshade PNG (spikes, pits and holes show plainly) + spikeShare = share of cells more than
  //           max(2 m, 5 × MAD) from their 3×3 neighbourhood median.
  const code = [
    "import sys,json",
    "from osgeo import gdal",
    "ds=gdal.Open(sys.argv[1]);b=ds.GetRasterBand(1);mn,mx,mean,sd=b.ComputeStatistics(False);gt=ds.GetGeoTransform()",
    "W=min(1024,ds.RasterXSize);H=max(1,int(ds.RasterYSize*W/ds.RasterXSize))",
    "m=b.GetMaskBand().ReadRaster(0,0,ds.RasterXSize,ds.RasterYSize,W,H);v=sum(1 for c in m if c)/max(1,len(m))",
    "res={'min':mn,'max':mx,'mean':mean,'resolution':abs(gt[1]),'width':ds.RasterXSize,'height':ds.RasterYSize,'validShare':round(v,3)}",
    "if len(sys.argv)>3:",
    "  import numpy as np",
    "  out,kind=sys.argv[2],sys.argv[3]",
    "  PW=min(1600,ds.RasterXSize);PH=max(1,int(ds.RasterYSize*PW/ds.RasterXSize))",
    "  if kind=='ortho':",
    "    gdal.Translate(out,ds,format='JPEG',width=PW,height=PH,bandList=[1,2,3],creationOptions=['QUALITY=85'])",
    "    g=ds.GetRasterBand(2).ReadAsArray(buf_xsize=PW,buf_ysize=PH).astype('float32')",
    "    mk=ds.GetRasterBand(1).GetMaskBand().ReadAsArray(buf_xsize=PW,buf_ysize=PH)[1:-1,1:-1]>0",
    "    lap=4*g[1:-1,1:-1]-g[:-2,1:-1]-g[2:,1:-1]-g[1:-1,:-2]-g[1:-1,2:]",
    "    res['sharpness']=round(float(np.var(lap[mk])),1) if mk.any() else None",
    "  else:",
    "    small=gdal.Translate('/vsimem/dem.tif',ds,width=PW,height=PH,resampleAlg='average')",
    "    hs=gdal.DEMProcessing('/vsimem/hs.tif',small,'hillshade',computeEdges=True)",
    "    gdal.Translate(out,hs,format='PNG')",
    "    sb=small.GetRasterBand(1);z=sb.ReadAsArray().astype('float64');ok=sb.GetMaskBand().ReadAsArray()>0",
    "    zf=np.where(ok,z,np.nan);pad=np.pad(zf,1,mode='edge')",
    "    stack=np.stack([pad[i:i+zf.shape[0],j:j+zf.shape[1]] for i in range(3) for j in range(3)])",
    "    med=np.nanmedian(stack,axis=0);d=np.abs(zf-med);dv=d[ok & ~np.isnan(d)]",
    "    if dv.size:",
    "      mad=float(np.median(dv));thr=max(2.0,5*mad);res['spikeShare']=round(float((dv>thr).mean()),4);res['spikeThresholdM']=round(thr,2)",
    "print(json.dumps(res))",
  ].join("\n");
  const script = path.join(workDir, "raster_stats.py");
  await mkdir(workDir, { recursive: true });
  await writeFile(script, code);
  try {
    const bat = /\.bat$/i.test(python);
    const args = preview ? [file, preview.out, preview.kind] : [file];
    const { stdout } = await run(bat ? "cmd.exe" : python, bat ? ["/d", "/c", python, script, ...args] : [script, ...args], {
      ...nativeOptions(resource),timeout: 300_000,
      maxBuffer: 1 << 20,
      env: { ...process.env, ODM_PATH: odmPath ?? process.env.ODM_PATH ?? "" },
    });
    return JSON.parse(stdout.trim().split("\n").pop());
  } catch (e) {
    resource.signal?.throwIfAborted();
    log("stats failed", file, e.message);
    return null;
  }
}

/** UTM (WGS84) → [lng, lat]. Standard inverse transverse Mercator (Snyder), sub-millimetre for map footprints. */
export function utmToLngLat(e, n, zone, north = true) {
  const a = 6378137, f = 1 / 298.257223563, k0 = 0.9996;
  const e2 = f * (2 - f), ep2 = e2 / (1 - e2);
  const x = e - 500000, y = north ? n : n - 10000000;
  const m = y / k0;
  const mu = m / (a * (1 - e2 / 4 - (3 * e2 ** 2) / 64 - (5 * e2 ** 3) / 256));
  const e1 = (1 - Math.sqrt(1 - e2)) / (1 + Math.sqrt(1 - e2));
  const p1 = mu + ((3 * e1) / 2 - (27 * e1 ** 3) / 32) * Math.sin(2 * mu) + ((21 * e1 ** 2) / 16 - (55 * e1 ** 4) / 32) * Math.sin(4 * mu) + ((151 * e1 ** 3) / 96) * Math.sin(6 * mu) + ((1097 * e1 ** 4) / 512) * Math.sin(8 * mu);
  const c1 = ep2 * Math.cos(p1) ** 2, t1 = Math.tan(p1) ** 2;
  const n1 = a / Math.sqrt(1 - e2 * Math.sin(p1) ** 2), r1 = (a * (1 - e2)) / (1 - e2 * Math.sin(p1) ** 2) ** 1.5;
  const d = x / (n1 * k0);
  const lat = p1 - ((n1 * Math.tan(p1)) / r1) * (d ** 2 / 2 - ((5 + 3 * t1 + 10 * c1 - 4 * c1 ** 2 - 9 * ep2) * d ** 4) / 24 + ((61 + 90 * t1 + 298 * c1 + 45 * t1 ** 2 - 252 * ep2 - 3 * c1 ** 2) * d ** 6) / 720);
  const lng = (d - ((1 + 2 * t1 + c1) * d ** 3) / 6 + ((5 - 2 * c1 + 28 * t1 - 3 * c1 ** 2 + 8 * ep2 + 24 * t1 ** 2) * d ** 5) / 120) / Math.cos(p1);
  return [((zone - 1) * 6 - 180 + 3) + (lng * 180) / Math.PI, (lat * 180) / Math.PI];
}

/**
 * Where an OpenDroneMap GLB sits on the map: its vertex bounds (east/north metres around the CESIUM_RTC centre,
 * z up) in the UTM zone of coords.txt → [minLng, minLat, maxLng, maxLat]. Null when it can't be read.
 */
export function glbFootprint(glb, coordsFile) {
  try {
    const zone = readFileSync(coordsFile, "utf8").split(/\r?\n/)[0].match(/UTM\s+(\d+)\s*([NS])/i);
    if (!zone) return null;
    const buf = readFileSync(glb);
    if (buf.readUInt32LE(0) !== 0x46546c67) return null;
    const g = JSON.parse(buf.subarray(20, 20 + buf.readUInt32LE(12)).toString("utf8"));
    const c = g.extensions?.CESIUM_RTC?.center;
    if (!c) return null;
    const acc = (g.meshes ?? []).flatMap((m) => m.primitives.map((p) => g.accessors[p.attributes.POSITION])).filter((a) => a?.min && a?.max);
    if (!acc.length) return null;
    const mn = [0, 1].map((i) => Math.min(...acc.map((a) => a.min[i])));
    const mx = [0, 1].map((i) => Math.max(...acc.map((a) => a.max[i])));
    const z = Number(zone[1]), north = zone[2].toUpperCase() === "N";
    const corners = [[mn[0], mn[1]], [mx[0], mn[1]], [mx[0], mx[1]], [mn[0], mx[1]]].map(([x, y]) => utmToLngLat(c[0] + x, c[1] + y, z, north));
    const r = (v) => Math.round(v * 1e7) / 1e7;
    return [r(Math.min(...corners.map((p) => p[0]))), r(Math.min(...corners.map((p) => p[1]))), r(Math.max(...corners.map((p) => p[0]))), r(Math.max(...corners.map((p) => p[1])))];
  } catch {
    return null;
  }
}

/** PDAL (ships with OpenDroneMap): FUSION Desktop / office PC under ODM's SuperBuild, the cloud image under /code. */
export function pdalPath(odmPath) {
  const exe = process.platform === "win32" ? "pdal.exe" : "pdal";
  return [odmPath && path.join(odmPath, "SuperBuild", "install", "bin", exe), path.join("/code", "SuperBuild", "install", "bin", exe), "/usr/local/bin/pdal", "/usr/bin/pdal"].find((p) => p && existsSync(p)) ?? null;
}

/**
 * Web inspection copy of a point cloud: ≤ maxPoints, shifted into the 3D model's local frame (ODM's coords.txt
 * offset, the same origin as its GLB) so float32 keeps millimetres and the cloud lines up with the model,
 * written as binary PLY (x, y, z, colour, ODM class). The full LAZ stays the deliverable.
 * Returns { count, kept, offset, offsetSource, bounds } or null.
 */
export async function cloudPreview(laz, out, { odmPath, coordsFile = null, maxPoints = 1_500_000, log = console.log,resource={} } = {}) {
  resource.signal?.throwIfAborted();
  const pdal = pdalPath(odmPath);
  if (!pdal || !existsSync(laz)) return null;
  try {
    const opts = { ...nativeOptions(resource),timeout: 900_000, maxBuffer: 64 << 20, cwd: path.dirname(pdal) };
    const info = JSON.parse((await run(pdal, ["info", "--metadata", laz], opts)).stdout);
    const md = info.metadata ?? {};
    const count = Number(md.count) || 0;
    let offset = [Number(md.offset_x) || 0, Number(md.offset_y) || 0];
    let offsetSource = "las-header";
    if (coordsFile && existsSync(coordsFile)) {
      const m = readFileSync(coordsFile, "utf8").split(/\r?\n/)[1]?.trim().split(/\s+/).map(Number);
      if (m?.length >= 2 && m.every(Number.isFinite)) (offset = [m[0], m[1]]), (offsetSource = "odm-coords");
    }
    const step = Math.max(1, Math.ceil(count / maxPoints));
    const pipeline = [
      { type: "readers.las", filename: laz },
      ...(step > 1 ? [{ type: "filters.decimation", step }] : []),
      { type: "filters.transformation", matrix: `1 0 0 ${-offset[0]} 0 1 0 ${-offset[1]} 0 0 1 0 0 0 0 1` },
      { type: "writers.ply", filename: out, storage_mode: "little endian", dims: "X=float32,Y=float32,Z=float32,Red=uint8,Green=uint8,Blue=uint8,Classification=uint8" },
    ];
    const pj = `${out}.pipeline.json`;
    await writeFile(pj, JSON.stringify({ pipeline }));
    await run(pdal, ["pipeline", pj], opts);
    await rm(pj, { force: true }).catch(() => {});
    if (!existsSync(out)) return null;
    const b = { minx: md.minx, maxx: md.maxx, miny: md.miny, maxy: md.maxy, minz: md.minz, maxz: md.maxz };
    return { count, kept: Math.ceil(count / step), step, offset, offsetSource, bounds: b, bytes: statSync(out).size };
  } catch (e) {
    resource.signal?.throwIfAborted();
    log("point cloud preview failed", laz, e.message);
    return null;
  }
}

/**
 * Package an ODM project folder (or NodeODM's unzipped all.zip, same layout) into FUSION layers.
 * Returns { layers, files: [[rel, abs, kind, part]] } where part is "tiles" or "file".
 */
/** OpenDroneMap's own reconstruction statistics (odm_report/stats.json), reduced to what quality checks use. */
export function processingStats(outDir) {
  const file = path.join(outDir, "odm_report", "stats.json");
  if (!existsSync(file)) return null;
  try {
    const j = JSON.parse(readFileSync(file, "utf8"));
    const r = j.reconstruction_statistics ?? {};
    const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
    const gps = j.gps_errors ?? {};
    const gcp = j.gcp_errors ?? {};
    return {
      shotsTotal: num(r.initial_shots_count),
      shotsReconstructed: num(r.reconstructed_shots_count),
      pointsReconstructed: num(r.reconstructed_points_count),
      components: num(r.components),
      gpsErrorM: num(gps.average_error),
      reprojectionErrorPx: num(r.reprojection_error_pixels),
      gcpUsed: Boolean(gcp && Object.keys(gcp).length && num(gcp.average_error) != null),
    };
  } catch {
    return null;
  }
}

export async function packageOutputs(outDir, expectBounds, stats, opts = {}) {
  opts.resource?.signal?.throwIfAborted();
  const processing = processingStats(outDir);
  const layers = [];
  const files = [];
  const add = (rel, abs, kind, part) => { files.push([rel, abs, kind, part]); return rel; };
  const has = (p) => existsSync(path.join(outDir, p));
  if (!has("odm_orthophoto") && !has("odm_texturing") && !has("odm_georeferencing") && !has("odm_dem")) {
    // NodeODM reports success even when ODM never ran; report what ODM printed instead of finishing with nothing.
    const out = [path.join(outDir, "task_output.txt"), path.join(outDir, "log.json")].find((p) => existsSync(p));
    const tail = out ? readFileSync(out, "utf8").trim().split("\n").slice(-8).join(" | ") : "no output";
    throw Object.assign(new Error(`The mapping engine produced no results: ${tail.slice(0, 1500)}`), { retryable: false });
  }
  const size = (p) => statSync(path.join(outDir, p)).size;
  const tiles = async (kind, folder, extra) => {
    const t = has(folder) ? await tileInfo(path.join(outDir, folder), expectBounds) : null;
    for (const f of t ? await walk(path.join(outDir, folder)) : []) if (f.endsWith(".png")) add(`${kind.toLowerCase()}/tiles/${path.relative(path.join(outDir, folder), f).split(path.sep).join("/")}`, f, kind, "tiles");
    return t ? { tiles: `${kind.toLowerCase()}/tiles`, minZoom: t.minZoom, maxZoom: t.maxZoom, bounds: t.bounds, scheme: t.scheme, ...extra } : extra;
  };

  // Preview images for visual review (written next to the outputs, uploaded with the layer).
  const pvDir = path.join(outDir, "fusion_previews");
  const preview = (kind, rel) => {
    const out = path.join(pvDir, rel.replace(/\//g, "_"));
    return { out, rel, kind };
  };
  const attachPreview = (pv, st, layerKind) => (st && existsSync(pv.out) ? add(pv.rel, pv.out, layerKind, "preview") : null);
  if (existsSync(outDir)) { try { mkdirSync(pvDir, { recursive: true }); } catch {} }

  // Heights (engine/heights.mjs): opts.heights is the checked USGS lidar decision for this run ("aligned": OpenDroneMap
  // already moved everything except the GLB; "height-shifted": one vertical shift; "relative"/missing: GPS heights).
  // Structure runs add their measured match to the area map (opts.modelAlign). One total shift goes to the elevation
  // maps, the point cloud and the 3D model alike; OpenDroneMap's own files stay untouched (corrected copies are published).
  const hz = opts.heights ?? null;
  const ma = opts.modelAlign;
  const matchDz = ma?.ok && Number.isFinite(ma.dz) && Math.abs(ma.dz) <= 50 ? -ma.dz : 0;
  const lidarDz = hz?.status === "height-shifted" && Number.isFinite(hz.shiftM) ? hz.shiftM : 0;
  const zShift = Math.round((matchDz + lidarDz) * 1000) / 1000;
  const trueHeights = ["aligned", "height-shifted", "matched-to-area"].includes(hz?.status);
  const heightsMeta = hz ? Object.fromEntries(Object.entries(hz).filter(([k]) => !["measured"].includes(k))) : null;

  if (has("odm_orthophoto/odm_orthophoto.tif")) {
    const t = await tiles("ORTHOMOSAIC", "orthophoto_tiles", {});
    const pv = preview("ortho", "orthomosaic/preview.jpg");
    const st = await stats(path.join(outDir, "odm_orthophoto/odm_orthophoto.tif"), pv);
    const pvRel = attachPreview(pv, st, "ORTHOMOSAIC");
    layers.push({ kind: "ORTHOMOSAIC", title: "2D Map (orthomosaic)", ...t, file: add("orthomosaic/orthophoto.tif", path.join(outDir, "odm_orthophoto/odm_orthophoto.tif"), "ORTHOMOSAIC", "file"), fileBytes: size("odm_orthophoto/odm_orthophoto.tif"), meta: { scheme: t.scheme ?? "xyz", resolutionM: st?.resolution ?? null, pixels: st ? [st.width, st.height] : null, validShare: st?.validShare ?? null, sharpness: st?.sharpness ?? null, preview: pvRel, processing } });
  }
  for (const [kind, name, surface] of [["DSM", "dsm", "surface"], ["DTM", "dtm", "terrain"]]) {
    if (!has(`odm_dem/${name}.tif`)) continue;
    const pv = preview("dem", `${kind.toLowerCase()}/preview.png`);
    let demFile = path.join(outDir, `odm_dem/${name}.tif`);
    if (zShift && opts.python) {
      const shifted = await shiftRaster({ src: demFile, dst: path.join(pvDir, `${name}_heights.tif`), dz: zShift, python: opts.python, odmPath: opts.odmPath, workDir: pvDir,resource:opts.resource }).catch((e) => {opts.resource?.signal?.throwIfAborted();(opts.log ?? console.log)(`${name} height correction failed: ${e.message}`);return null;});
      if (shifted) demFile = shifted;
    }
    const st = await stats(demFile, pv);
    const pvRel = attachPreview(pv, st, kind);
    const t = await tiles(kind, `${name}_tiles`, {});
    let colorRange = null;
    const colorReceipt = path.join(outDir, `${name}_tiles/.fusion-tiles.json`);
    if (existsSync(colorReceipt)) {
      const receipt = JSON.parse(readFileSync(colorReceipt, "utf8")), range = receipt.result?.colorRange;
      if (range) {
        const source = statSync(path.join(outDir, `odm_dem/${name}.tif`));
        if (range.recipe !== "percentile-2-98-v1" || !Number.isFinite(range.min) || !Number.isFinite(range.max) || range.min >= range.max || receipt.source?.bytes !== source.size || receipt.source?.modifiedMs !== source.mtimeMs) throw new Error("Elevation tiles need rebuilding to match their source and legend; existing files retained");
        colorRange = { ...range, min: range.min + zShift, max: range.max + zShift };
      }
    }
    layers.push({
      kind,
      title: kind === "DSM" ? "Elevation (surface)" : "Elevation (bare ground)",
      ...t,
      file: add(`${kind.toLowerCase()}/${name}.tif`, demFile, kind, "file"),
      fileBytes: statSync(demFile).size,
      meta: { scheme: t.scheme ?? "xyz", surface, unit: "m", min: st?.min ?? null, max: st?.max ?? null, ...(colorRange ? { colorRange } : {}), resolutionM: st?.resolution ?? null, validShare: st?.validShare ?? null, spikeShare: st?.spikeShare ?? null, spikeThresholdM: st?.spikeThresholdM ?? null, preview: pvRel, processing, datum: trueHeights ? hz.heights : "relative to the drone's GPS (not true elevation)", ...(zShift ? { heightShiftM: zShift } : {}) },
    });
  }
  const glb = ["odm_texturing/odm_textured_model_geo.glb", "odm_texturing_25d/odm_textured_model_geo.glb"].find(has);
  if (glb) {
    // Structure runs: the model raised/lowered to its area map's height when that was measured (OpenDroneMap's own
    // file is left as it is; the published copy carries the correction, recorded in meta.alignment).
    let src = path.join(outDir, glb);
    let alignment = null;
    const a = opts.modelAlign;
    mkdirSync(pvDir, { recursive: true });
    // OpenDroneMap makes the GLB before its lidar alignment and only moves the OBJ: rebuild the GLB from the aligned OBJ.
    if (hz?.status === "aligned" && opts.python) {
      const obj = path.join(outDir, glb.replace(/.glb$/, ".obj"));
      const re = existsSync(obj) ? await glbFromAlignedObj({ obj, glb: path.join(pvDir, "model_aligned.glb"), coords: path.join(outDir, "odm_georeferencing/coords.txt"), python: opts.python, odmPath: opts.odmPath, workDir: pvDir,resource:opts.resource }).catch(() => {opts.resource?.signal?.throwIfAborted();return null;}) : null;
      if (re) src = re;
      else (opts.log ?? console.log)("3D model: could not rebuild from the aligned mesh; the model keeps the unaligned position");
    }
    if (zShift) src = shiftGlb(src, path.join(pvDir, "model_height_matched.glb"), -zShift);
    if (a?.ok && matchDz) alignment = { heightShiftM: Math.round(matchDz * 100) / 100, spreadM: a.spread, p90M: a.p90, against: a.against ?? null, method: "point cloud vs area elevation map, median over the shared area" };
    else if (a) alignment = { heightShiftM: 0, note: a.why ?? "not measured" };
    layers.push({ kind: "MODEL_3D", title: glb.includes("25d") ? "Surface Model (2.5D)" : "3D Model", file: add("model3d/model.glb", src, "MODEL_3D", "file"), fileBytes: statSync(src).size, meta: { format: "glb", source: glb.includes("25d") ? "2.5D" : "full 3D", footprint: glbFootprint(path.join(outDir, glb), path.join(outDir, "odm_georeferencing/coords.txt")), ...(opts.purpose ? { purpose: opts.purpose } : {}), ...(alignment ? { alignment } : {}), processing } });
  }
  // Split-merge: OpenDroneMap merges maps, elevation and the point cloud, but not textured models, and builds only
  // 2.5D surface models inside split runs (skip_3dmodel forced on; measured 2026-11-23). Each submodel's
  // model is its own layer ("part i of N"), aligned with the others but not joined: never presented as one model.
  if (!glb && has("submodels")) {
    const parts = readdirSync(path.join(outDir, "submodels"))
      .filter((d) => /^submodel_\d+$/.test(d))
      .sort()
      .map((d) => ["odm_texturing/odm_textured_model_geo.glb", "odm_texturing_25d/odm_textured_model_geo.glb"].map((g) => `submodels/${d}/${g}`).find(has))
      .filter(Boolean);
    parts.forEach((g, i) => layers.push({ kind: "MODEL_3D", title: `${g.includes("25d") ? "Surface Model (2.5D)" : "3D Model"} · part ${i + 1} of ${parts.length}`, file: add(`model3d/part-${i + 1}.glb`, path.join(outDir, g), "MODEL_3D", "file"), fileBytes: size(g), meta: { format: "glb", source: g.includes("25d") ? "2.5D split-merge submodel" : "split-merge submodel", part: i + 1, parts: parts.length, merged: false, footprint: glbFootprint(path.join(outDir, g), path.join(outDir, "odm_georeferencing/coords.txt")), processing } }));
  }
  if (has("odm_georeferencing/odm_georeferenced_model.laz")) {
    let laz = path.join(outDir, "odm_georeferencing/odm_georeferenced_model.laz");
    // Split-merge: ODM's merged cloud holds every overlap twice; publish the de-duplicated one. If that step fails the
    // layer says so instead of passing the doubled cloud off as clean.
    let split = null;
    if (has("submodels/opensfm/clusters.geojson")) {
      const d = await dedupSplitCloud(outDir, { python: opts.python, pdal: pdalPath(opts.odmPath), odmPath: opts.odmPath, workDir: pvDir,resource:opts.resource, log: opts.log ?? console.log });
      split = d ? { overlap: "de-duplicated", parts: d.parts } : { overlap: "doubled", note: "Where processing parts overlap, this cloud holds both parts' points (OpenDroneMap merge); de-duplication didn't run." };
      if (d) laz = d.laz;
    }
    // The cloud gets the same height correction as the model and the elevation maps.
    let cloudAlign = null;
    const pd = pdalPath(opts.odmPath);
    if (zShift && pd) {
      const out = path.join(pvDir, "points_height_matched.laz");
      try {
        mkdirSync(pvDir, { recursive: true });
        const pj = `${out}.pipeline.json`;
        await writeFile(pj, JSON.stringify({ pipeline: [laz, { type: "filters.transformation", matrix: `1 0 0 0 0 1 0 0 0 0 1 ${zShift} 0 0 0 1` }, { type: "writers.las", filename: out, forward: "all", extra_dims: "all", offset_z: "auto" }] }));
        await run(pd, ["pipeline", pj], { ...nativeOptions(opts.resource),timeout: 3_600_000, maxBuffer: 1 << 22, cwd: path.dirname(pd) });
        await rm(pj, { force: true }).catch(() => {});
        if (existsSync(out)) (laz = out), (cloudAlign = { heightShiftM: Math.round(zShift * 100) / 100, against: [matchDz ? ma.against : null, lidarDz ? "USGS 3DEP lidar" : null].filter(Boolean).join(" + ") || null });
      } catch (e) {
        opts.resource?.signal?.throwIfAborted();
        (opts.log ?? console.log)("point cloud height correction failed", e.message);
        cloudAlign = { heightShiftM: 0, note: "height correction failed: this cloud has the run's own GPS heights" };
      }
    }
    // Web inspection copy (decimated, in the 3D model's frame) so the cloud can be checked inside FUSION.
    const web = opts.cloudPreview ? await cloudPreview(laz, path.join(pvDir, "pointcloud_web.ply"), { odmPath: opts.odmPath, coordsFile: path.join(outDir, "odm_georeferencing/coords.txt"), log: opts.log,resource:opts.resource }) : null;
    const webRel = web ? add("pointcloud/web.ply", path.join(pvDir, "pointcloud_web.ply"), "POINT_CLOUD", "preview") : null;
    layers.push({ kind: "POINT_CLOUD", title: "Point cloud", file: add("pointcloud/points.laz", laz, "POINT_CLOUD", "file"), fileBytes: size(path.relative(outDir, laz)), meta: { format: "laz", processing, ...(split ? { split } : {}), ...(cloudAlign ? { alignment: cloudAlign } : {}), web: webRel, webCloud: web ? { points: web.count, shown: web.kept, offset: web.offset, offsetSource: web.offsetSource, bounds: web.bounds } : null } });
  }
  if (has("odm_report/report.pdf")) layers.push({ kind: "REPORT", title: "Processing report (OpenDroneMap)", file: add("report/odm-report.pdf", path.join(outDir, "odm_report/report.pdf"), "REPORT", "file"), fileBytes: size("odm_report/report.pdf"), meta: {} });
  if (!layers.length) throw Object.assign(new Error("The mapping engine finished but produced no usable outputs."), { retryable: false });
  if (heightsMeta) for (const l of layers) if (l.kind !== "REPORT") l.meta = { ...l.meta, heights: heightsMeta };
  // Multi-area projects: every title says which area it covers.
  if (opts.label) for (const l of layers) l.title = `${l.title} · ${opts.label}`;
  opts.resource?.signal?.throwIfAborted();
  return { layers, files };
}

/**
 * Leave out parts the user chose to keep local (skip = Set of "KIND:part", e.g. "POINT_CLOUD:file").
 * A layer with nothing left to show is dropped.
 */
export function selectOutputs({ layers, files }, skip = new Set()) {
  const keptFiles = files.filter(([, , kind, part]) => !skip.has(`${kind}:${part}`));
  const keptLayers = [];
  for (const l of layers) {
    const x = { ...l };
    if (skip.has(`${l.kind}:tiles`)) for (const k of ["tiles", "minZoom", "maxZoom", "scheme"]) delete x[k];
    if (skip.has(`${l.kind}:file`)) { delete x.file; delete x.fileBytes; }
    if (x.tiles || x.file) keptLayers.push(x);
  }
  return { layers: keptLayers, files: keptFiles };
}

/**
 * Upload outputs with signed URLs, then "finish" with the full upload list: atomicxr.com checks every file is
 * in storage with the right size before it attaches the layers. Missing files are re-sent (up to 2 rounds).
 */
export async function verifyPersistentOutputs({api,jobId,files,where,signal,onProgress=()=>{}}){
 signal?.throwIfAborted();let supported;
 try{supported=await api({action:'output-integrity',jobId,protocol:1,where,files:[]},{signal})}catch{signal?.throwIfAborted();return{verified:false,reason:'Stored checksum verification is unavailable; recovery files retained',outputs:[]};}signal?.throwIfAborted();
 if(supported?.protocol!==1||supported?.supported!==true||!Number.isInteger(supported.attempt))return{verified:false,reason:'Server has not enabled stored checksum verification; recovery files retained',outputs:[]};
 const stamps=new Map(),stamp=s=>['dev','ino','size','mtimeNs','ctimeNs'].map(k=>String(s[k])).join(':');
 const identities=new Array(files.length);await pool(files,2,async([rel,file],index)=>{
  signal?.throwIfAborted();if(!/^[\w./-]{1,300}$/.test(rel)||rel.split('/').some(p=>!p||p==='.'||p==='..'))throw Error('Invalid output identity');
  const before=await stat(file,{bigint:true});if(!before.isFile()||before.size<1n||before.size>BigInt(Number.MAX_SAFE_INTEGER))throw Error('Output is not a supported nonempty file');
  const hash=createHash('sha256');for await(const chunk of createReadStream(file,{signal}))hash.update(chunk);const after=await stat(file,{bigint:true});
  if(['dev','ino','size','mtimeNs','ctimeNs'].some(k=>before[k]!==after[k]))throw Error('Output changed while checksum was calculated; recovery files retained');
  stamps.set(rel,{file,generation:stamp(after)});identities[index]={rel,bytes:Number(before.size),sha256:hash.digest('hex')};
 });
 const outputs=[];
 for(let i=0;i<identities.length;i+=8){signal?.throwIfAborted();const batch=identities.slice(i,i+8),r=await api({action:'output-integrity',jobId,protocol:1,attempt:supported.attempt,where,files:batch},{signal});
  if(r?.protocol!==1||r?.ok!==true||r.attempt!==supported.attempt||!Array.isArray(r.receipts)||r.receipts.length!==batch.length)throw Object.assign(Error(r?.error||'Stored output checksum verification failed; recovery files retained'),{retryable:true,integrityFailed:true,failed:r?.failed});
  for(const expected of batch){const local=stamps.get(expected.rel);if(stamp(await stat(local.file,{bigint:true}))!==local.generation)throw Error('Local generated output changed during stored verification; recovery files retained');const receipt=r.receipts.find(v=>v.rel===expected.rel);if(!receipt||receipt.bytes!==expected.bytes||receipt.sha256!==expected.sha256||typeof receipt.version!=='string'||!receipt.version||typeof receipt.key!=='string'||!/^(s3|local):fusion\//.test(receipt.key)||!receipt.key.endsWith('/layers/'+jobId+'/'+expected.rel))throw Error('Stored output receipt does not match this job and checksum; recovery files retained');outputs.push({key:receipt.key,bytes:receipt.bytes,sha256:receipt.sha256,version:receipt.version,rel:expected.rel});}
  await onProgress(outputs.length,identities.length);
 }
 for(const local of stamps.values())if(stamp(await stat(local.file,{bigint:true}))!==local.generation)throw Error('Local output generation changed before publication; recovery files retained');
 return{verified:true,protocol:1,attempt:supported.attempt,outputs};
}

/** HEAD/generation recheck of server-anchored receipts; never treats local hashes or a prior size check as persistence. */
export async function recheckPersistentOutputs({api,jobId,integrity,where,signal,onProgress=()=>{}}){
 if(integrity?.verified!==true||integrity.protocol!==1||!Number.isInteger(integrity.attempt)||!Array.isArray(integrity.outputs)||!integrity.outputs.length)throw Error('Stored checksum receipts are not available; recovery files retained');
 for(let i=0;i<integrity.outputs.length;i+=8){signal?.throwIfAborted();const batch=integrity.outputs.slice(i,i+8),r=await api({action:'output-integrity',jobId,protocol:1,attempt:integrity.attempt,where,files:batch.map(({rel,bytes,sha256})=>({rel,bytes,sha256}))},{signal});
  if(r?.protocol!==1||r.ok!==true||r.attempt!==integrity.attempt||!Array.isArray(r.receipts)||r.receipts.length!==batch.length)throw Error('Stored output integrity cannot be rechecked; recovery files retained');
  for(const expected of batch){const actual=r.receipts.find(v=>v.rel===expected.rel);if(!actual||['key','bytes','sha256','version'].some(k=>actual[k]!==expected[k]))throw Error('Stored output identity or generation changed; recovery files retained');}
  await onProgress(Math.min(i+batch.length,integrity.outputs.length),integrity.outputs.length);
 }
 return integrity;
}

export async function publishOutputs({ api, jobId, layers, files, usage, extra = {}, onProgress = async () => {},onIntegrityProgress=async()=>{},signal, log = console.log }) {
  const call=body=>api(body,{signal});
  let sent = 0;
  const total = files.length;
  const sendAll = async (list) => {
    for (let i = 0; i < list.length; i += 800) {
      const batch = list.slice(i, i + 800);
      const { urls } = await call({ action: "presign", jobId, files: batch.map(([rel]) => rel) });
      await pool(batch, 8, async ([rel, abs]) => {
        signal?.throwIfAborted();await upload(urls[rel], abs,undefined,{signal});
        sent++;
        if (sent % 50 === 0 || sent === total) await onProgress(Math.min(sent, total), total);
      });
    }
  };
  // Test hook (inert unless set): FUSION_TEST_DROP_UPLOADS=n skips n uploads on the first pass, so the storage check
  // and the re-send path can be exercised for real. Never set in production.
  const drop = Number(process.env.FUSION_TEST_DROP_UPLOADS || 0);
  // Resume: after an interrupted publish, files already stored (same size) aren't sent again.
  let todo = files;
  try {
    const st = await call({ action: "upload-status", jobId, uploaded: files.map(([rel, abs]) => ({ rel, bytes: statSync(abs).size })) });
    if (Array.isArray(st.missing)) {
      const miss = new Set(st.missing);
      todo = files.filter(([rel]) => miss.has(rel));
      if (todo.length < files.length) log(`resuming: ${files.length - todo.length} of ${files.length} file(s) already in storage, sending ${todo.length}`);
    }
  } catch {} // older server: send everything
  sent = files.length - todo.length;
  await sendAll(drop > 0 ? todo.slice(drop) : todo);
  if (drop > 0) log(`TEST: skipped ${Math.min(drop, files.length)} upload(s) on the first pass`);
  const { where } = await call({ action: "presign", jobId, files: [] });
  let integrity;
  for(let retry=0;;retry++)try{integrity=await verifyPersistentOutputs({api:call,jobId,files,where,signal,onProgress:onIntegrityProgress});break;}catch(error){
    const bad=Array.isArray(error.failed)?error.failed.filter(f=>['missing','length','checksum'].includes(f.reason)).map(f=>f.rel):[];
    if(!bad.length||retry>=1)throw error;
    const names=new Set(bad);log(`Stored checksum mismatch: replacing ${names.size} affected output(s), retaining all local recovery files`);await sendAll(files.filter(([rel])=>names.has(rel)));
  }
  const uploaded = files.map(([rel, abs]) => ({ rel, bytes: statSync(abs).size,...(integrity.verified?{sha256:integrity.outputs.find(o=>o.rel===rel)?.sha256}:{}) }));
  for (let round = 0; ; round++) {
    signal?.throwIfAborted();const r = await call({ action: "finish", jobId, ok: true, where, layers, usage, uploaded, ...(integrity.verified?{integrityProtocol:1,attempt:integrity.attempt}:{}),...extra },{signal});
    if (r?.superseded) throw Object.assign(new Error("This job was handed to another computer: results discarded here."), { retryable: false, superseded: true });
    if (r?.canceled) throw Object.assign(new Error("Output delivery was canceled; local results retained."), { retryable: false, canceled: true });
    if (r?.status !== 409) {
      if (r?.ok !== true || (r.status != null && (r.status < 200 || r.status >= 300))) throw new Error("The server did not confirm verified output delivery; local results retained for retry.");
      return { where, verified: uploaded.length,persistentIntegrity:integrity };
    }
    if (!Array.isArray(r.missing) || !r.missing.length) throw new Error("Storage check returned no valid missing-file list; local results retained for retry.");
    if (round >= 2) throw new Error(`Storage check: ${r.count ?? r.missing?.length} file(s) still missing after re-sending.`);
    log(`storage check: re-sending ${r.missing.length} file(s)`);
    const miss = new Set(r.missing);
    await sendAll(files.filter(([rel]) => miss.has(rel)));
  }
}
