/**
 * True heights and positions from USGS 3DEP lidar, checked before anything is changed (owner approval of ODM audit
 * P2-1/P2-2, 2026-11-30).
 *
 * Without this, every OpenDroneMap run fixes its heights from the drone's GPS: 34–272 m off true elevation, and two
 * visits to one property disagree by up to 37.6 m (audit §3). The audit measured what works:
 *   - area-sized jobs (≥ AREA_HA): OpenDroneMap's own --align to a 3DEP clip fixes height (71 m → 1.1 m, 34 m → 0.27 m
 *     against surveyed checkpoints) and improves horizontal position;
 *   - house-sized jobs: --align fails, silently, and tuned variants reported success with 85–88 m wrong moves. There,
 *     only one vertical shift to USGS bare ground on open ground is applied (horizontal stays at GPS accuracy).
 *
 * Nothing is trusted blindly:
 *   reference — 3DEP index says the collection meets spec; cloud copy exists; covers the photo footprint; enough points
 *               per m²; known vertical datum (NAVD88); age recorded (rejected when older than MAX_REF_AGE_YEARS);
 *   alignment — the matrix exists; horizontal move ≤ MAX_ALIGN_MOVE_M (consumer GPS error is 2–5 m; the bad tuned
 *               results moved 85 m); rotation ≤ MAX_ALIGN_ROT_DEG; scale ≈ 1; afterwards the job's surface agrees with
 *               USGS bare ground on open ground (stable features: no buildings or trees in the lidar), median and
 *               spread within limits, over enough area;
 *   height shift — the same open-ground agreement, measured before shifting.
 * A correction that fails any check is rejected and the run keeps its own (relative) heights; the record says why.
 * Agreement with the lidar is reported as agreement, not as independently verified accuracy, and never as survey grade.
 * Photos and their GPS metadata are never touched; OpenDroneMap's own files are left as they are (corrected copies are
 * written next to them and published instead).
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import{execFileTracked}from"./util.mjs";

import { cachedPropertyReference } from "./reference-cache.mjs";

const run = execFileTracked;

export const AREA_HA = 0.5; // photo-position footprint ≥ this: try --align (audit: Jackson 0.25 ha failed; park B 0.64 ha, Sheffield Cross 1.6 ha, Bellus 18.8 ha aligned). Checked after, with fallback.
export const MAX_REF_AGE_YEARS = 15;
export const MIN_POINTS_PER_M2 = 1; // QL2 is ≥ 2; QL3 (~0.5) is too sparse for alignment or open-ground masks
export const MIN_COVERAGE = 0.9; // share of the photo footprint with lidar ground
export const MAX_ALIGN_MOVE_M = 10;
export const MAX_ALIGN_ROT_DEG = 2;
export const MAX_RESIDUAL_MEDIAN_M = 0.5; // after alignment, job surface vs lidar ground on open ground
export const MAX_SPREAD_M = 0.6; // NMAD on open ground (audit: good runs 0.1–0.4 m; weak 32-photo run 0.73 m)
export const MIN_OPEN_M2 = 500;

const PY = String.raw`
import json, math, os, sys, time, glob, subprocess, urllib.parse, urllib.request
ODM = os.environ.get("ODM_PATH", "")
for d in (os.path.join(ODM, "SuperBuild", "install", "bin"), os.path.join(ODM, "SuperBuild", "install", "bin", "opensfm", "opensfm")):
    if os.path.isdir(d) and hasattr(os, "add_dll_directory"):
        os.add_dll_directory(d)
for d in (ODM, os.path.join(ODM, "SuperBuild", "install", "lib", "python3.12", "dist-packages"), os.path.join(ODM, "SuperBuild", "install", "bin", "opensfm")):
    if os.path.isdir(d) and d not in sys.path:
        sys.path.append(d)
import numpy as np

def out(o):
    print("FUSIONJSON " + json.dumps(o))
    sys.exit(0)

def get(url, tries=4):
    for i in range(tries):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "FUSION"}), timeout=60) as r:
                return r.read()
        except Exception:
            if i == tries - 1:
                raise
            time.sleep(3 * (i + 1))

def photo_positions(img_dir):
    import exifread
    def dms(v, ref):
        d, m, s = [float(x.num) / float(x.den) for x in v.values]
        x = d + m / 60 + s / 3600
        return -x if str(ref) in ("S", "W") else x
    pts = []
    for f in sorted(glob.glob(os.path.join(img_dir, "*"))):
        if not f.lower().endswith((".jpg", ".jpeg", ".tif", ".tiff", ".dng")):
            continue
        with open(f, "rb") as fh:
            t = exifread.process_file(fh, details=False)
        if "GPS GPSLatitude" in t and "GPS GPSLongitude" in t:
            pts.append((dms(t["GPS GPSLongitude"], t.get("GPS GPSLongitudeRef", "E")), dms(t["GPS GPSLatitude"], t.get("GPS GPSLatitudeRef", "N"))))
    return pts

def fetch(img_dir, ref_dir, pdal, margin=75.0):
    from pyproj import Transformer
    os.makedirs(ref_dir, exist_ok=True)
    prov = {"source": "USGS 3DEP", "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
    def fail(why):
        prov["ok"] = False; prov["why"] = why
        json.dump(prov, open(os.path.join(ref_dir, "provenance.json"), "w"), indent=1)
        out(prov)
    pts = photo_positions(img_dir)
    if len(pts) < 3:
        fail("the photos have no GPS positions")
    lons = [p[0] for p in pts]; lats = [p[1] for p in pts]
    clat, clon = (min(lats) + max(lats)) / 2, (min(lons) + max(lons)) / 2
    zone = int((clon + 180) // 6) + 1
    utm = "EPSG:%d" % (32600 + zone if clat >= 0 else 32700 + zone)
    to_utm = Transformer.from_crs("EPSG:4326", utm, always_xy=True)
    ux, uy = to_utm.transform(lons, lats)
    # Footprint: photo positions' bounding box in metres (what the job covers, roughly). Area decides --align.
    fx0, fx1, fy0, fy1 = min(ux), max(ux), min(uy), max(uy)
    prov["footprint_utm"] = [fx0, fy0, fx1, fy1]
    prov["area_ha"] = round(max(fx1 - fx0, 1) * max(fy1 - fy0, 1) / 1e4, 2)
    prov["output_crs"] = utm
    dlat = margin / 111320.0
    dlon = margin / (111320.0 * math.cos(math.radians(clat)))
    bbox = [min(lons) - dlon, min(lats) - dlat, max(lons) + dlon, max(lats) + dlat]
    prov["bbox_wgs84"] = bbox
    q = urllib.parse.urlencode({"geometry": "%f,%f" % (clon, clat), "geometryType": "esriGeometryPoint", "inSR": 4326, "spatialRel": "esriSpatialRelIntersects", "outFields": "*", "returnGeometry": "false", "f": "json"})
    # The index answers a busy/error state with HTTP 200 and {"error": ...} and no "features": that is "not reachable",
    # never "no lidar here" (2026-12-02: a Meets-spec QL1 2021 survey was missed this way). Retry, then say so.
    idx = None
    for i in range(4):
        try:
            idx = json.loads(get("https://index.nationalmap.gov/arcgis/rest/services/3DEPElevationIndex/MapServer/8/query?" + q))
        except Exception as e:
            idx = {"error": str(e)}
        if isinstance(idx, dict) and "features" in idx and "error" not in idx:
            break
        if i < 3:
            time.sleep(10 * (i + 1))
    if not (isinstance(idx, dict) and "features" in idx and "error" not in idx):
        fail("USGS 3DEP index not reachable: %s" % str(idx.get("error") if isinstance(idx, dict) else idx)[:200])
    feats = [f["attributes"] for f in idx.get("features", [])]
    good = [a for a in feats if str(a.get("lpc_category", "")).lower() == "meets"]
    if not good:
        fail("no USGS lidar that meets 3DEP specification covers this location")
    qlrank = lambda a: {"QL 0": 0, "QL 1": 1, "QL 2": 2, "QL 3": 3}.get(str(a.get("ql")), 9)
    good.sort(key=lambda a: (-(a.get("collect_end") or 0), qlrank(a)))
    try:
        res = json.loads(get("https://raw.githubusercontent.com/hobuinc/usgs-lidar/master/boundaries/resources.geojson"))
    except Exception as e:
        fail("USGS lidar cloud catalogue not reachable: %s" % e)
    names = {f["properties"]["name"]: f["properties"] for f in res["features"]}
    pick = next((a for a in good if a.get("workunit") in names), None)
    if pick is None:
        fail("the USGS lidar here is not in the cloud copy yet")
    p = {k: pick.get(k) for k in ("workunit", "collect_start", "collect_end", "ql", "lpc_category", "horiz_crs", "vert_crs", "geoid", "project")}
    for k in ("collect_start", "collect_end"):
        if isinstance(pick.get(k), (int, float)):
            p[k + "_date"] = time.strftime("%Y-%m-%d", time.gmtime(pick[k] / 1000))
    prov["project"] = p
    end = pick.get("collect_end")
    age = (time.time() - end / 1000) / (365.25 * 86400) if isinstance(end, (int, float)) else None
    prov["age_years"] = round(age, 1) if age is not None else None
    if age is None or age > float(os.environ.get("MAX_REF_AGE_YEARS", "15")):
        fail("the lidar here is too old (%s years) or undated" % (prov["age_years"],))
    vert = str(pick.get("vert_crs") or "")
    if "NAVD88" not in vert.upper().replace(" ", "") and vert.strip().replace("EPSG:", "") not in ("5703", "6360", "8228"):  # EPSG codes of NAVD88 height (m, ftUS, ft); the cloud copy is in metres
        fail("the lidar's vertical datum is not NAVD88 (%s)" % (vert or "not stated"))
    prov["vertical_datum"] = "NAVD88 (orthometric metres, geoid %s)" % (pick.get("geoid") or "not stated")
    ept = names[pick["workunit"]]["url"]
    prov["ept"] = ept
    to3857 = Transformer.from_crs("EPSG:4326", "EPSG:3857", always_xy=True)
    x0, y0 = to3857.transform(bbox[0], bbox[1]); x1, y1 = to3857.transform(bbox[2], bbox[3])
    laz = os.path.join(ref_dir, "align.laz")
    pipe = [
        {"type": "readers.ept", "filename": ept, "bounds": "([%f,%f],[%f,%f])" % (x0, x1, y0, y1)},
        {"type": "filters.range", "limits": "Classification![7:7],Classification![18:18]"},
        {"type": "filters.reprojection", "in_srs": "EPSG:3857", "out_srs": utm},
        {"type": "writers.las", "filename": laz, "compression": "laszip", "a_srs": utm},
        {"type": "writers.gdal", "filename": os.path.join(ref_dir, "surface_1m.tif"), "resolution": 1.0, "output_type": "max", "data_type": "float32", "nodata": -9999, "override_srs": utm},
    ]
    t0 = time.time()
    pj = os.path.join(ref_dir, "fetch.json"); json.dump(pipe, open(pj, "w"))
    r = subprocess.run([pdal, "pipeline", pj], capture_output=True, text=True)
    if r.returncode != 0:
        fail("reading the lidar failed: " + (r.stderr or r.stdout)[-400:])
    gp = [laz, {"type": "filters.range", "limits": "Classification[2:2]"},
          {"type": "writers.gdal", "filename": os.path.join(ref_dir, "ground_1m.tif"), "resolution": 1.0, "output_type": "idw", "window_size": 3, "data_type": "float32", "nodata": -9999, "override_srs": utm}]
    pj2 = os.path.join(ref_dir, "ground.json"); json.dump(gp, open(pj2, "w"))
    r = subprocess.run([pdal, "pipeline", pj2], capture_output=True, text=True)
    if r.returncode != 0:
        fail("the lidar has no bare-ground points here")
    prov["seconds"] = round(time.time() - t0, 1)
    info = json.loads(subprocess.run([pdal, "info", "--summary", laz], capture_output=True, text=True).stdout or "{}")
    n = int(info.get("summary", {}).get("num_points", 0))
    area_m2 = (max(ux) - min(ux) + 2 * margin) * (max(uy) - min(uy) + 2 * margin)
    prov["points"] = n
    prov["points_per_m2"] = round(n / area_m2, 2)
    prov["bytes"] = os.path.getsize(laz)
    import rasterio
    with rasterio.open(os.path.join(ref_dir, "ground_1m.tif")) as g:
        gz = g.read(1)
        rows, cols = rasterio.transform.rowcol(g.transform, [fx0, fx1], [fy1, fy0])
        r0, r1 = max(min(rows), 0), min(max(rows) + 1, g.height); c0, c1 = max(min(cols), 0), min(max(cols) + 1, g.width)
        win = gz[r0:r1, c0:c1]
        cov = float(np.mean(win > -9000)) if win.size else 0.0
        # The footprint can extend past the clip's edge; then coverage counts the missing part as missing.
        want = max(fx1 - fx0, 1) * max(fy1 - fy0, 1)
        cov = cov * min(1.0, win.size / want)
    prov["coverage"] = round(cov, 3)
    if prov["points_per_m2"] < float(os.environ.get("MIN_POINTS_PER_M2", "1")):
        fail("the lidar here is too sparse (%.2f points/m²)" % prov["points_per_m2"])
    if cov < float(os.environ.get("MIN_COVERAGE", "0.9")):
        fail("the lidar covers only %d%% of the photographed area" % round(cov * 100))
    prov["ok"] = True
    json.dump(prov, open(os.path.join(ref_dir, "provenance.json"), "w"), indent=1)
    out(prov)

def measure(laz, ref_dir, pdal, matrix_file):
    """Job surface (1 m mean of its point cloud) vs lidar bare ground, on open ground only (lidar surface within 0.3 m
    of bare ground: no buildings, trees or vehicles, which can change between captures)."""
    import rasterio
    from rasterio.warp import Resampling, reproject
    res = {}
    if matrix_file and os.path.exists(matrix_file):
        m = np.array(json.load(open(matrix_file)), dtype=float).reshape(4, 4)
        a = m[:3, :3]
        s = float(np.cbrt(abs(np.linalg.det(a))))
        rot = a / s
        ang = math.degrees(math.acos(max(-1.0, min(1.0, (np.trace(rot) - 1) / 2))))
        # The matrix works on absolute UTM coordinates, so a tiny rotation about the UTM origin comes with a huge
        # translation. What the job really moved: the displacement of the job's own centre.
        b = json.loads(subprocess.run([pdal, "info", "--summary", laz], capture_output=True, text=True).stdout or "{}").get("summary", {}).get("bounds", {})
        c = np.array([(b.get("minx", 0) + b.get("maxx", 0)) / 2, (b.get("miny", 0) + b.get("maxy", 0)) / 2, (b.get("minz", 0) + b.get("maxz", 0)) / 2, 1.0])
        c0 = np.linalg.solve(m, c)  # the centre before alignment (laz is the aligned cloud)
        mv = c[:3] - c0[:3]
        res["matrix"] = {"dx": round(float(mv[0]), 3), "dy": round(float(mv[1]), 3), "dz": round(float(mv[2]), 3), "horizontal_m": round(float(math.hypot(mv[0], mv[1])), 3), "rotation_deg": round(ang, 3), "scale": round(s, 5)}
    tif = os.path.join(ref_dir, "_job_surface.tif")
    pj = tif + ".json"
    json.dump([laz, {"type": "writers.gdal", "filename": tif, "resolution": 1.0, "output_type": "mean", "radius": 0.71, "data_type": "float32", "nodata": -9999}], open(pj, "w"))
    r = subprocess.run([pdal, "pipeline", pj], capture_output=True, text=True)
    if r.returncode != 0:
        res["ok"] = False; res["why"] = "could not grid the point cloud"; out(res)
    with rasterio.open(os.path.join(ref_dir, "ground_1m.tif")) as g, rasterio.open(os.path.join(ref_dir, "surface_1m.tif")) as sfc, rasterio.open(tif) as j:
        gz = g.read(1).astype("float32"); gz[gz < -9000] = np.nan
        sz = np.full(gz.shape, np.nan, "float32"); jz = np.full(gz.shape, np.nan, "float32")
        a = sfc.read(1).astype("float32"); a[a < -9000] = np.nan
        reproject(a, sz, src_transform=sfc.transform, src_crs=sfc.crs, dst_transform=g.transform, dst_crs=g.crs, src_nodata=np.nan, dst_nodata=np.nan, resampling=Resampling.nearest)
        b = j.read(1).astype("float32"); b[b < -9000] = np.nan
        reproject(b, jz, src_transform=j.transform, src_crs=j.crs or g.crs, dst_transform=g.transform, dst_crs=g.crs, src_nodata=np.nan, dst_nodata=np.nan, resampling=Resampling.bilinear)
    for f in (tif, pj):
        try: os.remove(f)
        except OSError: pass
    both = np.isfinite(jz) & np.isfinite(gz) & np.isfinite(sz)
    open_ = both & ((sz - gz) <= 0.3)
    d = (gz - jz)[open_]
    res["overlap_m2"] = int(both.sum()); res["open_m2"] = int(open_.sum())
    if d.size < 50:
        res["ok"] = False; res["why"] = "too little open ground shared with the lidar"; out(res)
    med = float(np.median(d))
    nmad = float(1.4826 * np.median(np.abs(d - med)))
    res.update({"ok": True, "ground_minus_job_m": round(med, 3), "spread_m": round(nmad, 3), "within_50cm_pct": round(float(100 * np.mean(np.abs(d - med) <= 0.5)), 1)})
    out(res)

def shift_raster(src, dst, dz):
    import rasterio
    with rasterio.open(src) as s:
        prof = s.profile.copy(); a = s.read(1); nd = s.nodata
        valid = np.isfinite(a) if nd is None else (a != nd) & np.isfinite(a)
        a = np.where(valid, a + np.float32(dz), a).astype(a.dtype)
        tags = s.tags()
    prof.update(driver="GTiff", tiled=True, compress="deflate", blockxsize=512, blockysize=512, BIGTIFF="IF_SAFER")
    with rasterio.open(dst, "w", **prof) as d:
        d.write(a, 1)
        d.update_tags(**tags)
        d.update_tags(FUSION_HEIGHTS="shifted %+.3f m to USGS 3DEP bare ground (NAVD88)" % dz)
    out({"ok": True, "file": dst})

def glb_from_obj(obj, glb, coords):
    from opendm.gltf import obj2glb
    lines = open(coords).read().split("\n")
    e, n = [float(x) for x in lines[1].split()[:2]]
    obj2glb(obj, glb, rtc=(e, n), _info=lambda *a: None)
    out({"ok": os.path.exists(glb), "file": glb})

def grid(laz, tif, pdal, res=1.0):
    pj = tif + ".json"
    json.dump([laz, {"type": "writers.gdal", "filename": tif, "resolution": res, "output_type": "mean", "radius": res * 0.71, "data_type": "float32", "nodata": -9999}], open(pj, "w"))
    r = subprocess.run([pdal, "pipeline", pj], capture_output=True, text=True)
    try: os.remove(pj)
    except OSError: pass
    return r.returncode == 0

def thin(laz, out_laz, pdal):
    """The property reference: the capture's cloud thinned to one point per ~0.2 m (small to store and fetch)."""
    pj = out_laz + ".json"
    json.dump([laz, {"type": "filters.sample", "radius": 0.2}, {"type": "writers.las", "filename": out_laz, "compression": "laszip", "forward": "all"}], open(pj, "w"))
    r = subprocess.run([pdal, "pipeline", pj], capture_output=True, text=True)
    try: os.remove(pj)
    except OSError: pass
    out({"ok": r.returncode == 0 and os.path.exists(out_laz), "file": out_laz, "bytes": os.path.getsize(out_laz) if os.path.exists(out_laz) else 0, "why": (r.stderr or "")[-300:]})

def measure_ref(laz, ref_laz, work, pdal, lidar_dir, matrix_file):
    """A new capture vs the property's reference capture. Stable cells only: lidar open ground when a lidar reference
    exists (no buildings, trees, vehicles), else every shared cell. Cells that differ by more than 1 m after the common
    offset are reported as changed area (new building, earthworks), never used to force agreement."""
    import rasterio
    from rasterio.warp import Resampling, reproject
    os.makedirs(work, exist_ok=True)
    res = {}
    if matrix_file and os.path.exists(matrix_file):
        m = np.array(json.load(open(matrix_file)), dtype=float).reshape(4, 4)
        a = m[:3, :3]; s = float(np.cbrt(abs(np.linalg.det(a)))); rot = a / s
        ang = math.degrees(math.acos(max(-1.0, min(1.0, (np.trace(rot) - 1) / 2))))
        b = json.loads(subprocess.run([pdal, "info", "--summary", laz], capture_output=True, text=True).stdout or "{}").get("summary", {}).get("bounds", {})
        c = np.array([(b.get("minx", 0) + b.get("maxx", 0)) / 2, (b.get("miny", 0) + b.get("maxy", 0)) / 2, (b.get("minz", 0) + b.get("maxz", 0)) / 2, 1.0])
        mv = c[:3] - np.linalg.solve(m, c)[:3]
        res["matrix"] = {"dx": round(float(mv[0]), 3), "dy": round(float(mv[1]), 3), "dz": round(float(mv[2]), 3), "horizontal_m": round(float(math.hypot(mv[0], mv[1])), 3), "rotation_deg": round(ang, 3), "scale": round(s, 5)}
    rt = os.path.join(work, "property_ref_1m.tif"); jt = os.path.join(work, "_job_vs_ref.tif")
    if not os.path.exists(rt) and not grid(ref_laz, rt, pdal): res.update({"ok": False, "why": "could not grid the property reference"}); out(res)
    if not grid(laz, jt, pdal): res.update({"ok": False, "why": "could not grid the point cloud"}); out(res)
    def onto(path, ref_ds):
        with rasterio.open(path) as s:
            a = s.read(1).astype("float32"); a[a < -9000] = np.nan
            d = np.full((ref_ds.height, ref_ds.width), np.nan, "float32")
            reproject(a, d, src_transform=s.transform, src_crs=s.crs or ref_ds.crs, dst_transform=ref_ds.transform, dst_crs=ref_ds.crs, src_nodata=np.nan, dst_nodata=np.nan, resampling=Resampling.bilinear)
            return d
    with rasterio.open(rt) as r:
        rz = r.read(1).astype("float32"); rz[rz < -9000] = np.nan
        jz = onto(jt, r)
        stable = np.isfinite(rz) & np.isfinite(jz)
        res["overlap_m2"] = int(stable.sum())
        g = os.path.join(lidar_dir or "", "ground_1m.tif"); sf = os.path.join(lidar_dir or "", "surface_1m.tif")
        if lidar_dir and os.path.exists(g) and os.path.exists(sf):
            gz = onto(g, r); sz = onto(sf, r)
            stable = stable & np.isfinite(gz) & np.isfinite(sz) & ((sz - gz) <= 0.3)
            res["stable"] = "lidar open ground"
        else:
            res["stable"] = "all shared cells"
    try: os.remove(jt)
    except OSError: pass
    d = (rz - jz)[stable]
    res["open_m2"] = int(stable.sum())
    if d.size < 50: res.update({"ok": False, "why": "too little stable ground shared with the property reference"}); out(res)
    med = float(np.median(d)); nmad = float(1.4826 * np.median(np.abs(d - med)))
    allc = np.isfinite(rz) & np.isfinite(jz)
    changed = int((np.abs((rz - jz)[allc] - med) > 1.0).sum())
    res.update({"ok": True, "ground_minus_job_m": round(med, 3), "spread_m": round(nmad, 3), "within_50cm_pct": round(float(100 * np.mean(np.abs(d - med) <= 0.5)), 1), "changed_m2": changed})
    out(res)

cmd = sys.argv[1]
if cmd == "fetch": fetch(sys.argv[2], sys.argv[3], sys.argv[4])
elif cmd == "measure": measure(sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5] if len(sys.argv) > 5 else "")
elif cmd == "shift": shift_raster(sys.argv[2], sys.argv[3], float(sys.argv[4]))
elif cmd == "glb": glb_from_obj(sys.argv[2], sys.argv[3], sys.argv[4])
elif cmd == "thin": thin(sys.argv[2], sys.argv[3], sys.argv[4])
elif cmd == "measure_ref": measure_ref(sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5], sys.argv[6] if len(sys.argv) > 6 and sys.argv[6] != "-" else "", sys.argv[7] if len(sys.argv) > 7 else "")
`;

async function py({ python, odmPath, workDir,resource={} }, args, timeout = 1_800_000) {
  resource.signal?.throwIfAborted();
  await mkdir(workDir, { recursive: true });
  const script = path.join(workDir, "fusion_heights.py");
  await writeFile(script, PY);
  const bat = /\.bat$/i.test(python);
  const a = [script, ...args];
  const { stdout } = await run(bat ? "cmd.exe" : python, bat ? ["/d", "/c", python, ...a] : a, {
    signal:resource.signal,session:resource.session,timeout,
    maxBuffer: 1 << 24,
    windowsHide: true,
    env: { ...process.env, ODM_PATH: odmPath ?? process.env.ODM_PATH ?? "", MAX_REF_AGE_YEARS: String(MAX_REF_AGE_YEARS), MIN_POINTS_PER_M2: String(MIN_POINTS_PER_M2), MIN_COVERAGE: String(MIN_COVERAGE) },
  });
  const line = String(stdout).split(/\r?\n/).reverse().find((l) => l.startsWith("FUSIONJSON "));
  if (!line) throw new Error(`heights helper gave no result: ${String(stdout).slice(-300)}`);
  return JSON.parse(line.slice(11));
}

/**
 * USGS 3DEP reference for the photos' area, checked (coverage, density, age, datum). → provenance with ok, area_ha,
 * useAlign (area-sized: worth --align), dir, align (path to align.laz). Never throws: { ok: false, why } instead.
 */
