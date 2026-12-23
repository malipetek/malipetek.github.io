/* ————————————————————————————————————————————————
   THE EYE OF THE STORM — the hero's plate, drawn in raw shaders.

   A tempest of code-writing agents turns around the portrait, which
   sits in the calm eye as a medallion. No meshes, no primitives: the
   whole storm is a hand-written WebGL2 fragment shader.

   · the vortex — spiral rain bands, engraved hatching and a stippled
     ink wash, evaluated in the storm's own tilted, precessing disk
     (log-spiral arms turning at ω(r), so the eye stays calm and the
     rim races);
   · the agents — every agent writes a real code token (atlas.ts) as
     it rides its band; an instanced vertex shader computes each orbit
     analytically from the clock, and two lagged ghosts trail it;
   · the Leonardo frame — three armillary ellipses, the storm's axis
     and a horizon, drawn as hairlines in the same shader.

   The vellum sheet behind stays a 2D canvas (paper.ts); the WebGL
   canvas is transparent, so the storm is drawn ON the sheet in its
   own pens. The stack below the hero is never touched. Pauses
   offscreen and on hidden tabs, disposes on pagehide, remounts from
   the bfcache, and gives reduced motion one finished still.
—————————————————————————————————————————————— */

import { PAPERS, drawPaper, type PaperPal } from './paper';
import { buildCodeAtlas, pickToken, CODE_COLS, CODE_ROWS } from './atlas';

const TAU = Math.PI * 2;
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const smooth = (t: number) => t * t * (3 - 2 * t);

const AGENTS_WIDE = 860;
const AGENTS_NARROW = 420;
const TRAILS = 3; // the written token + two lagged ghosts
const TILT = 0.56;
const ELEVATION = 0.88;

/* ————— the pens: light is the sheet by daylight, dark by candlelight ————— */

interface InkPal {
  ink: [number, number, number];
  accent: [number, number, number];
}

