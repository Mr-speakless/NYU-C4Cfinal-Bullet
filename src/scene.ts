import * as THREE from 'three'
import { alongNormal, dot, embed, makeSlice, offset, reach } from './slice4d'
import type { Angles, Event4, Vec3, Vec4 } from './slice4d'
import { clampToPrism } from './world'
import type { World } from './world'
import { FOG, SPOT, bulletMaterial, haloSprite, meshMaterial, pointMaterial, runsOf, sliceUniforms } from './shader'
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
    const mesh = new THREE.Mesh(m.geometry, meshMaterial(uniforms, m.map))
    mesh.frustumCulled = false   // the vertex shader moves everything
    city.add(mesh)
  }
  // the glowing buildings go on top of the meshes (additive, no depth writes)
  const cloud = new THREE.Points(world.points, pointMaterial(uniforms))
  cloud.frustumCulled = false
  cloud.renderOrder = 1
  city.add(cloud)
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

  const N = world.frameCount
  const h = new Float32Array(N)

  // ───── which frame the 4D object is built in ─────
  // 'bullet': the bullet is the fixed point and the city streams past it (Y = X − B(t) + B0); tilting the
  //           slice then mixes the city's motion into space, so the city bends and slides as time plays.
  // 'city':   the city stands still (Y = X − B(0) + B0) and the bullet flies through it; tilting only bends
  //           the bullet's path, and with the camera standing in the city nothing else moves.
  let anchor: 'bullet' | 'city' = 'bullet'
  const B00 = world.bulletAt(0)
  /** how far the city is shifted at time t: display point = city point − shift(t) + B0 */
  const cityShift = (t: number): Vec3 => (anchor === 'bullet' ? world.bulletAt(t) : B00)
  /** where the bullet is drawn at time t */
  const bulletDisp = (t: number): Vec3 => {
    const b = world.bulletAt(t), s = cityShift(t)
    return [b[0] - s[0] + B0[0], b[1] - s[1] + B0[1], b[2] - s[2] + B0[2]]
  }
  const movingData = world.path.image.data as Float32Array
  const stillData = new Float32Array(N * 4)
  for (let i = 0; i < N; i++) stillData.set([B00[0], B00[1], B00[2], 0], i * 4)
  const stillPath = new THREE.DataTexture(stillData, N, 1, THREE.RGBAFormat, THREE.FloatType)
  stillPath.minFilter = stillPath.magFilter = THREE.NearestFilter
  stillPath.needsUpdate = true
  /** the city's shift per frame, flat (xyzw), for evaluating h on the CPU */
  let pathData = movingData

  // ───── state ─────
  const angles: Angles = { ax: 0, ay: 0, az: 0 }
  let slice = makeSlice(angles)
  let c = DEFAULT_TIME_SCALE
  const hw = () => (c * T) / 2
  const tOf = (w: number) => (w + hw()) / c
  const play = { on: false, dir: 1, speed: 1 }
  let follow = false
  /** false (default): the camera stays where it is in the city and the bullet flies away from it.
   *  true: the camera rides along beside the bullet and the city streams past. */
  let ride = false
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
  function settle() {
    for (let pass = 0; pass < 6; pass++) {
      // time: past either end there is no city to stand in
      if (Math.abs(cam.w) > hw() + 1e-9) {
        const target = Math.sign(cam.w) * hw()
        if (slice.sin > 1e-3) {
          const ra = (cam.w - target) / slice.sin
          cam = embed(slice, cam, [slice.a[0] * ra, slice.a[1] * ra, slice.a[2] * ra])
        } else cam = { x: cam.x, w: target }
      }
      const b = cityShift(tOf(cam.w))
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

  /** The camera's moment changed from t0: keep its place in the city, or beside the bullet when riding. */
  function stayInCity(t0: number) {
    const t1 = tOf(cam.w)
    let d: Vec3
    if (ride) { const a = bulletDisp(t0), b = bulletDisp(t1); d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]] }
    else { const a = cityShift(t0), b = cityShift(t1); d = [a[0] - b[0], a[1] - b[1], a[2] - b[2]] }
    cam = { x: [cam.x[0] + d[0], cam.x[1] + d[1], cam.x[2] + d[2]], w: cam.w }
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
      cam = embed(slice, cam, [(mx * cy - mz * sy) * v, my * v, (-mx * sy - mz * cy) * v])
      dirty = true
    }

    // play, staying put: your moment runs at the chosen speed and bounces between the two ends
    if (play.on && !follow) {
      const t0 = tOf(cam.w)
      const sgn = slice.cos >= 0 ? 1 : -1
      let w = cam.w + play.dir * sgn * c * play.speed * dt
      if (Math.abs(w) > hw()) { w = Math.sign(w) * hw(); play.dir = -play.dir }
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
    { const sh = cityShift(camT); uniforms.uEye.value.set(cam.x[0] + sh[0] - B0[0], cam.x[1] + sh[1] - B0[1], cam.x[2] + sh[2] - B0[2]) }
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
    for (let i = 0; i < N; i++) {
      h[i] = -(slice.n[0] * pathData[i * 4] + slice.n[1] * pathData[i * 4 + 1] + slice.n[2] * pathData[i * 4 + 2]) + (nwc * i) / world.fps
    }
    const runs = runsOf(h, MAX_RUNS)

    renderer.clear()
    for (const r of runs) {
      uniforms.uSeg.value.set(r.i0, r.i1)
      uniforms.uRange.value.set(r.lo, r.hi)
      uniforms.uDir.value = r.dir
      for (const m of mats) m.uniformsNeedUpdate = true
      renderer.render(city, camera)
    }

    // ───── the bullet: where its path through spacetime crosses the slice (nearest the camera's moment) ─────
    bullet.visible = false
    halo.visible = false
    const gAt = (i: number) => {
      const p = bulletDisp(i / world.fps)
      return slice.n[0] * (p[0] - cam.x[0]) + slice.n[1] * (p[1] - cam.x[1]) + slice.n[2] * (p[2] - cam.x[2]) + nwc * (i / world.fps - camT)
    }
    let tb = -1
    for (let i = 0, g0 = gAt(0); i < N - 1; i++) {
      const g1 = gAt(i + 1)
      if ((g0 <= 0 && g1 >= 0) || (g0 >= 0 && g1 <= 0)) {
        const t = (i + (g0 === g1 ? 0 : g0 / (g0 - g1))) / world.fps
        if (tb < 0 || Math.abs(t - camT) < Math.abs(tb - camT)) tb = t
      }
      g0 = g1
    }
    {
      if (tb >= 0 && tb <= T) {
        world.bulletMatrix(tb, M)
        const b = cityShift(tb)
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

  settle()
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
      settle()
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
    setContours(on: boolean) { uniforms.uContours.value = on ? 1 : 0 },
    /** Ride beside the bullet (the city streams past) instead of staying put in the city. */
    setRide(on: boolean) { ride = on },
    /** Build the 4D object with the bullet fixed (the city streams past) or with the city fixed. */
    setAnchor(a: 'bullet' | 'city') {
      if (a === anchor) return
      // keep the camera at the same place in the city
      const t = tOf(cam.w), before = cityShift(t)
      anchor = a
      const after = cityShift(t)
      cam = { x: [cam.x[0] + after[0] - before[0], cam.x[1] + after[1] - before[1], cam.x[2] + after[2] - before[2]], w: cam.w }
      uniforms.uPath.value = a === 'bullet' ? world.path : stillPath
      pathData = a === 'bullet' ? movingData : stillData
      minimap.setShift(cityShift, bulletDisp)
      minimap.build(c)
      settle()
      emit(performance.now(), true)
    },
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
      stillPath.dispose()
      ;(halo.material as THREE.SpriteMaterial).map?.dispose()
      ;(halo.material as THREE.Material).dispose()
      for (const m of mats) m.dispose()
      ;(bullet.material as THREE.Material).dispose()
      renderer.dispose()
    },
  }
}
