"""
FUSION 3D Studio — headless Blender pass over a real OpenDroneMap model.

    blender -b --factory-startup -P fusion_studio.py -- job.json

job.json:
  input        path to the ODM GLB (Draco OK)
  outDir       where results go
  target       optional [x, y, z] in the GLB's own coordinates (ODM: Z-up local metres): the building to feature
  up           "odm" (default: GLB is Z-up as ODM writes it) or "gltf" (standard Y-up GLB)
  radius       optional metres around the target to keep and frame
  crop         keep only the area around the target (default: true when a target is given)
  webFaces     face budget for the web/TV model (default 300000)
  textureMax   longest texture side (default 4096)
  video        {seconds, fps, width, height, path: "orbit" | "flyin"} or null
  stills       number of hero renders (default 4)
  engine       "EEVEE" (default) or "CYCLES"
  clean.recalculateNormals  true only for explicit repair; native face orientation is preserved by default
  snapTargetsToSurface  false only for exact coordinate comparisons; default true
  exportModel  false for render-only jobs: reuse the original GLB, skip another mesh export
  context      optional isolated {mode:"offline-illustrative", input:MapNGGLB, provenance:JSON}
               generated presentation context is never included in the captured-model export
  views        explicit viewpoints may use eyeHeightM (1–3m above measured captured surface, not verified ground)
  video.orbitDegrees  optional bounded arc (>0 and <=360), defaults to the existing full orbit

What it changes, and what it never does:
  - cleans: merges duplicate vertices, deletes tiny loose fragments; preserves native winding unless repair is requested
  - optimizes: decimates to the face budget, scales textures down, exports Draco-compressed GLB
  - presents: physical sky + sun lighting, filmic colour, camera moves, renders
  - never adds, moves or invents geometry; real-world scale is kept; the recentring offset is recorded
Writes report.json with before/after numbers so a reviewer can see exactly what happened.
"""
import json
import math
import os
import sys
import time

import bmesh
import bpy
from mathutils import Vector

T0 = time.time()
args = json.load(open(sys.argv[sys.argv.index("--") + 1], encoding="utf-8"))
out = args["outDir"]
os.makedirs(out, exist_ok=True)
report = {"blender": bpy.app.version_string, "steps": []}


def step(name, **info):
    report["steps"].append({"step": name, "t": round(time.time() - T0, 1), **info})
    print(f"[fusion-studio] {name} {json.dumps(info)}", flush=True)


# ── import ────────────────────────────────────────────────────────────────────
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=args["input"])
meshes = [o for o in bpy.context.scene.objects if o.type == "MESH"]
if not meshes:
    raise SystemExit("no mesh in the model")
bpy.ops.object.select_all(action="DESELECT")
for o in meshes:
    o.select_set(True)
bpy.context.view_layer.objects.active = meshes[0]
if len(meshes) > 1:
    bpy.ops.object.join()
obj = bpy.context.view_layer.objects.active
bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
faces_in = len(obj.data.polygons)
step("import", faces=faces_in, verts=len(obj.data.vertices), materials=len(obj.data.materials))

# ── viewing copy (inspect jobs): made straight from the import, BEFORE any cleaning, recentring or orientation, so
# it is the same model in the same coordinates (hotspots and views saved on the original land in the same place).
# Only made when the source is heavy: textures scaled to webTexture, mesh decimated to webFaces if larger, Draco.
if (args.get("mode") or "").lower() == "inspect" and args.get("webCopy"):
    src_bytes = os.path.getsize(args["input"])
    web_faces = int(args.get("webFaces") or 400000)
    web_tex = int(args.get("webTexture") or 4096)
    big_tex = any(max(i.size) > web_tex for i in bpy.data.images if i.size[0])
    if faces_in > web_faces or src_bytes > int(args.get("webBytes") or 20000000) or big_tex:
        for img in bpy.data.images:
            w, h = img.size
            if w and max(w, h) > web_tex:
                k = web_tex / max(w, h)
                img.scale(max(1, int(w * k)), max(1, int(h * k)))
        web = obj.copy()
        web.data = obj.data.copy()
        bpy.context.scene.collection.objects.link(web)
        if faces_in > web_faces:
            m = web.modifiers.new("decimate", "DECIMATE")
            m.ratio = web_faces / faces_in
        for o in list(bpy.context.scene.objects):
            o.select_set(o == web)
        bpy.context.view_layer.objects.active = web
        bpy.ops.export_scene.gltf(
            filepath=os.path.join(out, "model_web.glb"),
            export_format="GLB",
            use_selection=True,
            export_draco_mesh_compression_enable=True,
            export_draco_mesh_compression_level=6,
            export_image_format="JPEG",
            export_jpeg_quality=85,
            export_apply=True,
            export_yup=True,  # inverse of the import conversion: same coordinates as the source GLB
        )
        web_faces_out = len(web.evaluated_get(bpy.context.evaluated_depsgraph_get()).data.polygons)
        bpy.data.objects.remove(web, do_unlink=True)
        bpy.context.view_layer.objects.active = obj
        obj.select_set(True)
        report["web"] = {"file": "model_web.glb", "bytes": os.path.getsize(os.path.join(out, "model_web.glb")), "faces": web_faces_out, "facesFull": faces_in, "sourceBytes": src_bytes, "texture": web_tex}
        step("web-copy", **report["web"])

# ── orientation ───────────────────────────────────────────────────────────────
# ODM writes its GLB Z-up (local east/north/up), but Blender's importer assumes glTF's Y-up and turns it on its
# side. Undo that (-90° about X) so Blender coords == the GLB's own coords, then confirm with the data itself:
# ground and roofs face the sky, so the area-weighted mean normal must point up; if it points down, flip.
from mathutils import Matrix  # noqa: E402

