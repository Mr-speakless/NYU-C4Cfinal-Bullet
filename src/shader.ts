// Slicing the moving city with the camera's 3D hyperplane, one vertex at a time.
//
// Every city point X moves the same way: at time t it is at  Y = X − B(t) + B0. It shows up in the slice at
// the moment t where the event (Y, c·t) lies on the hyperplane through the camera's event with normal n:
//
//     n_xyz · (X − B(t) + B0 − camX) + n_w · c · (t − camT) = 0
//  ⇔  h(t) = −K(X),   with  h(t) = −n_xyz · B(t) + n_w · c · t   (the same for every point)
//                     and   K(X) = n_xyz · (X + B0 − camX) − n_w · c · camT   (linear in X).
//
// h is cut into runs where it only rises or only falls; the city is drawn once per run, and in each run the
// vertex shader binary-searches the bullet path for its t. A point the run cannot reach (−K outside the
// run's range) is clamped and the fragments that fall outside are discarded, so where h folds back the
// city correctly appears more than once, and past either end of the animation there is nothing.

import * as THREE from 'three'

/** Dark, like the Blender world (0.05 grey), a touch cooler. Linear. */
export const FOG = new THREE.Color(0.018, 0.02, 0.026)

/** Spot.001 from the Blender file, in city coordinates (Y up): straight down from 32 m, 72.6° cone. */
export const SPOT = { pos: new THREE.Vector3(0, 32.05, 0), dir: new THREE.Vector3(0, -1, 0), angle: THREE.MathUtils.degToRad(72.614), blend: 0.15 }

const common = /* glsl */ `
uniform sampler2D uPath;   // bullet position per frame (xyz), over every copy of the loop (see loop.ts)
uniform int uFrames;       // entries per copy
uniform float uT0;         // time of the first entry
uniform float uFps;
uniform vec3 uNs;          // n_xyz
uniform float uNwC;        // n_w · c
uniform vec3 uB0;
uniform vec3 uCamX;
uniform float uCamT;
uniform float uC;
uniform vec3 uA;
uniform float uCos;
uniform float uSin;
uniform vec2 uSeg;         // first and last frame of this run
uniform vec2 uRange;       // smallest and largest h on this run
uniform float uDir;        // +1 if h rises along the run, −1 if it falls

varying float vV;          // −K: compared with uRange per fragment
varying float vTau;        // seconds ahead of (+) or behind (−) the camera's own moment
varying float vDist;

vec3 pathAt(int i) { return texelFetch(uPath, ivec2(i, 0), 0).xyz; }
float timeOf(int i) { return uT0 + float(i - i / uFrames) / uFps; }
float hAt(int i) { return -dot(uNs, pathAt(i)) + uNwC * timeOf(i); }

// world point → slice-space position (metres from the camera, inside the slice)
vec3 slicePos(vec3 X) {
  float v = -(dot(uNs, X + uB0 - uCamX) - uNwC * uCamT);
  vV = v;
  float vc = clamp(v, uRange.x, uRange.y);
  int lo = int(uSeg.x), hi = int(uSeg.y);
  for (int k = 0; k < 13; k++) {
    if (hi - lo <= 1) break;
    int mid = (lo + hi) / 2;
    if ((hAt(mid) - vc) * uDir <= 0.0) lo = mid; else hi = mid;
  }
  float h0 = hAt(lo), h1 = hAt(hi);
  float f = abs(h1 - h0) > 1e-9 ? clamp((vc - h0) / (h1 - h0), 0.0, 1.0) : 0.0;
  float t = mix(timeOf(lo), timeOf(hi), f);
  vTau = t - uCamT;
  vec3 Y = X - mix(pathAt(lo), pathAt(hi), f) + uB0;
  vec3 dx = Y - uCamX;
  float dw = uC * (t - uCamT);
  float da = dot(dx, uA);
  return dx + uA * (uCos * da - uSin * dw - da);
}
`