function rgb(hex: string): [number, number, number] {
  const n = parseInt(hex.replace('#', ''), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

const INK: Record<'light' | 'dark', InkPal> = {
  light: { ink: rgb(PAPERS.light.ink), accent: rgb(PAPERS.light.accent) },
  dark: { ink: rgb(PAPERS.dark.ink), accent: rgb(PAPERS.dark.accent) },
};

/* ————— the shaders ————— */

const VS_FULL = /* glsl */ `#version 300 es
precision highp float;
void main() {
  // one oversized triangle, no buffers: gl_VertexID is the only input
  vec2 p = vec2(float((gl_VertexID & 1) << 2) - 1.0, float((gl_VertexID & 2) << 1) - 1.0);
  gl_Position = vec4(p, 0.0, 1.0);
}`;

const FS_VORTEX = /* glsl */ `#version 300 es
precision highp float;

uniform vec2 uRes;
uniform vec2 uEye;
uniform float uEyeR;
uniform float uTime;
uniform mat2 uDiskInv;   // screen p -> storm disk coords (eye radii)
uniform float uReach;    // farthest disk radius on screen
uniform vec4 uCopy;      // the copy block's quiet rect, device px (y up)
uniform float uFeather;
uniform vec3 uInk;
uniform vec3 uAccent;
uniform vec2 uPtr;
uniform float uPtrOn;
uniform sampler2D uNoise;

out vec4 outColor;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
vec2 hash22(vec2 p) {
  vec2 q = vec2(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3)));
  return fract(sin(q) * 43758.5453);
}
float fbm(vec2 p) {
  vec4 n = texture(uNoise, p);
  return dot(n, vec4(0.5, 0.25, 0.125, 0.0625)) / 0.9375;
}

// one hairline ellipse around the eye, in screen p units
float ringLine(vec2 p, float ang, float ratio, float R, float width) {
  float c = cos(ang), s = sin(ang);
  vec2 q = vec2(c * p.x + s * p.y, -s * p.x + c * p.y);
  q.y /= ratio;
  float e = length(q) - R;
  float w = fwidth(e);
  return 1.0 - smoothstep(0.0, max(w, 0.0005) * width, abs(e));
}

void main() {
  vec2 fc = gl_FragCoord.xy;
  vec2 p = (fc - uEye) / uEyeR;

  // the cursor is a gust: ink near it is pushed outward, a little
  vec2 pd = p - (uPtr - uEye) / uEyeR;
  float pg = exp(-dot(pd, pd) * 0.6) * uPtrOn;
  p += (pd / (length(pd) + 0.0001)) * pg * 0.22;

  // the storm's own plane: tilted and slowly precessing
  vec2 d = uDiskInv * p;
  float r = length(d);
  float a = atan(d.y, d.x);
  float omega = clamp(2.75 / (r + 0.55), 0.32, 2.15);
  float ar = a - omega * uTime;
  vec2 q = vec2(cos(ar), sin(ar)) * r;

  float n1 = fbm(q * 0.20 + vec2(0.0, uTime * 0.008));
  float n2 = fbm(q * 0.62 + 7.3);
  float n3 = fbm(q * 1.75 + 19.1);

  float edge = 1.0 - smoothstep(uReach * 0.55, uReach, r);
  float inner = smoothstep(1.0, 1.32, r);
  float rad = inner * edge;

  float bandPhase = ar * 3.0 + log(r + 0.4) * 4.4;
  float band = 0.5 + 0.5 * sin(bandPhase + n1 * 2.6);
  float arm = smoothstep(0.15, 0.85, band);
  float wall = exp(-pow(max(r - 1.8, 0.0) / 2.3, 2.0));

  float dens = rad * (0.28 + 0.72 * arm) * (0.45 + 0.55 * wall);

  // 1 — the soft ink wash, the body of the cloud
  float inkA = dens * (0.10 + 0.16 * n2);

  // 2 — engraved hatch following the spiral
  float f1 = bandPhase * 2.6 + n2 * 1.8;
  float w1 = fwidth(f1);
  float l1 = 1.0 - smoothstep(0.0, w1 * 0.85, abs(fract(f1 + 0.5) - 0.5));
  inkA += l1 * smoothstep(0.2, 0.5, n3) * dens * 0.55;

  // 3 — counter-hatch, crowding the eyewall
  float f2 = ar * 11.0 - log(r + 0.4) * 7.0 + n2 * 3.2;
  float w2 = fwidth(f2);
  float l2 = 1.0 - smoothstep(0.0, w2 * 0.8, abs(fract(f2 + 0.5) - 0.5));
  inkA += l2 * smoothstep(0.35, 0.7, n1) * dens * wall * 0.35;

  // 4 — stipple: the agents' ink dabs, a few in red chalk
  vec2 g = q / 0.085;
  vec2 id = floor(g);
  vec2 hh = hash22(id);
  float h2 = hash21(id + 5.7);
  vec2 c = 0.5 + (hh - 0.5) * 0.8;
  float dr = length(fract(g) - c);
  float dotR = 0.10 + 0.12 * h2;
  float dotm = 1.0 - smoothstep(dotR * 0.55, dotR, dr);
  float take = step(h2, clamp(dens * 2.0, 0.0, 1.0));
  float dotA = dotm * take * dens * 1.3;
  float accA = dotA * step(hash21(id + 13.1), 0.2);
  inkA += dotA - accA;

  // 5 — the Leonardo frame: armillary ellipses, axis, horizon
  float ringA = 0.0;
  ringA += ringLine(p, 0.55 + uTime * 0.028, 0.46, 1.85, 1.3) * 0.32;
  ringA += ringLine(p, -0.42 - uTime * 0.021, 0.62, 2.2, 1.3) * 0.22;
  ringA += ringLine(p, 1.15 + uTime * 0.013, 0.28, 1.62, 1.3) * 0.2;
  ringA += ringLine(p, 0.0, 0.3, 2.7, 1.2) * 0.1;
  ringA += ringLine(p, 0.0, 0.3, 3.4, 1.2) * 0.07;

  float axW = fwidth(p.x) * 1.2;
  float ax = 1.0 - smoothstep(0.0, axW, abs(p.x));
  ax *= step(1.15, abs(p.y)) * (1.0 - smoothstep(2.6, 3.0, abs(p.y)));
  ax *= step(0.45, fract(p.y * 1.6 + 0.5));
  ringA += ax * 0.22;

  float hy = abs(p.y + 2.2);
  float hor = 1.0 - smoothstep(0.0, fwidth(p.y) * 1.2, hy);
  hor *= 1.0 - smoothstep(3.5, 6.0, abs(p.x));
  ringA += hor * 0.16;
  inkA += ringA;

  inkA = clamp(inkA, 0.0, 1.0);
  accA = clamp(accA, 0.0, 1.0);

  vec3 premul = uInk * inkA;
  float alpha = inkA;
  premul = uAccent * accA + premul * (1.0 - accA);
  alpha = accA + alpha * (1.0 - accA);

  // the eye stays calm, and the copy block stays a quiet zone
  float mask = smoothstep(1.02, 1.32, length(p));
  // the caption under the medallion belongs to the eye too
  mask *= mix(0.05, 1.0, smoothstep(0.82, 1.08, length(vec2(p.x / 1.65, (p.y + 0.62) / 0.98))));
  if (uCopy.z > uCopy.x) {
    float dd = min(min(fc.x - uCopy.x, uCopy.z - fc.x),
                   min(fc.y - uCopy.y, uCopy.w - fc.y));
    mask *= mix(1.0, 0.06, smoothstep(-uFeather, uFeather, dd));
  }

  outColor = vec4(premul * mask, alpha * mask);
}`;

const VS_TOKEN = /* glsl */ `#version 300 es
precision highp float;

layout(location=0) in vec4 aOrbit; // radius, angle0, height, half-width
layout(location=1) in vec4 aGlyph; // glyph, alpha, seed, lag (s)

uniform float uTime;
uniform vec2 uRes;
uniform vec2 uEye;
uniform float uEyeR;
uniform mat3 uTilt;
uniform vec3 uCamPos;
uniform vec3 uCamRight;
uniform vec3 uCamUp;
uniform vec3 uCamFwd;
uniform float uFocal;
uniform vec2 uPtr;
uniform float uPtrOn;

out vec2 vUV;
flat out float vGlyph;
out float vAlpha;

void main() {
  float r = aOrbit.x;
  float om = clamp(2.75 / (r + 0.55), 0.32, 2.15);
  float th = aOrbit.y + om * (uTime - aGlyph.w);
  float h = aOrbit.z + 0.2 * sin(uTime * 0.42 + aGlyph.z * 6.2831);
  vec3 local = vec3(r * cos(th), h, r * sin(th));
  vec3 w = uTilt * local;
  vec3 rel = w - uCamPos;
  float vz = dot(rel, uCamFwd);
  if (vz < 0.5) { gl_Position = vec4(3.0, 3.0, 0.0, 1.0); return; }
  float inv = uFocal / vz;
  vec2 p = vec2(dot(rel, uCamRight), dot(rel, uCamUp)) * inv;

  // the cursor's gust pushes the token aside, like the ink
  vec2 pd = p - (uPtr - uEye) / uEyeR;
  float pg = exp(-dot(pd, pd) * 0.6) * uPtrOn;
  p += (pd / (length(pd) + 0.0001)) * pg * 0.22;

  vec2 px = uEye + p * uEyeR;
  float size = aOrbit.w * inv;
  vec2 corner = vec2(float(gl_VertexID & 1), float((gl_VertexID >> 1) & 1));
  vec2 off = vec2(corner.x - 0.5, 0.5 - corner.y) * vec2(2.0 * size, size) * uEyeR;
  gl_Position = vec4((px + off) / uRes * 2.0 - 1.0, 0.0, 1.0);
  vUV = corner;
  vGlyph = aGlyph.x;
  vAlpha = aGlyph.y * (0.72 + 0.28 * sin(uTime * 0.8 + aGlyph.z * 21.0));
}`;

const FS_TOKEN = /* glsl */ `#version 300 es
precision highp float;

uniform sampler2D uAtlas;
uniform vec2 uEye;
uniform float uEyeR;
uniform vec4 uCopy;
uniform float uFeather;

in vec2 vUV;
flat in float vGlyph;
in float vAlpha;
out vec4 outColor;

void main() {
  float cx = mod(vGlyph, ${CODE_COLS}.0);
  float cy = floor(vGlyph / ${CODE_COLS}.0);
  vec2 uv = (vec2(cx, cy) + vUV) / vec2(${CODE_COLS}.0, ${CODE_ROWS}.0);
  vec4 tex = texture(uAtlas, uv);
  float a = tex.a * clamp(vAlpha, 0.0, 1.0);

  vec2 p = (gl_FragCoord.xy - uEye) / uEyeR;
  a *= smoothstep(1.04, 1.3, length(p));
  a *= mix(0.05, 1.0, smoothstep(0.82, 1.08, length(vec2(p.x / 1.65, (p.y + 0.62) / 0.98))));
  if (uCopy.z > uCopy.x) {
    float dd = min(min(gl_FragCoord.x - uCopy.x, uCopy.z - gl_FragCoord.x),
                   min(gl_FragCoord.y - uCopy.y, uCopy.w - gl_FragCoord.y));
    a *= mix(1.0, 0.06, smoothstep(-uFeather, uFeather, dd));
  }
  if (a < 0.004) discard;
  outColor = vec4(tex.rgb * a, a);
}`;

/* ————— small vector / matrix helpers (row-major) ————— */

type V3 = [number, number, number];
type M3 = [number, number, number, number, number, number, number, number, number];

const dot3 = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm3 = (a: V3): V3 => {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
const cross3 = (a: V3, b: V3): V3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];

const rotX = (a: number): M3 => {
  const c = Math.cos(a), s = Math.sin(a);
  return [1, 0, 0, 0, c, -s, 0, s, c];
};
const rotZ = (a: number): M3 => {
  const c = Math.cos(a), s = Math.sin(a);
  return [c, -s, 0, s, c, 0, 0, 0, 1];
};
const mul3 = (a: M3, b: M3): M3 => {
  const o = new Array(9).fill(0) as M3;
  for (let r = 0; r < 3; r++)
    for (let c = 0; c < 3; c++)
      o[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c];
  return o;
};
/** column-major array for uniformMatrix3fv */
const col3 = (m: M3) => [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];

/* ————— tiny WebGL2 helpers ————— */

function compile(gl: WebGL2RenderingContext, type: number, src: string) {
  const sh = gl.createShader(type)!;
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh);
    gl.deleteShader(sh);
    throw new Error('shader compile: ' + log);
  }
  return sh;
}

