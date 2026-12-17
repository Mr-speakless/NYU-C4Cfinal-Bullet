import * as THREE from 'three'
import { alongNormal, dot, embed, makeSlice, offset, reach } from './slice4d'
import type { Angles, Event4, Vec3, Vec4 } from './slice4d'
import { clampToPrism } from './world'
import type { World } from './world'
import { COPIES, loopPath, loopTime, sourceTime, type LoopMode } from './loop'
import { cullTiles, tileCloud, type Tile } from './tiles'
import { FOG, SPOT, bulletMaterial, haloSprite, meshMaterial, pointMaterial, ribbons, runsOf, sliceUniforms, threadMaterial, type Run } from './shader'
import { createMinimap } from './minimap'

// ───────────────────────── config ─────────────────────────
const FOV = 72            // vertical, degrees
const WALK = 2.6          // m/s
const RUN = 3             // multiplier while Shift is held
const LOOK = 0.0022       // radians per pixel of mouse travel
const BODY = 0.3          // how close the camera may get to the edge of the camera space, metres
const MAX_PIXEL_RATIO = 1.5
const SHADOW_SIZE = 2048 // shadow map resolution for the spotlight
const MAX_RUNS = 8        // most times the city may be drawn in one frame (once per fold of the slice)
export const DEFAULT_TIME_SCALE = 1                 // metres of the time axis per second

export type SliceInfo = Angles & {
  /** offset of the slice along its own normal, −1 … 1 */
  pos: number
  normal: Vec4
  /** angle between the slice normal and the time axis, degrees */
  tilt: number
  /** the moment the camera itself is at, seconds since the start of the animation */
  time: number
  duration: number
}
export type Handlers = {
  onSlice?: (s: SliceInfo) => void
  onPlaying?: (on: boolean) => void
  onLooking?: (on: boolean) => void
}

const MOVE_KEYS: Record<string, Vec3> = {
  KeyW: [0, 0, 1], ArrowUp: [0, 0, 1],
  KeyS: [0, 0, -1], ArrowDown: [0, 0, -1],
  KeyD: [1, 0, 0], ArrowRight: [1, 0, 0],
  KeyA: [-1, 0, 0], ArrowLeft: [-1, 0, 0],
  KeyE: [0, 1, 0], KeyQ: [0, -1, 0],
}