const fragCommon = /* glsl */ `
uniform vec2 uRange;
uniform float uContours;
uniform float uMaxDist;
uniform vec3 uFog;
varying float vV;
varying float vTau;
varying float vDist;

uniform vec3 uSpotPos;
uniform vec3 uSpotDir;
uniform vec2 uSpotCone;     // cos of the outer half-angle, cos of where the soft edge ends
uniform mat4 uSpotVP;       // the light's view-projection, for the shadow map
uniform sampler2D uShadow;  // depth seen from the light (static: the city does not move in its own frame)
uniform float uShadowTexel;

// how much of the spotlight reaches a city point (cone × distance × shadow), before the surface angle
float spotAt(vec3 X) {
  vec3 toL = uSpotPos - X;
  float d = length(toL);
  float cone = smoothstep(uSpotCone.x, uSpotCone.y, dot(-toL / d, uSpotDir));
  if (cone <= 0.0) return 0.0;
  float att = pow(uSpotPos.y / d, 2.0);
  vec4 c = uSpotVP * vec4(X, 1.0);
  vec3 q = c.xyz / c.w * 0.5 + 0.5;
  float lit = 0.0;
  for (int i = -1; i <= 1; i++) for (int j = -1; j <= 1; j++) {
    float z = texture2D(uShadow, q.xy + vec2(float(i), float(j)) * uShadowTexel).r;
    lit += q.z - 0.0004 <= z ? 1.0 : 0.0;
  }
  return cone * att * lit / 9.0;
}

// cool = earlier than the camera's moment, warm = later; one line per second
vec3 contours(vec3 col, float tau) {
  float w = fwidth(tau);
  vec3 tint = tau < 0.0 ? vec3(0.16, 0.42, 1.0) : vec3(1.0, 0.36, 0.10);
  col = mix(col, col * tint * 1.6, 0.4 * smoothstep(0.0, 2.5, abs(tau)));
  float band = abs(fract(tau + 0.5) - 0.5);
  float line = (1.0 - smoothstep(w * 0.8, w * 1.8 + 0.002, band)) * (1.0 - smoothstep(0.15, 0.5, w));
  return mix(col, tint * 0.55, 0.75 * line);
}

vec4 finish(vec3 col) {
  if (uContours > 0.5) col = contours(col, vTau);
  col = mix(col, uFog, smoothstep(0.3 * uMaxDist, uMaxDist, vDist));
  col = pow(clamp(col, 0.0, 1.0), vec3(1.0 / 2.2));
  return vec4(col, 1.0);
}
`

const meshVertex = /* glsl */ `
${common}
varying vec2 vUv;
varying vec3 vWorld;
varying vec3 vNormal;
void main() {
  vUv = uv;
  vWorld = position;
  vNormal = normal;
  vec4 mv = viewMatrix * vec4(slicePos(position), 1.0);
  vDist = -mv.z;
  gl_Position = projectionMatrix * mv;
}`

const meshFragment = /* glsl */ `
${fragCommon}
uniform sampler2D map;
uniform float uHasMap;
uniform float uMetal;     // 1 for vehicles and robots
uniform vec3 uEye;        // where the camera is, in city coordinates
varying vec2 vUv;
varying vec3 vWorld;
varying vec3 vNormal;
const vec3 KEY = normalize(vec3(0.35, 0.85, 0.40));
void main() {
  if (vV < uRange.x - 1e-4 || vV > uRange.y - 1e-4) discard;   // half-open, so where two runs meet only one draws
  vec3 n = normalize(vNormal);
  vec3 alb = uHasMap > 0.5 ? texture2D(map, vUv).rgb : vec3(0.3);
  vec3 l = normalize(uSpotPos - vWorld);
  float spotRaw = spotAt(vWorld);
  float spot = spotRaw * (0.35 + 0.65 * abs(dot(n, l)));
  // a faint cool fill from all around, so nothing outside the cone is pitch black
  vec3 col = alb * (vec3(0.035, 0.04, 0.055) * (0.6 + 0.4 * abs(dot(n, KEY))) + vec3(1.0, 0.97, 0.92) * 1.15 * spot);
  if (uMetal > 0.5) {
    // metal: less diffuse, sharp highlights and a mirrored night sky with two strips of city light
    vec3 v = normalize(uEye - vWorld);
    if (dot(n, v) < 0.0) n = -n;
    vec3 r = reflect(-v, n);
    vec3 env = mix(vec3(0.015, 0.014, 0.013), vec3(0.10, 0.14, 0.22), smoothstep(-0.25, 0.9, r.y));
    env += vec3(0.20, 0.55, 0.75) * exp(-pow((r.y - 0.18) * 9.0, 2.0)) * smoothstep(0.1, 0.9, r.x);
    env += vec3(0.75, 0.30, 0.16) * exp(-pow((r.y - 0.05) * 11.0, 2.0)) * smoothstep(0.1, 0.9, -r.x);
    float fresnel = pow(1.0 - clamp(dot(n, v), 0.0, 1.0), 4.0);
    vec3 tint = mix(vec3(1.0), 0.35 + 2.2 * alb, 0.5);
    float hi = spotRaw * pow(max(dot(n, normalize(l + v)), 0.0), 40.0) * 1.3
             + pow(max(dot(n, normalize(KEY + v)), 0.0), 60.0) * 0.35;
    col = col * 0.7 + tint * (env * (0.55 + 1.6 * fresnel) + vec3(1.0, 0.97, 0.92) * hi);
  }
  gl_FragColor = finish(col);
}`

