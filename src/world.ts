// The Bullet scene, seen from the bullet. In the Blender file the city stands still and the bullet flies
// through it; here the bullet is the one fixed thing and the whole city slides past it (translation only —
// the bullet still turns, the city does not).
//
//   display point  =  world point − B(t) + B0
//
// B(t) is where the bullet is at time t in the Blender scene and B0 is where it is pinned on screen.
// The time axis is the length of the bullet's animation; it does not loop, playback bounces between its ends.
//
// Everything comes from public/scene, written by tools/export_scene.py (three.js axes: Y up).

import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { MeshSurfaceSampler } from 'three/examples/jsm/math/MeshSurfaceSampler.js'
import type { Vec3 } from './slice4d'
import { subdivide } from './subdivide'

export const BULLET_NAME = 'tripo_node_03e5853e'
export const POINT_CLOUD_NAME = 'PointCloud'
/** Surface points per square metre for the point-cloud buildings and for the ground (capped together, see POINTS_MAX). */
const POINTS_PER_M2 = 9
const GROUND_PER_M2 = 22
const POINTS_MAX = 1_200_000
/** The ground slabs, drawn as concrete-grey points instead of solid surfaces. */
const GROUND = new Set(['Road', 'BankSide', 'LukaHouseSide', 'SouthSide'])
/** Road concrete, sRGB; each point varies a little around it. */
const CONCRETE = 0x8b8c88
/**
 * Longest triangle edge allowed, metres. The slice bends space, but a triangle is drawn flat between its
 * corners, so big ones (the road is two triangles 134 m across) must be cut up to bend and tear correctly.
 */
const MAX_EDGE = 1.5
/** The shot plays this many times faster than in Blender (72 s → 24 s). Only the timing changes, not the path. */
export const SPEEDUP = 3

export type Prism = { polygon: [number, number][]; yMin: number; yMax: number }

export type World = {
  /** seconds covered by the animation */
  duration: number
  fps: number
  /** bullet path, one entry per frame: xyz = position, w unused (RGBA float texture, width = frame count) */
  path: THREE.DataTexture
  frameCount: number
  /** where the bullet is pinned in display space */
  B0: Vec3
  /** bullet position in the Blender scene at time t (clamped to the animation) */
  bulletAt(t: number): Vec3
  /** bullet's full world matrix (with its own rotation) at time t */
  bulletMatrix(t: number, out: THREE.Matrix4): THREE.Matrix4
  /** where the camera may go, in world (city) coordinates */
  cameraSpace: Prism
  /** half-extents of the box, centred on the display origin, that the camera space sweeps through */
  half: Vec3
  /** world-space geometry, one entry per mesh (bullet excluded) */
  meshes: { name: string; geometry: THREE.BufferGeometry; map: THREE.Texture | null }[]
  /** world-space points with colours, sampled from the meshes under PointCloud (colours from their textures) */
  points: THREE.BufferGeometry
  /** world-space concrete-grey points covering the ground slabs */
  ground: THREE.BufferGeometry
  /** bullet mesh in its own local coordinates */
  bullet: { geometry: THREE.BufferGeometry; map: THREE.Texture | null }
  /** a few things worth drawing on the spacetime map: footprint centre and radius */
  landmarks: { name: string; center: [number, number]; radius: number; color: number }[]
}

const ACTOR_COLORS = [0xf59e42, 0x4f8ef7, 0x4ade80, 0xa78bfa, 0xf2617a, 0xfacc15, 0x2dd4bf, 0xfb7185, 0x93c5fd]

function pixelsOf(tex: THREE.Texture): { data: Uint8ClampedArray; w: number; h: number } | null {
  const img = tex.image as (CanvasImageSource & { width: number; height: number }) | undefined
  if (!img?.width) return null
  const cv = document.createElement('canvas')
  cv.width = img.width; cv.height = img.height
  const ctx = cv.getContext('2d', { willReadFrequently: true })!
  // glTF textures are not flipped (flipY = false): uv (0,0) is the top-left of the image
  ctx.drawImage(img, 0, 0)
  return { data: ctx.getImageData(0, 0, img.width, img.height).data, w: img.width, h: img.height }
}

function area(geo: THREE.BufferGeometry) {
  const p = geo.attributes.position, idx = geo.index
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3()
  const n = idx ? idx.count : p.count
  let s = 0
  for (let i = 0; i < n; i += 3) {
    const i0 = idx ? idx.getX(i) : i, i1 = idx ? idx.getX(i + 1) : i + 1, i2 = idx ? idx.getX(i + 2) : i + 2
    a.fromBufferAttribute(p, i0); b.fromBufferAttribute(p, i1); c.fromBufferAttribute(p, i2)
    s += b.sub(a).cross(c.sub(a)).length() / 2
  }
  return s
}