IMPORT_CONV = Matrix(((1, 0, 0, 0), (0, 0, -1, 0), (0, 1, 0, 0), (0, 0, 0, 1)))  # glTF (x,y,z) → Blender (x,-z,y)
up_mode = (args.get("up") or "odm").lower()  # "odm" (Z-up GLB, default) or "gltf" (true Y-up GLB)
fix = Matrix.Rotation(math.radians(-90), 4, "X") if up_mode == "odm" else Matrix.Identity(4)
obj.data.transform(fix)
obj.data.update()


def mean_up():
    s, a = 0.0, 0.0
    for p in obj.data.polygons:
        s += p.normal.z * p.area
        a += p.area
    return s / a if a else 0.0


up_score = mean_up()
if up_score < 0:
    flip = Matrix.Rotation(math.radians(180), 4, "X")
    obj.data.transform(flip)
    obj.data.update()
    fix = flip @ fix
    up_score = mean_up()
GLB_TO_BL = fix @ IMPORT_CONV
step("orient", mode=up_mode, mean_normal_up=round(up_score, 3))

# ── recentre (keeps scale; offset recorded so FUSION can map back to the GLB/geo frame) ──
xs = [v.co for v in obj.data.vertices]
lo = Vector((min(v.x for v in xs), min(v.y for v in xs), min(v.z for v in xs)))
hi = Vector((max(v.x for v in xs), max(v.y for v in xs), max(v.z for v in xs)))
centre = (lo + hi) / 2
centre.z = lo.z  # ground at z = 0
obj.data.transform(Matrix.Translation(-centre))
obj.data.update()
report["offsetBlender"] = [round(c, 4) for c in centre]
# A point in the input GLB's own coordinates → studio coordinates (and back: + centre, then inverse of GLB_TO_BL).
to_bl = lambda p: (GLB_TO_BL @ Vector((p[0], p[1], p[2]))) - centre  # noqa: E731
size = hi - lo
step("recentre", size_m=[round(s, 1) for s in size])

# ── target / crop ─────────────────────────────────────────────────────────────
target = to_bl(args["target"]) if args.get("target") else Vector((0, 0, 0))
radius = float(args.get("radius") or max(size.x, size.y) / 2)
if args.get("target") and args.get("crop", False):
    keep = radius * float(args.get("cropFactor") or 3.0)
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    far = [f for f in bm.faces if (Vector((f.calc_center_median().x, f.calc_center_median().y)) - Vector((target.x, target.y))).length > keep]
    bmesh.ops.delete(bm, geom=far, context="FACES")
    bm.to_mesh(obj.data)
    bm.free()
    step("crop", kept_radius_m=round(keep, 1), faces=len(obj.data.polygons))

# ── clean ─────────────────────────────────────────────────────────────────────
bm = bmesh.new()
bm.from_mesh(obj.data)
merged = len(bm.verts)
bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=0.002)
merged -= len(bm.verts)
# Loose fragments: connected pieces with < 0.2% of the faces (min 30) are floating noise, not structure.
bm.faces.ensure_lookup_table()
seen, pieces = set(), []
for f in bm.faces:
    if f.index in seen:
        continue
    stack, comp = [f], []
    seen.add(f.index)
    while stack:
        g = stack.pop()
        comp.append(g)
        for e in g.edges:
            for h in e.link_faces:
                if h.index not in seen:
                    seen.add(h.index)
                    stack.append(h)
    pieces.append(comp)
clean_cfg = args.get("clean") or {}
limit = int(clean_cfg.get("minFaces", 30))  # pieces with fewer faces are floating noise (0 = keep everything)
sizes = sorted(len(c) for c in pieces)
report["pieceSizes"] = {k: sum(1 for n in sizes if lo_ <= n < hi_) for k, lo_, hi_ in (("<10", 0, 10), ("10-29", 10, 30), ("30-99", 30, 100), ("100-499", 100, 500), ("500-4999", 500, 5000), (">=5000", 5000, 10**12))}
small = [f for comp in pieces if len(comp) < limit for f in comp]
removed_pieces = sum(1 for comp in pieces if len(comp) < limit)
bmesh.ops.delete(bm, geom=small, context="FACES")
loose = [v for v in bm.verts if not v.link_faces]
bmesh.ops.delete(bm, geom=loose, context="VERTS")
# Open photogrammetry components have no reliable outside. Recalculation can
# invert native walls/ground and make backface culling hide captured surfaces.
if clean_cfg.get("recalculateNormals") is True:
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
bm.to_mesh(obj.data)
bm.free()
step("clean", merged_vertices=merged, fragments_removed=removed_pieces, fragment_faces_removed=len(small), pieces=len(pieces), normalsRecalculated=clean_cfg.get("recalculateNormals") is True)

# Renders use the full-detail mesh; only the exported web/TV model is decimated (see "web/TV model" below).
budget = int(args.get("webFaces") or 300000)

# ── materials + textures (photogrammetry colour kept; lit softly so shape reads) ──
tex_max = int(args.get("textureMax") or 4096)
textures = []
for mat in obj.data.materials:
    if not mat or not mat.use_nodes:
        continue
    nt = mat.node_tree
    bsdf = next((n for n in nt.nodes if n.type == "BSDF_PRINCIPLED"), None)
    img = next((n.image for n in nt.nodes if n.type == "TEX_IMAGE" and n.image), None)
    if img:
        w, h = img.size
        if max(w, h) > tex_max:
            k = tex_max / max(w, h)
            img.scale(int(w * k), int(h * k))
        textures.append({"name": img.name, "from": [w, h], "to": list(img.size)})
    if bsdf:
        bsdf.inputs["Roughness"].default_value = 0.95
        if "Specular IOR Level" in bsdf.inputs:
            bsdf.inputs["Specular IOR Level"].default_value = 0.1
step("textures", textures=textures)

