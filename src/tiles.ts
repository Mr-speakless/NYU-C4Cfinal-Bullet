// The point and thread clouds hold millions of vertices, most of them off screen. They are cut into map
// tiles, and for every run of the slice a tile is drawn only if its sliced image can be in view. The test
// is conservative (interval arithmetic over the tile's box), so it never changes the picture.

import * as THREE from 'three'
import type { Run } from './shader'
import type { Vec3 } from './slice4d'

const TILE = 8 // metres

export type Tile = { object: THREE.Object3D; box: THREE.Box3 }

/** Cut a cloud of points (`per` = 1) or line segments (`per` = 2) into tiles by where each piece starts. */
export function tileCloud(src: THREE.BufferGeometry, per: 1 | 2): { geometry: THREE.BufferGeometry; box: THREE.Box3 }[] {
  const pos = src.attributes.position.array
  const buckets = new Map<string, number[]>()
  for (let v = 0; v < src.attributes.position.count; v += per) {
    const key = `${Math.floor(pos[v * 3] / TILE)},${Math.floor(pos[v * 3 + 2] / TILE)}`
    let b = buckets.get(key)
    if (!b) buckets.set(key, (b = []))
    b.push(v)
  }
  return [...buckets.values()].map((starts) => {
    const geometry = new THREE.BufferGeometry()
    for (const [name, a] of Object.entries(src.attributes)) {
      const size = a.itemSize, out = new Float32Array(starts.length * per * size)
      let n = 0
      for (const v of starts) for (let i = v * size; i < (v + per) * size; i++) out[n++] = a.array[i]
      geometry.setAttribute(name, new THREE.BufferAttribute(out, size))
    }
    const box = new THREE.Box3().setFromBufferAttribute(geometry.attributes.position as THREE.BufferAttribute)
    return { geometry, box }
  })
}

export type View = {
  frustum: THREE.Frustum   // the camera's, in slice space
  n: number[]; nwc: number; a: Vec3; cos: number; sin: number; c: number
  camX: Vec3; camT: number; B0: Vec3
  timeOf: (frame: number) => number
}

const lo: Vec3 = [0, 0, 0], hi: Vec3 = [0, 0, 0], box = new THREE.Box3()

/** Set each tile's visibility for one run. `h` and `path` (xyzw per frame) are as in the shader. */
export function cullTiles(tiles: Tile[], run: Run, h: Float32Array, path: Float32Array, view: View) {
  const { n, a, camX, B0 } = view
  for (const tile of tiles) {
    const { min, max } = tile.box
    // −K is linear in the point, so its range over the box is easy
    let v0 = view.nwc * view.camT, v1 = v0
    const mn = [min.x, min.y, min.z], mx = [max.x, max.y, max.z]
    for (let k = 0; k < 3; k++) {
      const p = -n[k] * (mn[k] + B0[k] - camX[k]), q = -n[k] * (mx[k] + B0[k] - camX[k])
      v0 += Math.min(p, q); v1 += Math.max(p, q)
    }
    if (v1 < run.lo || v0 > run.hi) { tile.object.visible = false; continue }
    // the frames of this run at which those values are met
    const frameOf = (v: number) => {
      let i = run.i0, j = run.i1
      while (j - i > 1) { const m = (i + j) >> 1; if ((h[m] - v) * run.dir <= 0) i = m; else j = m }
      return i
    }
    const f0 = frameOf(Math.max(v0, run.lo)), f1 = frameOf(Math.min(v1, run.hi))
    const first = Math.min(f0, f1), last = Math.min(Math.max(f0, f1) + 1, run.i1)
    lo.fill(Infinity); hi.fill(-Infinity)
    for (let i = first; ; i = Math.min(i + 4, last)) {
      for (let k = 0; k < 3; k++) { const b = path[i * 4 + k]; lo[k] = Math.min(lo[k], b); hi[k] = Math.max(hi[k], b) }
      if (i === last) break
    }
    // box of dx = X − B(t) + B0 − camX, as centre and half size, and of dw = c(t − camT)
    const centre = [0, 1, 2].map((k) => (mn[k] + mx[k]) / 2 - (lo[k] + hi[k]) / 2 + B0[k] - camX[k])
    const half = [0, 1, 2].map((k) => (mx[k] - mn[k]) / 2 + (hi[k] - lo[k]) / 2 + 0.5)
    const ta = view.timeOf(first), tb = view.timeOf(last)
    const dwc = view.c * ((ta + tb) / 2 - view.camT), dwe = (view.c * (tb - ta)) / 2
    // slice position = (I + (cos − 1) a aᵀ) dx − a sin dw
    for (let r = 0; r < 3; r++) {
      let mid = -a[r] * view.sin * dwc, ext = Math.abs(a[r] * view.sin) * dwe
      for (let k = 0; k < 3; k++) {
        const m = (r === k ? 1 : 0) + (view.cos - 1) * a[r] * a[k]
        mid += m * centre[k]; ext += Math.abs(m) * half[k]
      }
      box.min.setComponent(r, mid - ext); box.max.setComponent(r, mid + ext)
    }
    tile.object.visible = view.frustum.intersectsBox(box)
  }
}
