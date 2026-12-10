// Checks the per-vertex slicing used in shader.ts against slice4d.embed.  Run with:  node src/slice-mesh.check.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { embed, makeSlice } from './slice4d.ts'
import type { Vec3 } from './slice4d.ts'
import { runsOf } from './shader.ts'

const data = JSON.parse(readFileSync(new URL('../public/scene/scene.json', import.meta.url), 'utf8'))
const fps: number = data.fps * 3
const B: Vec3[] = data.frames.map((f: number[]) => [f[12], f[13], f[14]])
const N = B.length, T = (N - 1) / fps
const B0: Vec3 = [0, 1.8, 0]
const rnd = (s: number) => (Math.random() * 2 - 1) * s
const Bat = (t: number): Vec3 => { const f = Math.min(N - 1, Math.max(0, t * fps)), i = Math.min(Math.floor(f), N - 2), k = f - i; return [0, 1, 2].map((j) => B[i][j] + (B[i + 1][j] - B[i][j]) * k) as Vec3 }

let hits = 0, multi = 0
for (let trial = 0; trial < 300; trial++) {
  const s = makeSlice({ ax: rnd(89), ay: rnd(60), az: rnd(60) })
  const c = 0.5 + Math.random() * 4, hw = (c * T) / 2
  const cam = { x: [rnd(10), 1 + Math.random() * 5, rnd(10)] as Vec3, w: rnd(hw) }
  const camT = (cam.w + hw) / c
  const nwc = s.n[3] * c
  const hAt = (i: number) => -(s.n[0] * B[i][0] + s.n[1] * B[i][1] + s.n[2] * B[i][2]) + (nwc * i) / fps
  const h = new Float32Array(N).map((_, i) => hAt(i))
  const runs = runsOf(h, 64)
  for (let p = 0; p < 40; p++) {
    const X: Vec3 = [rnd(25), Math.random() * 14, rnd(25)]
    const v = -((s.n[0] * (X[0] + B0[0] - cam.x[0]) + s.n[1] * (X[1] + B0[1] - cam.x[1]) + s.n[2] * (X[2] + B0[2] - cam.x[2])) - nwc * camT)
    let found = 0
    for (const r of runs) {
      if (v < r.lo || v > r.hi) continue
      let lo = r.i0, hi = r.i1
      while (hi - lo > 1) { const mid = (lo + hi) >> 1; if ((hAt(mid) - v) * r.dir <= 0) lo = mid; else hi = mid }
      const h0 = hAt(lo), h1 = hAt(hi), f = Math.abs(h1 - h0) > 1e-12 ? Math.min(1, Math.max(0, (v - h0) / (h1 - h0))) : 0
      const t = (lo + f) / fps, b = Bat(t)
      const Y: Vec3 = [X[0] - b[0] + B0[0], X[1] - b[1] + B0[1], X[2] - b[2] + B0[2]]
      const dx: Vec3 = [Y[0] - cam.x[0], Y[1] - cam.x[1], Y[2] - cam.x[2]], dw = c * (t - camT)
      // on the hyperplane
      assert.ok(Math.abs(s.n[0] * dx[0] + s.n[1] * dx[1] + s.n[2] * dx[2] + s.n[3] * dw) < 1e-6)
      // slice-space position, as in the shader, maps back onto the same event
      const da = dx[0] * s.a[0] + dx[1] * s.a[1] + dx[2] * s.a[2], k = s.cos * da - s.sin * dw - da
      const r3: Vec3 = [dx[0] + s.a[0] * k, dx[1] + s.a[1] * k, dx[2] + s.a[2] * k]
      const e = embed(s, cam, r3)
      for (let j = 0; j < 3; j++) assert.ok(Math.abs(e.x[j] - Y[j]) < 1e-6, 'space')
      assert.ok(Math.abs(e.w - (c * t - hw)) < 1e-6, 'time')
      found++
    }
    if (found) hits++
    if (found > 1) multi++
  }
}
console.log(`slice-mesh: all checks passed (${hits} points landed in a slice, ${multi} of them more than once)`)