# ── world + light ─────────────────────────────────────────────────────────────
scene = bpy.context.scene
world = bpy.data.worlds.new("FUSION sky")
scene.world = world
world.use_nodes = True
wn = world.node_tree.nodes
sky = wn.new("ShaderNodeTexSky")
sky.sky_type = "NISHITA"
sky.sun_elevation = math.radians(38)
sky.sun_rotation = math.radians(135)
sky.sun_intensity = 0.25
wl = world.node_tree.links
bg = wn["Background"]
bg.inputs["Strength"].default_value = 0.55
wl.new(sky.outputs["Color"], bg.inputs["Color"])
# What the camera sees behind the model: a calm studio gradient (slate below the horizon, haze above) instead of
# the physical sky's black underside. The sky still does all the lighting.
coord = wn.new("ShaderNodeTexCoord")
sep = wn.new("ShaderNodeSeparateXYZ")
wl.new(coord.outputs["Generated"], sep.inputs["Vector"])
rng = wn.new("ShaderNodeMapRange")
rng.inputs["From Min"].default_value = -0.35
rng.inputs["From Max"].default_value = 0.55
wl.new(sep.outputs["Z"], rng.inputs["Value"])
ramp = wn.new("ShaderNodeValToRGB")
ramp.color_ramp.elements[0].color = (0.035, 0.045, 0.06, 1)
ramp.color_ramp.elements[1].color = (0.62, 0.70, 0.78, 1)
ramp.color_ramp.elements.new(0.42).color = (0.20, 0.24, 0.29, 1)
wl.new(rng.outputs["Result"], ramp.inputs["Fac"])
backdrop = wn.new("ShaderNodeBackground")
backdrop.inputs["Strength"].default_value = 1.0
wl.new(ramp.outputs["Color"], backdrop.inputs["Color"])
lp = wn.new("ShaderNodeLightPath")
mix = wn.new("ShaderNodeMixShader")
wl.new(lp.outputs["Is Camera Ray"], mix.inputs["Fac"])
wl.new(bg.outputs["Background"], mix.inputs[1])
wl.new(backdrop.outputs["Background"], mix.inputs[2])
wl.new(mix.outputs["Shader"], wn["World Output"].inputs["Surface"])
sun = bpy.data.objects.new("Sun", bpy.data.lights.new("Sun", "SUN"))
sun.data.energy = 2.6
sun.data.angle = math.radians(2.5)
sun.rotation_euler = (math.radians(52), 0, math.radians(135))
scene.collection.objects.link(sun)
scene.view_settings.view_transform = "AgX"
try:
    scene.view_settings.look = "AgX - Medium High Contrast"
except TypeError:
    pass

# ── camera rig ────────────────────────────────────────────────────────────────
video = args.get("video") or {}
# Quality presets: "preview" is a cheap check before an expensive render (half size, fewer samples);
# "high" = path-traced (Cycles, GPU when available).
quality = (args.get("quality") or "standard").lower()
fps = int(video.get("fps") or 30)
seconds = float(video.get("seconds") or 12)
frames = max(2, int(fps * seconds))
scene.render.fps = fps
scene.frame_start, scene.frame_end = 1, frames
scene.render.resolution_x = int(video.get("width") or 1920)
scene.render.resolution_y = int(video.get("height") or 1080)
scene.render.resolution_percentage = 50 if quality == "preview" else 100
if quality == "high":
    args["engine"] = "CYCLES"

# Surface heights for camera clearance: rays straight down onto the model's real surface (BVH of the mesh).
from mathutils.bvhtree import BVHTree  # noqa: E402

_bvh = BVHTree.FromObject(obj, bpy.context.evaluated_depsgraph_get())
_top = size.z + 500.0


def surface_z(x, y):
    hit = _bvh.ray_cast(Vector((x, y, _top)), Vector((0, 0, -1)))
    return hit[0].z if hit and hit[0] is not None else None


def blocked(a, b, slack=3.0):
    """Does the model's surface come between point a and point b (more than `slack` metres before b)?"""
    d = b - a
    if d.length < 0.01:
        return False
    hit = _bvh.ray_cast(a, d.normalized(), d.length)
    return bool(hit and hit[0] is not None and (hit[0] - a).length < d.length - slack)


def visible_share(cam_p, t, spread=3.0):
    """Share of the subject the camera can see: 9 points around it (a 6 m patch, 1 m above the surface, so rays
    don't graze the ground right next to it). A single ray at the exact picked point flagged clear views."""
    pts = [t + Vector((dx, dy, 1.0)) for dx in (-spread, 0.0, spread) for dy in (-spread, 0.0, spread)]
    return sum(1 for p in pts if not blocked(cam_p, p, 1.0)) / len(pts)


CLEARANCE = float(args.get("clearanceM") or 6.0)
clearance_notes = []

focus = bpy.data.objects.new("Focus", None)
focus.location = (target.x, target.y, max(0.0, target.z) + radius * 0.15)
scene.collection.objects.link(focus)
pivot = bpy.data.objects.new("Pivot", None)
pivot.location = focus.location
scene.collection.objects.link(pivot)
cam = bpy.data.objects.new("Camera", bpy.data.cameras.new("Camera"))
building = bool(args.get("target"))
cam.data.lens = 35 if building else 28
cam.data.clip_end = max(size.x, size.y) * 20 + radius * 50
scene.collection.objects.link(cam)
scene.camera = cam
track = cam.constraints.new("TRACK_TO")
track.target = focus
track.track_axis, track.up_axis = "TRACK_NEGATIVE_Z", "UP_Y"
cam.parent = pivot
orbit_r = radius * (2.3 if building else 1.75)  # whole site: fill the frame; building: keep its surroundings in view
# Look-down angle: photogrammetry from a drone grid is strongest from above, so stay oblique (≈35°) rather than
# dropping to street level, where missing walls and smeared textures show.
elev = math.radians(float(args.get("elevationDeg") or 35))
orbit_h = orbit_r * math.tan(elev)
path = video.get("path") or "orbit"
# Clearance: on the orbit circle the camera must stay CLEARANCE metres above the real surface below it and keep a
# clear line of sight to the subject; raise the orbit until it does (recorded, never hidden).
need = 0.0
for k in range(72):
    a = 2 * math.pi * k / 72
    x, y = pivot.location.x + orbit_r * math.cos(a), pivot.location.y + orbit_r * math.sin(a)
    sz = surface_z(x, y)
    if sz is not None:
        need = max(need, sz + CLEARANCE - pivot.location.z)