export async function prepareReference({ imagesDir, refDir, python, pdal, odmPath, log = () => {} }) {
  if (!python || !pdal) return { ok: false, why: "reference tools not available on this computer" };
  try {
    const p = existsSync(path.join(refDir, "provenance.json")) ? JSON.parse(readFileSync(path.join(refDir, "provenance.json"), "utf8")) : await py({ python, odmPath, workDir: refDir }, ["fetch", imagesDir, refDir, pdal], 1_800_000);
    const r = { ...p, dir: refDir, align: path.join(refDir, "align.laz"), useAlign: Boolean(p.ok && p.area_ha >= AREA_HA) };
    log(p.ok ? `USGS lidar reference: ${p.project?.workunit} (${p.project?.ql}, collected ${p.project?.collect_end_date}), ${p.points_per_m2} pts/m², covers ${Math.round(p.coverage * 100)}% · ${r.useAlign ? "area job: aligning to it" : "house-sized job: height check only"}` : `No USGS lidar reference: ${p.why}`);
    return r;
  } catch (e) {
    log(`USGS lidar reference failed: ${e.message}`);
    return { ok: false, why: `reference could not be prepared: ${e.message.slice(0, 200)}` };
  }
}

/** Pure decision on a measured alignment (exported for tests). */
export function judgeAlignment(m) {
  if (!m?.matrix) return { accept: false, why: "OpenDroneMap could not register the job to the lidar (no alignment was computed)" };
  const x = m.matrix;
  if (![x.horizontal_m, x.rotation_deg, x.scale].every(Number.isFinite) || x.horizontal_m < 0 || x.rotation_deg < 0 || x.scale <= 0)
    return { accept: false, why: "the alignment transform has missing or invalid measurements" };
  if (x.horizontal_m > MAX_ALIGN_MOVE_M) return { accept: false, why: `implausible horizontal move of ${x.horizontal_m.toFixed(1)} m (GPS error is a few metres)` };
  if (x.rotation_deg > MAX_ALIGN_ROT_DEG) return { accept: false, why: `implausible rotation of ${x.rotation_deg.toFixed(2)}°` };
  if (Math.abs(x.scale - 1) > 0.01) return { accept: false, why: `implausible scale change (${x.scale})` };
  return judgeAgreement(m, { afterAlign: true });
}

