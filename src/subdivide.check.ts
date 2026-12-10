// Subdivision check: how many triangles it adds, and that shared edges get matching points (no cracks).  Run with:  node src/subdivide.check.ts
import * as THREE from 'three'
import { readFileSync } from 'node:fs'
import { subdivide } from './subdivide.ts'
const b = readFileSync(new URL('../public/scene/scene.glb', import.meta.url))
const n = b.readUInt32LE(12), j = JSON.parse(b.subarray(20, 20 + n).toString())
const bin = b.subarray(20 + n + 8)
const acc = (k: number) => { const a = j.accessors[k], v = j.bufferViews[a.bufferView], comps = { SCALAR: 1, VEC2: 2, VEC3: 3 }[a.type as 'VEC3']!
  const T = a.componentType === 5126 ? Float32Array : a.componentType === 5125 ? Uint32Array : Uint16Array
  return new T(bin.buffer, bin.byteOffset + (v.byteOffset ?? 0) + (a.byteOffset ?? 0), a.count * comps) }
let before = 0, after = 0
for (const nd of j.nodes) {
  if (nd.mesh === undefined) continue
  const pr = j.meshes[nd.mesh].primitives[0]
  const g = new THREE.BufferGeometry()
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(acc(pr.attributes.POSITION)), 3))
  g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(acc(pr.attributes.NORMAL)), 3))
  g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(acc(pr.attributes.TEXCOORD_0)), 2))
  g.setIndex(new THREE.BufferAttribute(new Uint32Array(acc(pr.indices)), 1))
  const m = new THREE.Matrix4().compose(new THREE.Vector3(...(nd.translation ?? [0, 0, 0])), new THREE.Quaternion(...(nd.rotation ?? [0, 0, 0, 1])), new THREE.Vector3(...(nd.scale ?? [1, 1, 1])))
  g.applyMatrix4(m)
  const s = subdivide(g, 1.5)
  before += g.index!.count / 3; after += s.attributes.position.count / 3
  if (['Road', 'BankSide', 'SouthSide'].includes(nd.name)) {
    // crack test: every vertex lying on an original edge must be matched by a vertex from the triangle on the other side
    const key = (x: number, y: number, z: number) => `${x.toFixed(3)},${y.toFixed(3)},${z.toFixed(3)}`
    const P = s.attributes.position, count = new Map<string, number>()
    for (let i = 0; i < P.count; i++) { const k = key(P.getX(i), P.getY(i), P.getZ(i)); count.set(k, (count.get(k) ?? 0) + 1) }
    let lonely = 0; for (const v of count.values()) if (v === 1) lonely++
    console.log(nd.name, 'tris', g.index!.count / 3, '→', s.attributes.position.count / 3, 'vertices used by only one triangle:', lonely)
  }
}
console.log('all meshes: triangles', before, '→', after)