for _ in range(12):
    blockers = sum(1 for k in range(36) if blocked(Vector((pivot.location.x + orbit_r * math.cos(2 * math.pi * k / 36), pivot.location.y + orbit_r * math.sin(2 * math.pi * k / 36), pivot.location.z + max(orbit_h, need))), focus.location))
    if blockers <= 1:
        break
    need = max(need, orbit_h) + orbit_r * 0.08
if need > orbit_h:
    clearance_notes.append(f"orbit raised {need - orbit_h:.1f} m to clear the surface / keep the subject in sight")
    orbit_h = need
if path == "reveal":
    # Property overview: start straight above the whole site, then tilt down into an oblique orbit (270°).
    top_h = max(orbit_h * 2.2, (math.hypot(size.x, size.y) / 2) / math.tan(math.radians(18)))
    cam.location = (0.01, 0, top_h)
    cam.keyframe_insert("location", frame=1)
    cam.location = (orbit_r, 0, orbit_h)
    cam.keyframe_insert("location", frame=int(frames * 0.35))
    pivot.rotation_euler = (0, 0, 0)
    pivot.keyframe_insert("rotation_euler", frame=1)
    pivot.rotation_euler = (0, 0, math.radians(270))
    pivot.keyframe_insert("rotation_euler", frame=frames)
elif path == "flyin":
    # Opening shot: from far and high, descend and swing round onto the subject, easing in.
    cam.location = (orbit_r * 2.6, 0, orbit_r * 2.6 * math.tan(math.radians(55)))
    cam.keyframe_insert("location", frame=1)
    cam.location = (orbit_r, 0, orbit_h)
    cam.keyframe_insert("location", frame=int(frames * 0.7))
    pivot.rotation_euler = (0, 0, math.radians(-70))
    pivot.keyframe_insert("rotation_euler", frame=1)
    pivot.rotation_euler = (0, 0, math.radians(35))
    pivot.keyframe_insert("rotation_euler", frame=frames)
else:
    cam.location = (orbit_r, 0, orbit_h)
    pivot.rotation_euler = (0, 0, 0)
    pivot.keyframe_insert("rotation_euler", frame=1)
    arc = float(video.get("orbitDegrees", 360))
    if not math.isfinite(arc) or arc <= 0 or arc > 360:
        raise ValueError("Orbit arc must be greater than zero and at most 360 degrees")
    pivot.rotation_euler = (0, 0, math.radians(arc * (frames - 1) / frames))
    pivot.keyframe_insert("rotation_euler", frame=frames)
    for fc in pivot.animation_data.action.fcurves:
        for kp in fc.keyframe_points:
            kp.interpolation = "LINEAR"
report["camera"] = {"path": path, "orbit_radius_m": round(orbit_r, 1), "height_m": round(orbit_h, 1), "elevation_deg": round(math.degrees(elev)), "focus": [round(c, 2) for c in focus.location], "frames": frames, "fps": fps, "quality": quality, "clearance": clearance_notes}

# ── render engine ─────────────────────────────────────────────────────────────
want = (args.get("engine") or "EEVEE").upper()
if want == "CYCLES":
    scene.render.engine = "CYCLES"
    scene.cycles.samples = 16 if quality == "preview" else 128 if quality == "high" else 64
    scene.cycles.use_denoising = True
    try:
        prefs = bpy.context.preferences.addons["cycles"].preferences
        prefs.compute_device_type = "OPTIX"
        prefs.get_devices()
        for d in prefs.devices:
            d.use = True
        scene.cycles.device = "GPU"
    except Exception as e:  # CPU fallback
        print("[fusion-studio] GPU unavailable:", e)
else:
    for name in ("BLENDER_EEVEE_NEXT", "BLENDER_EEVEE"):
        try:
            scene.render.engine = name
            break
        except TypeError:
            continue
    try:
        scene.eevee.taa_render_samples = 8 if quality == "preview" else 32
        scene.eevee.use_shadows = True
    except AttributeError:
        pass
step("scene", engine=scene.render.engine, frames=frames, resolution=[scene.render.resolution_x, scene.render.resolution_y])
try:
    import gpu
    report["graphics"] = {"renderer": gpu.platform.renderer_get(), "vendor": gpu.platform.vendor_get(), "version": gpu.platform.version_get()}
except Exception as e:
    report["graphics"] = {"unverified": str(e)}

scene.view_settings.exposure = float(args.get("exposure", 0.25))


def glb_point(p_studio):
    """Studio coords → the input GLB's own coords (what FUSION stores for targets/viewpoints)."""
    q = GLB_TO_BL.inverted() @ (Vector(p_studio) + centre)
    return [round(q.x, 3), round(q.y, 3), round(q.z, 3)]


# Optional contextual visualization is isolated from capture geometry and capture-only exports.
if args.get("context"):
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from fusion_context import add_context
    report["context"] = add_context(args["context"], obj, centre)
    step("context", **report["context"])

