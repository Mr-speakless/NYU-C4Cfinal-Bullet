import * as THREE from 'three'

/**
 * Cut every triangle with an edge longer than `maxEdge` into a grid of small ones. Each edge is split into
 * ceil(length / maxEdge) pieces — a count that depends only on the edge, so two triangles sharing an edge
 * put the same points on it and no cracks open when the slice moves vertices apart. Inside a triangle the
 * grid uses the largest of its three counts; points on an edge with fewer pieces are snapped onto that
 * edge's own points (leaving some zero-area triangles, which draw nothing).
 */
export function subdivide(src: THREE.BufferGeometry, maxEdge: number): THREE.BufferGeometry {
  const g = src.index ? src.toNonIndexed() : src
  const P = g.attributes.position, N = g.attributes.normal, U = g.attributes.uv
  const pos: number[] = [], nor: number[] = [], uv: number[] = []
  const A = new THREE.Vector3(), B = new THREE.Vector3(), C = new THREE.Vector3()
  const corner = (k: number, i: number) => ({
    p: [P.getX(i), P.getY(i), P.getZ(i)], n: N ? [N.getX(i), N.getY(i), N.getZ(i)] : [0, 1, 0], u: U ? [U.getX(i), U.getY(i)] : [0, 0], k,
  })
  for (let t = 0; t < P.count; t += 3) {
    A.fromBufferAttribute(P, t); B.fromBufferAttribute(P, t + 1); C.fromBufferAttribute(P, t + 2)
    const kAB = Math.max(1, Math.ceil(A.distanceTo(B) / maxEdge))
    const kBC = Math.max(1, Math.ceil(B.distanceTo(C) / maxEdge))
    const kCA = Math.max(1, Math.ceil(C.distanceTo(A) / maxEdge))
    const n = Math.max(kAB, kBC, kCA)
    const c = [corner(0, t), corner(1, t + 1), corner(2, t + 2)]
    const push = (w: [number, number, number]) => {
      for (let j = 0; j < 3; j++) pos.push(w[0] * c[0].p[j] + w[1] * c[1].p[j] + w[2] * c[2].p[j])
      for (let j = 0; j < 3; j++) nor.push(w[0] * c[0].n[j] + w[1] * c[1].n[j] + w[2] * c[2].n[j])
      for (let j = 0; j < 2; j++) uv.push(w[0] * c[0].u[j] + w[1] * c[1].u[j] + w[2] * c[2].u[j])
    }
    if (n === 1) { push([1, 0, 0]); push([0, 1, 0]); push([0, 0, 1]); continue }
    const snap = (x: number, k: number) => Math.round(x * k) / k
    // grid point i steps towards B, j towards C (i + j ≤ n) → barycentric weights, snapped on the edges
    const at = (i: number, j: number): [number, number, number] => {
      let b = i / n, cc = j / n
      if (j === 0) b = snap(b, kAB)                                   // on AB
      else if (i === 0) cc = snap(cc, kCA)                            // on AC
      else if (i + j === n) { cc = snap(cc, kBC); b = 1 - cc }        // on BC
      return [1 - b - cc, b, cc]
    }
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n - j; i++) {
        push(at(i, j)); push(at(i + 1, j)); push(at(i, j + 1))
        if (i + j < n - 1) { push(at(i + 1, j)); push(at(i + 1, j + 1)); push(at(i, j + 1)) }
      }
    }
  }
  const out = new THREE.BufferGeometry()
  out.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3))
  out.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3))
  out.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2))
  return out
}
