# Run with:  Blender -b <Scene_Export.blend> --python tools/export_scene.py -- <out dir>
# Writes scene.glb (static meshes, no animation) and scene.json (bullet path, camera space, timing),
# all in three.js coordinates (Y up): Blender (x, y, z) -> (x, z, -y).
import bpy, json, sys, os, mathutils

out = sys.argv[sys.argv.index('--') + 1]
os.makedirs(out, exist_ok=True)
sc = bpy.context.scene
DROP = {'GangCar2', 'Spot', 'Spot.001', 'CameraMovementSpace'}
BULLET = 'tripo_node_03e5853e'

C = mathutils.Matrix(((1, 0, 0, 0), (0, 0, 1, 0), (0, -1, 0, 0), (0, 0, 0, 1)))
yup = lambda v: [v[0], v[2], -v[1]]

# ── bullet: world matrix every frame of its action ──
b = bpy.data.objects[BULLET]
f0, f1 = (int(round(v)) for v in b.animation_data.action.frame_range)
frames = []
for f in range(f0, f1 + 1):
    sc.frame_set(f)
    m = C @ b.matrix_world @ C.inverted()
    frames.append([round(m[r][c], 6) for c in range(4) for r in range(4)])  # column-major, like THREE.Matrix4.fromArray
sc.frame_set(f0)

# ── camera movement space: a vertical prism over a polygon ──
cms = bpy.data.objects['CameraMovementSpace']
ws = [cms.matrix_world @ v.co for v in cms.data.vertices]
zmin, zmax = min(p.z for p in ws), max(p.z for p in ws)
cap = max((p for p in cms.data.polygons), key=lambda p: len(p.vertices))
poly = [cms.matrix_world @ cms.data.vertices[i].co for i in cap.vertices]
assert all(abs(p.z - poly[0].z) < 1e-3 for p in poly), 'cap is not flat'

json.dump({
    'fps': sc.render.fps,
    'frameStart': f0,
    'frames': frames,
    'cameraSpace': {'polygon': [[round(p.x, 4), round(-p.y, 4)] for p in poly], 'yMin': round(zmin, 4), 'yMax': round(zmax, 4)},
}, open(os.path.join(out, 'scene.json'), 'w'))

# ── meshes ──
bpy.ops.object.select_all(action='DESELECT')
for o in sc.objects:
    if o.name in DROP or o.type not in {'MESH', 'EMPTY'}: continue
    if o.hide_render or o.hide_get(): continue
    o.select_set(True)
bpy.ops.export_scene.gltf(
    filepath=os.path.join(out, 'scene.glb'), export_format='GLB', use_selection=True,
    export_animations=False, export_yup=True, export_apply=True,
    export_image_format='JPEG', export_jpeg_quality=88, export_lights=False, export_cameras=False,
)
print('EXPORTED', len(frames), 'frames', len(poly), 'polygon corners')