# ── plan view: true top-down orthographic render; pixel ↔ model mapping recorded for picking targets ──
if args.get("planView", True):
    full = (args.get("target") is None) or not args.get("crop", False)
    ext = max(size.x, size.y) * 1.04 if full else radius * 3.6
    pc = Vector((0, 0, 0)) if full else Vector((target.x, target.y, 0))
    plan_cam = bpy.data.objects.new("Plan", bpy.data.cameras.new("Plan"))
    plan_cam.data.type = "ORTHO"
    plan_cam.data.ortho_scale = ext
    plan_cam.data.clip_end = size.z * 4 + 1000
    plan_cam.location = (pc.x, pc.y, size.z + 200)
    scene.collection.objects.link(plan_cam)
    rx, ry = scene.render.resolution_x, scene.render.resolution_y
    scene.render.resolution_x = scene.render.resolution_y = 2048
    scene.camera = plan_cam
    # 1) Coverage measurement: transparent background, so every pixel the model doesn't cover is measurable.
    scene.render.film_transparent = True
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGBA"
    alpha_png = os.path.join(out, "_plan_alpha.png")
    scene.render.filepath = alpha_png
    bpy.ops.render.render(write_still=True)
    scene.render.film_transparent = False
    scene.render.image_settings.color_mode = "RGB"
    # 2) The plan image people look at.
    scene.render.image_settings.file_format = "JPEG"
    scene.render.filepath = os.path.join(out, "plan.jpg")
    bpy.ops.render.render(write_still=True)
    scene.render.resolution_x, scene.render.resolution_y = rx, ry
    half = ext / 2
    # Image pixel (u right, v down, 0..1) → model: x = left + u*ext, y = top - v*ext (studio), given in GLB coords.
    report["planView"] = {"file": "plan.jpg", "px": 2048, "metresPerPixel": round(ext / 2048, 4),
                          "topLeftGLB": glb_point((pc.x - half, pc.y + half, 0)), "bottomRightGLB": glb_point((pc.x + half, pc.y - half, 0))}
    # Holes: pixels inside the model's footprint (everything not reachable from the image border through empty
    # space, after closing gaps of a few metres) that the model doesn't cover. Measures missing ground, roofs and
    # courts — what made the "detailed" B2 model worse — so FUSION can compare models on real coverage.
    try:
        import numpy as np

        img = bpy.data.images.load(alpha_png)
        w, h = img.size
        a = np.array(img.pixels[:], dtype=np.float32).reshape(h, w, 4)[:, :, 3] > 0.5
        bpy.data.images.remove(img)
        k = max(1, w // 512)
        a = a[: (h // k) * k, : (w // k) * k].reshape(h // k, k, w // k, k).mean(axis=(1, 3)) > 0.5
        def shift_or(m):
            o = m.copy()
            o[1:, :] |= m[:-1, :]; o[:-1, :] |= m[1:, :]; o[:, 1:] |= m[:, :-1]; o[:, :-1] |= m[:, 1:]
            return o
        def shift_and(m):
            o = m.copy()
            o[1:, :] &= m[:-1, :]; o[:-1, :] &= m[1:, :]; o[:, 1:] &= m[:, :-1]; o[:, :-1] &= m[:, 1:]
            return o
        r = 4  # closing radius in plan pixels (≈ a few metres): ignore hairline gaps, keep real holes
        closed = a
        for _ in range(r): closed = shift_or(closed)
        for _ in range(r): closed = shift_and(closed)
        outside = np.zeros_like(a)
        outside[0, :] = ~closed[0, :]; outside[-1, :] = ~closed[-1, :]; outside[:, 0] = ~closed[:, 0]; outside[:, -1] = ~closed[:, -1]
        for _ in range(2000):
            nxt = shift_or(outside) & ~closed
            if (nxt == outside).all():
                break
            outside = nxt
        footprint = ~outside
        holes = footprint & ~a
        px_m2 = (ext / a.shape[1]) ** 2
        report["coverage"] = {"footprintM2": round(float(footprint.sum() * px_m2)), "coveredM2": round(float((footprint & a).sum() * px_m2)), "holeM2": round(float(holes.sum() * px_m2)), "holeShare": round(float(holes.sum() / max(1, footprint.sum())), 4), "method": "plan view, holes inside footprint"}
        step("coverage", **report["coverage"])
    except Exception as e:  # measurement is evidence, never a reason to fail the render
        print("[fusion-studio] coverage measurement failed:", e)
    try:
        os.remove(alpha_png)
    except OSError:
        pass
    scene.camera = cam
    step("plan", **report["planView"])

mode = (args.get("mode") or "present").lower()

# ── views mode: stills from saved FUSION viewpoints (exact camera) + optional tour flight through them ──
if mode == "views":
    views = [v for v in (args.get("views") or []) if v.get("target")]
    vcam = bpy.data.objects.new("ViewCam", bpy.data.cameras.new("ViewCam"))
    vcam.data.sensor_fit = "VERTICAL"
    vcam.data.angle_y = math.radians(50)  # same as the FUSION 3D viewer
    vcam.data.clip_start = 0.1
    vcam.data.clip_end = max(size.x, size.y) * 20 + 1000
    scene.collection.objects.link(vcam)
    vlook = bpy.data.objects.new("ViewLook", None)
    scene.collection.objects.link(vlook)
    vt = vcam.constraints.new("TRACK_TO")
    vt.target = vlook
    vt.track_axis, vt.up_axis = "TRACK_NEGATIVE_Z", "UP_Y"
    scene.camera = vcam

    moved = {}
    snapped = {}
    target_resolution = {}

    def resolve_view_target(view, requested, surface, allow_surface=True):
        enabled = allow_surface is not False and view.get("resolvePlanSurface") is True and view.get("source") == "AI" and view.get("status") == "SUGGESTED"
        if not enabled:
            # Old queued views had no provenance/source fields. Preserve their render-only low-target
            # correction, and allow newly queued unknown legacy AI records to request the same behavior.
            # Never emit measured provenance or change canonical coordinates for this compatibility path.
            legacy = ("resolvePlanSurface" not in view and "source" not in view and "status" not in view) or (view.get("legacyRenderTarget") is True and view.get("source") == "AI")
            if allow_surface is not False and legacy:
                z = surface(requested[0], requested[1])
                if z is not None and math.isfinite(z) and requested[2] < z - 0.5:
                    return (requested[0], requested[1], z), None
            return tuple(requested), None
        z = surface(requested[0], requested[1])
        if z is None or not math.isfinite(z):
            raise ValueError("Plan-derived target has no captured surface; choose a reconstructed feature")
        return (requested[0], requested[1], z), {"mode": "plan-surface", "status": "hit"}

    def place(v):
        t = to_bl(v["target"])
        # Subjects placed from the 2D plan carry the plan height (the model floor), metres under the real surface:
        # aim at the measured surface there instead. Points a person picked on a roof or wall (above it) stay as saved.
        resolved, evidence = resolve_view_target(v, t, surface_z, args.get("snapTargetsToSurface", True))
        if evidence:
            snapped[v["id"]] = round(resolved[2] - t.z, 3)
            target_resolution[v["id"]] = evidence
        t = Vector(resolved)
        if v.get("position"):
            p = to_bl(v["position"])  # framed by a person: used exactly as saved (only flagged if blocked)
            if v.get("eyeHeightM") is not None:
                eye = float(v["eyeHeightM"])
                if not math.isfinite(eye) or eye < 1.0 or eye > 3.0:
                    raise ValueError("Ground-view eye height must be between 1 and 3 metres")
                ground = surface_z(p.x, p.y)
                if ground is None:
                    raise ValueError("Ground-view position has no captured surface; choose another viewpoint")
                p.z = ground + eye
                moved[v["id"]] = f"ground-level presentation {eye:.2f} m above the captured surface (not verified bare-earth ground)"
        else:  # hotspot: oblique 35° from the south-east at a comfortable distance
            d = max(15.0, radius * 0.5)
            p = t + Vector((d * 0.6, -d * 0.6, d * math.tan(math.radians(35))))
            if visible_share(p, t) < 0.5 or (surface_z(p.x, p.y) is not None and p.z < surface_z(p.x, p.y) + CLEARANCE):
                # Something real stands between the camera and the subject: walk round it (8 directions, two
                # heights) and take the first clear look. Nothing in the model is changed.
                for elev in (35, 55):
                    for k in range(8):
                        a = math.radians(-45 + 45 * k)
                        q = t + Vector((d * math.cos(a) * math.cos(math.radians(elev)), d * math.sin(a) * math.cos(math.radians(elev)), d * math.sin(math.radians(elev))))
                        sz = surface_z(q.x, q.y)
                        if visible_share(q, t) >= 0.7 and (sz is None or q.z >= sz + CLEARANCE):
                            p = q
                            moved[v["id"]] = f"camera moved {int(round(math.degrees(a))) % 360}° round / {elev}° up to see past an obstruction"
                            break
                    if v["id"] in moved:
                        break
        vcam.location = p
        vlook.location = t

    def framing(t):
        """Measured from the real geometry: share of the frame filled by the model (rest is sky/void) and whether
        the subject point itself is visible. 16×9 rays through the camera's field of view."""
        bpy.context.view_layer.update()
        mw = vcam.matrix_world
        origin = mw.translation
        half_v = math.tan(vcam.data.angle_y / 2)
        half_h = half_v * 16 / 9
        hits = 0
        for iy in range(9):
            for ix in range(16):
                dx = (-1 + (ix + 0.5) / 8) * half_h
                dy = (-1 + (iy + 0.5) / 4.5) * half_v
                d = (mw.to_3x3() @ Vector((dx, dy, -1))).normalized()
                hit = _bvh.ray_cast(origin, d, 5000)
                if hit and hit[0] is not None:
                    hits += 1
        vis = visible_share(origin, t)
        return {"fill": round(hits / 144, 2), "subjectVisible": round(vis, 2), "distanceM": round((t - origin).length, 1)}

    os.makedirs(os.path.join(out, "views"), exist_ok=True)
    scene.render.image_settings.file_format = "JPEG"
    scene.render.image_settings.quality = 90
    view_files = []
    for v in views:
        place(v)
        if v["id"] in moved:
            clearance_notes.append(f"view {v['id']}: {moved[v['id']]}")
        q = framing(vlook.location.copy())
        if v["id"] not in moved and q["subjectVisible"] < 0.5:
            clearance_notes.append(f"view {v['id']}: the point this view centres on is only {int(q['subjectVisible'] * 100)}% in clear sight (something stands in front of or over it): check the framing")
        if q["fill"] < 0.35:
            clearance_notes.append(f"view {v['id']}: mostly empty frame ({int(q['fill'] * 100)}% model): consider moving closer")
        scene.frame_set(1)
        p = os.path.join(out, "views", f"{v['id']}.jpg")
        scene.render.filepath = p
        bpy.ops.render.render(write_still=True)
        entry = {"id": v["id"], "file": f"views/{v['id']}.jpg", "quality": q, "moved": moved.get(v["id"]), "raisedToSurfaceM": snapped.get(v["id"]), "resolvedPosition": glb_point(vcam.location), "resolvedTarget": glb_point(vlook.location), "targetResolution": target_resolution.get(v["id"])}
        # Poorly framed (subject hidden, or mostly empty sky): look for a better camera on the same subject and render
        # it next to the original. Same subject point, same distance band; 8 directions × 3 heights; the camera must
        # stay CLEARANCE above the real surface and see the subject clearly. Nothing in the model changes, and the saved
        # view is never altered: a person chooses "Use this angle".
        if args.get("suggestBetter", True) and (q["subjectVisible"] < 0.5 or q["fill"] < 0.35):
            t = vlook.location.copy()
            here = vcam.location.copy()
            dist = max(12.0, min((here - t).length, radius * 1.2))
            best = None
            for scale in ((1.0, 0.75) if q["fill"] < 0.35 else (1.0,)):
                for elev in (30, 45, 60):
                    for k in range(8):
                        a = math.radians(-45 + 45 * k)
                        d = dist * scale
                        cand = t + Vector((d * math.cos(a) * math.cos(math.radians(elev)), d * math.sin(a) * math.cos(math.radians(elev)), d * math.sin(math.radians(elev))))
                        sz = surface_z(cand.x, cand.y)
                        if sz is not None and cand.z < sz + CLEARANCE:
                            continue
                        vcam.location = cand
                        cq = framing(t)
                        if cq["subjectVisible"] < 0.7:
                            continue
                        # Prefer gentle oblique angles: steep ones look less natural and show more of the model's holes
                        # (under trees, between buildings), so they win only when clearly better.
                        score = cq["subjectVisible"] * 0.6 + cq["fill"] * 0.4 - max(0, elev - 30) / 15 * 0.02
                        if best is None or score > best[0]:
                            best = (score, cand.copy(), cq, f"{int(round(math.degrees(a))) % 360}° round, {elev}° up, {round(d)} m")
            if best and best[0] > q["subjectVisible"] * 0.6 + q["fill"] * 0.4 + 0.15:
                vcam.location = best[1]
                scene.frame_set(1)
                scene.render.filepath = os.path.join(out, "views", f"{v['id']}-alt.jpg")
                bpy.ops.render.render(write_still=True)
                entry["alternative"] = {"file": f"views/{v['id']}-alt.jpg", "position": glb_point(best[1]), "target": glb_point(t), "quality": best[2], "how": best[3]}
                clearance_notes.append(f"view {v['id']}: better angle rendered ({best[3]}: {int(best[2]['subjectVisible'] * 100)}% of the subject in clear sight, frame {int(best[2]['fill'] * 100)}% model)")
            vcam.location = here
        view_files.append(entry)
    report["views"] = view_files
    report["clearance"] = clearance_notes
    step("views", count=len(view_files))
    if args.get("video") and len(views) >= 2:
        hold = float(args.get("viewHold") or 3)
        # Realistic flight: travel time grows with distance (≈ a drone's 12 m/s, 3–9 s), and between views the
        # camera arcs up rather than cutting straight across, so it never skims through trees or roofs.
        speed = float(args.get("viewSpeed") or 12)
        # Cinematic touches (on by default; "cinematic": false gives the plain flight):
        #  - each hold drifts gently towards its subject (push = share of the camera-subject distance), so the frame
        #    never freezes, and only if the drifted camera still has a clear, unobstructed look;
        #  - an establishing descent from a high overview of the whole model into the first view, and a pull-back
        #    to that overview after the last one. Every move is checked against the model like the arcs between views.
        cine = args.get("cinematic", True) is not False
        push = float(args.get("holdPush") or 0.06) if cine else 0.0

        def overview_for(view_cam):
            # High oblique overview of the whole model, on the side the first/last view looks from.
            d = view_cam - centre
            d.z = 0
            d = d.normalized() if d.length > 1e-3 else Vector((0.6, -0.8, 0))
            r = max(size.x, size.y) * 0.9 + 20.0
            o = Vector((centre.x, centre.y, 0)) + d * r
            top = max((surface_z(o.x, o.y) or 0.0), hi.z)
            o.z = top + r * 0.75
            return o

        def drift(cam_p, look_p):
            if push <= 0:
                return cam_p
            q = cam_p.lerp(look_p, push)
            sz = surface_z(q.x, q.y)
            if (sz is not None and q.z < sz + CLEARANCE) or blocked(q, look_p, 1.0) or blocked(cam_p, q, 0.5):
                return cam_p
            return q

        f = 1
        if cine:
            place(views[0])
            first_cam, first_look = vcam.location.copy(), vlook.location.copy()
            o = overview_for(first_cam)
            for _ in range(12):
                if not blocked(o, first_cam, 0.5):
                    break
                o.z += 10.0
            vcam.location, vlook.location = o, Vector((centre.x, centre.y, first_look.z))
            for ob in (vcam, vlook):
                ob.keyframe_insert("location", frame=f)
            f += int(min(7.0, max(4.0, (o - first_cam).length / (speed * 1.5))) * fps)
            report["establishing"] = {"fromHeightM": round(o.z - first_cam.z, 1)}
        for i, v in enumerate(views):
            place(v)
            here_cam, here_look = vcam.location.copy(), vlook.location.copy()
            for ob in (vcam, vlook):
                ob.keyframe_insert("location", frame=f)
            f2 = f + int(hold * fps)
            vcam.location = drift(here_cam, here_look)
            for ob in (vcam, vlook):
                ob.keyframe_insert("location", frame=f2)
            here_cam = vcam.location.copy()
            if i < len(views) - 1:
                place(views[i + 1])
                next_cam, next_look = vcam.location.copy(), vlook.location.copy()
                dist = (next_cam - here_cam).length
                travel = min(9.0, max(3.0, dist / speed))
                mid = (here_cam + next_cam) / 2
                mid.z = max(here_cam.z, next_cam.z) + min(40.0, 0.25 * dist)
                # Never through the model: the arc's high point stays CLEARANCE above the real surface below it.
                for t in (0.25, 0.5, 0.75):
                    p = here_cam.lerp(next_cam, t)
                    sz = surface_z(p.x, p.y)
                    if sz is not None and mid.z < sz + CLEARANCE:
                        clearance_notes.append(f"flight {i + 1}→{i + 2} raised to clear the surface")
                        mid.z = sz + CLEARANCE
                # And the camera's actual path (both halves of the arc) must not pass through the model.
                for _ in range(12):
                    if not (blocked(here_cam, mid, 0.5) or blocked(mid, next_cam, 0.5)):
                        break
                    mid.z += 8.0
                else:
                    clearance_notes.append(f"flight {i + 1}→{i + 2}: couldn't find a clear arc (check this transition)")
                vcam.location = mid
                vlook.location = (here_look + next_look) / 2
                fm = f2 + int(travel * fps / 2)
                for ob in (vcam, vlook):
                    ob.keyframe_insert("location", frame=fm)
                f = f2 + int(travel * fps)
            else:
                f = f2
        if cine:
            o = overview_for(here_cam)
            for _ in range(12):
                if not blocked(here_cam, o, 0.5):
                    break
                o.z += 10.0
            f2 += int(min(6.0, max(3.5, (o - here_cam).length / (speed * 1.5))) * fps)
            vcam.location, vlook.location = o, Vector((centre.x, centre.y, here_look.z))
            for ob in (vcam, vlook):
                ob.keyframe_insert("location", frame=f2)
            # a short final hold on the overview
            f2 += int(1.5 * fps)
            for ob in (vcam, vlook):
                ob.keyframe_insert("location", frame=f2)
        scene.frame_start, scene.frame_end = 1, f2
        for ob in (vcam, vlook):
            for fc in ob.animation_data.action.fcurves:
                for kp in fc.keyframe_points:
                    kp.interpolation = "BEZIER"
                    kp.handle_left_type = kp.handle_right_type = "AUTO_CLAMPED"
        scene.render.image_settings.file_format = "FFMPEG"
        scene.render.ffmpeg.format = "MPEG4"
        scene.render.ffmpeg.codec = "H264"
        scene.render.ffmpeg.constant_rate_factor = "HIGH"
        scene.render.ffmpeg.ffmpeg_preset = "GOOD"
        scene.render.use_motion_blur = True
        scene.render.motion_blur_shutter = 0.5
        scene.render.filepath = os.path.join(out, "tour.mp4")
        bpy.ops.render.render(animation=True)
        for fn in os.listdir(out):
            if fn.startswith("tour") and fn.endswith(".mp4") and fn != "tour.mp4":
                os.replace(os.path.join(out, fn), os.path.join(out, "tour.mp4"))
        report["tourVideo"] = {"file": "tour.mp4", "seconds": round(f2 / fps, 1), "views": len(views)}
        step("tour video", **report["tourVideo"])
        # A still for the video's poster: the first view.
        if view_files:
            import shutil
            shutil.copyfile(os.path.join(out, view_files[0]["file"]), os.path.join(out, "still_1.jpg"))
    report["facesIn"] = faces_in
    report["facesOut"] = len(obj.data.polygons)
    report["seconds"] = round(time.time() - T0, 1)
    json.dump(report, open(os.path.join(out, "report.json"), "w"), indent=1)
    print("[fusion-studio] done", report["seconds"], "s", flush=True)
    sys.exit(0)

if mode == "inspect":
    # Evidence only: two oblique looks (opposite sides) to go with the coverage numbers. Nothing is exported.
    n_inspect = 2
    args["stills"] = n_inspect
    args["video"] = None

# ── stills ────────────────────────────────────────────────────────────────────
stills = []
n_stills = int(args.get("stills", 4))
scene.render.image_settings.file_format = "JPEG"
scene.render.image_settings.quality = 90
for i in range(n_stills):
    f = 1 + int(i * (frames - 1) / max(1, n_stills))
    scene.frame_set(f)
    p = os.path.join(out, f"still_{i + 1}.jpg")
    scene.render.filepath = p
    bpy.ops.render.render(write_still=True)
    stills.append(os.path.basename(p))
step("stills", files=stills)

# ── flythrough video ──────────────────────────────────────────────────────────
if args.get("video") and not args.get("stillsOnly"):
    scene.render.image_settings.file_format = "FFMPEG"
    scene.render.ffmpeg.format = "MPEG4"
    scene.render.ffmpeg.codec = "H264"
    scene.render.ffmpeg.constant_rate_factor = "HIGH"
    scene.render.ffmpeg.ffmpeg_preset = "GOOD"
    scene.render.filepath = os.path.join(out, "flythrough.mp4")
    bpy.ops.render.render(animation=True)
    # Blender appends the frame range to the name; normalise.
    for f in os.listdir(out):
        if f.startswith("flythrough") and f.endswith(".mp4") and f != "flythrough.mp4":
            os.replace(os.path.join(out, f), os.path.join(out, "flythrough.mp4"))
    step("video", file="flythrough.mp4", seconds=seconds)

if mode == "inspect":
    report["facesIn"] = faces_in
    report["facesOut"] = len(obj.data.polygons)
    report["seconds"] = round(time.time() - T0, 1)
    json.dump(report, open(os.path.join(out, "report.json"), "w"), indent=1)
    print("[fusion-studio] done", report["seconds"], "s", flush=True)
    sys.exit(0)

# Render-only jobs reuse the original delivered GLB and skip an unnecessary second export.
if args.get("exportModel", True) is False:
    report["modelExportSkipped"] = True
    report["facesIn"] = faces_in
    report["facesOut"] = len(obj.data.polygons)
    report["seconds"] = round(time.time() - T0, 1)
    json.dump(report, open(os.path.join(out, "report.json"), "w"), indent=1)
    print("[fusion-studio] done", report["seconds"], "s", flush=True)
    sys.exit(0)

# ── web/TV model: decimate to the budget only now, after the renders used every face ──
faces_now = len(obj.data.polygons)
if faces_now > budget:
    m = obj.modifiers.new("decimate", "DECIMATE")
    m.ratio = budget / faces_now
    bpy.ops.object.modifier_apply(modifier=m.name)
step("decimate", faces_before=faces_now, faces_after=len(obj.data.polygons), budget=budget, rendered_faces=faces_now)
report["renderedFaces"] = faces_now
for o in list(scene.objects):
    if o != obj:
        o.select_set(False)
obj.select_set(True)
bpy.context.view_layer.objects.active = obj
bpy.ops.export_scene.gltf(
    filepath=os.path.join(out, "model_web.glb"),
    export_format="GLB",
    use_selection=True,
    export_draco_mesh_compression_enable=True,
    export_draco_mesh_compression_level=6,
    export_image_format="JPEG",
    export_jpeg_quality=85,
    export_apply=True,
    # Same convention as ODM's own GLB (Z-up, recentred) so every FUSION viewer treats both identically.
    export_yup=(up_mode != "odm"),
)
step("export", file="model_web.glb", bytes=os.path.getsize(os.path.join(out, "model_web.glb")), faces=len(obj.data.polygons))

report["facesIn"] = faces_in
report["facesOut"] = len(obj.data.polygons)
report["seconds"] = round(time.time() - T0, 1)
json.dump(report, open(os.path.join(out, "report.json"), "w"), indent=1)
print("[fusion-studio] done", report["seconds"], "s", flush=True)