/** Open-ground agreement with lidar bare ground: after alignment the median must be ≈ 0; before a height shift only the spread matters. */
export function judgeAgreement(m, { afterAlign = false } = {}) {
  if (m?.ok !== true) return { accept: false, why: m?.why ?? "not measured" };
  if (![m.ground_minus_job_m, m.spread_m, m.open_m2].every(Number.isFinite) || m.spread_m < 0 || m.open_m2 < 0)
    return { accept: false, why: "ground agreement has missing or invalid measurements" };
  if (m.open_m2 < MIN_OPEN_M2) return { accept: false, why: `too little open ground to compare (${m.open_m2} m²)` };
  if (m.spread_m > MAX_SPREAD_M) return { accept: false, why: `the job's surface disagrees with the lidar's bare ground (spread ±${m.spread_m.toFixed(2)} m on open ground)` };
  if (afterAlign && Math.abs(m.ground_minus_job_m) > MAX_RESIDUAL_MEDIAN_M) return { accept: false, why: `after alignment the job still sits ${m.ground_minus_job_m.toFixed(2)} m off the lidar's bare ground` };
  return { accept: true };
}

/** Rejected registration must really be undone before any output can be accepted or published. */
export async function rerunWithoutAlignment({ start, dataset, options, onLine = () => {}, onRun = () => {}, isCanceled = () => false, ...args }) {
  const unaligned = { ...options };
  delete unaligned.align;
  // ODM also discovers align.laz/las/tif without --align. Preserve those inputs and the rejected matrix outside
  // their active names, or a nominally unaligned fallback can silently apply the same rejected transform again.
  if (dataset) {
    const base = path.resolve(dataset);
    let backup = null;
    for (const name of ["align.laz", "align.las", "align.tif", "odm_georeferencing/alignment_matrix.json"]) {
      const file = path.resolve(base, name);
      if (!file.startsWith(base + path.sep)) throw new Error("Rejected reference is outside this dataset");
      if (!existsSync(file)) continue;
      backup ??= await mkdtemp(path.join(base, ".fusion-rejected-alignment-"));
      await rename(file, path.join(backup, path.basename(file)));
    }
  }
  let finished = false, error = null;
  const process = start({ ...args, options: { ...unaligned, "rerun-from": "odm_georeferencing" }, onLine: line => {
    if (/ODM app finished/i.test(line)) finished = true;
    if (/\[ERROR\]/.test(line)) error = line;
    onLine(line);
  } });
  onRun(process);
  try {
    const result = await process.done;
    if (isCanceled()) throw new Error("Alignment fallback was canceled; no replacement outputs accepted");
    if (result.code !== 0 || !finished || error) throw new Error(`Alignment fallback did not finish successfully${error ? `: ${error}` : ` (exit ${result.code}, completion ${finished})`}`);
    return result;
  } finally { onRun(null); }
}

