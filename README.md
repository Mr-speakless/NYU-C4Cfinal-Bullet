# Time Slice 4D · Bullet

The 4D slicing demo (copied from `../3dTimeSlice`), with the Bullet scene in place of the test room.

In the Blender file the city stands still and the bullet flies through it. Here it is the other way round: the bullet is the one thing that never moves, and the whole city — and the space the camera may roam — slides past it (translation only; the bullet still turns). Stacked through the 72 s of the shot, that moving city is the 4D object you stand in a slice of.

- **Camera space**: `CameraMovementSpace` (a vertical prism) is the limit on where you can walk. It belongs to the city, so it moves with it while time plays.
- **Point clouds**: every building, the bank and Luka's home included, is drawn in its texture colours, additively: walls as unbroken vertical threads, each with its own warm or cool shade, like brushed metal, with light slowly falling down it like a waterfall (`uFlowSpeed`, `uFlowLength`); roofs and ledges as points.
- **Ground**: fine, see-through grey threads all running one way (along the main street), carried 60 m past the modelled edges (`GROUND_EXTEND`), with a gentler version of the flow.
- **Metal**: the vehicles, the robot and the armoured police have sharp highlights and a mirrored night sky.
- **Speed**: the shot plays 3× faster than in Blender (72 s → 24 s), set by `SPEEDUP` in `src/world.ts`.
- **Camera**: starts just behind the bullet and keeps that place beside it — the bullet is the still centre and the city streams past. The camera space only limits walking; time passing never pushes the camera. Turn off *Ride with the bullet* to stay put in the city instead and watch the bullet fly away.
- **Look**: dark world lit only by `Spot.001` (straight down from 32 m, with shadows from a one-off shadow map); the bullet glows; point-cloud buildings glow faintly.
- **Time**: loops past both ends, so a tilted slice never runs into nothing. *Join end to start* off: the shot mirrors back and forth (a symmetric crease at each seam, playback bounces). On: the end is joined to the start (the city jumps at the seam, playback starts over). Three copies are laid out on each side.
- Hidden `GangCar2` and the lights are left out.

## Updating the scene

```bash
/Applications/Blender.app/Contents/MacOS/Blender -b ../../Bullet/ExportSceneTestV1/Scene_Export.blend --python tools/export_scene.py -- public/scene
```

This writes `public/scene/scene.glb` (static meshes) and `public/scene/scene.json` (bullet path per frame, camera space, fps).

## Controls

- Click the view to look around, `W A S D` or arrow keys to walk, `Q` / `E` down / up, `Shift` faster, `Esc` to release the mouse
- `Space` play / pause
- The panel on the right tilts the slice towards X, Y and Z, moves it along its normal, and sets how many metres one second is worth
- **Follow the slice** — off (default): you keep your place in the room and your own moment runs at normal speed. On: you ride the slice as it moves along its normal, which at 90° sweeps you across the room
- **Fade objects past 85°** — off by default. When on, objects turn translucent over the last few degrees, so the tubes they become can be seen through
- The small spacetime map drops height and draws floor plan × time; the green plane is the slice you are standing in

## How it works

- [`src/slice4d.ts`](src/slice4d.ts) — the slice maths, unchanged from the test room.
- [`src/world.ts`](src/world.ts) — loads the scene, samples the point cloud, holds the bullet path and the camera space.
- [`src/shader.ts`](src/shader.ts) — slices the city per vertex: every city point moves the same way, so the moment it meets the slice solves one 1D equation, found by binary search over the bullet path. Where the slice folds back in time the city is drawn more than once. `node src/slice-mesh.check.ts` checks it against `slice4d`.
- [`src/loop.ts`](src/loop.ts) — the bullet's path repeated before and after the shot, mirrored or joined. `node src/loop.check.ts` checks it.
- [`src/tiles.ts`](src/tiles.ts) — cuts the point and thread clouds into map tiles and, for each run of the slice, draws only the tiles whose sliced image can be in view.
- [`src/subdivide.ts`](src/subdivide.ts) — cuts big triangles (the road is two triangles 134 m across) into ≤ 1.5 m pieces, so flat surfaces bend and tear correctly in a tilted slice; shared edges get matching points, so no cracks open. `node src/subdivide.check.ts` checks it.
- [`src/scene.ts`](src/scene.ts) — camera, ping-pong playback, the moving camera-space limit, the bullet. [`src/minimap.ts`](src/minimap.ts) — the spacetime map.

Built with Three.js, React and shadcn/ui.

```bash
npm install
npm run dev
```

## Course

**Canvas for Code** (ITPG-GT 3016) · NYU Tisch School of the Arts · Fall 2026 · Instructor: Joohyun Park