function link(gl: WebGL2RenderingContext, vs: string, fs: string) {
  const p = gl.createProgram()!;
  const v = compile(gl, gl.VERTEX_SHADER, vs);
  const f = compile(gl, gl.FRAGMENT_SHADER, fs);
  gl.attachShader(p, v);
  gl.attachShader(p, f);
  gl.linkProgram(p);
  gl.deleteShader(v);
  gl.deleteShader(f);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    throw new Error('program link: ' + gl.getProgramInfoLog(p));
  }
  return p;
}

/** 256² tileable value noise, four octaves in the four channels. */
function makeNoiseTexture(gl: WebGL2RenderingContext): WebGLTexture {
  const N = 256;
  const data = new Uint8Array(N * N * 4);
  let seed = 0x9e3779b9;
  const rnd = () => {
    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
    return (seed >>> 0) / 4294967296;
  };
  const lattice = [4, 8, 16, 32];
  for (let ch = 0; ch < 4; ch++) {
    const L = lattice[ch];
    const grid = new Float32Array(L * L);
    for (let i = 0; i < L * L; i++) grid[i] = rnd();
    for (let y = 0; y < N; y++) {
      const fy = (y / N) * L;
      const y0 = Math.floor(fy) % L, y1 = (y0 + 1) % L;
      const ty = smooth(fy - Math.floor(fy));
      for (let x = 0; x < N; x++) {
        const fx = (x / N) * L;
        const x0 = Math.floor(fx) % L, x1 = (x0 + 1) % L;
        const tx = smooth(fx - Math.floor(fx));
        const a = grid[y0 * L + x0] + (grid[y0 * L + x1] - grid[y0 * L + x0]) * tx;
        const b = grid[y1 * L + x0] + (grid[y1 * L + x1] - grid[y1 * L + x0]) * tx;
        data[(y * N + x) * 4 + ch] = Math.round((a + (b - a) * ty) * 255);
      }
    }
  }
  const tex = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, N, N, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  return tex;
}