/** Run the measurement (python helper). */
export async function measureAgainstReference({ laz, ref, matrixFile = null, python, pdal, odmPath }) {
  try {
    return await py({ python, odmPath, workDir: ref.dir }, ["measure", laz, ref.dir, pdal, ...(matrixFile ? [matrixFile] : [])], 3_600_000);
  } catch (e) {
    return { ok: false, why: `measurement failed: ${e.message.slice(0, 200)}` };
  }
}

export async function shiftRaster({ src, dst, dz, python, odmPath, workDir,resource={} }) {
  const r = await py({ python, odmPath, workDir,resource }, ["shift", src, dst, String(dz)], 3_600_000);
  return r.ok ? dst : null;
}

export async function glbFromAlignedObj({ obj, glb, coords, python, odmPath, workDir,resource={} }) {
  const r = await py({ python, odmPath, workDir,resource }, ["glb", obj, glb, coords], 3_600_000);
  return r.ok ? glb : null;
}

/**
 * After OpenDroneMap: decide what the published outputs' heights are. dataset = the ODM project folder.
 * Returns the heights record (stored in each layer's meta.heights) plus what packaging must do:
 *   { status: "aligned" | "height-shifted" | "relative" | "align-rejected", shiftM?, … }
 * "align-rejected" means the run must be redone from georeferencing without --align (the caller does that, then
 * calls this again with aligned=false).
 */