export function createScene(world: World, canvas: HTMLCanvasElement, stage: HTMLElement, mapCanvas: HTMLCanvasElement, handlers: Handlers = {}) {
  const T = world.duration
  const B0 = world.B0

  // ───── renderer ─────
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true })
  renderer.setPixelRatio(Math.min(devicePixelRatio, MAX_PIXEL_RATIO))
  renderer.setClearColor(FOG, 1)
  renderer.autoClear = false

  const camera = new THREE.PerspectiveCamera(FOV, 1, 0.02, 800)   // lives at the slice-space origin

  const uniforms = sliceUniforms(world.path, world.fps)
  uniforms.uB0.value.set(...B0)
  const city = new THREE.Scene()
  for (const m of world.meshes) {
    const mesh = new THREE.Mesh(m.geometry, meshMaterial(uniforms, m.map, m.metal))
    mesh.frustumCulled = false   // the vertex shader moves everything
    city.add(mesh)
  }
  // the point and thread clouds (additive, no depth writes), in map tiles so that off-screen parts are skipped
  const tiles: Tile[] = []
  const addCloud = (geometry: THREE.BufferGeometry, per: 1 | 2, material: THREE.ShaderMaterial) => {
    for (const t of tileCloud(geometry, per)) {
      const object = per === 1 ? new THREE.Points(t.geometry, material) : new THREE.Mesh(ribbons(t.geometry), material)
      object.frustumCulled = false   // culled by cullTiles, which knows where the slice puts them
      object.renderOrder = 1
      city.add(object)
      tiles.push({ object, box: t.box })
    }
  }
  addCloud(world.points, 1, pointMaterial(uniforms))
  addCloud(world.threads, 2, threadMaterial(uniforms))
  addCloud(world.ground, 1, pointMaterial(uniforms, { strength: 0.055, tint: 0 }))
  const frustum = new THREE.Frustum(), viewProjection = new THREE.Matrix4()

  // ───── the spotlight's shadow map. The city is rigid in its own frame, so this is rendered once. ─────
  const shadowTarget = new THREE.WebGLRenderTarget(SHADOW_SIZE, SHADOW_SIZE, { depthBuffer: true })
  shadowTarget.depthTexture = new THREE.DepthTexture(SHADOW_SIZE, SHADOW_SIZE, THREE.FloatType)
  {
    const lightCam = new THREE.PerspectiveCamera(THREE.MathUtils.radToDeg(SPOT.angle) + 4, 1, 1, 120)
    lightCam.position.copy(SPOT.pos)
    lightCam.up.set(0, 0, -1)
    lightCam.lookAt(SPOT.pos.clone().add(SPOT.dir))
    lightCam.updateMatrixWorld()
    const casters = new THREE.Scene()
    const plain = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide })
    for (const m of world.meshes) casters.add(new THREE.Mesh(m.geometry, plain))
    for (const g of world.casters) casters.add(new THREE.Mesh(g, plain))
    renderer.setRenderTarget(shadowTarget)
    renderer.setClearColor(0xffffff, 1)
    renderer.clear()
    renderer.render(casters, lightCam)
    renderer.setRenderTarget(null)
    renderer.setClearColor(FOG, 1)
    plain.dispose()
    uniforms.uSpotVP.value.multiplyMatrices(lightCam.projectionMatrix, lightCam.matrixWorldInverse)
    uniforms.uShadow.value = shadowTarget.depthTexture
    uniforms.uShadowTexel.value = 1 / SHADOW_SIZE
  }

  // every mesh material copies the shared uniform objects, so updating `uniforms` updates them all
  const mats: THREE.ShaderMaterial[] = []
  city.traverse((o) => { const m = (o as THREE.Mesh).material as THREE.ShaderMaterial | undefined; if (m) mats.push(m) })

  const bulletScene = new THREE.Scene()
  const bullet = new THREE.Mesh(world.bullet.geometry, bulletMaterial(world.bullet.map))
  bullet.matrixAutoUpdate = false
  bullet.frustumCulled = false
  bulletScene.add(bullet)
  const halo = haloSprite()
  bulletScene.add(halo)
  world.bullet.geometry.computeBoundingBox()
  const bulletCentre = world.bullet.geometry.boundingBox!.getCenter(new THREE.Vector3())

  const minimap = createMinimap(mapCanvas, world)
  let mapVisible = true

  // ───── the loop: the bullet's path laid out before and after the shot, for the shader and for the CPU ─────
  const N = world.frameCount
  const loops = Object.fromEntries((['mirror', 'wrap'] as const).map((mode) => {
    const data = loopPath(world.path.image.data as Float32Array, mode)
    const texture = new THREE.DataTexture(data, data.length / 4, 1, THREE.RGBAFormat, THREE.FloatType)
    texture.minFilter = texture.magFilter = THREE.NearestFilter
    texture.needsUpdate = true
    return [mode, { data, texture }]
  })) as Record<LoopMode, { data: Float32Array; texture: THREE.DataTexture }>
  let loop: LoopMode = 'mirror'
  uniforms.uPath.value = loops[loop].texture
  uniforms.uFrames.value = N
  uniforms.uT0.value = loopTime(0, N, world.fps)
  const h = new Float32Array((2 * COPIES + 1) * N)
  const timeOf = (i: number) => loopTime(i, N, world.fps)
  // the whole city, to leave out the parts of the loop the slice never reaches
  const cityBox = new THREE.Box3()
  for (const g of [...world.meshes.map((m) => m.geometry), world.points, world.threads, world.ground]) {
    g.computeBoundingBox()
    cityBox.union(g.boundingBox!)
  }

  // ───── state ─────
  const angles: Angles = { ax: 0, ay: 0, az: 0 }
  let slice = makeSlice(angles)
  let c = DEFAULT_TIME_SCALE
  const hw = () => (c * T) / 2
  const tOf = (w: number) => (w + hw()) / c
  const play = { on: false, dir: 1, speed: 1 }
  let follow = false
  /** true (default): the camera keeps its place beside the bullet, the centre of the world, and the city
   *  streams past. false: the camera stays where it is in the city and the bullet flies away from it. */
  let ride = true
  minimap.build(c)

  // start a little behind and beside the bullet, looking at it, at the first moment: it then flies away in front of you
  const start = (() => {
    const p0 = world.bulletAt(0), p1 = world.bulletAt(0.6)
    const d = new THREE.Vector3(p1[0] - p0[0], 0, p1[2] - p0[2]).normalize()
    const side = new THREE.Vector3(-d.z, 0, d.x)
    const x = new THREE.Vector3(...B0).addScaledVector(d, -0.9).addScaledVector(side, 0.55).add(new THREE.Vector3(0, 0.22, 0))
    const look = new THREE.Vector3(...B0).sub(x)
    return {
      x: [x.x, x.y, x.z] as Vec3,
      yaw: Math.atan2(-look.x, -look.z),
      pitch: Math.atan2(look.y, Math.hypot(look.x, look.z)),
    }
  })()
  let cam: Event4 = { x: [...start.x], w: -hw() }
  let yaw = start.yaw, pitch = start.pitch
  const tiltDeg = () => THREE.MathUtils.radToDeg(Math.acos(Math.max(-1, Math.min(1, slice.cos))))

  /**
   * Keep the camera inside the camera space. That space belongs to the city, so it moves past the bullet:
   * at the camera's own moment it sits at  space − B(t) + B0. Corrections are made by sliding within the
   * slice, so the slice itself does not move; where that is impossible (the slice is edge-on) the camera
   * is simply moved. The camera's moment is also kept inside the animation.
   */
  function settle(limitSpace = false) {
    for (let pass = 0; pass < 6; pass++) {
      // time: past either end there is no city to stand in
      if (Math.abs(cam.w) > hw() + 1e-9) {
        const target = Math.sign(cam.w) * hw()
        if (slice.sin > 1e-3) {
          const ra = (cam.w - target) / slice.sin
          cam = embed(slice, cam, [slice.a[0] * ra, slice.a[1] * ra, slice.a[2] * ra])
        } else cam = { x: cam.x, w: target }
      }
      if (!limitSpace) { if (Math.abs(cam.w) <= hw() + 1e-9) break; continue }
      const b = world.bulletAt(tOf(cam.w))
      const P: Vec3 = [cam.x[0] + b[0] - B0[0], cam.x[1] + b[1] - B0[1], cam.x[2] + b[2] - B0[2]]
      const Q = clampToPrism(world.cameraSpace, P, BODY)
      const want: Vec3 = [Q[0] - P[0], Q[1] - P[1], Q[2] - P[2]]
      if (Math.hypot(...want) < 1e-6 && Math.abs(cam.w) <= hw() + 1e-9) break
      // A slice-space step r moves space by  r + a (cos − 1)(r·a): invert that (see slice4d.constrainToRoom)
      const wa = dot(want, slice.a)
      if (Math.abs(slice.cos) > 0.1) {
        const along = wa / slice.cos
        cam = embed(slice, cam, [want[0] + slice.a[0] * (along - wa), want[1] + slice.a[1] * (along - wa), want[2] + slice.a[2] * (along - wa)])
      } else cam = { x: [cam.x[0] + want[0], cam.x[1] + want[1], cam.x[2] + want[2]], w: cam.w }
    }
  }

  /** How far the camera is outside the camera space (0 if inside). */
  function outsideBy(e: Event4) {
    const b = world.bulletAt(tOf(e.w))
    const P: Vec3 = [e.x[0] + b[0] - B0[0], e.x[1] + b[1] - B0[1], e.x[2] + b[2] - B0[2]]
    const Q = clampToPrism(world.cameraSpace, P, BODY)
    return Math.hypot(Q[0] - P[0], Q[1] - P[1], Q[2] - P[2])
  }

  /** The camera's moment changed from t0: unless riding with the bullet, keep its place in the city. */
  function stayInCity(t0: number) {
    if (ride) return
    const a = world.bulletAt(t0), b = world.bulletAt(tOf(cam.w))
    cam = { x: [cam.x[0] - (b[0] - a[0]), cam.x[1] - (b[1] - a[1]), cam.x[2] - (b[2] - a[2])], w: cam.w }
  }

  // ───── reporting back to the panel ─────
  let dirty = true, lastEmit = 0
  function emit(now: number, force = false) {
    if (!force && (!dirty || now - lastEmit < 50)) return
    dirty = false; lastEmit = now
    const pos = offset(slice, cam) / reach(slice, world.half, hw())
    handlers.onSlice?.({
      ...angles,
      pos: Math.max(-1, Math.min(1, pos)),
      normal: slice.n,
      tilt: tiltDeg(),
      time: THREE.MathUtils.clamp(tOf(cam.w), 0, T),
      duration: T,
    })
  }

  function setPlaying(on: boolean) {
    play.on = on
    handlers.onPlaying?.(on)
  }

  // ───── input: mouse look (pointer lock, or plain drag where lock is unavailable) + keys ─────
  const held = new Set<string>()
  let dragging = false
  const locked = () => document.pointerLockElement === canvas

  const onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return
    dragging = true
    canvas.focus()
    if (!locked()) Promise.resolve(canvas.requestPointerLock?.()).catch(() => {})
  }
  const onPointerUp = () => { dragging = false }
  const onMouseMove = (e: MouseEvent) => {
    if (!locked() && !dragging) return
    yaw -= e.movementX * LOOK
    pitch = Math.max(-1.55, Math.min(1.55, pitch - e.movementY * LOOK))
  }
  const onLockChange = () => handlers.onLooking?.(locked())
  const typing = (t: EventTarget | null) => {
    const el = t as HTMLElement | null
    return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.getAttribute?.('role') === 'combobox')
  }
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey || typing(e.target)) return
    if (e.code in MOVE_KEYS) { held.add(e.code); if (e.code.startsWith('Arrow')) e.preventDefault() }
  }
  const onKeyUp = (e: KeyboardEvent) => held.delete(e.code)
  const onBlur = () => { held.clear(); dragging = false }
  const onShift = (e: KeyboardEvent) => { if (e.shiftKey) held.add('ShiftLeft'); else { held.delete('ShiftLeft'); held.delete('ShiftRight') } }

  canvas.addEventListener('pointerdown', onPointerDown)
  addEventListener('pointerup', onPointerUp)
  addEventListener('mousemove', onMouseMove)
  document.addEventListener('pointerlockchange', onLockChange)
  addEventListener('keydown', onKeyDown)
  addEventListener('keyup', onKeyUp)
  addEventListener('keydown', onShift)
  addEventListener('keyup', onShift)
  addEventListener('blur', onBlur)

  function resize() {
    const w = stage.clientWidth, ht = stage.clientHeight
    if (!w || !ht) return
    renderer.setSize(w, ht, false)
    camera.aspect = w / ht
    camera.updateProjectionMatrix()
    // pixels covered by one metre at a distance of one metre, for point sizes
    uniforms.uPxScale.value = (ht * renderer.getPixelRatio()) / (2 * Math.tan(THREE.MathUtils.degToRad(FOV) / 2))
    uniforms.uViewWidth.value = renderer.domElement.width
  }
  const ro = new ResizeObserver(resize)
  ro.observe(stage)
  resize()

  // ───── loop ─────
  const clock = new THREE.Clock()
  const shift = () => held.has('ShiftLeft') || held.has('ShiftRight')
  const L = new THREE.Matrix4(), D = new THREE.Matrix4(), M = new THREE.Matrix4()

  renderer.setAnimationLoop((now) => {
    const dt = Math.min(clock.getDelta(), 0.1)

    // walk: a step inside the slice. The slice itself stays where it is.
    let mx = 0, my = 0, mz = 0
    for (const code of held) { const m = MOVE_KEYS[code]; if (m) { mx += m[0]; my += m[1]; mz += m[2] } }
    if (mx || my || mz) {
      const len = Math.hypot(mx, my, mz), v = (WALK * (shift() ? RUN : 1) * dt) / len
      const sy = Math.sin(yaw), cy = Math.cos(yaw)
      const before = cam
      cam = embed(slice, cam, [(mx * cy - mz * sy) * v, my * v, (-mx * sy - mz * cy) * v])
      // The camera space only limits walking: time passing never pushes you. A step that leaves it slides
      // along its wall; if the flowing city has already carried the wall past you, you may only walk back in.
      const out0 = outsideBy(before), out1 = outsideBy(cam)
      if (out1 > 1e-6) {
        if (out0 < 1e-6) settle(true)
        else if (out1 > out0) cam = before
      }
      dirty = true
    }

    // play, staying put: your moment runs at the chosen speed and bounces between the two ends
    if (play.on && !follow) {
      const t0 = tOf(cam.w)
      const sgn = slice.cos >= 0 ? 1 : -1
      let w = cam.w + play.dir * sgn * c * play.speed * dt
      // past an end: a mirrored loop turns back, a joined one carries on from the other end
      if (Math.abs(w) > hw()) {
        if (loop === 'wrap') w -= Math.sign(w) * 2 * hw()
        else { w = Math.sign(w) * hw(); play.dir = -play.dir }
      }
      cam = { x: cam.x, w }
      stayInCity(t0)
      dirty = true
    }

    // play, following: the whole slice — camera included — moves along its own normal, back and forth
    if (play.on && follow) {
      const R = reach(slice, world.half, hw())
      const step = play.dir * c * play.speed * dt
      const d = offset(slice, cam) + step
      cam = alongNormal(slice, cam, step)
      if (Math.abs(d) > R) {
        const side = Math.sign(d)
        cam = alongNormal(slice, cam, side * R - d)
        play.dir = -side
      }
      dirty = true
    }

    settle()

    // ───── slice uniforms ─────
    const camT = tOf(cam.w)
    uniforms.uCamX.value.set(...cam.x)
    uniforms.uCamT.value = camT
    uniforms.uClock.value = (now / 1000) % 3600
    { const b = world.bulletAt(camT); uniforms.uEye.value.set(cam.x[0] + b[0] - B0[0], cam.x[1] + b[1] - B0[1], cam.x[2] + b[2] - B0[2]) }   // camera in city coordinates
    uniforms.uC.value = c
    uniforms.uA.value.set(...slice.a)
    uniforms.uCos.value = slice.cos
    uniforms.uSin.value = slice.sin
    uniforms.uNs.value.set(slice.n[0], slice.n[1], slice.n[2])
    uniforms.uNwC.value = slice.n[3] * c
    uniforms.uMaxDist.value = Math.max(160, 1.6 * c * T)
    camera.quaternion.setFromEuler(new THREE.Euler(pitch, yaw, 0, 'YXZ'))
    camera.updateMatrixWorld()

    // h over the frames, and the runs it splits into
    const nwc = slice.n[3] * c
    const pathData = loops[loop].data
    for (let i = 0; i < h.length; i++) {
      h[i] = -(slice.n[0] * pathData[i * 4] + slice.n[1] * pathData[i * 4 + 1] + slice.n[2] * pathData[i * 4 + 2]) + nwc * timeOf(i)
    }
    // the range of −K over the city: runs outside it show nothing
    let vmin = nwc * camT, vmax = vmin
    for (let k = 0; k < 3; k++) {
      const p = -slice.n[k] * (cityBox.min.getComponent(k) + B0[k] - cam.x[k]), q = -slice.n[k] * (cityBox.max.getComponent(k) + B0[k] - cam.x[k])
      vmin += Math.min(p, q); vmax += Math.max(p, q)
    }
    // edge-on in time, every copy would be the same picture drawn again: keep to the real shot
    const edgeOn = Math.abs(nwc) < 1e-3
    const runs: Run[] = []
    for (let j = 0; j <= 2 * COPIES; j++) {
      if (edgeOn && j !== COPIES) continue
      for (const r of runsOf(h.subarray(j * N, (j + 1) * N), MAX_RUNS)) {
        if (r.hi - 1e-4 > vmin && r.lo - 1e-4 <= vmax) runs.push({ ...r, i0: r.i0 + j * N, i1: r.i1 + j * N })
      }
    }

    viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
    frustum.setFromProjectionMatrix(viewProjection)
    const view = { frustum, n: slice.n, nwc, a: slice.a, cos: slice.cos, sin: slice.sin, c, camX: cam.x, camT, B0, timeOf }
    renderer.clear()
    for (const r of runs) {
      cullTiles(tiles, r, h, pathData, view)
      uniforms.uSeg.value.set(r.i0, r.i1)
      uniforms.uRange.value.set(r.lo, r.hi)
      uniforms.uDir.value = r.dir
      for (const m of mats) m.uniformsNeedUpdate = true
      renderer.render(city, camera)
    }

    // ───── the bullet: pinned at B0, so it meets the slice at one moment (unless the slice is edge-on in time) ─────
    bullet.visible = false
    halo.visible = false
    if (Math.abs(nwc) > 1e-6) {
      const tb = camT - (slice.n[0] * (B0[0] - cam.x[0]) + slice.n[1] * (B0[1] - cam.x[1]) + slice.n[2] * (B0[2] - cam.x[2])) / nwc
      if (tb >= -COPIES * T && tb <= (COPIES + 1) * T) {
        const shown = sourceTime(tb, T, loop)   // the moment of the shot that the loop shows then
        world.bulletMatrix(shown, M)
        const b = world.bulletAt(shown)
        D.makeTranslation(B0[0] - b[0], B0[1] - b[1], B0[2] - b[2]).multiply(M)
        // slice-space map at a fixed moment: r = d + a((cos − 1)(d·a)) − a sin·c(tb − camT), with d = x − camX
        const [ax, ay, az] = slice.a, k = slice.cos - 1, dw = c * (tb - camT)
        L.set(
          1 + k * ax * ax, k * ax * ay, k * ax * az, 0,
          k * ay * ax, 1 + k * ay * ay, k * ay * az, 0,
          k * az * ax, k * az * ay, 1 + k * az * az, 0,
          0, 0, 0, 1,
        )
        const off = new THREE.Vector3(-cam.x[0], -cam.x[1], -cam.x[2]).applyMatrix4(L).addScaledVector(new THREE.Vector3(ax, ay, az), -slice.sin * dw)
        L.setPosition(off)
        bullet.matrix.multiplyMatrices(L, D)
        bullet.matrixWorld.copy(bullet.matrix)
        bullet.visible = true
        // glow: big enough to catch the eye from anywhere, breathing slowly
        halo.position.copy(bulletCentre).applyMatrix4(bullet.matrix)
        const dist = halo.position.length()
        halo.scale.setScalar(Math.max(0.35, dist * 0.05) * (1 + 0.08 * Math.sin(now * 0.004)))
      }
    }
    halo.visible = bullet.visible
    if (bullet.visible) renderer.render(bulletScene, camera)

    if (mapVisible) {
      const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion)
      minimap.update(slice, cam, c, [fwd.x, fwd.y, fwd.z])
      minimap.render()
    }
    emit(now)
  })

  settle(true)
  emit(0, true)


  return {
    /** Angles rotate the slice about the camera's own here-and-now; pos moves it along its normal. */
    setSlice(p: Partial<Angles & { pos: number }>) {
      if (p.ax !== undefined || p.ay !== undefined || p.az !== undefined) {
        if (p.ax !== undefined) angles.ax = p.ax
        if (p.ay !== undefined) angles.ay = p.ay
        if (p.az !== undefined) angles.az = p.az
        slice = makeSlice(angles)
      }
      if (p.pos !== undefined) {
        const t0 = tOf(cam.w)
        const delta = p.pos * reach(slice, world.half, hw()) - offset(slice, cam)
        cam = alongNormal(slice, cam, delta)
        if (!follow) {
          // staying put: slide back inside the slice to where you stood, so only your moment changes
          const ac = Math.abs(slice.cos)
          const keep = THREE.MathUtils.smoothstep(ac, 0.1, 0.35)
          if (keep > 0) {
            const back = (-keep * slice.sin * delta) / slice.cos
            cam = embed(slice, cam, [slice.a[0] * back, slice.a[1] * back, slice.a[2] * back])
          }
          stayInCity(t0)
        }
      }
      settle()
      emit(performance.now(), true)
    },
    reset() {
      play.dir = 1
      setPlaying(false)
      angles.ax = angles.ay = angles.az = 0
      slice = makeSlice(angles)
      cam = { x: [...start.x], w: -hw() }
      yaw = start.yaw; pitch = start.pitch
      settle(true)
      emit(performance.now(), true)
    },
    setPlaying,
    togglePlaying() { setPlaying(!play.on) },
    setSpeed(v: number) { play.speed = v },
    /** Metres of time axis per second. Keeps the camera at the same moment. */
    setTimeScale(v: number) {
      const t = tOf(cam.w)
      c = v
      cam = { x: cam.x, w: c * t - hw() }
      minimap.build(c)
      settle()
      emit(performance.now(), true)
    },
    /** How time goes on past the ends of the shot. */
    setLoop(mode: LoopMode) {
      loop = mode
      uniforms.uPath.value = loops[mode].texture
      play.dir = 1
      emit(performance.now(), true)
    },
    setContours(on: boolean) { uniforms.uContours.value = on ? 1 : 0 },
    /** Ride beside the bullet (the city streams past) instead of staying put in the city. */
    setRide(on: boolean) { ride = on },
    setFollow(on: boolean) {
      follow = on
      play.dir = 1
      emit(performance.now(), true)
    },
    setMapVisible(on: boolean) { mapVisible = on },
    releasePointer() { if (locked()) document.exitPointerLock() },
    dispose() {
      renderer.setAnimationLoop(null)
      ro.disconnect()
      canvas.removeEventListener('pointerdown', onPointerDown)
      removeEventListener('pointerup', onPointerUp)
      removeEventListener('mousemove', onMouseMove)
      document.removeEventListener('pointerlockchange', onLockChange)
      removeEventListener('keydown', onKeyDown)
      removeEventListener('keyup', onKeyUp)
      removeEventListener('keydown', onShift)
      removeEventListener('keyup', onShift)
      removeEventListener('blur', onBlur)
      minimap.dispose()
      shadowTarget.dispose()
      for (const l of Object.values(loops)) l.texture.dispose()
      ;(halo.material as THREE.SpriteMaterial).map?.dispose()
      ;(halo.material as THREE.Material).dispose()
      for (const m of mats) m.dispose()
      ;(bullet.material as THREE.Material).dispose()
      renderer.dispose()
    },
  }
}