/* ————— the engine ————— */

export class Storm {
  private el: HTMLElement;
  private groundC!: HTMLCanvasElement;
  private stormC!: HTMLCanvasElement;
  private medalEl!: HTMLElement;
  private copyEl!: HTMLElement;
  private marginaliaEl!: HTMLElement;

  private reduced: boolean;
  private theme: 'light' | 'dark' =
    document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  private pal: PaperPal = PAPERS[this.theme];
  private ink: InkPal = INK[this.theme];

  /* sizing */
  private w = 0; private h = 0; private W = 0; private H = 0;
  private dpr = 1;
  private narrow = false;
  private heroDocTop = 0;
  private eyeCss = { x: 0, y: 0 };
  private eyeR = 80;
  private copyRect: [number, number, number, number] = [0, 0, 0, 0];
  private feather = 80;

  /* gl */
  private gl: WebGL2RenderingContext | null = null;
  private vortexProg: WebGLProgram | null = null;
  private tokenProg: WebGLProgram | null = null;
  private emptyVao: WebGLVertexArrayObject | null = null;
  private tokenVao: WebGLVertexArrayObject | null = null;
  private tokenBuf: WebGLBuffer | null = null;
  private noiseTex: WebGLTexture | null = null;
  private atlasTex: WebGLTexture | null = null;
  private atlasCanvas: HTMLCanvasElement | null = null;
  private tokenCount = 0;
  private uV: Record<string, WebGLUniformLocation | null> = {};
  private uT: Record<string, WebGLUniformLocation | null> = {};

  /* tokens (agents) */
  private n = 0;
  private tokens: Float32Array | null = null;

  /* interaction */
  private ptrNdc = { x: -2, y: -2 };
  private ptrIn = false;
  private yawE = 0; private pitchE = 0;

  /* clocks / phases */
  private simT = 0;
  private raf = 0; private running = false;
  private visible = true;
  private jsMs = 0; private renderMs = 0; private fps = 0;
  private frames = 0; private fpsT = 0; private frameMs = 0;

  private io?: IntersectionObserver; private mo?: MutationObserver; private ro?: ResizeObserver;
  private disposed = false;
  private resizeTimer = 0;
  private lastT = 0;
  private liveEase = 0;
  private live = false;

  constructor(el: HTMLElement) {
    this.el = el;
    this.reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const q = <T extends HTMLElement>(s: string) => el.querySelector<T>(s)!;
    this.groundC = q<HTMLCanvasElement>('.hero-ground');
    this.stormC = q<HTMLCanvasElement>('.hero-storm');
    this.medalEl = q('.hero-medal');
    this.marginaliaEl = q('.hero-marginalia');
    this.copyEl = q('.hero-copy');

    // A handhold for verifying the plate from the console.
    (window as unknown as Record<string, unknown>).__heroStorm = this;

    this.grade();
    try {
      this.measure();
      this.buildGL();
      this.buildTokens();
      this.buildAtlas();
      this.buildPaper();
    } catch (err) {
      // No WebGL2: the vellum, the HTML medallion and the copy stay as
      // the plate — the page never breaks on a missing context.
      console.info('[hero] no WebGL, keeping the still sheet', err);
      this.gl = null;
      this.stormC.style.display = 'none';
      return;
    }
    this.wire();

    if (this.reduced) {
      this.still();
    } else {
      this.start();
    }
  }

  /* ————— device grade: how many agents ————— */

  private grade() {
    const lowCore = (navigator.hardwareConcurrency || 8) <= 4;
    this.narrow = window.innerWidth < 760 || matchMedia('(pointer: coarse)').matches;
    this.n = this.narrow || lowCore ? AGENTS_NARROW : AGENTS_WIDE;
  }

  /* ————— sizing ————— */

