// Time past the ends of the animation. The bullet's path is laid out several times in a row, COPIES before
// the shot and COPIES after it, so a tilted slice finds a city there instead of nothing.
//
//   mirror: every other copy runs backwards. Positions match at each seam, so there is a symmetric crease.
//   wrap:   every copy runs forwards, the end joined to the start. The city jumps at each seam.
//
// Each copy holds all N frames (both ends), so copy j's frame m is entry j·N + m.

export type LoopMode = 'mirror' | 'wrap'

/** Copies of the shot on each side of the real one. */
export const COPIES = 3

/** Time of an entry of the looped path (the real shot runs from 0 to (frames − 1) / fps). */
export const loopTime = (i: number, frames: number, fps: number) => (i - Math.floor(i / frames) - COPIES * (frames - 1)) / fps

/** The moment of the shot (0 … T) that is shown at looped time t. */
export function sourceTime(t: number, T: number, mode: LoopMode) {
  const k = Math.floor(t / T), u = t - k * T
  return mode === 'mirror' && k % 2 !== 0 ? T - u : u
}

/** `path` (xyzw per frame) laid out over all the copies. */
export function loopPath(path: Float32Array, mode: LoopMode) {
  const n = path.length / 4, total = (2 * COPIES + 1) * n
  const out = new Float32Array(total * 4)
  for (let i = 0; i < total; i++) {
    const copy = Math.floor(i / n) - COPIES, m = i % n
    const from = mode === 'mirror' && copy % 2 !== 0 ? n - 1 - m : m
    out.set(path.subarray(from * 4, from * 4 + 4), i * 4)
  }
  return out
}