const pointVertex = /* glsl */ `
${common}
uniform float uPxScale;    // pixels per metre at distance 1
attribute vec3 color;
attribute float aSize;     // metres
varying vec3 vColor;
varying vec3 vWorldP;
void main() {
  vColor = color;
  vWorldP = position;
  vec4 mv = viewMatrix * vec4(slicePos(position), 1.0);
  vDist = -mv.z;
  gl_PointSize = clamp(aSize * uPxScale / max(vDist, 0.05), 1.0, 5.0);
  gl_Position = projectionMatrix * mv;
}`

const pointFragment = /* glsl */ `
${fragCommon}
uniform vec3 uGlow;
uniform float uGlowMix;
uniform float uGlowStrength;
varying vec3 vColor;
varying vec3 vWorldP;
void main() {
  if (vV < uRange.x - 1e-4 || vV > uRange.y - 1e-4) discard;   // half-open, so where two runs meet only one draws
  vec2 c = gl_PointCoord - 0.5;
  float r2 = dot(c, c);
  if (r2 > 0.25) discard;
  // glowing: the building's own texture colour, nudged towards a cold light, brighter inside the spotlight
  vec3 col = mix(vColor, uGlow * dot(vColor, vec3(0.3, 0.6, 0.1)) * 1.4, uGlowMix) * 1.5 * (1.0 + 1.5 * spotAt(vWorldP));
  float a = uGlowStrength * (1.0 - r2 * 3.0);
  if (uContours > 0.5) col = contours(col, vTau);
  col *= 1.0 - smoothstep(0.3 * uMaxDist, uMaxDist, vDist);
  gl_FragColor = vec4(pow(clamp(col * a, 0.0, 1.0), vec3(1.0 / 2.2)), 1.0);
}`

// Walls are unbroken vertical ribbons, a few pixels wide: one instance per piece, its four corners being
// (position.x = side, position.y = which end). Each thread has its own shade, warm or cool, like brushed metal.
const threadVertex = /* glsl */ `
${common}
uniform float uPxScale;     // pixels per metre at distance 1
uniform float uViewWidth;   // drawing buffer width, pixels
uniform float uThreadWidth; // metres (never thinner than a pixel on screen)
attribute vec3 iStart;
attribute vec3 iEnd;
attribute vec3 iColor0;
attribute vec3 iColor1;
varying vec3 vColor;
varying vec3 vWorldP;
varying vec3 vSheen;
varying vec2 vFlow;       // this thread's own offset and speed in the falling light
varying float vAlong;     // metres along the thread
void main() {
  vec3 X = mix(iStart, iEnd, position.y);
  vColor = mix(iColor0, iColor1, position.y);
  vWorldP = X;
  vAlong = X.y;
  // X.xz picks the thread (it is constant along one), broader locks of threads vary too
  float a = fract(sin(dot(floor(X.xz / 0.045 + 0.5), vec2(127.1, 311.7))) * 43758.5453);
  float b = fract(sin(dot(floor(X.xz / 0.045 + 0.5), vec2(269.5, 183.3))) * 24634.6345);
  float lock = fract(sin(dot(floor(X.xz / 0.6), vec2(41.3, 289.1))) * 15731.743);
  vec3 hue = b < 0.5 ? mix(vec3(0.55, 0.85, 1.45), vec3(1.0), b * 2.0) : mix(vec3(1.0), vec3(1.45, 1.0, 0.62), b * 2.0 - 1.0);
  vSheen = hue * (0.12 + 1.9 * a * a * a) * (0.45 + 1.1 * lock);
  // where this thread is in the fall (in periods): neighbours are nearly together, drifting apart slowly across
  // a wall, so the motion can be followed by eye without bands lining up
  vFlow = vec2(0.45 * sin(X.x * 1.3 + 2.0 * sin(X.z * 0.7)) + 0.45 * sin(X.z * 1.1 + 2.0 * sin(X.x * 0.5)) + 0.2 * a,
               0.9 + 0.2 * b);
  vec4 mv = viewMatrix * vec4(slicePos(X), 1.0);
  vDist = -mv.z;
  gl_Position = projectionMatrix * mv;
  // widen across the screen (the threads stand roughly upright)
  float px = clamp(uThreadWidth * uPxScale / max(vDist, 0.05), 1.0, 3.5);
  gl_Position.x += position.x * px / uViewWidth * gl_Position.w;
}`