export async function decideHeights({ dataset, ref, aligned, python, pdal, odmPath, log = () => {} }) {
  const limits = "Agreement with USGS lidar, not independently surveyed accuracy; not survey grade.";
  const base = ref?.ok
    ? { reference: `USGS 3DEP ${ref.project?.workunit ?? ""} (${ref.project?.ql ?? "?"}, collected ${ref.project?.collect_end_date ?? "?"}, ${ref.age_years} years old)`, datum: ref.vertical_datum, coverage: ref.coverage, pointsPerM2: ref.points_per_m2 }
    : {};
  if (!ref?.ok) return { status: "relative", why: ref?.why ?? "no reference", heights: "relative to the drone's GPS (not true elevation)", horizontal: "drone GPS (typically 2–5 m)" };
  const laz = path.join(dataset, "odm_georeferencing", "odm_georeferenced_model.laz");
  if (!existsSync(laz)) return { status: "relative", why: "no point cloud to check", ...base, heights: "relative to the drone's GPS (not true elevation)" };
  if (aligned) {
    const m = await measureAgainstReference({ laz, ref, matrixFile: path.join(dataset, "odm_georeferencing", "alignment_matrix.json"), python, pdal, odmPath });
    const j = judgeAlignment(m);
    log(j.accept ? `Lidar alignment accepted: moved ${m.matrix.horizontal_m} m sideways, ${m.matrix.dz} m up; open ground agrees to ±${m.spread_m} m` : `Lidar alignment rejected: ${j.why}`);
    if (!j.accept) return { status: "align-rejected", why: j.why, measured: m, ...base };
    return { status: "aligned", method: "OpenDroneMap lidar alignment (codem), checked on open ground", move: m.matrix, agreement: { medianM: m.ground_minus_job_m, spreadM: m.spread_m, within50cmPct: m.within_50cm_pct, openM2: m.open_m2 }, ...base, heights: "elevation above sea level (NAVD88), from USGS lidar", horizontal: "aligned to USGS lidar", limits };
  }
  const m = await measureAgainstReference({ laz, ref, python, pdal, odmPath });
  const j = judgeAgreement(m);
  log(j.accept ? `Height shift to USGS bare ground: ${m.ground_minus_job_m >= 0 ? "+" : ""}${m.ground_minus_job_m} m (open ground spread ±${m.spread_m} m, ${m.open_m2} m²)` : `Height shift rejected: ${j.why}`);
  if (!j.accept) return { status: "relative", why: j.why, measured: m, ...base, heights: "relative to the drone's GPS (not true elevation)", horizontal: "drone GPS (typically 2–5 m)" };
  return { status: "height-shifted", shiftM: m.ground_minus_job_m, method: "one vertical shift to USGS bare ground (median over open ground)", agreement: { spreadM: m.spread_m, within50cmPct: m.within_50cm_pct, openM2: m.open_m2 }, ...base, heights: "elevation above sea level (NAVD88), from one shift to USGS lidar ground", horizontal: "drone GPS (typically 2–5 m; not corrected)", limits };
}

