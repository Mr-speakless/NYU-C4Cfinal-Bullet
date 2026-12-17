// node src/loop.check.ts — the looped path agrees with sourceTime, and mirroring has no jumps.
import { COPIES, loopPath, loopTime, sourceTime, type LoopMode } from './loop.ts'

const n = 101, fps = 10, T = (n - 1) / fps
const path = new Float32Array(n * 4)
for (let i = 0; i < n; i++) path[i * 4] = i / fps   // position = the moment it belongs to
let bad = 0
for (const mode of ['mirror', 'wrap'] as LoopMode[]) {
  const long = loopPath(path, mode)
  for (let i = 0; i < long.length / 4; i++) {
    const t = loopTime(i, n, fps)
    if (i % n !== 0 && i % n !== n - 1 && Math.abs(long[i * 4] - sourceTime(t, T, mode)) > 1e-4) bad++
    if (i % n === 0 && i > 0) {
      const jump = Math.abs(long[i * 4] - long[(i - 1) * 4])
      if (mode === 'mirror' ? jump > 1e-4 : Math.abs(jump - T) > 1e-4) bad++
      if (Math.abs(loopTime(i, n, fps) - loopTime(i - 1, n, fps)) > 1e-9) bad++
    }
  }
  if (Math.abs(loopTime(COPIES * n, n, fps)) > 1e-9) bad++
}
console.log(bad ? `loop: ${bad} failures` : 'loop: all checks passed')
if (bad) process.exit(1)