const threadFragment = /* glsl */ `
${fragCommon}
uniform vec3 uGlow;
uniform float uGlowMix;
uniform float uGlowStrength;
uniform float uClock;      // real seconds, not the scene's time: the water falls even when paused
uniform float uFlowSpeed;  // metres per second
uniform float uFlowLength; // metres from one bright head to the next
varying vec3 vColor;
varying vec3 vWorldP;
varying vec3 vSheen;
varying vec2 vFlow;
varying float vAlong;
uniform float uToneMix;    // how far the gradient goes from warm to cool
uniform float uContrast;   // how strong the gradient is
void main() {
  if (vV < uRange.x - 1e-4 || vV > uRange.y - 1e-4) discard;   // half-open, so where two runs meet only one draws
  // flowing water: the whole thread is lit, shading smoothly from a bright head up through a long tail into the
  // next one, and from warm to cool; the shading slides down
  float u = fract((vAlong + uClock * uFlowSpeed * vFlow.y) / uFlowLength + vFlow.x);
  float fall = smoothstep(0.0, 0.14, u) * pow(1.0 - smoothstep(0.14, 1.0, u), 1.6);   // bright head, long tail
  vec3 tone = mix(vec3(0.62, 0.82, 1.25), vec3(1.3, 1.12, 0.95), fall);
  vec3 col = mix(vColor, uGlow * dot(vColor, vec3(0.3, 0.6, 0.1)) * 1.4, uGlowMix) * vSheen * 1.5 * (1.0 + 0.8 * spotAt(vWorldP));
  col = col / (1.0 + 0.9 * col);                  // keep bright threads short of white, or the shading is lost
  col *= mix(vec3(1.0), tone, uToneMix) * mix(1.0, 0.3 + 2.1 * fall, uContrast);
  if (uContours > 0.5) col = contours(col, vTau);
  col *= 1.0 - smoothstep(0.3 * uMaxDist, uMaxDist, vDist);
  gl_FragColor = vec4(pow(clamp(col * uGlowStrength, 0.0, 1.0), vec3(1.0 / 2.2)), 1.0);
}`

// The ground: the same ribbons lying along the street. They run in any direction on screen, so the width is
// laid across the line as seen, which needs both ends.
const groundThreadVertex = /* glsl */ `
${common}
uniform float uPxScale;
uniform float uThreadWidth;
attribute vec3 iStart;
attribute vec3 iEnd;
attribute vec3 iColor0;
attribute vec3 iColor1;
varying vec3 vColor;
varying vec3 vWorldP;
varying vec3 vSheen;
varying vec2 vFlow;
varying float vAlong;
void main() {
  bool far = position.y > 0.5;
  vec3 X = far ? iEnd : iStart;
  vColor = far ? iColor1 : iColor0;
  vWorldP = X;
  vAlong = X.x + X.z;
  // the lane is whichever coordinate the piece keeps constant
  bool zAxis = abs(iEnd.z - iStart.z) > abs(iEnd.x - iStart.x);
  vec2 lane = vec2(floor((zAxis ? X.x : X.z) / 0.06 + 0.5), (zAxis ? 1.0 : 2.0) + floor(X.y * 20.0));
  float a = fract(sin(dot(lane, vec2(127.1, 311.7))) * 43758.5453);
  float b = fract(sin(dot(lane, vec2(269.5, 183.3))) * 24634.6345);
  vSheen = vec3(0.25 + 1.6 * a * a);
  vFlow = vec2(b, 0.8 + 0.4 * a);
  // the other end first: slicePos leaves its varyings for the point it was last called with
  vec3 other = (viewMatrix * vec4(slicePos(far ? iStart : iEnd), 1.0)).xyz;
  vec4 mv = viewMatrix * vec4(slicePos(X), 1.0);
  vec3 tangent = far ? mv.xyz - other : other - mv.xyz;
  vec3 across = cross(tangent, mv.xyz);
  float width = max(uThreadWidth * 0.6, 1.2 * max(-mv.z, 0.05) / uPxScale);   // metres, at least a pixel or so
  // a thread widened to stay visible gives that much less light, or the far ground piles up into white
  vSheen *= clamp(uThreadWidth * 0.6 / width, 0.12, 1.0);
  if (dot(across, across) > 1e-12) mv.xyz += normalize(across) * position.x * width * 0.5;
  vDist = -mv.z;
  gl_Position = projectionMatrix * mv;
}`