// ── Stage 3: the property's permanent reference ──────────────────────────────────────────────────────────────────

/**
 * The property's reference capture (server: action "reference"), downloaded once per run: { ok, laz, v, method,
 * captureId, frame } or { ok: false }. Never throws.
 */
export async function fetchPropertyReference({ api, jobId, dir, near = null, log = () => {} }) {
  try {
    const { reference } = await api({ action: "reference", jobId });
    if (!reference?.url) return { ok: false, why: "this property has no reference yet" };
    // A site can hold captures of several places (e.g. the validation site): only a reference near these photos counts.
    if (near && Array.isArray(reference.center)) {
      const R = 6371000, dLat = ((reference.center[1] - near[1]) * Math.PI) / 180, dLng = ((reference.center[0] - near[0]) * Math.PI) / 180;
      const d = 2 * R * Math.asin(Math.sqrt(Math.sin(dLat / 2) ** 2 + Math.cos((near[1] * Math.PI) / 180) * Math.cos((reference.center[1] * Math.PI) / 180) * Math.sin(dLng / 2) ** 2));
      if (d > 1000) { log(`Property reference v${reference.v} is ${Math.round(d)} m from these photos: not used.`); return { ok: false, why: "the property reference is elsewhere" }; }
    }
    await mkdir(dir, { recursive: true });
    const sealed = await cachedPropertyReference({ dir, reference });
    log(`Property reference v${reference.v} (${reference.frame}) ${sealed.cached ? "verified from local cache" : "downloaded and verified"}: alignment is checked after reconstruction.`);
    return { ...reference, ok: true, laz: sealed.laz, dir, cache: { bytes: sealed.bytes, sha256: sealed.sha256, reused: sealed.cached } };
  } catch (e) {
    return { ok: false, why: `reference unavailable: ${String(e.message).slice(0, 150)}` };
  }
}

