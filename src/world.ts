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
/** Buildings drawn as threads and points besides the PointCloud group (the bank and Luka's home too). */
const CLOUD_BUILDINGS = new Set(['16a181c8', '73d46ec6', '1175b92c', '4386e0f2', '45db3e9c', '7e517094'].map((id) => 'tripo_node_' + id))
/** The ground slabs: drawn as fine plain grey threads running along the street. */
const GROUND = new Set(['Road', 'BankSide', 'LukaHouseSide', 'SouthSide'])
/** Spacing across ground threads, metres: within GROUND_NEAR_M of the walkable space, and beyond. */
const GROUND_GAP = 0.06
const GROUND_GAP_FAR = 0.12
const GROUND_NEAR_M = 9
const GROUND_GREY = 0x8c8c8c
/** Walls are drawn as unbroken vertical threads: their spacing near and far (far must be a multiple of near). */
const THREAD_GAP = 0.045
const THREAD_GAP_FAR = 0.135
/** Longest piece of a thread, metres: short enough to bend with the slice and to follow the texture. */
const THREAD_PIECE = 1.2
/** Vehicles, the robot and the armoured police get a metallic finish. */
const METAL = /^(GangCar|Police|tripo_node_(29226139|0a0c0cba|bad52f02|c92a30f6))/
/** Roof points per square metre: near the walkable space, and far from it. */
const POINTS_NEAR = 34
const POINTS_FAR = 16
const POINTS_MAX = 900_000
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
  /** world-space geometry, one entry per solid mesh (bullet excluded) */
  meshes: { name: string; geometry: THREE.BufferGeometry; map: THREE.Texture | null; metal: boolean }[]
  /** building points: world position, texture colour (linear), size in metres */
  points: THREE.BufferGeometry
  /** wall threads: line segments (position and colour per end) */
  threads: THREE.BufferGeometry
  /** ground threads: line segments, like `threads` */
  ground: THREE.BufferGeometry
  /** surfaces of the point-cloud buildings that still cast the spotlight's shadow */
  casters: THREE.BufferGeometry[]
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
  const slabs: THREE.Box3[] = []
  const casters: THREE.BufferGeometry[] = []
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
    if (GROUND.has(m.name)) { geo.computeBoundingBox(); slabs.push(geo.boundingBox!); return }
    if (underCloud || CLOUD_BUILDINGS.has(m.name) || /^(Bank$|Luka.*Home)/.test(m.name)) {
      const c = new THREE.Mesh(geo, m.material); c.name = m.name; cloudSources.push(c)
      if (!underCloud) casters.push(geo)
      return
    }
    meshes.push({ name: m.name, geometry: subdivide(geo, MAX_EDGE), map, metal: METAL.test(m.name) })
    // people and cars: small textured things standing on the ground
    geo.computeBoundingBox()
    const bb = geo.boundingBox!, size = bb.getSize(new THREE.Vector3())
    if (map && Math.max(size.x, size.z) < 9) {
      const c = bb.getCenter(new THREE.Vector3())
      landmarks.push({ name: m.name, center: [c.x, c.z], radius: Math.max(0.35, (size.x + size.z) / 4), color: ACTOR_COLORS[landmarks.length % ACTOR_COLORS.length] })
    }
  })
  if (!bullet) throw new Error(`bullet ${BULLET_NAME} not found in scene.glb`)

  const cs = data.cameraSpace
  /** metres from the walkable floor plan (0 inside it) */
  const fromSpace = (x: number, z: number) => {
    if (insidePolygon(cs.polygon, x, z)) return 0
    let d = Infinity
    for (let i = 0, j = cs.polygon.length - 1; i < cs.polygon.length; j = i++) {
      const [ax, az] = cs.polygon[j], [cx, cz] = cs.polygon[i]
      const ex = cx - ax, ez = cz - az
      const t = Math.max(0, Math.min(1, ((x - ax) * ex + (z - az) * ez) / (ex * ex + ez * ez)))
      d = Math.min(d, Math.hypot(x - ax - ex * t, z - az - ez * t))
    }
    return d
  }

  const sp = new THREE.Vector3(), sn = new THREE.Vector3(), suv = new THREE.Vector2(), col = new THREE.Color()
  const farness = (x: number, z: number) => THREE.MathUtils.clamp((fromSpace(x, z) - 6) / 20, 0, 1)
  /** the texture's colour at (u, v), linear, written into `col` */
  const texel = (px: ReturnType<typeof pixelsOf>, u: number, v: number) => {
    if (!px) return col.set(0xb8bcc4)
    const x = Math.min(px.w - 1, Math.max(0, Math.floor((u - Math.floor(u)) * px.w)))
    const y = Math.min(px.h - 1, Math.max(0, Math.floor((v - Math.floor(v)) * px.h)))
    const o = (y * px.w + x) * 4
    return col.setRGB(px.data[o] / 255, px.data[o + 1] / 255, px.data[o + 2] / 255, THREE.SRGBColorSpace)
  }

  // ───── buildings: walls become vertical threads, roofs and ledges points; colours from each building's texture ─────
  const P: number[] = [], C: number[] = [], S: number[] = []
  const LP: number[] = [], LC: number[] = []
  /** thread pieces as the triangles cut them, grouped by thread: [bottom y, top y, bottom o, top o, colours] */
  const strands = new Map<string, { alongZ: boolean; s: number; parts: number[][] }>()
  const wanted = cloudSources.map((c) => area(c.geometry) * POINTS_NEAR)
  // only the faces that are not walls keep points: roughly a quarter of the samples
  const scaleDown = Math.min(1, POINTS_MAX / (0.2 * wanted.reduce((a, b) => a + b, 0)))
  const tri = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()]
  const e1 = new THREE.Vector3(), e2 = new THREE.Vector3()
  cloudSources.forEach((src, si) => {
    const map = (src.material as THREE.MeshStandardMaterial).map
    const px = map ? pixelsOf(map) : null

    // threads: cut each wall triangle with vertical planes fixed to the city, so threads run on across triangles
    const pos = src.geometry.attributes.position, uv = src.geometry.attributes.uv, idx = src.geometry.index
    const n = idx ? idx.count : pos.count
    for (let f = 0; f < n; f += 3) {
      const id = [0, 1, 2].map((k) => (idx ? idx.getX(f + k) : f + k))
      tri.forEach((v, k) => v.fromBufferAttribute(pos, id[k]))
      sn.crossVectors(e1.subVectors(tri[1], tri[0]), e2.subVectors(tri[2], tri[0])).normalize()
      if (!(Math.abs(sn.y) < 0.7)) continue
      // s runs along the wall, o through it
      const alongZ = Math.abs(sn.x) > Math.abs(sn.z)
      const s = tri.map((v) => (alongZ ? v.z : v.x)), o = tri.map((v) => (alongZ ? v.x : v.z))
      const cx = (tri[0].x + tri[1].x + tri[2].x) / 3, cz = (tri[0].z + tri[1].z + tri[2].z) / 3
      const gap = farness(cx, cz) > 0.35 ? THREAD_GAP_FAR : THREAD_GAP
      for (let k = Math.ceil(Math.min(...s) / gap); k * gap <= Math.max(...s); k++) {
        const s0 = k * gap
        const hits: { y: number; o: number; u: number; v: number }[] = []
        for (let a = 0; a < 3; a++) {
          const b = (a + 1) % 3
          if ((s[a] <= s0) === (s[b] <= s0)) continue
          const t = (s0 - s[a]) / (s[b] - s[a])
          const lerp = (p: number, q: number) => p + (q - p) * t
          hits.push({
            y: lerp(tri[a].y, tri[b].y), o: lerp(o[a], o[b]),
            u: uv ? lerp(uv.getX(id[a]), uv.getX(id[b])) : 0, v: uv ? lerp(uv.getY(id[a]), uv.getY(id[b])) : 0,
          })
        }
        if (hits.length !== 2) continue
        const [lo, hi] = hits[0].y < hits[1].y ? hits : [hits[1], hits[0]]
        if (hi.y - lo.y < 0.01) continue
        const key = `${si},${alongZ ? 1 : 0},${k},${gap},${Math.round((lo.o + hi.o) / 0.3)}`
        let strand = strands.get(key)
        if (!strand) strands.set(key, (strand = { alongZ, s: s0, parts: [] }))
        texel(px, lo.u, lo.v)
        const part = [lo.y, hi.y, lo.o, hi.o, col.r, col.g, col.b]
        texel(px, hi.u, hi.v)
        part.push(col.r, col.g, col.b)
        strand.parts.push(part)
      }
    }

    // points for everything that is not a wall
    const sampler = new MeshSurfaceSampler(src).build()
    const count = Math.round(wanted[si] * scaleDown)
    for (let i = 0; i < count; i++) {
      sampler.sample(sp, sn, undefined, suv)
      if (Math.abs(sn.y) < 0.7) continue                // walls are threads
      if (sn.y < -0.7 && sp.y < 0.6) continue           // undersides resting on the ground are never seen
      const density = THREE.MathUtils.lerp(POINTS_NEAR, POINTS_FAR, farness(sp.x, sp.z))
      if (Math.random() * POINTS_NEAR > density) continue
      texel(px, suv.x, suv.y)
      P.push(sp.x, sp.y, sp.z); C.push(col.r, col.g, col.b); S.push(0.24 / Math.sqrt(density * scaleDown))
    }
  })
  // most triangles are small, so join the pieces that continue each other into segments up to THREAD_PIECE long
  for (const { alongZ, s: s0, parts } of strands.values()) {
    parts.sort((a, b) => a[0] - b[0])
    const emit = ([y0, y1, o0, o1, r0, g0, b0, r1, g1, b1]: number[]) => {
      const pieces = Math.ceil((y1 - y0) / THREAD_PIECE - 0.01) || 1
      for (let q = 0; q < pieces; q++) for (const t of [q / pieces, (q + 1) / pieces]) {
        const o = o0 + (o1 - o0) * t
        LP.push(alongZ ? o : s0, y0 + (y1 - y0) * t, alongZ ? s0 : o)
        LC.push(r0 + (r1 - r0) * t, g0 + (g1 - g0) * t, b0 + (b1 - b0) * t)
      }
    }
    let run = parts[0].slice()
    for (const p of parts.slice(1)) {
      if (p[0] <= run[1] + 0.03 && Math.max(p[1], run[1]) - run[0] <= THREAD_PIECE) {
        if (p[1] > run[1]) { run[1] = p[1]; run[3] = p[3]; run[7] = p[7]; run[8] = p[8]; run[9] = p[9] }
      } else { emit(run); run = p.slice() }
    }
    emit(run)
  }
  const threads = new THREE.BufferGeometry()
  threads.setAttribute('position', new THREE.Float32BufferAttribute(LP, 3))
  threads.setAttribute('color', new THREE.Float32BufferAttribute(LC, 3))
  const cloudGeometry = (p: number[], c: number[], s: number[]) => {
    const g = new THREE.BufferGeometry()
    g.setAttribute('position', new THREE.Float32BufferAttribute(p, 3))
    g.setAttribute('color', new THREE.Float32BufferAttribute(c, 3))
    g.setAttribute('aSize', new THREE.Float32BufferAttribute(s, 1))
    return g
  }
  const points = cloudGeometry(P, C, S)

  // ───── ground threads: along the street, over the road, the raised slabs and their kerbs ─────
  const gp: number[] = [], gc: number[] = []
  const grey = new THREE.Color(GROUND_GREY)
  const groundPiece = (ax: number, ay: number, az: number, bx: number, by: number, bz: number) => {
    gp.push(ax, ay, az, bx, by, bz)
    gc.push(grey.r, grey.g, grey.b, grey.r, grey.g, grey.b)
  }
  const all = slabs.reduce((u, b) => u.union(b), new THREE.Box3())
  const raised = slabs.filter((b) => b.max.y > 0.05)
  const topAt = (x: number, z: number) =>
    raised.reduce((y, b) => (x >= b.min.x && x <= b.max.x && z >= b.min.z && z <= b.max.z ? Math.max(y, b.max.y) : y), 0)
  // The main street runs along z, between the blocks on either side of it; past their end is the cross street,
  // along x. The blocks are the raised slabs that do not span the whole width.
  const blocks = raised.filter((b) => b.max.x - b.min.x < 0.9 * (all.max.x - all.min.x))
  const alongZ = (z: number) => blocks.some((b) => z >= b.min.z && z <= b.max.z)
  const STEP = 0.2
  for (const zAxis of [true, false]) {
    const [across0, across1, from, to] = zAxis ? [all.min.x, all.max.x, all.min.z, all.max.z] : [all.min.z, all.max.z, all.min.x, all.max.x]
    for (let lane = Math.ceil(across0 / GROUND_GAP); lane * GROUND_GAP <= across1; lane++) {
      const s = lane * GROUND_GAP
      const point = (u: number) => (zAxis ? [s, u] : [u, s])   // [x, z]
      let start: number | null = null, y = 0, end = from
      const flush = () => {
        if (start !== null && end > start) {
          const [ax, az] = point(start), [bx, bz] = point(end)
          groundPiece(ax, y, az, bx, y, bz)
        }
        start = null
      }
      for (let u = from; u < to; u += STEP) {
        const [x, z] = point(u + STEP / 2)
        // far from the walkable space only every other lane is kept
        const wanted = alongZ(z) === zAxis && (lane % (GROUND_GAP_FAR / GROUND_GAP) === 0 || fromSpace(x, z) < GROUND_NEAR_M)
        const top = wanted ? topAt(x, z) : 0
        if (!wanted || (start !== null && (top !== y || u - start >= THREAD_PIECE - 1e-6))) flush()
        if (wanted) {
          if (start === null) { start = u; y = top }
          end = Math.min(to, u + STEP)
        }
      }
      flush()
    }
  }
  // the kerbs: a few threads along the vertical faces of the raised slabs
  for (const b of raised) {
    const edges = [[b.min.x, b.min.z, b.max.x, b.min.z], [b.max.x, b.min.z, b.max.x, b.max.z], [b.max.x, b.max.z, b.min.x, b.max.z], [b.min.x, b.max.z, b.min.x, b.min.z]]
    for (const [ax, az, bx, bz] of edges) {
      const pieces = Math.ceil(Math.hypot(bx - ax, bz - az) / THREAD_PIECE)
      for (let y = 0; y <= b.max.y; y += GROUND_GAP * 1.5) for (let q = 0; q < pieces; q++) {
        const t = q / pieces, v = (q + 1) / pieces
        groundPiece(ax + (bx - ax) * t, y, az + (bz - az) * t, ax + (bx - ax) * v, y, az + (bz - az) * v)
      }
    }
  }
  const ground = new THREE.BufferGeometry()
  ground.setAttribute('position', new THREE.Float32BufferAttribute(gp, 3))
  ground.setAttribute('color', new THREE.Float32BufferAttribute(gc, 3))

  // ───── how far the camera space reaches once it is moving with the city ─────
  const half: Vec3 = [0, 0, 0]
  for (const p of pos) {
    for (const [x, z] of cs.polygon) {
      half[0] = Math.max(half[0], Math.abs(x - p.x + B0[0]))
      half[2] = Math.max(half[2], Math.abs(z - p.z + B0[2]))
    }
    for (const y of [cs.yMin, cs.yMax]) half[1] = Math.max(half[1], Math.abs(y - p.y + B0[1]))
  }

  return { duration, fps, path, frameCount, B0, bulletAt, bulletMatrix, cameraSpace: cs, half, meshes, points, threads, ground, casters, bullet, landmarks }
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