// The bullet does not move in display space, so it is placed on the CPU and only needs plain texturing.
const bulletVertex = /* glsl */ `
varying vec2 vUv;
varying vec3 vN;
void main() {
  vUv = uv;
  vN = normalize(mat3(modelMatrix) * normal);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`
const bulletFragment = /* glsl */ `
uniform sampler2D map;
uniform float uHasMap;
varying vec2 vUv;
varying vec3 vN;
void main() {
  vec3 alb = uHasMap > 0.5 ? texture2D(map, vUv).rgb : vec3(0.75, 0.6, 0.3);
  float key = max(dot(normalize(vN), normalize(vec3(0.35, 0.85, 0.40))), 0.0);
  // self-lit so it reads at once in the dark
  vec3 col = alb * (0.9 + 0.7 * key) + vec3(1.0, 0.72, 0.38) * 0.35 + 0.3 * pow(key, 12.0);
  gl_FragColor = vec4(pow(clamp(col, 0.0, 1.0), vec3(1.0 / 2.2)), 1.0);
}`

export function sliceUniforms(path: THREE.Texture, fps: number) {
  return {
    uPath: { value: path },
    uFps: { value: fps },
    uFrames: { value: 1 },
    uClock: { value: 0 },
    uFlowSpeed: { value: 2.4 },
    uFlowLength: { value: 4.0 },
    uToneMix: { value: 1 },
    uContrast: { value: 1 },
    uThreadWidth: { value: 0.022 },
    uViewWidth: { value: 1000 },
    uT0: { value: 0 },
    uNs: { value: new THREE.Vector3() },
    uNwC: { value: 1 },
    uB0: { value: new THREE.Vector3() },
    uCamX: { value: new THREE.Vector3() },
    uCamT: { value: 0 },
    uC: { value: 1 },
    uA: { value: new THREE.Vector3(1, 0, 0) },
    uCos: { value: 1 },
    uSin: { value: 0 },
    uSeg: { value: new THREE.Vector2() },
    uRange: { value: new THREE.Vector2() },
    uDir: { value: 1 },
    uContours: { value: 0 },
    uMaxDist: { value: 160 },
    uFog: { value: new THREE.Vector3(FOG.r, FOG.g, FOG.b) },
    uSpotPos: { value: SPOT.pos.clone() },
    uSpotDir: { value: SPOT.dir.clone() },
    uSpotCone: { value: new THREE.Vector2(Math.cos(SPOT.angle / 2), Math.cos((SPOT.angle / 2) * (1 - SPOT.blend))) },
    uSpotVP: { value: new THREE.Matrix4() },
    uShadow: { value: null as THREE.Texture | null },
    uShadowTexel: { value: 1 / 2048 },
    uGlow: { value: new THREE.Vector3(0.35, 0.85, 1.0) },
    uGlowMix: { value: 0.1 },
    uGlowStrength: { value: 0.45 },
    uEye: { value: new THREE.Vector3() },
    uPxScale: { value: 500 },
  }
}
export type SliceUniforms = ReturnType<typeof sliceUniforms>

export function meshMaterial(u: SliceUniforms, map: THREE.Texture | null, metal = false) {
  return new THREE.ShaderMaterial({
    vertexShader: meshVertex, fragmentShader: meshFragment, side: THREE.DoubleSide,
    uniforms: { ...u, map: { value: map }, uHasMap: { value: map ? 1 : 0 }, uMetal: { value: metal ? 1 : 0 } },
  })
}

/** `strength` is how bright each point adds up (lower = more see-through), `tint` how far it leans to the cold glow. */
export function pointMaterial(u: SliceUniforms, { strength = u.uGlowStrength.value, tint = u.uGlowMix.value } = {}) {
  return new THREE.ShaderMaterial({
    vertexShader: pointVertex, fragmentShader: pointFragment,
    uniforms: { ...u, uGlowStrength: { value: strength }, uGlowMix: { value: tint } },
    // additive with no depth writes: overlapping points glow, the meshes still hide what is behind them
    blending: THREE.AdditiveBlending, depthWrite: false, transparent: true,
  })
}