/**
 * Heights for a capture of a property that has a reference: lined up with the reference capture (Desktop: OpenDroneMap
 * --align to it, checked; worker: one vertical shift to it). Judged only on stable ground (lidar open ground when the
 * lidar reference is available); areas that changed by more than 1 m are reported, never forced to agree.
 */
export async function decideAgainstProperty({ dataset, prop, lidar, aligned, python, pdal, odmPath, log = () => {} }) {
  const laz = path.join(dataset, "odm_georeferencing", "odm_georeferenced_model.laz");
  const what = `FUSION property reference v${prop.v} (${prop.frame})`;
  const absolute = prop.method === "aligned" ? "aligned to USGS lidar through the property reference" : "lined up with the property's earlier captures (absolute position: drone GPS of the reference capture)";
  let m;
  try {
    m = await py({ python, odmPath, workDir: prop.dir }, ["measure_ref", laz, prop.laz, prop.dir, pdal, lidar?.ok ? lidar.dir : "-", ...(aligned ? [path.join(dataset, "odm_georeferencing", "alignment_matrix.json")] : [])], 3_600_000);
  } catch (e) {
    m = { ok: false, why: `measurement failed: ${e.message.slice(0, 200)}` };
  }
  const base = { reference: what, datum: "NAVD88 (via the property reference)", changedM2: m?.changed_m2 ?? null, stable: m?.stable ?? null };
  if (aligned) {
    const j = judgeAlignment(m);
    if (!j.accept) j.why = String(j.why).replace(/the lidar's bare ground/g, "the property's reference capture");
    log(j.accept ? `Lined up with the property reference: moved ${m.matrix.horizontal_m} m sideways; stable ground agrees to ±${m.spread_m} m; ${m.changed_m2} m² differ by more than 1 m (real change or reconstruction differences)` : `Alignment to the property reference rejected: ${j.why}`);
    if (!j.accept) return { status: "align-rejected", why: j.why, measured: m, ...base };
    return { status: "aligned", method: "OpenDroneMap alignment to this property's reference capture, checked on stable ground", move: m.matrix, agreement: { medianM: m.ground_minus_job_m, spreadM: m.spread_m, within50cmPct: m.within_50cm_pct, openM2: m.open_m2 }, ...base, heights: "elevation above sea level (NAVD88), in this property's reference frame", horizontal: absolute, limits: "Agreement with the property's reference capture, not independently surveyed accuracy; not survey grade." };
  }
  const j = judgeAgreement(m);
  if (!j.accept) j.why = String(j.why).replace(/the lidar's bare ground/g, "the property's reference capture");
  log(j.accept ? `Height shift to the property reference: ${m.ground_minus_job_m} m (stable ground ±${m.spread_m} m)` : `Height shift to the property reference rejected: ${j.why}`);
  if (!j.accept) return { status: "relative", why: j.why, measured: m, ...base, heights: "relative to the drone's GPS (not true elevation)", horizontal: "drone GPS (typically 2–5 m)" };
  return { status: "height-shifted", shiftM: m.ground_minus_job_m, method: "one vertical shift to this property's reference capture (median over stable ground)", agreement: { spreadM: m.spread_m, within50cmPct: m.within_50cm_pct, openM2: m.open_m2 }, ...base, heights: "elevation above sea level (NAVD88), in this property's reference frame", horizontal: "drone GPS (typically 2–5 m; not corrected)", limits: "Agreement with the property's reference capture; not survey grade." };
}

/** May this run's result become the property's reference? Only its own lidar-checked heights qualify (the server checks again). */
export function referenceCandidate(heights) {
  const spread = heights?.agreement?.spreadM, area = heights?.agreement?.openM2;
  return Boolean(heights && String(heights.reference ?? "").startsWith("USGS 3DEP ") && (heights.status === "aligned" || heights.status === "height-shifted") && Number.isFinite(spread) && spread >= 0 && spread <= 0.35 && Number.isFinite(area) && area >= MIN_OPEN_M2);
}

/** Thinned copy of the published (height-corrected) point cloud, to become the property's reference. */
export async function referenceCloud({ laz, out, python, pdal, odmPath, workDir }) {
  try {
    const r = await py({ python, odmPath, workDir }, ["thin", laz, out, pdal], 3_600_000);
    return r.ok ? out : null;
  } catch {
    return null;
  }
}