export async function loadWorld(onProgress?: (f: number) => void): Promise<World> {
  const base = import.meta.env.BASE_URL + 'scene/'
  const [data, gltf] = await Promise.all([
    fetch(base + 'scene.json').then((r) => r.json()) as Promise<{ fps: number; frames: number[][]; cameraSpace: Prism }>,
    new GLTFLoader().loadAsync(base + 'scene.glb', (e) => e.total && onProgress?.(e.loaded / e.total)),
  ])

  // ───── bullet path ─────
  const fps = data.fps * SPEEDUP   // frames per second of *our* time axis
  const frames = data.frames.map((f) => new THREE.Matrix4().fromArray(f))
  const frameCount = frames.length
  const duration = (frameCount - 1) / fps
  const pos = frames.map((m) => new THREE.Vector3().setFromMatrixPosition(m))
  const quats = frames.map((m) => new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().extractRotation(m)))
  const scale = new THREE.Vector3().setFromMatrixScale(frames[0])
  const tex = new Float32Array(frameCount * 4)
  pos.forEach((p, i) => tex.set([p.x, p.y, p.z, 0], i * 4))
  const path = new THREE.DataTexture(tex, frameCount, 1, THREE.RGBAFormat, THREE.FloatType)
  path.minFilter = path.magFilter = THREE.NearestFilter
  path.needsUpdate = true

  const at = (t: number) => {
    const f = THREE.MathUtils.clamp(t * fps, 0, frameCount - 1)
    const i = Math.min(Math.floor(f), frameCount - 2)
    return { i, k: f - i }
  }
  const bulletAt = (t: number): Vec3 => {
    const { i, k } = at(t)
    const p = pos[i].clone().lerp(pos[i + 1], k)
    return [p.x, p.y, p.z]
  }
  const q = new THREE.Quaternion(), v = new THREE.Vector3()
  const bulletMatrix = (t: number, out: THREE.Matrix4) => {
    const { i, k } = at(t)
    q.copy(quats[i]).slerp(quats[i + 1], k)
    v.copy(pos[i]).lerp(pos[i + 1], k)
    return out.compose(v, q, scale)
  }

  // pinned above the display origin, at the bullet's average height, so the floor stays near y = 0
  const B0: Vec3 = [0, pos.reduce((s, p) => s + p.y, 0) / frameCount, 0]

  // ───── meshes, in world coordinates ─────
  gltf.scene.updateMatrixWorld(true)
  const meshes: World['meshes'] = []
  const cloudSources: THREE.Mesh[] = []
  const groundSources: THREE.Mesh[] = []
  let bullet: World['bullet'] | null = null
  const landmarks: World['landmarks'] = []
  gltf.scene.traverse((o) => {
    const m = o as THREE.Mesh
    if (!m.isMesh) return
    const map = ((m.material as THREE.MeshStandardMaterial).map ?? null)
    if (map) { map.colorSpace = THREE.SRGBColorSpace; map.anisotropy = 4 }
    if (m.name === BULLET_NAME) { bullet = { geometry: m.geometry, map }; return }
    let underCloud = false
    for (let p = m.parent; p; p = p.parent) if (p.name === POINT_CLOUD_NAME) underCloud = true
    const geo = m.geometry.clone().applyMatrix4(m.matrixWorld)
    if (underCloud || GROUND.has(m.name)) {
      const c = new THREE.Mesh(geo, m.material); c.name = m.name
      ;(underCloud ? cloudSources : groundSources).push(c)
      return
    }
    meshes.push({ name: m.name, geometry: subdivide(geo, MAX_EDGE), map })
    // people and cars: small textured things standing on the ground
    geo.computeBoundingBox()
    const bb = geo.boundingBox!, size = bb.getSize(new THREE.Vector3())
    if (map && Math.max(size.x, size.z) < 9) {
      const c = bb.getCenter(new THREE.Vector3())
      landmarks.push({ name: m.name, center: [c.x, c.z], radius: Math.max(0.35, (size.x + size.z) / 4), color: ACTOR_COLORS[landmarks.length % ACTOR_COLORS.length] })
    }
  })
  if (!bullet) throw new Error(`bullet ${BULLET_NAME} not found in scene.glb`)

  // ───── point clouds: sample the surfaces; buildings take their texture's colour, the ground is concrete ─────
  const want = (srcs: THREE.Mesh[], density: number) => srcs.map((c) => area(c.geometry) * density)
  const wantCloud = want(cloudSources, POINTS_PER_M2), wantGround = want(groundSources, GROUND_PER_M2)
  const scaleDown = Math.min(1, POINTS_MAX / [...wantCloud, ...wantGround].reduce((a, b) => a + b, 0))
  const sp = new THREE.Vector3(), sn = new THREE.Vector3(), suv = new THREE.Vector2(), col = new THREE.Color()
  const concrete = new THREE.Color(CONCRETE)
  function cloudOf(srcs: THREE.Mesh[], counts: number[], textured: boolean) {
    const total = counts.reduce((a, c) => a + Math.round(c * scaleDown), 0)
    const P = new Float32Array(total * 3), C = new Float32Array(total * 3)
    let n = 0
    srcs.forEach((src, si) => {
      const count = Math.round(counts[si] * scaleDown)
      const sampler = new MeshSurfaceSampler(src).build()
      const map = textured ? (src.material as THREE.MeshStandardMaterial).map : null
      const px = map ? pixelsOf(map) : null
      for (let i = 0; i < count; i++, n++) {
        sampler.sample(sp, sn, undefined, suv)
        P.set([sp.x, sp.y, sp.z], n * 3)
        if (px) {
          const x = Math.min(px.w - 1, Math.max(0, Math.floor((suv.x - Math.floor(suv.x)) * px.w)))
          const y = Math.min(px.h - 1, Math.max(0, Math.floor((suv.y - Math.floor(suv.y)) * px.h)))
          const o = (y * px.w + x) * 4
          col.setRGB(px.data[o] / 255, px.data[o + 1] / 255, px.data[o + 2] / 255, THREE.SRGBColorSpace)
        } else col.copy(concrete).multiplyScalar(0.82 + 0.36 * Math.random())   // a little grit
        C.set([col.r, col.g, col.b], n * 3)   // linear
      }
    })
    const g = new THREE.BufferGeometry()
    g.setAttribute('position', new THREE.BufferAttribute(P.subarray(0, n * 3), 3))
    g.setAttribute('color', new THREE.BufferAttribute(C.subarray(0, n * 3), 3))
    return g
  }
  const points = cloudOf(cloudSources, wantCloud, true)
  const ground = cloudOf(groundSources, wantGround, false)

  // ───── how far the camera space reaches once it is moving with the city ─────
  const cs = data.cameraSpace
  const half: Vec3 = [0, 0, 0]
  for (const p of pos) {
    for (const [x, z] of cs.polygon) {
      half[0] = Math.max(half[0], Math.abs(x - p.x + B0[0]))
      half[2] = Math.max(half[2], Math.abs(z - p.z + B0[2]))
    }
    for (const y of [cs.yMin, cs.yMax]) half[1] = Math.max(half[1], Math.abs(y - p.y + B0[1]))
  }

  return { duration, fps, path, frameCount, B0, bulletAt, bulletMatrix, cameraSpace: cs, half, meshes, points, ground, bullet, landmarks }
}