export function threadMaterial(u: SliceUniforms) {
  return new THREE.ShaderMaterial({
    vertexShader: threadVertex, fragmentShader: threadFragment,
    uniforms: { ...u, uGlowStrength: { value: 0.085 } }, side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending, depthWrite: false, transparent: true,
  })
}

/** Turn line segments (two vertices per piece) into ribbon instances, sharing the same arrays. */
export function ribbons(lines: THREE.BufferGeometry) {
  const g = new THREE.InstancedBufferGeometry()
  g.setAttribute('position', new THREE.Float32BufferAttribute([-1, 0, 0, 1, 0, 0, -1, 1, 0, 1, 1, 0], 3))
  g.setIndex([0, 1, 2, 2, 1, 3])
  for (const [attribute, a, b] of [['position', 'iStart', 'iEnd'], ['color', 'iColor0', 'iColor1']] as const) {
    const buffer = new THREE.InstancedInterleavedBuffer(lines.attributes[attribute].array as Float32Array, 6)
    g.setAttribute(a, new THREE.InterleavedBufferAttribute(buffer, 3, 0))
    g.setAttribute(b, new THREE.InterleavedBufferAttribute(buffer, 3, 3))
  }
  g.instanceCount = lines.attributes.position.count / 2
  return g
}

export function groundThreadMaterial(u: SliceUniforms) {
  return new THREE.ShaderMaterial({
    vertexShader: groundThreadVertex, fragmentShader: threadFragment, side: THREE.DoubleSide,
    uniforms: {
      ...u, uGlowStrength: { value: 0.11 }, uGlowMix: { value: 0 }, uToneMix: { value: 0.25 }, uContrast: { value: 0.65 },
      uFlowSpeed: { value: 1.6 }, uFlowLength: { value: 6 },
    },
    blending: THREE.AdditiveBlending, depthWrite: false, transparent: true,
  })
}

export function bulletMaterial(map: THREE.Texture | null) {
  return new THREE.ShaderMaterial({
    vertexShader: bulletVertex, fragmentShader: bulletFragment, side: THREE.DoubleSide,
    uniforms: { map: { value: map }, uHasMap: { value: map ? 1 : 0 } },
  })
}

/** A soft round glow for the bullet, drawn additively. */
export function haloSprite() {
  const cv = document.createElement('canvas')
  cv.width = cv.height = 128
  const ctx = cv.getContext('2d')!
  const g = ctx.createRadialGradient(64, 64, 0, 64, 64, 64)
  g.addColorStop(0, 'rgba(255,236,200,1)')
  g.addColorStop(0.12, 'rgba(255,190,110,0.75)')
  g.addColorStop(0.4, 'rgba(255,140,60,0.18)')
  g.addColorStop(1, 'rgba(255,120,40,0)')
  ctx.fillStyle = g
  ctx.fillRect(0, 0, 128, 128)
  const tex = new THREE.CanvasTexture(cv)
  tex.colorSpace = THREE.SRGBColorSpace
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true }))
  sprite.frustumCulled = false
  sprite.renderOrder = 2
  return sprite
}

export type Run = { i0: number; i1: number; lo: number; hi: number; dir: number }

/**
 * Split h over the frames into runs where it only rises or only falls. `h` is filled by the caller.
 * Very flat stretches are folded into their neighbours; at most `max` runs are returned (the longest).
 */
export function runsOf(h: Float32Array, max = 8): Run[] {
  const runs: Run[] = []
  const n = h.length
  let start = 0, dir = 0
  for (let i = 1; i < n; i++) {
    const d = h[i] - h[i - 1]
    const s = d > 1e-7 ? 1 : d < -1e-7 ? -1 : 0
    if (s === 0) continue
    if (dir === 0) dir = s
    else if (s !== dir) {
      runs.push(mk(h, start, i - 1, dir))
      start = i - 1; dir = s
    }
  }
  runs.push(mk(h, start, n - 1, dir || 1))
  if (runs.length > max) runs.sort((a, b) => (b.hi - b.lo) - (a.hi - a.lo)).length = max
  return runs
}
function mk(h: Float32Array, i0: number, i1: number, dir: number): Run {
  const a = h[i0], b = h[i1]
  return { i0, i1, lo: Math.min(a, b), hi: Math.max(a, b), dir }
}
