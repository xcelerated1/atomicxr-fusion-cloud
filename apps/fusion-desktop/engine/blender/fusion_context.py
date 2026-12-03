"""Optional, isolated context for the existing FUSION Studio renderer.

The capture remains a separate object and its delivered source is never overwritten.
No geographic features are fabricated. Offline illustrative context stays visibly
different from captured textures and is excluded from the capture-only GLB export.
"""
import json,math,os,hashlib
import bpy,bmesh
from mathutils import Vector,Matrix

def add_context(config,capture,centre):
    prior_active=bpy.context.view_layer.objects.active
    prior_selected=list(bpy.context.selected_objects)
    prior_capture=(len(capture.data.vertices),len(capture.data.polygons),capture.matrix_world.copy())
    if config.get('mode')!='offline-illustrative':
        raise ValueError('Only explicitly labelled offline illustrative context is accepted')
    provenance=json.load(open(config['provenance'],encoding='utf-8'))
    if provenance.get('externalDataRequests')!=0 or provenance.get('roads') or provenance.get('buildings'):
        raise ValueError('Offline context provenance cannot contain external or invented mapped features')
    existing=set(bpy.context.scene.objects)
    bpy.ops.import_scene.gltf(filepath=config['input'])
    context=[o for o in bpy.context.scene.objects if o not in existing and o.type=='MESH']
    if not context:raise ValueError('MapNG context contains no geometry')
    points=[v.co for v in capture.data.vertices]
    lo=Vector(tuple(min(p[i] for p in points) for i in range(3)))
    hi=Vector(tuple(max(p[i] for p in points) for i in range(3)))
    delta=Vector((provenance['originUTM'][0]-provenance['captureOriginUTM'][0]-centre.x,provenance['originUTM'][1]-provenance['captureOriginUTM'][1]-centre.y,lo.z-.5))
    mat=bpy.data.materials.new('GENERATED • illustrative context, not captured conditions')
    mat.diffuse_color=(.025,.045,.06,1);mat.use_nodes=True
    bsdf=mat.node_tree.nodes.get('Principled BSDF');bsdf.inputs['Base Color'].default_value=(.025,.045,.06,1);bsdf.inputs['Roughness'].default_value=1
    removed=0
    backplate=config.get('backplate') is True
    ring=provenance.get('captureFootprintUTM')
    def in_capture(p):
        if not ring:return lo.x-3<p.x<hi.x+3 and lo.y-3<p.y<hi.y+3
        x=p.x+centre.x+provenance['captureOriginUTM'][0];y=p.y+centre.y+provenance['captureOriginUTM'][1]
        inside=False;j=len(ring)-1
        for i in range(len(ring)):
            xi,yi=ring[i][:2];xj,yj=ring[j][:2]
            if (yi>y)!=(yj>y) and x<(xj-xi)*(y-yi)/(yj-yi)+xi:inside=not inside
            j=i
        return inside
    for obj in context:
        # glTF export scale lives on the parent root: bake the full WORLD matrix,
        # not only the child transform, before comparing metre coordinates.
        world=obj.matrix_world.copy();obj.parent=None;obj.matrix_world=Matrix.Identity(4)
        obj.data.transform(world)
        obj.data.transform(Matrix.Translation(delta));obj.data.update()
        bm=bmesh.new();bm.from_mesh(obj.data)
        # Leave a gap around the captured footprint instead of painting over it.
        inside=[] if backplate else [f for f in bm.faces if in_capture(f.calc_center_median())]
        removed+=len(inside)
        if len(inside)==len(bm.faces):raise ValueError('Context would be completely removed; verify GLB world scale')
        bmesh.ops.delete(bm,geom=inside,context='FACES');bm.to_mesh(obj.data);bm.free()
        obj.name='GENERATED illustrative context • MapNG';obj.data.materials.clear();obj.data.materials.append(mat)
        obj['provenance']=json.dumps(provenance)
        if backplate and max(v.co.z for v in obj.data.vertices)>=lo.z-.25:
            raise ValueError('Neutral backplate must remain below every captured vertex; it cannot hide geometry')
    grid=bpy.data.curves.new('Illustrative presentation grid, 32 m spacing','CURVE');grid.dimensions='3D';grid.bevel_depth=.035;grid.bevel_resolution=0
    for a in range(-256,257,32):
        for endpoints in [[(a,-256,lo.z-.45),(a,256,lo.z-.45)],[(-256,a,lo.z-.45),(256,a,lo.z-.45)]]:
            spline=grid.splines.new('POLY');spline.points.add(1)
            for p,co in zip(spline.points,endpoints):p.co=(*co,1)
    grid_obj=bpy.data.objects.new('GENERATED presentation grid • not mapped roads',grid);bpy.context.scene.collection.objects.link(grid_obj)
    grid_mat=bpy.data.materials.new('Illustrative grid');grid_mat.diffuse_color=(.25,.37,.4,1);grid.materials.append(grid_mat)
    scene=bpy.context.scene
    scene.render.use_stamp=True;scene.render.use_stamp_note=True
    scene.render.stamp_note_text='FUSION • Captured property | Generated backplate • NOT surrounding terrain' if backplate else 'FUSION • Captured property + illustrative context | Surrounding terrain/roads NOT verified'
    scene.render.stamp_font_size=16
    scene.render.stamp_background=(.015,.02,.025,1)
    scene.render.stamp_foreground=(1,1,1,1)
    scene.render.use_stamp_labels=False
    for field in ['date','time','render_time','frame','scene','camera','filename','hostname','lens','marker']:
        prop='use_stamp_'+field
        if hasattr(scene.render,prop):setattr(scene.render,prop,False)
    bpy.ops.object.select_all(action='DESELECT')
    for selected in prior_selected:selected.select_set(True)
    bpy.context.view_layer.objects.active=prior_active
    if (len(capture.data.vertices),len(capture.data.polygons),capture.matrix_world)!=prior_capture:
        raise ValueError('Context import must not change captured geometry or placement')
    with open(config['input'],'rb') as f:context_sha=hashlib.file_digest(f,'sha256').hexdigest()
    return dict(mode='offline-illustrative',backplate=backplate,objects=len(context),excludedFaces=removed,source=config['input'],contextSha256=context_sha,sourceExporter='MapNG actual exportToGLB',sourceCommit=provenance['mapng']['commit'],sourceGeometryChanged=False,contextIncludedInCaptureExport=False,contextPlaneOffsetBelowCaptureM=.5,notice='Neutral generated backplate, not surrounding terrain or captured conditions.' if backplate else provenance['terrainNotice'],externalDataRequests=0)