  private measure() {
    const rect = this.el.getBoundingClientRect();
    this.w = rect.width; this.h = rect.height;
    this.narrow = this.w < 760;
    this.dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    if (this.w * this.dpr > 2200) this.dpr = 2200 / this.w;
    this.W = Math.max(2, Math.round(this.w * this.dpr));
    this.H = Math.max(2, Math.round(this.h * this.dpr));
    this.heroDocTop = rect.top + window.scrollY;
    this.groundC.width = this.W;
    this.groundC.height = this.H;
    this.stormC.width = this.W;
    this.stormC.height = this.H;

    // the eye is where the HTML medallion sits: its CSS position is the truth
    this.eyeCss.x = this.medalEl.offsetLeft;
    this.eyeCss.y = this.medalEl.offsetTop;
    const disc = this.el.querySelector<HTMLElement>('.medal-disc');
    this.eyeR = Math.max(20, (disc?.offsetWidth ?? 150) / 2);

    // the copy block is a quiet zone: anything drawn behind it washes out
    const cr = this.copyEl.getBoundingClientRect();
    const pad = 42;
    this.copyRect = [
      Math.round((cr.left - rect.left - pad) * this.dpr),
      Math.round(this.H - (cr.bottom - rect.top + pad) * this.dpr),
      Math.round((cr.right - rect.left + pad) * this.dpr),
      Math.round(this.H - (cr.top - rect.top - pad) * this.dpr),
    ];
    this.feather = 78 * this.dpr;
  }

  private buildPaper() {
    const ctx = this.groundC.getContext('2d')!;
    drawPaper(ctx, this.W, this.H, this.pal);
  }

  /* ————— the gl plate ————— */

  private buildGL() {
    const debugGL = new URLSearchParams(location.search).has('hero-debug-gl');
    const gl = this.stormC.getContext('webgl2', {
      alpha: true,
      antialias: true,
      premultipliedAlpha: true,
      preserveDrawingBuffer: debugGL,
      powerPreference: 'high-performance',
    });
    if (!gl) throw new Error('no WebGL2');
    this.gl = gl;

    this.vortexProg = link(gl, VS_FULL, FS_VORTEX);
    this.tokenProg = link(gl, VS_TOKEN, FS_TOKEN);

    for (const k of [
      'uRes', 'uEye', 'uEyeR', 'uTime', 'uDiskInv', 'uReach', 'uCopy',
      'uFeather', 'uInk', 'uAccent', 'uPtr', 'uPtrOn', 'uNoise',
    ]) this.uV[k] = gl.getUniformLocation(this.vortexProg, k);
    for (const k of [
      'uTime', 'uRes', 'uEye', 'uEyeR', 'uTilt', 'uCamPos', 'uCamRight',
      'uCamUp', 'uCamFwd', 'uFocal', 'uPtr', 'uPtrOn', 'uAtlas', 'uCopy', 'uFeather',
    ]) this.uT[k] = gl.getUniformLocation(this.tokenProg, k);

    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.clearColor(0, 0, 0, 0);

    this.emptyVao = gl.createVertexArray();
    this.tokenVao = gl.createVertexArray();
    this.tokenBuf = gl.createBuffer();
    this.noiseTex = makeNoiseTexture(gl);
  }

  private buildAtlas() {
    const gl = this.gl!;
    if (!this.atlasTex) {
      this.atlasTex = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, this.atlasTex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    }
    this.atlasCanvas = buildCodeAtlas(this.pal).canvas;
    gl.bindTexture(gl.TEXTURE_2D, this.atlasTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.atlasCanvas);
    gl.generateMipmap(gl.TEXTURE_2D);
  }

  /* ————— spawn the agents: one token per orbit, plus two lagged ghosts ————— */