// ───────────────────────── camera space ─────────────────────────

/** Is (x, z) inside the polygon? (even–odd rule) */
export function insidePolygon(poly: [number, number][], x: number, z: number) {
  let inside = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, zi] = poly[i], [xj, zj] = poly[j]
    if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside
  }
  return inside
}

/** Nearest point inside the prism, shrunk by `margin` metres (approximately — the polygon edges are pulled in). */
export function clampToPrism(p: Prism, x: Vec3, margin: number): Vec3 {
  const y = Math.min(p.yMax - margin, Math.max(p.yMin + margin, x[1]))
  if (insideWithMargin(p.polygon, x[0], x[2], margin)) return [x[0], y, x[2]]
  // closest point on the boundary, then step inwards by the margin
  let best = Infinity, bx = x[0], bz = x[2], nx = 0, nz = 0
  const poly = p.polygon
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [ax, az] = poly[j], [cx, cz] = poly[i]
    const ex = cx - ax, ez = cz - az
    const t = Math.max(0, Math.min(1, ((x[0] - ax) * ex + (x[2] - az) * ez) / (ex * ex + ez * ez)))
    const qx = ax + ex * t, qz = az + ez * t
    const d = (x[0] - qx) ** 2 + (x[2] - qz) ** 2
    if (d < best) { best = d; bx = qx; bz = qz; const l = Math.hypot(ex, ez); nx = -ez / l; nz = ex / l }
  }
  // inward normal: whichever side of the edge is inside
  if (!insidePolygon(poly, bx + nx * 1e-3, bz + nz * 1e-3)) { nx = -nx; nz = -nz }
  return [bx + nx * margin, y, bz + nz * margin]
}

function insideWithMargin(poly: [number, number][], x: number, z: number, margin: number) {
  if (!insidePolygon(poly, x, z)) return false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [ax, az] = poly[j], [cx, cz] = poly[i]
    const ex = cx - ax, ez = cz - az
    const t = Math.max(0, Math.min(1, ((x - ax) * ex + (z - az) * ez) / (ex * ex + ez * ez)))
    if ((x - ax - ex * t) ** 2 + (z - az - ez * t) ** 2 < margin * margin) return false
  }
  return true
}