  private buildTokens() {
    const n = this.n;
    const count = n * TRAILS;
    this.tokenCount = count;
    const arr = new Float32Array(count * 8);

    // how far the storm reaches on this screen (disk radii, eye radii)
    const aspect = this.w / Math.max(1, this.h);
    const reach = Math.min(8.4, Math.max(4.6, 0.62 * Math.hypot(this.w, this.h) / 2 / this.eyeR));
    const RMAX = reach;

    let k = 0;
    for (let i = 0; i < n; i++) {
      const r = 1.4 + Math.pow(Math.random(), 1.6) * (RMAX - 1.4);
      const a0 = Math.random() * TAU;
      const wall = Math.exp(-Math.pow((r - 2.1) / 1.5, 2));
      const hgt = (Math.random() - 0.5) * (0.5 + 1.9 * wall);
      const size = 0.15 + Math.random() * 0.1;
      const glyph = pickToken(Math.random(), 0.14);
      const seed = Math.random();
      const alpha = 0.7 + Math.random() * 0.3;

      for (let j = 0; j < TRAILS; j++) {
        const o = k * 8;
        arr[o] = r;
        arr[o + 1] = a0;
        arr[o + 2] = hgt;
        arr[o + 3] = size * (1 - j * 0.06);
        arr[o + 4] = glyph;
        arr[o + 5] = alpha * (j === 0 ? 1 : j === 1 ? 0.32 : 0.12);
        arr[o + 6] = seed;
        arr[o + 7] = j * 0.33; // lag in seconds
        k++;
      }
    }
    this.tokens = arr;

    const gl = this.gl!;
    gl.bindVertexArray(this.tokenVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.tokenBuf);
    gl.bufferData(gl.ARRAY_BUFFER, arr, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 32, 0);
    gl.vertexAttribDivisor(0, 1);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 32, 16);
    gl.vertexAttribDivisor(1, 1);
    gl.bindVertexArray(null);
  }

  /* ————— wiring ————— */

  private wire() {
    const el = this.el;
    el.addEventListener('pointermove', this.onPtr);
    el.addEventListener('pointerleave', this.onLeave);

    // pause fully offscreen and on hidden tabs
    if (!this.reduced) {
      this.io = new IntersectionObserver((es) => {
        this.visible = es[0].isIntersecting;
        this.sync();
      }, { rootMargin: '120px' });
      this.io.observe(el);
      document.addEventListener('visibilitychange', this.onVis);
    }

    // candlelight: rebuild the pens when the theme turns
    this.mo = new MutationObserver(this.onTheme);
    this.mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

    this.ro = new ResizeObserver(() => {
      clearTimeout(this.resizeTimer);
      this.resizeTimer = window.setTimeout(() => {
        if (this.disposed) return;
        this.measure();
        this.buildPaper();
        if (this.reduced) this.still();
      }, 220);
    });
    this.ro.observe(el);

    // the mono font swaps in late: redraw the token atlas then
    document.fonts?.ready.then(() => {
      if (this.disposed || !this.gl) return;
      this.buildAtlas();
      if (this.reduced) this.still();
    });

    // plain MPA navigation (no ClientRouter in Base.astro): tear down on pagehide
    window.addEventListener('pagehide', this.dispose);
  }

  private onPtr = (e: PointerEvent) => {
    const top = this.heroDocTop - window.scrollY;
    this.ptrNdc.x = (e.clientX / this.w) * 2 - 1;
    this.ptrNdc.y = -(((e.clientY - top) / this.h) * 2 - 1);
    this.ptrIn = true;
  };

  private onLeave = () => {
    this.ptrIn = false;
  };

  private onVis = () => this.sync();

  private onTheme = () => {
    const t = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
    if (t === this.theme || !this.gl) return;
    this.theme = t;
    this.pal = PAPERS[t];
    this.ink = INK[t];
    this.buildPaper();
    this.buildAtlas();
    if (this.reduced) this.still();
  };

  /* ————— the loop ————— */

  private sync() {
    const active = this.visible && !document.hidden && !this.reduced;
    if (active && !this.running) {
      this.running = true;
      this.raf = requestAnimationFrame(this.tick);
    } else if (!active && this.running) {
      this.running = false;
      cancelAnimationFrame(this.raf);
    }
  }

  private start() {
    this.running = true;
    this.raf = requestAnimationFrame(this.tick);
  }

  private tick = (now: number) => {
    if (!this.running || this.disposed) return;
    const wall = now * 0.001;
    let dt = wall - this.lastT;
    this.lastT = wall;
    if (dt <= 0 || dt > 0.25) dt = 0.016;
    dt = Math.min(dt, 0.05);
    const t0 = performance.now();

    this.simT += dt;

    this.stepCamera(dt);

    const r0 = performance.now();
    this.draw();
    const rm = performance.now() - r0;
    this.renderMs = this.renderMs ? this.renderMs * 0.92 + rm * 0.08 : rm;
    const js = performance.now() - t0 - rm;
    this.jsMs = this.jsMs ? this.jsMs * 0.92 + js * 0.08 : js;
    this.frameMs = this.frameMs ? this.frameMs * 0.92 + (performance.now() - t0) * 0.08 : performance.now() - t0;

    this.frames++;
    if (wall - this.fpsT >= 1) {
      this.fps = this.frames / (wall - this.fpsT);
      this.frames = 0;
      this.fpsT = wall;
    }

    this.scrollFade();

    // the storm fades in over its first ~1.1s of life
    if (this.live) this.liveEase = Math.min(1, this.liveEase + dt * 0.9);
    this.stormC.style.opacity = (this.liveEase * this.fadeK()).toFixed(3);

    this.raf = requestAnimationFrame(this.tick);
  };

  /* ————— camera: eased pointer parallax, the precessing disk ————— */

  private diskInv: [number, number, number, number] = [1, 0, 0, 1];
  private tiltM: M3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  private camPos: V3 = [0, 0, 17.5];
  private camRight: V3 = [1, 0, 0];
  private camUp: V3 = [0, 1, 0];
  private camFwd: V3 = [0, 0, -1];
  private focal = 17.5;
  private reach = 8;

  private stepCamera(dt: number) {
    const k = 1 - Math.exp(-dt * 3.4);
    const px = this.ptrIn ? clamp(this.ptrNdc.x, -1, 1) : 0;
    const py = this.ptrIn ? clamp(this.ptrNdc.y, -1, 1) : 0;
    this.yawE += (px * 0.085 - this.yawE) * k;
    this.pitchE += (py * 0.05 - this.pitchE) * k;

    const el = ELEVATION + this.pitchE;
    const az = this.yawE;
    const D = this.narrow ? 21 : 17.5;
    this.focal = D;
    this.camPos = [
      D * Math.cos(el) * Math.sin(az),
      D * Math.sin(el),
      D * Math.cos(el) * Math.cos(az),
    ];
    const fwd = norm3([-this.camPos[0], -this.camPos[1], -this.camPos[2]]);
    const right = norm3(cross3(fwd, [0, 1, 0]));
    const up = cross3(right, fwd);
    this.camFwd = fwd;
    this.camRight = right;
    this.camUp = up;

    const ph = this.simT * 0.063 + 2.2;
    this.tiltM = mul3(rotX(TILT * Math.cos(ph)), rotZ(TILT * Math.sin(ph)));

    // the disk's linear map to the screen (ignoring perspective):
    // p = A · (disk x, disk z)
    const T = this.tiltM;
    const c0: V3 = [T[0], T[3], T[6]];
    const c2: V3 = [T[2], T[5], T[8]];
    const a00 = dot3(c0, right), a01 = dot3(c2, right);
    const a10 = dot3(c0, up), a11 = dot3(c2, up);
    const det = a00 * a11 - a01 * a10 || 1e-6;
    this.diskInv = [a11 / det, -a01 / det, -a10 / det, a00 / det];

    // how far the disk reaches on this screen
    const hw = this.w / 2 / this.eyeR, hh = this.h / 2 / this.eyeR;
    const ex = this.eyeCss.x / this.eyeR, ey = (this.h - this.eyeCss.y) / this.eyeR;
    let reach = 0;
    for (const [cx, cy] of [[0, 0], [this.w / this.eyeR, 0], [0, this.h / this.eyeR], [this.w / this.eyeR, this.h / this.eyeR]]) {
      const dx = cx - ex, dy = cy - ey;
      const qx = this.diskInv[0] * dx + this.diskInv[2] * dy;
      const qy = this.diskInv[1] * dx + this.diskInv[3] * dy;
      reach = Math.max(reach, Math.hypot(qx, qy));
    }
    this.reach = Math.max(reach, 3.5);
    void hw; void hh;
  }

  /* ————— draw ————— */

  private draw() {
    const gl = this.gl!;
    const { W, H, dpr } = this;

    gl.viewport(0, 0, W, H);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);

    const eyeX = this.eyeCss.x * dpr;
    const eyeY = H - this.eyeCss.y * dpr;
    const eyeR = this.eyeR * dpr;
    const ptrX = this.ptrIn ? this.ptrX * dpr : -9999;
    const ptrY = this.ptrIn ? H - this.ptrY * dpr : -9999;
    const ptrOn = this.ptrIn ? 1 : 0;

    /* — the vortex — */
    gl.useProgram(this.vortexProg);
    gl.bindVertexArray(this.emptyVao);
    gl.uniform2f(this.uV.uRes, W, H);
    gl.uniform2f(this.uV.uEye, eyeX, eyeY);
    gl.uniform1f(this.uV.uEyeR, eyeR);
    gl.uniform1f(this.uV.uTime, this.simT);
    // diskInv is row-major; WebGL wants columns
    gl.uniformMatrix2fv(this.uV.uDiskInv, false, [
      this.diskInv[0], this.diskInv[2], this.diskInv[1], this.diskInv[3],
    ]);
    gl.uniform1f(this.uV.uReach, this.reach);
    gl.uniform4f(this.uV.uCopy, this.copyRect[0], this.copyRect[1], this.copyRect[2], this.copyRect[3]);
    gl.uniform1f(this.uV.uFeather, this.feather);
    gl.uniform3fv(this.uV.uInk, this.ink.ink);
    gl.uniform3fv(this.uV.uAccent, this.ink.accent);
    gl.uniform2f(this.uV.uPtr, ptrX, ptrY);
    gl.uniform1f(this.uV.uPtrOn, ptrOn);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.noiseTex);
    gl.uniform1i(this.uV.uNoise, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    /* — the agents' written tokens — */
    gl.useProgram(this.tokenProg);
    gl.bindVertexArray(this.tokenVao);
    gl.uniform1f(this.uT.uTime, this.simT);
    gl.uniform2f(this.uT.uRes, W, H);
    gl.uniform2f(this.uT.uEye, eyeX, eyeY);
    gl.uniform1f(this.uT.uEyeR, eyeR);
    gl.uniformMatrix3fv(this.uT.uTilt, false, col3(this.tiltM));
    gl.uniform3fv(this.uT.uCamPos, this.camPos);
    gl.uniform3fv(this.uT.uCamRight, this.camRight);
    gl.uniform3fv(this.uT.uCamUp, this.camUp);
    gl.uniform3fv(this.uT.uCamFwd, this.camFwd);
    gl.uniform1f(this.uT.uFocal, this.focal);
    gl.uniform2f(this.uT.uPtr, ptrX, ptrY);
    gl.uniform1f(this.uT.uPtrOn, ptrOn);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.atlasTex);
    gl.uniform1i(this.uT.uAtlas, 1);
    gl.uniform4f(this.uT.uCopy, this.copyRect[0], this.copyRect[1], this.copyRect[2], this.copyRect[3]);
    gl.uniform1f(this.uT.uFeather, this.feather);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.tokenCount);
    gl.bindVertexArray(null);

    if (!this.live) {
      this.live = true;
      this.el.dataset.stormLive = '1';
    }
  }

  /** The sheet recedes as the page scrolls past it, as the old plate
      did — each layer at its own lag, never a hard cut. */
  private scrollFade() {
    const scroll = Math.min(window.scrollY, this.h);
    const prog = clamp((scroll - this.h * 0.12) / (this.h * 0.72), 0, 1);
    const fade = 1 - prog * prog;
    const px = this.yawE * 26, py = this.pitchE * 18;
    this.groundC.style.transform =
      `translate3d(${(px * 0.35).toFixed(1)}px,${(scroll * 0.05 + py * 0.35).toFixed(1)}px,0)`;
    this.groundC.style.opacity = fade.toFixed(3);
    this.stormC.style.transform =
      `translate3d(${px.toFixed(1)}px,${(scroll * 0.14 + py).toFixed(1)}px,0)`;
    // the eye rides with the storm layer so the medallion never drifts off it
    this.medalEl.style.transform =
      `translate(-50%,-50%) translate3d(${px.toFixed(1)}px,${(scroll * 0.14 + py).toFixed(1)}px,0)`;
    this.medalEl.style.opacity = fade.toFixed(3);
    this.marginaliaEl.style.transform =
      `translate3d(${(px * 0.7).toFixed(1)}px,${(scroll * 0.12 + py * 0.7).toFixed(1)}px,0)`;
    this.marginaliaEl.style.opacity = fade.toFixed(3);
    this.copyEl.style.transform =
      `translate3d(${(px * 0.35).toFixed(1)}px,${(scroll * 0.24 + py * 0.35).toFixed(1)}px,0)`;
    this.copyEl.style.opacity = fade.toFixed(3);
  }

  private fadeK() {
    const scroll = Math.min(window.scrollY, this.h);
    const prog = clamp((scroll - this.h * 0.12) / (this.h * 0.72), 0, 1);
    return 1 - prog * prog;
  }

  /* ————— the still plate (reduced motion) ————— */

  private still() {
    if (!this.gl) return;
    this.simT = 6;
    this.stepCamera(0.016);
    this.draw();
    this.stormC.style.opacity = this.fadeK().toFixed(3);
    this.liveEase = 1;
  }

  /* ————— lifecycle ————— */

  dispose = () => {
    if (this.disposed) return;
    this.disposed = true;
    this.running = false;
    cancelAnimationFrame(this.raf);
    this.io?.disconnect();
    this.mo?.disconnect();
    this.ro?.disconnect();
    this.el.removeEventListener('pointermove', this.onPtr);
    this.el.removeEventListener('pointerleave', this.onLeave);
    document.removeEventListener('visibilitychange', this.onVis);
    window.removeEventListener('pagehide', this.dispose);
    const gl = this.gl;
    if (gl) {
      gl.deleteProgram(this.vortexProg);
      gl.deleteProgram(this.tokenProg);
      gl.deleteBuffer(this.tokenBuf);
      gl.deleteVertexArray(this.emptyVao);
      gl.deleteVertexArray(this.tokenVao);
      gl.deleteTexture(this.noiseTex);
      gl.deleteTexture(this.atlasTex);
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
    this.gl = null;
  };

  /** Verification handle, from the console or a Playwright probe. */
  metrics() {
    return {
      agents: this.n,
      tokens: this.tokenCount,
      fps: +this.fps.toFixed(1),
      frameMs: +this.frameMs.toFixed(2),
      jsMs: +this.jsMs.toFixed(2),
      renderMs: +this.renderMs.toFixed(2),
      live: this.live,
      reduced: this.reduced,
    };
  }
}

/* ————— mount ————— */

/* Back/forward cache: pagehide disposed the storm and lost its WebGL
   context, and a restored page runs no scripts. Remount on a restored
   pageshow, on a fresh canvas (a lost context cannot be reused). */
let restoreBound = false;
const onRestore = (e: PageTransitionEvent) => {
  if (!e.persisted) return;
  const el = document.querySelector<HTMLElement>('[data-hero-swarm]');
  if (!el) return;
  const old = el.querySelector<HTMLCanvasElement>('.hero-storm');
  if (old) {
    const fresh = old.cloneNode(false) as HTMLCanvasElement;
    fresh.removeAttribute('style');
    old.replaceWith(fresh);
  }
  delete el.dataset.stormMounted;
  delete el.dataset.stormLive;
  mountHeroStorm();
};

export function mountHeroStorm() {
  if (!restoreBound) {
    restoreBound = true;
    window.addEventListener('pageshow', onRestore);
  }
  const el = document.querySelector<HTMLElement>('[data-hero-swarm]');
  if (!el || el.dataset.stormMounted) return;
  el.dataset.stormMounted = '1';
  // hold the boot until the mono font is in (it draws the code), but
  // never longer than a beat: the vellum and copy are already up.
  const go = () => new Storm(el);
  const fonts = (document as Document & { fonts?: FontFaceSet }).fonts;
  if (fonts?.ready) {
    let started = false;
    const once = () => { if (!started) { started = true; go(); } };
    fonts.ready.then(once);
    setTimeout(once, 350);
  } else {
    go();
  }
}
