/*
 * HERO NETWORK — the renderer.
 *
 * One 2D canvas, one clock, one physical law. Everything on the plate is a
 * pure function of the clock `t` (seconds since the hero was first visible):
 *
 *   0 .. buildEnd     nodes ink in; 51 wires draw one after another, each
 *                     starting a stream of ink pulses the moment it is done
 *    buildEnd ..      labels fade; hold (~5 s) with pulses still running
 *    holdEnd ..       the grand vortex (24 s, slow motion): the figure is picked up, opens
 *                     out and is carried left and up across the plate, turning
 *                     far round the portrait, shearing, stretching its wires
 *                     into long arcs; the swarm ignites, blooms past its
 *                     resting radius and spins up on the same flow; the wires
 *                     break and dissolve, nodes soften into dots, the bloom
 *                     settles and the figure is reeled into its ringlets
 *    vortexEnd ..     settled swarm: all dots (the 13 node-dots included)
 *                     orbit under omegaForRadius, uneven ringlets breathe and
 *                     drift, stray grains cross the gaps, threads come and go.
 *
 * The build and hold are cheap (13 nodes, 51 wires, ~80 pulses). The swarm is
 * 5,400 stipple dots drawn through 16 batched paths (8 ink levels x 2 inks),
 * so the settled plate stays inside a frame even at DPR 2.
 *
 * All visuals, clock and policy live here; geometry lives in scene.ts and the
 * vellum backdrop in paper.ts. No dependencies.
 */

import {
  buildScene,
  clamp,
  easeOutCubic,
  lerp,
  omegaForRadius,
  PALETTES,
  rgba,
  smoothstep,
  TAU,
  TIMELINE,
  type InkPalette,
  type NodeLayout,
  type SceneConfig,
  type ThemeName,
  type Wire,
} from "./scene";
import { paintPaper } from "./paper";

/* ————————————————————————————————————————————————
   Public debug surface
   ———————————————————————————————————————————————— */

export type HeroPhase = "build" | "hold" | "vortex" | "swarm" | "still";

export interface HeroMetrics {
  mounted: boolean;
  phase: HeroPhase;
  elapsed: number;
  buildEnd: number;
  holdEnd: number;
  vortexEnd: number;
  nodes: number;
  wires: number;
  /** swarm dots only (without the 13 node-dots) */
  swirlDots: number;
  /** the 13 (or 5 compact) node-dots that persist in the swarm */
  nodeDots: number;
  /** swirlDots + nodeDots */
  totalDots: number;
  threads: number;
  compact: boolean;
  reducedMotion: boolean;
  theme: ThemeName;
  dpr: number;
  width: number;
  height: number;
  running: boolean;
  visible: boolean;
  paused: boolean;
  /** frames actually drawn since mount */
  frames: number;
  /** frames per second, measured from rAF deltas */
  fps: number;
  /** smoothed JS + canvas draw cost per frame, ms */
  frameMs: number;
  lastFrameMs: number;
  /** nodes that have fully joined the swarm (0 before, all after) */
  joinedNodes: number;
  /** nodes currently carrying a visible dot */
  nodeDotMarks: number;
  /** hair-thin threads visible in the last drawn frame */
  threadsShown: number;
  /** vortex progress 0..1 (0 before release, 1 once joined) */
  vortexProgress: number;
  /** swirl radial bloom at the current time (1 = resting radius, peaks ~1.27) */
  swirlScale: number;
  /** current displacement of the figure's centre from its resting layout, px */
  figureSweep: { x: number; y: number };
  /** shared vortex flow rate at the current time (1 = resting swirl speed) */
  flowRate: number;
  /** flow-clock seconds elapsed since the vortex began (slower than real time) */
  flowAdvance: number;
  /** canvas opacity currently applied (reveal * scroll fade) */
  webOpacity: number;
  scrollFade: number;
  pointer: { x: number; y: number };
}

export interface NodeDotSample {
  id: string;
  x: number;
  y: number;
  r: number;
  alpha: number;
  /** 0..1: how far the glyph has softened into its dot */
  join: number;
  /** true once the dot rides the swirl bands (vortex complete) */
  settled: boolean;
}

export interface HeroNetworkDebug {
  mounted: true;
  metrics(): HeroMetrics;
  /** freeze the clock at `seconds` (deterministic screenshots) */
  seek(seconds: number): void;
  play(): void;
  pause(): void;
  restart(): void;
  dispose(): void;
  /** draw `frames` frames sequentially from `start` and report draw cost */
  bench(frames?: number, start?: number): {
    frames: number;
    start: number;
    avgMs: number;
    p50Ms: number;
    p95Ms: number;
    maxMs: number;
    dots: number;
  };
  /** last drawn state of the node-dots (empty before they soften) */
  nodeDots(): NodeDotSample[];
  /** current screen position of every node mark from the last draw */
  nodePositions(): { id: string; x: number; y: number; glyph: number; dot: number }[];
  timeline: typeof TIMELINE;
}

declare global {
  interface Window {
    __heroNetwork?: HeroNetworkDebug | null;
  }
}

/* ————————————————————————————————————————————————
   The vortex choreography (p = fraction of the 4.8 s vortex)
   ———————————————————————————————————————————————— */

const VORTEX_PRE_ANGLE = 0.016; // rad of lean in the 2 s before the figure lets go
const VORTEX_PRE_DRIFT_PX = 8; // px the figure leans left before release
const RADIAL_START = 0.34;
const RADIAL_END = 0.97;
const DRIFT_RISE_END = 0.4;
const DRIFT_FALL_START = 0.6;
const DRIFT_FALL_END = 0.985;
const DRIFT_ARC = 0.28; // extra lift while the figure swings out left
const ADVECT_DESKTOP = 1.0; // rad the whole figure is carried round the portrait
const ADVECT_COMPACT = 0.6;
const ADVECT_START = 0.03;
const ADVECT_SPAN = 0.92;
const EXPAND_DESKTOP = 0.15; // the figure opens up before the vortex draws it in
const EXPAND_COMPACT = 0.1;
/* Shared vortex flow rate, relative to the resting swirl's speed. The slowed
   vortex opens nearly still, eases up through the sweep and bloom, then
   accelerates into the resting spin as the figure joins — ending at exactly
   1x so the hand-off to the eternal swirl is seamless. */
const FLOW_START_DESKTOP = 0.08;
const FLOW_MID_DESKTOP = 0.42;
const FLOW_START_COMPACT = 0.12;
const FLOW_MID_COMPACT = 0.4;
const BLOOM_BASE = 0.8; // the pre-echo ring sits tight around the portrait
const BLOOM_PEAK = 1.27; // then the vortex blooms past its resting radius
const BLOOM_UP_END = 0.38;
const BLOOM_DOWN_START = 0.5;
const REVEAL_RAMP = 0.32;
const REVEAL_STAGGER = 0.16;
const PRE_REVEAL = 0.18;

/** Fraction of the view-plane radius that has become the tilted swirl. */
const radialEase = (p: number): number => smoothstep(RADIAL_START, RADIAL_END, p);

/** Leftward/upward swing of the whole figure; 0 at release, peak ~p=.46, 0 at join. */
const driftMain = (p: number): number =>
  smoothstep(0, DRIFT_RISE_END, p) * (1 - smoothstep(DRIFT_FALL_START, DRIFT_FALL_END, p));

/** The figure opens outward a little as the vortex picks it up. */
const expandAt = (p: number, compact: boolean): number =>
  1 + (compact ? EXPAND_COMPACT : EXPAND_DESKTOP) * Math.sin(Math.PI * clamp(p / 0.55, 0, 1));

/** Swirl radial bloom: tight, huge, then settling to its resting radius. */
const bloomAt = (p: number): number =>
  BLOOM_BASE +
  (BLOOM_PEAK - BLOOM_BASE) * smoothstep(0, BLOOM_UP_END, p) -
  (BLOOM_PEAK - 1) * smoothstep(BLOOM_DOWN_START, 1, p);

/** Angular advection of the whole figure (rad) + its derivative w.r.t. p. */
const advectRate = (p: number, compact: boolean): number => {
  const u = clamp((p - ADVECT_START) / ADVECT_SPAN, 0, 1);
  return ((compact ? ADVECT_COMPACT : ADVECT_DESKTOP) * 6 * u * (1 - u)) / ADVECT_SPAN;
};

/** Shared vortex flow rate (x resting speed) at vortex progress p. */
const flowRateAt = (p: number, compact: boolean): number => {
  const start = compact ? FLOW_START_COMPACT : FLOW_START_DESKTOP;
  const mid = compact ? FLOW_MID_COMPACT : FLOW_MID_DESKTOP;
  return (
    start +
    (mid - start) * smoothstep(0.05, 0.5, p) +
    (1 - mid) * smoothstep(0.55, 0.99, p)
  );
};

const SWIRL_LEVELS = 8;
const PERSP = 0.16; // near-side scale gain of the tilted ring
const Z_LIFT = 0.92; // how strongly height above the ring plane lifts on screen
const SIZE_SCALE = 1.24; // ink grain radius multiplier
const NODE_TABLE_STEPS = 96;
const SWIRL_WARP_SPEED = 0.22;
const SWIRL_WARP2_SPEED = 0.17;
const SWIRL_Z_SPEED = 0.19;

/* Loose ringlet brightness: the wide bands carry the ink, narrow ones glint. */
const BAND_BRIGHT = [0.93, 0.9, 0.84, 0.97, 0.84, 0.92, 0.86, 0.95, 0.84, 0.89] as const;
const DUST_BRIGHT = 0.34;
/* Uneven bands: each ringlet fades in and out around its azimuth and narrows
   where it fades — some stay near-continuous, others break into arcs. */
const BAND_GATE_AMP = [0.66, 0.32, 0.76, 0.26, 0.6, 0.36, 0.7, 0.28, 0.6, 0.46] as const;
const BAND_GATE_K = [2, 3, 3, 5, 2, 4, 3, 4, 2, 3] as const;

const fract = (x: number): number => x - Math.floor(x);
/** Independent deterministic 0..1 hashes from one particle index (chaos seeds). */
const hash = (i: number, salt: number): number =>
  fract(Math.sin(i * (12.9898 + salt * 3.173) + 4.1414 + salt * 7.37) * 43758.5453);

/* persp^0.62 lookup for grain size (near-side grains read a little bigger). */
const PERSP_LUT_N = 128;
const PERSP_SIZE_LUT = (() => {
  const lut = new Float32Array(PERSP_LUT_N + 1);
  for (let i = 0; i <= PERSP_LUT_N; i++) {
    const x = -1 + (2 * i) / PERSP_LUT_N;
    lut[i] = Math.pow(1 + PERSP * x, 0.62);
  }
  return lut;
})();
const perspSize = (sp: number): number => {
  const i = ((sp + 1) * 0.5 * PERSP_LUT_N + 0.5) | 0;
  return PERSP_SIZE_LUT[i < 0 ? 0 : i > PERSP_LUT_N ? PERSP_LUT_N : i];
};

/* ————————————————————————————————————————————————
   Per-frame scratch / precomputed swarm arrays
   ———————————————————————————————————————————————— */

interface SwarmData {
  n: number;
  /** ringlet centre radius (dust: its sampled radius) */
  baseR: Float32Array;
  /** radial offset inside the ringlet (dust: 0) */
  rOff: Float32Array;
  phi0: Float32Array;
  omega: Float32Array;
  z: Float32Array;
  size: Float32Array;
  bright: Float32Array;
  stag: Float32Array;
  preBase: Float32Array;
  /* coherent band waves */
  rAmp: Float32Array;
  rWavePhase: Float32Array;
  rHalfAmp: Float32Array;
  rBandPhase: Float32Array;
  zAmp: Float32Array;
  zPhase: Float32Array;
  /* uneven bands: azimuthal brightness gate that also widens/narrows the band */
  gateAmp: Float32Array;
  gateK: Float32Array;
  gatePhase: Float32Array;
  gateSpeed: Float32Array;
  gateNorm: Float32Array;
  /* uneven density: a small angular wobble clumps grains along each band */
  angAmp: Float32Array;
  angK: Float32Array;
  angPhase: Float32Array;
  angSpeed: Float32Array;
  /* turbulence: slow in/out and up/down meander per grain */
  turbAmp: Float32Array;
  turbSpeed: Float32Array;
  turbPhase: Float32Array;
  zTurbAmp: Float32Array;
  /* wanderers: eccentric orbits that cross the ringlets */
  eccAmp: Float32Array;
  eccK: Float32Array;
  eccPhase: Float32Array;
  carmine: Uint8Array;
}

interface NodeRuntime {
  node: NodeLayout;
  table: Float32Array;
  endAngle: number;
}

interface ParticleSample {
  x: number;
  y: number;
  rev: number;
  depth: number;
}

function buildSwarmData(scene: SceneConfig): SwarmData {
  const ps = scene.particles;
  const n = ps.length;
  const bands = scene.bands;
  const nb = bands.length;
  const span = scene.rOut - scene.rIn;
  const f = () => new Float32Array(n);
  const d: SwarmData = {
    n,
    baseR: f(),
    rOff: f(),
    phi0: f(),
    omega: f(),
    z: f(),
    size: f(),
    bright: f(),
    stag: f(),
    preBase: f(),
    rAmp: f(),
    rWavePhase: f(),
    rHalfAmp: f(),
    rBandPhase: f(),
    zAmp: f(),
    zPhase: f(),
    gateAmp: f(),
    gateK: f(),
    gatePhase: f(),
    gateSpeed: f(),
    gateNorm: f(),
    angAmp: f(),
    angK: f(),
    angPhase: f(),
    angSpeed: f(),
    turbAmp: f(),
    turbSpeed: f(),
    turbPhase: f(),
    zTurbAmp: f(),
    eccAmp: f(),
    eccK: f(),
    eccPhase: f(),
    carmine: new Uint8Array(n),
  };

  for (let i = 0; i < n; i++) {
    const p = ps[i];
    const band = p.band >= 0 ? bands[p.band] : null;
    const h1 = hash(i, 1);
    const h2 = hash(i, 2);
    const h3 = hash(i, 3);
    const h4 = hash(i, 4);
    const h5 = hash(i, 5);
    const h6 = hash(i, 6);
    const h7 = hash(i, 7);
    const h8 = hash(i, 8);

    const base = band ? band.r : p.r;
    d.baseR[i] = base;
    d.rOff[i] = p.r - base;
    d.phi0[i] = p.phi0;
    /* Within-band speed jitter: the ringlets slowly clump and thin out. */
    d.omega[i] = p.omega * (0.93 + 0.14 * h1);
    d.z[i] = p.z;
    d.size[i] = p.size * SIZE_SCALE;

    if (band) {
      const bi = p.band;
      d.rAmp[i] = band.warpAmp * (0.85 + 0.3 * h2);
      d.rWavePhase[i] = band.wavePhase + (h3 - 0.5) * 0.35;
      d.rHalfAmp[i] = band.halfWidth * 0.2 * (0.8 + 0.4 * h4);
      d.rBandPhase[i] = band.phase + (h5 - 0.5) * 0.35;
      d.zAmp[i] = band.zAmp * 0.42 * (0.8 + 0.4 * h6);
      d.zPhase[i] = band.zPhase + (h7 - 0.5) * 0.35;
      d.gateAmp[i] = BAND_GATE_AMP[bi % BAND_GATE_AMP.length];
      d.gateK[i] = BAND_GATE_K[bi % BAND_GATE_K.length];
      d.bright[i] = (BAND_BRIGHT[bi % BAND_BRIGHT.length] ?? 0.74) * (0.88 + 0.24 * h8);
      d.stag[i] = 0.012 + (bi / nb) * REVEAL_STAGGER + h1 * 0.05;
      d.preBase[i] = PRE_REVEAL * clamp(1 - (bi / nb) * 0.82, 0.25, 1);
      d.turbAmp[i] = 0.8 + 2.4 * h2;
      d.zTurbAmp[i] = 1.0 + 3.0 * h3;
      d.angAmp[i] = 0.035 + 0.055 * h2;
      d.angK[i] = h3 > 0.5 ? 2 : 3;
    } else {
      d.rAmp[i] = span * 0.004 * (0.5 + h2);
      d.rWavePhase[i] = h3 * TAU;
      d.zAmp[i] = span * 0.018 * (0.4 + h4);
      d.zPhase[i] = h5 * TAU;
      d.gateAmp[i] = 0.34;
      d.gateK[i] = 3;
      d.bright[i] = DUST_BRIGHT + 0.15 * h8;
      d.stag[i] = 0.06 + h1 * 0.12;
      d.preBase[i] = PRE_REVEAL * 0.3;
      d.turbAmp[i] = 1.0 + 3.0 * h2;
      d.zTurbAmp[i] = 1.5 + 4.5 * h3;
      d.angAmp[i] = 0.02 + 0.04 * h2;
      d.angK[i] = 2;
    }
    d.angPhase[i] = h6 * TAU;
    d.angSpeed[i] = 0.06 + 0.08 * h7;
    d.gatePhase[i] = (band ? band.phase * 1.9 : h4 * TAU) + (h5 - 0.5) * 0.9;
    d.gateSpeed[i] = 0.025 + 0.06 * h6;
    d.gateNorm[i] = 1 / (1 - 0.42 * d.gateAmp[i]);
    d.turbSpeed[i] = 0.28 + 0.45 * h7;
    d.turbPhase[i] = h8 * TAU;

    /* A tenth of the grains are wanderers on eccentric orbits that cross the
       ringlets; another slice carries a mild wobble, dust drifts freely. */
    if (band && h4 < 0.06) {
      d.eccAmp[i] = span * (0.04 + 0.075 * h6);
      d.eccK[i] = h6 < 0.5 ? 1 : 2;
      d.eccPhase[i] = h7 * TAU;
      d.bright[i] *= 0.9;
      d.turbAmp[i] *= 1.5;
    } else if (band && h4 < 0.16) {
      d.eccAmp[i] = 2 + 4.5 * h6;
      d.eccK[i] = h6 > 0.5 ? 3 : 2;
      d.eccPhase[i] = h7 * TAU;
    } else if (!band && h4 < 0.18) {
      d.eccAmp[i] = 5 + 18 * h6;
      d.eccK[i] = h6 < 0.5 ? 1 : 2;
      d.eccPhase[i] = h7 * TAU;
    }

    if (h5 < 0.04) {
      d.carmine[i] = 1;
      d.bright[i] *= 0.9;
    }
  }
  return d;
}

/** Integrate each node's angular path: boosted own vortex sweep + advection. */
function buildNodeRuntime(scene: SceneConfig): NodeRuntime[] {
  const dur = scene.vortexEnd - scene.holdEnd;
  const compact = scene.compact;
  return scene.nodes.map((node) => {
    const table = new Float32Array(NODE_TABLE_STEPS + 1);
    let acc = 0;
    for (let k = 1; k <= NODE_TABLE_STEPS; k++) {
      const pm = (k - 0.5) / NODE_TABLE_STEPS;
      const r = lerp(node.planeR0 * expandAt(pm, compact), node.targetR * bloomAt(pm), radialEase(pm));
      acc += omegaForRadius(r, scene.rIn, scene.rOut) * flowRateAt(pm, compact) * (dur / NODE_TABLE_STEPS);
      acc += advectRate(pm, compact) / NODE_TABLE_STEPS;
      table[k] = acc;
    }
    return { node, table, endAngle: acc };
  });
}

/** Flow-clock seconds elapsed since release, at vortex progress p. */
function buildFlowTable(scene: SceneConfig): Float32Array {
  const dur = scene.vortexEnd - scene.holdEnd;
  const table = new Float32Array(NODE_TABLE_STEPS + 1);
  let acc = 0;
  for (let k = 1; k <= NODE_TABLE_STEPS; k++) {
    const pm = (k - 0.5) / NODE_TABLE_STEPS;
    acc += flowRateAt(pm, scene.compact) * (dur / NODE_TABLE_STEPS);
    table[k] = acc;
  }
  return table;
}

/** Angle advance of a node at vortex progress p (linear between table steps). */
function tableAt(rt: NodeRuntime, p: number): number {
  const x = clamp(p, 0, 1) * NODE_TABLE_STEPS;
  const i = Math.floor(x);
  if (i >= NODE_TABLE_STEPS) return rt.endAngle;
  const f = x - i;
  return rt.table[i] + (rt.table[i + 1] - rt.table[i]) * f;
}

/* ————————————————————————————————————————————————
   Small drawing helpers
   ———————————————————————————————————————————————— */

/** Partial quadratic Bézier [a,b]: writes start x/y, ctrl x/y, end x/y. */
function quadSub(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  a: number,
  b: number,
  out: Float32Array,
): void {
  const u = 1 - a;
  const v = 1 - b;
  const ax = u * u * x0 + 2 * u * a * x1 + a * a * x2;
  const ay = u * u * y0 + 2 * u * a * y1 + a * a * y2;
  const bx = v * v * x0 + 2 * v * b * x1 + b * b * x2;
  const by = v * v * y0 + 2 * v * b * y1 + b * b * y2;
  const dx = 2 * (1 - a) * (x1 - x0) + 2 * a * (x2 - x1);
  const dy = 2 * (1 - a) * (y1 - y0) + 2 * a * (y2 - y1);
  const k = (b - a) * 0.5;
  out[0] = ax;
  out[1] = ay;
  out[2] = ax + dx * k;
  out[3] = ay + dy * k;
  out[4] = bx;
  out[5] = by;
}

function quadPoint(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  t: number,
  out: Float32Array,
): void {
  const u = 1 - t;
  out[0] = u * u * x0 + 2 * u * t * x1 + t * t * x2;
  out[1] = u * u * y0 + 2 * u * t * y1 + t * t * y2;
}

/* ————————————————————————————————————————————————
   Canvas fonts / colours
   ———————————————————————————————————————————————— */

const LABEL_FONT_DESKTOP = 'italic 500 13px "EB Garamond", "Iowan Old Style", Georgia, serif';
const LABEL_FONT_COMPACT = 'italic 500 12px "EB Garamond", "Iowan Old Style", Georgia, serif';
const LABEL_TRACKING = "0.015em";

/* ————————————————————————————————————————————————
   The instance
   ———————————————————————————————————————————————— */

interface ViewState {
  width: number;
  height: number;
  dpr: number;
  compact: boolean;
  center: { x: number; y: number };
  medalR: number;
}

interface DrawOptions {
  still?: boolean;
  deterministic?: boolean;
}

function createHeroNetwork(root: HTMLElement) {
  const groundEl = root.querySelector<HTMLCanvasElement>(".hero-ground");
  const webEl = root.querySelector<HTMLCanvasElement>(".hero-web");
  const canvasCtx = webEl?.getContext("2d") ?? null;
  if (!groundEl || !webEl || !canvasCtx) return null;
  const ground: HTMLCanvasElement = groundEl;
  const web: HTMLCanvasElement = webEl;
  const webCtx: CanvasRenderingContext2D = canvasCtx;

  /* — state — */
  let disposed = false;
  let palette: InkPalette = PALETTES.light;
  let theme: ThemeName = "light";
  let reducedMotion = false;
  let visible = true;
  let userPaused = false;
  let manualSeek = false;
  let running = false;
  let raf = 0;
  let lastNow = 0;
  let elapsed = 0;
  let frames = 0;
  let fpsEma = 0;
  let dtEma = 0;
  let frameMsEma = 0;
  let lastFrameMs = 0;

  let view: ViewState = {
    width: 1,
    height: 1,
    dpr: 1,
    compact: false,
    center: { x: 0, y: 0 },
    medalR: 75,
  };
  let sceneKey = "";
  let scene: SceneConfig | null = null;
  let swarm: SwarmData | null = null;
  let nodeRuntime: NodeRuntime[] = [];
  let flowTable = new Float32Array(NODE_TABLE_STEPS + 1);
  let stillTime = 0;

  /* — swarm buckets — */
  let bucketX: Float32Array[] = [];
  let bucketY: Float32Array[] = [];
  let bucketR: Float32Array[] = [];
  let bucketCount = new Int32Array(SWIRL_LEVELS * 2);
  let levels = new Float32Array(SWIRL_LEVELS);
  let styles: string[] = [];

  /* — per-node scratch — */
  let nX = new Float32Array(0);
  let nY = new Float32Array(0);
  let nAng = new Float32Array(0);
  let nPersp = new Float32Array(0);
  let nGlyphA = new Float32Array(0);
  let nGlyphScale = new Float32Array(0);
  let nDotMix = new Float32Array(0);
  let nDotR = new Float32Array(0);
  let nGlow = new Float32Array(0);
  let nRippleAge = new Float32Array(0);
  let nodeDotsDebug: NodeDotSample[] = [];
  let threadsShown = 0;

  /* — pointer parallax — */
  let panX = 0;
  let panY = 0;
  let targetPanX = 0;
  let targetPanY = 0;

  /* — the caption's soft clearing in the stipple — */
  const labelGuard = { cx: 0, cy: 0, rx: 0, ry: 0 };

  /* — scroll fade — */
  let lastWebOpacity = -1;
  let lastGroundOpacity = -1;
  let scrollFade = 1;
  let scrollRaf = 0;

  const pulseFadeFor = (p: number): number => 1 - smoothstep(0, 0.09, p);

  /* ————————————————————————————————————————————
     Environment reads
     ———————————————————————————————————————————— */

  const reducedQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
  const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");

  function readTheme(): ThemeName {
    const attr = document.documentElement.dataset.theme;
    if (attr === "dark" || attr === "light") return attr;
    return darkQuery.matches ? "dark" : "light";
  }

  function readDpr(): number {
    return clamp(window.devicePixelRatio || 1, 1, 2);
  }

  function measure(): ViewState {
    const heroRect = root.getBoundingClientRect();
    const width = Math.max(1, Math.round(heroRect.width || root.clientWidth || 1));
    const height = Math.max(1, Math.round(heroRect.height || root.clientHeight || 1));
    let center = { x: width / 2, y: height / 2 };
    let medalR = 75;
    const disc = root.querySelector<HTMLElement>(".medal-disc");
    if (disc) {
      const dr = disc.getBoundingClientRect();
      if (dr.width > 0) {
        center = {
          x: dr.left - heroRect.left + dr.width / 2,
          y: dr.top - heroRect.top + dr.height / 2,
        };
        medalR = dr.width / 2;
      }
    }
    return {
      width,
      height,
      dpr: readDpr(),
      compact: width <= 640,
      center,
      medalR,
    };
  }

  /* ————————————————————————————————————————————
     Palette / levels
     ———————————————————————————————————————————— */

  function applyPalette(nextTheme: ThemeName): void {
    theme = nextTheme;
    palette = PALETTES[nextTheme];
    const s = palette.swirlAlpha;
    levels[0] = s[0] * 0.42;
    levels[1] = s[0] * 0.64;
    levels[2] = s[0] * 0.83;
    levels[3] = s[0];
    levels[4] = s[1];
    levels[5] = s[2];
    levels[6] = s[3];
    levels[7] = s[4];
    styles = new Array<string>(SWIRL_LEVELS * 2);
    for (let k = 0; k < SWIRL_LEVELS; k++) {
      styles[k] = rgba(palette.ink, levels[k]);
      styles[SWIRL_LEVELS + k] = rgba(palette.carmine, levels[k] * 0.95);
    }
  }

  /** Measure the small "welcome to acceleration" caption so the stipple can
      leave a soft paper clearing around it (keeps the caps legible over the
      swirl without a visual pill). */
  function measureLabelGuard(): void {
    const el = root.querySelector<HTMLElement>(".medal-label");
    if (!el) return;
    const hr = root.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return;
    labelGuard.cx = r.left - hr.left + r.width / 2;
    labelGuard.cy = r.top - hr.top + r.height / 2;
    labelGuard.rx = r.width / 2 + 10;
    labelGuard.ry = 13;
  }

  function paintGround(): void {
    if (!scene) return;
    paintPaper(ground, {
      palette,
      width: view.width,
      height: view.height,
      dpr: view.dpr,
      center: scene.center,
      medalR: scene.medalR,
      rIn: scene.rIn,
      rOut: scene.rOut,
      tilt: scene.tilt,
      squash: scene.squash,
      compact: scene.compact,
    });
  }

  /* ————————————————————————————————————————————
     Build / relayout
     ———————————————————————————————————————————— */

  function build(nextView: ViewState): void {
    view = nextView;
    scene = buildScene({
      width: view.width,
      height: view.height,
      center: view.center,
      medalR: view.medalR,
      compact: view.compact,
      withSwirl: true,
    });
    swarm = buildSwarmData(scene);
    nodeRuntime = buildNodeRuntime(scene);
    flowTable = buildFlowTable(scene);
    stillTime = scene.buildEnd + 0.12;

    const nodeCount = scene.nodes.length;
    nX = new Float32Array(nodeCount);
    nY = new Float32Array(nodeCount);
    nAng = new Float32Array(nodeCount);
    nPersp = new Float32Array(nodeCount);
    nGlyphA = new Float32Array(nodeCount);
    nGlyphScale = new Float32Array(nodeCount);
    nDotMix = new Float32Array(nodeCount);
    nDotR = new Float32Array(nodeCount);
    nGlow = new Float32Array(nodeCount);
    nRippleAge = new Float32Array(nodeCount);
    nRippleAge.fill(-1);

    const capacity = scene.particles.length + nodeCount + 8;
    bucketX = [];
    bucketY = [];
    bucketR = [];
    for (let b = 0; b < SWIRL_LEVELS * 2; b++) {
      bucketX.push(new Float32Array(capacity));
      bucketY.push(new Float32Array(capacity));
      bucketR.push(new Float32Array(capacity));
    }
    bucketCount = new Int32Array(SWIRL_LEVELS * 2);

    // web canvas backing store
    const pw = Math.max(1, Math.round(view.width * view.dpr));
    const ph = Math.max(1, Math.round(view.height * view.dpr));
    if (web.width !== pw) web.width = pw;
    if (web.height !== ph) web.height = ph;

    sceneKey = [
      view.width,
      view.height,
      view.dpr,
      view.compact ? 1 : 0,
      Math.round(view.center.x * 10),
      Math.round(view.center.y * 10),
      Math.round(view.medalR * 10),
    ].join("|");

    paintGround();
    measureLabelGuard();
  }

  function relayout(): void {
    if (disposed) return;
    const next = measure();
    const key = [
      next.width,
      next.height,
      next.dpr,
      next.compact ? 1 : 0,
      Math.round(next.center.x * 10),
      Math.round(next.center.y * 10),
      Math.round(next.medalR * 10),
    ].join("|");
    if (key === sceneKey) {
      applyOpacity();
      return;
    }
    build(next);
    panX = 0;
    panY = 0;
    targetPanX = 0;
    targetPanY = 0;
    redrawIdle();
  }

  /* ————————————————————————————————————————————
     Theme switch
     ———————————————————————————————————————————— */

  function refreshTheme(): void {
    const next = readTheme();
    if (next === theme) return;
    applyPalette(next);
    paintGround();
    redrawIdle();
  }

  /* ————————————————————————————————————————————
     Node kinematics
     ———————————————————————————————————————————— */

  function computeNodes(t: number, p: number, preE: number, holdEnd: number): void {
    if (!scene) return;
    const nodes = scene.nodes;
    const cx = scene.center.x;
    const cy = scene.center.y;
    const cosT = scene.cosT;
    const sinT = scene.sinT;
    const squash = scene.squash;
    const qs = squash * sinT;
    const qc = squash * cosT;
    const vortexEnd = scene.vortexEnd;
    const compact = scene.compact;
    const pre2 = preE * preE;
    const post = t >= holdEnd;
    const radial = post ? radialEase(p) : 0;
    const preFrac = VORTEX_PRE_DRIFT_PX / Math.max(1, scene.driftX);
    const main = post ? driftMain(p) : 0;
    const driftK = post ? main + preFrac * (1 - smoothstep(0, 0.34, p)) : preFrac * pre2;
    const dxDrift = -scene.driftX * driftK;
    const dyDrift = scene.driftY * driftK + scene.driftY * DRIFT_ARC * Math.sin(Math.PI * main);
    const preAng = post
      ? VORTEX_PRE_ANGLE * (1 - smoothstep(0, 0.34, p))
      : VORTEX_PRE_ANGLE * pre2;
    const bloom = post ? bloomAt(p) : 1;
    const expand = expandAt(p, compact);
    const settled = p >= 1;

    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      const rt = nodeRuntime[i];
      let ang: number;
      let r: number;
      let z: number;
      let persp = 1;

      if (!post) {
        ang = n.phi0 + preAng;
        r = n.planeR0;
        z = 0;
      } else {
        if (settled && t >= vortexEnd) {
          ang = n.phi0 + rt.endAngle + n.omega * (t - vortexEnd) + preAng;
        } else {
          ang = n.phi0 + tableAt(rt, p) + preAng;
        }
        const band = scene.bands[n.targetBand];
        const rw =
          band.warpAmp * Math.sin(2 * ang + band.wavePhase + t * SWIRL_WARP_SPEED) +
          band.halfWidth * 0.2 * Math.sin(3 * ang + band.phase - t * SWIRL_WARP2_SPEED);
        const zw = band.zAmp * 0.42 * Math.sin(2 * ang + band.zPhase + t * SWIRL_Z_SPEED);
        r = lerp(n.planeR0 * expand, n.targetR * bloom + rw, radial);
        z = (n.z0 + zw) * radial;
        persp = 1 + PERSP * Math.sin(ang);
      }

      const c = Math.cos(ang);
      const s = Math.sin(ang);
      const u = r * c;
      const v = r * s;
      const px = u * cosT - v * qs;
      const py = u * sinT + v * qc - z * Z_LIFT;
      const pf = post ? lerp(1, persp, radial) : 1;

      nX[i] = cx + px * pf + dxDrift;
      nY[i] = cy + py * pf + dyDrift;
      nAng[i] = ang;
      nPersp[i] = persp;

      const ua = clamp((t - n.appearAt) / 0.55, 0, 1);
      const appearA = smoothstep(0, 0.6, ua);
      const appearScale = 0.35 + 0.65 * easeOutCubic(ua) + 0.07 * Math.sin(Math.PI * ua) * (1 - ua);
      const glyphFade = post ? 1 - smoothstep(0.22, 0.72, p) : 1;
      const glyphScale = post ? 1 - 0.5 * smoothstep(0.22, 0.72, p) : 1;
      nGlyphA[i] = appearA * glyphFade;
      nGlyphScale[i] = appearScale * glyphScale;
      nDotMix[i] = post ? smoothstep(0.16, 0.66, p) : 0;
      nDotR[i] =
        post
          ? lerp(0.75, n.dotR * 1.1, nDotMix[i]) * Math.pow(persp, 0.62)
          : 0;
    }
  }

  /** Pulses arriving light their destination node for a breath. */
  function computeNodeLight(t: number, holdEnd: number): void {
    nGlow.fill(0);
    nRippleAge.fill(-1);
    if (!scene) return;
    if (t >= holdEnd + (scene.vortexEnd - holdEnd) * 0.11) return;
    if (t < 0) return;
    const rippleWindow = 0.55;
    const wires = scene.wires;
    for (let wi = 0; wi < wires.length; wi++) {
      const w = wires[wi];
      const base = w.start + w.dur + 0.06;
      const arriveBase = base + w.pulseDur;
      const kMax = Math.floor((t - arriveBase) / w.pulseGap);
      if (kMax < 0) continue;
      const kMin = Math.max(0, Math.floor((t - rippleWindow - arriveBase) / w.pulseGap));
      const to = w.to;
      for (let k = kMin; k <= kMax; k++) {
        const age = t - (arriveBase + k * w.pulseGap);
        if (age < 0 || age >= rippleWindow) continue;
        nGlow[to] += Math.exp(-age / 0.3) * (0.8 + 0.4 * w.seed);
        if (age < nRippleAge[to] || nRippleAge[to] < 0) nRippleAge[to] = age;
      }
    }
  }

  /* ————————————————————————————————————————————
     Swarm sampling
     ———————————————————————————————————————————— */

  const sampleOut: ParticleSample = { x: 0, y: 0, rev: 0, depth: 0 };

  /** Flow-clock seconds elapsed since release (slower than real time in the vortex). */
  function flowOffsetAt(p: number): number {
    const x = clamp(p, 0, 1) * NODE_TABLE_STEPS;
    const i = Math.floor(x);
    if (i >= NODE_TABLE_STEPS) return flowTable[NODE_TABLE_STEPS];
    return flowTable[i] + (flowTable[i + 1] - flowTable[i]) * (x - i);
  }

  /** Shared flow clock: real time before release, slowed through the vortex,
      then advancing at real speed forever (the resting swirl's speed). */
  function flowClockAt(t: number, p: number): number {
    if (!scene || t <= scene.holdEnd) return t;
    const flowEnd = scene.holdEnd + flowTable[NODE_TABLE_STEPS];
    if (t >= scene.vortexEnd) return flowEnd + (t - scene.vortexEnd);
    return scene.holdEnd + flowOffsetAt(p);
  }

  function sampleSwirl(
    i: number,
    t: number,
    flow: number,
    p: number,
    pre2: number,
    bloom: number,
    cx: number,
    cy: number,
    cosT: number,
    sinT: number,
    qs: number,
    qc: number,
    out: ParticleSample,
  ): void {
    const sw = swarm!;
    const rFloor = scene!.rIn * 0.9;
    const rCeil = scene!.rOut * 1.18;
    const phi = sw.phi0[i] + sw.omega[i] * flow;
    const s = Math.sin(phi);
    const c = Math.cos(phi);
    const gateSin = Math.sin(sw.gateK[i] * phi + sw.gatePhase[i] + t * sw.gateSpeed[i]);
    const jit = sw.angAmp[i] * Math.sin(sw.angK[i] * phi + sw.angPhase[i] + t * sw.angSpeed[i]);
    const cp = c - s * jit;
    const sp = s + c * jit;
    let r =
      sw.baseR[i] +
      sw.rOff[i] * (0.72 + 0.56 * (0.5 + 0.5 * gateSin)) +
      sw.rAmp[i] * Math.sin(2 * phi + sw.rWavePhase[i] + t * SWIRL_WARP_SPEED) +
      sw.rHalfAmp[i] * Math.sin(3 * phi + sw.rBandPhase[i] - t * SWIRL_WARP2_SPEED);
    const ecc = sw.eccAmp[i];
    if (ecc !== 0) r += ecc * Math.sin(sw.eccK[i] * phi + sw.eccPhase[i]);
    const turbSin = Math.sin(t * sw.turbSpeed[i] + sw.turbPhase[i]);
    r += sw.turbAmp[i] * turbSin;
    if (r < rFloor) r = rFloor;
    else if (r > rCeil) r = rCeil;
    r *= bloom;
    const z =
      sw.z[i] +
      sw.zAmp[i] * Math.sin(2 * phi + sw.zPhase[i] + t * SWIRL_Z_SPEED) +
      sw.zTurbAmp[i] * turbSin * 0.9;
    const persp = 1 + PERSP * sp;
    const u = r * cp;
    const v = r * sp;
    out.x = cx + (u * cosT - v * qs) * persp;
    out.y = cy + (u * sinT + v * qc - z * Z_LIFT) * persp;
    out.depth = 0.68 + 0.42 * (0.5 + 0.5 * sp);
    const preA = sw.preBase[i] * pre2;
    let u2 = (p - sw.stag[i]) / REVEAL_RAMP;
    u2 = u2 < 0 ? 0 : u2 > 1 ? 1 : u2;
    const sm = u2 * u2 * (3 - 2 * u2);
    out.rev = preA + (1 - preA) * sm;
  }

  /**
   * Engraved orbit guides that ride the bloom: the plate's fixed dashed rings
   * breathe outward with the vortex and settle back, then fade into the paper.
   */
  function drawBloomGuides(t: number, p: number, bloom: number, cx: number, cy: number): void {
    if (!scene || !webCtx) return;
    const crest = smoothstep(0.0, 0.15, p) * (1 - smoothstep(0.62, 0.96, p));
    if (crest <= 0.015) return;
    const ctx = webCtx;
    const orbits = [0.31, 0.6, 0.87];
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(scene.tilt);
    ctx.scale(1, scene.squash);
    for (let k = 0; k < orbits.length; k++) {
      const rr = lerp(scene.rIn, scene.rOut, orbits[k]) * bloom;
      ctx.strokeStyle = rgba(palette.ink, (k === 1 ? 0.17 : 0.27) * crest);
      ctx.lineWidth = 0.76;
      ctx.setLineDash(k === 1 ? [1.6, 7.4] : [2.6, 6.4]);
      ctx.lineDashOffset = (k % 2 === 0 ? 1 : -1) * (t * 18 + k * 13);
      ctx.beginPath();
      ctx.arc(0, 0, rr, 0, TAU);
      ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.restore();
  }

  function drawSwarm(
    t: number,
    p: number,
    preE: number,
    cx: number,
    cy: number,
  ): void {
    if (!scene || !swarm || !webCtx) return;
    const sw = swarm;
    const ctx = webCtx;
    const pre2 = preE * preE;
    const count = sw.n;
    const cosT = scene.cosT;
    const sinT = scene.sinT;
    const qs = scene.squash * sinT;
    const qc = scene.squash * cosT;
    const rFloor = scene.rIn * 0.9;
    const rCeil = scene.rOut * 1.18;
    const bloom = bloomAt(p);
    const swell = clamp((bloom - 1) / (BLOOM_PEAK - 1), 0, 1);
    const swellA = 1 + 0.18 * swell;
    const swellS = 1 + 0.1 * swell;
    const flow = flowClockAt(t, p);

    const levelsArr = levels;
    const aMin = levelsArr[0];
    const aMax = levelsArr[SWIRL_LEVELS - 1];
    const aFloor = aMin * 0.72;
    const bScale = (SWIRL_LEVELS - 1) / (aMax - aMin);
    const bX = bucketX;
    const bY = bucketY;
    const bR = bucketR;
    const counts = bucketCount;
    counts.fill(0);
    const invRamp = 1 / REVEAL_RAMP;

    /* — dots — */
    for (let i = 0; i < count; i++) {
      const preA = sw.preBase[i] * pre2;
      let u2 = (p - sw.stag[i]) * invRamp;
      u2 = u2 < 0 ? 0 : u2 > 1 ? 1 : u2;
      const sm = u2 * u2 * (3 - 2 * u2);
      const rev = preA + (1 - preA) * sm;
      if (rev <= 0.002) continue;
      /* cheap cull: even a fully lit, near-side grain cannot clear the ink
         floor at this reveal → skip all the trigonometry (big pre-echo win) */
      if (rev * sw.bright[i] * 1.75 < aFloor) continue;

      const phi = sw.phi0[i] + sw.omega[i] * flow;
      const s = Math.sin(phi);
      const c = Math.cos(phi);

      /* uneven ringlets: one azimuthal wave gates brightness and width */
      const gateSin = Math.sin(sw.gateK[i] * phi + sw.gatePhase[i] + t * sw.gateSpeed[i]);
      const gate =
        sw.gateNorm[i] * (1 - sw.gateAmp[i] + sw.gateAmp[i] * (0.5 + 0.5 * gateSin));
      const jit = sw.angAmp[i] * Math.sin(sw.angK[i] * phi + sw.angPhase[i] + t * sw.angSpeed[i]);
      const cp = c - s * jit;
      const sp = s + c * jit;
      let r =
        sw.baseR[i] +
        sw.rOff[i] * (0.72 + 0.56 * (0.5 + 0.5 * gateSin)) +
        sw.rAmp[i] * Math.sin(2 * phi + sw.rWavePhase[i] + t * SWIRL_WARP_SPEED) +
        sw.rHalfAmp[i] * Math.sin(3 * phi + sw.rBandPhase[i] - t * SWIRL_WARP2_SPEED);
      const ecc = sw.eccAmp[i];
      if (ecc !== 0) r += ecc * Math.sin(sw.eccK[i] * phi + sw.eccPhase[i]);
      const turbSin = Math.sin(t * sw.turbSpeed[i] + sw.turbPhase[i]);
      r += sw.turbAmp[i] * turbSin;
      if (r < rFloor) r = rFloor;
      else if (r > rCeil) r = rCeil;
      r *= bloom;

      const z =
        sw.z[i] +
        sw.zAmp[i] * Math.sin(2 * phi + sw.zPhase[i] + t * SWIRL_Z_SPEED) +
        sw.zTurbAmp[i] * turbSin * 0.9;
      const persp = 1 + PERSP * sp;
      const u = r * cp;
      const v = r * sp;
      const x = cx + (u * cosT - v * qs) * persp;
      const y = cy + (u * sinT + v * qc - z * Z_LIFT) * persp;
      let a = sw.bright[i] * (0.68 + 0.42 * (0.5 + 0.5 * sp)) * gate * rev * swellA;
      if (labelGuard.rx > 0) {
        /* soft paper clearing around the medallion caption */
        const lgx = (x - labelGuard.cx) / labelGuard.rx;
        const lgy = (y - labelGuard.cy) / labelGuard.ry;
        const lgd = lgx * lgx + lgy * lgy;
        if (lgd < 1.75) {
          if (lgd < 0.68) continue;
          const lu = (lgd - 0.68) / (1.75 - 0.68);
          a *= lu * lu * (3 - 2 * lu);
        }
      }
      if (a < aFloor) continue;
      let k = ((a - aMin) * bScale + 0.5) | 0;
      if (k < 0) k = 0;
      else if (k >= SWIRL_LEVELS) k = SWIRL_LEVELS - 1;
      const bi = sw.carmine[i] ? SWIRL_LEVELS + k : k;
      const at = counts[bi];
      bX[bi][at] = x;
      bY[bi][at] = y;
      bR[bi][at] = sw.size[i] * swellS * perspSize(sp);
      counts[bi] = at + 1;
    }

    /* — the 13 (or 5) node dots stay in the swarm for ever — */
    nodeDotsDebug = [];
    if (p > 0) {
      const nodes = scene.nodes;
      for (let i = 0; i < nodes.length; i++) {
        const mix = nDotMix[i];
        if (mix <= 0.02) continue;
        const a = 0.92 * mix * swellA;
        if (a < aFloor) continue;
        let k = ((a - aMin) * bScale + 0.5) | 0;
        if (k < 0) k = 0;
        else if (k >= SWIRL_LEVELS) k = SWIRL_LEVELS - 1;
        const bi = k;
        const at = counts[bi];
        bX[bi][at] = nX[i];
        bY[bi][at] = nY[i];
        bR[bi][at] = nDotR[i];
        counts[bi] = at + 1;
        nodeDotsDebug.push({
          id: nodes[i].id,
          x: nX[i],
          y: nY[i],
          r: nDotR[i],
          alpha: levelsArr[k],
          join: mix,
          settled: p >= 1 && t >= scene.vortexEnd,
        });
      }
    }

    /* — 16 batched fills: 8 ink levels × 2 inks — */
    // At Retina density the largest stipple grains get true arcs so they stay
    // round; on 1x plates rect grains are already sub-pixel-round and cheap.
    const roundLimit = view.dpr >= 1.5 ? 1.36 : 1.55;
    for (let bi = 0; bi < SWIRL_LEVELS * 2; bi++) {
      const at = counts[bi];
      if (!at) continue;
      const xs = bX[bi];
      const ys = bY[bi];
      const rs = bR[bi];
      ctx.fillStyle = styles[bi];
      ctx.beginPath();
      for (let j = 0; j < at; j++) {
        const x = xs[j];
        const y = ys[j];
        const r = rs[j];
        if (r < roundLimit) {
          // stipple grains are rect-batched: ~2.3x cheaper than arcs and, at
          // this size on paper tooth, indistinguishable from drawn circles
          ctx.rect(x - r, y - r, r * 2, r * 2);
        } else {
          ctx.moveTo(x + r, y);
          ctx.arc(x, y, r, 0, TAU);
        }
      }
      ctx.fill();
    }

    /* — the plate's orbit guides ride the bloom — */
    drawBloomGuides(t, p, bloom, cx, cy);

    /* — hair-thin threads: a web that comes and goes between neighbours — */
    const threads = scene.threads;
    let shownThreads = 0;
    if (threads.length && p > 0.02) {
      ctx.lineCap = "round";
      const a: ParticleSample = sampleOut;
      const b: ParticleSample = { x: 0, y: 0, rev: 0, depth: 0 };
      const vis = smoothstep(0.16, 0.62, p);
      for (let ti = 0; ti < threads.length; ti++) {
        const th = threads[ti];
        const wave = 0.5 - 0.5 * Math.cos(TAU * (t / th.period + th.offset));
        sampleSwirl(th.a, t, flow, p, pre2, bloom, cx, cy, cosT, sinT, qs, qc, a);
        sampleSwirl(th.b, t, flow, p, pre2, bloom, cx, cy, cosT, sinT, qs, qc, b);
        const finalAlpha =
          th.alpha * 2.95 * Math.pow(wave, 0.72) * vis * Math.min(a.rev, b.rev);
        if (finalAlpha < 0.004) continue;
        shownThreads++;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const len = Math.hypot(dx, dy) || 1;
        const nx = -dy / len;
        const ny = dx / len;
        const bow =
          th.bow *
          (0.65 + 0.35 * Math.sin(TAU * (t / th.period + th.offset) + 1.1));
        const mx = (a.x + b.x) * 0.5 + nx * bow * 2;
        const my = (a.y + b.y) * 0.5 + ny * bow * 2;
        ctx.strokeStyle = rgba(palette.ink, finalAlpha * (0.65 + 0.35 * a.depth));
        ctx.lineWidth = view.compact ? 0.66 : 0.8;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.quadraticCurveTo(mx, my, b.x, b.y);
        ctx.stroke();
      }
    }
    threadsShown = shownThreads;
  }

  /* ————————————————————————————————————————————
     Wires, pulses, labels, glyphs
     ———————————————————————————————————————————— */

  const geomScratch = new Float32Array(10); // x0,y0,ctrlX,ctrlY,x2,y2 + meta
  const subScratch = new Float32Array(8);
  const ptScratch = new Float32Array(4);

  function wireGeometry(
    w: Wire,
    dissolve: number,
    out: Float32Array,
  ): void {
    if (!scene) return;
    const nodes = scene.nodes;
    const cx = scene.center.x;
    const cy = scene.center.y;
    const from = w.kind === "spoke" ? -1 : w.from;
    const to = w.to;
    let dFx = 0;
    let dFy = 0;
    if (from >= 0) {
      dFx = nX[from] - nodes[from].x;
      dFy = nY[from] - nodes[from].y;
    }
    const dTx = nX[to] - nodes[to].x;
    const dTy = nY[to] - nodes[to].y;
    let ctrlX = w.ctrlX + 0.5 * (dFx + dTx);
    let ctrlY = w.ctrlY + 0.5 * (dFy + dTy);

    let x0: number;
    let y0: number;
    let x2: number;
    let y2: number;
    if (w.kind === "spoke") {
      let ux = ctrlX - cx;
      let uy = ctrlY - cy;
      let l = Math.hypot(ux, uy) || 1;
      x0 = cx + (ux / l) * scene.spokeEndR;
      y0 = cy + (uy / l) * scene.spokeEndR;
      ux = ctrlX - nX[to];
      uy = ctrlY - nY[to];
      l = Math.hypot(ux, uy) || 1;
      const ar = nodes[to].glyphR + 0.6;
      x2 = nX[to] + (ux / l) * ar;
      y2 = nY[to] + (uy / l) * ar;
    } else {
      let ux = ctrlX - nX[from];
      let uy = ctrlY - nY[from];
      let l = Math.hypot(ux, uy) || 1;
      const arA = nodes[from].glyphR + 0.6;
      x0 = nX[from] + (ux / l) * arA;
      y0 = nY[from] + (uy / l) * arA;
      ux = ctrlX - nX[to];
      uy = ctrlY - nY[to];
      l = Math.hypot(ux, uy) || 1;
      const arB = nodes[to].glyphR + 0.6;
      x2 = nX[to] + (ux / l) * arB;
      y2 = nY[to] + (uy / l) * arB;
    }

    if (dissolve > 0) {
      // snap towards the straight chord as the ink lets go
      const midX = (x0 + x2) * 0.5;
      const midY = (y0 + y2) * 0.5;
      ctrlX = lerp(ctrlX, midX, 0.5 * dissolve);
      ctrlY = lerp(ctrlY, midY, 0.5 * dissolve);
    }

    out[0] = x0;
    out[1] = y0;
    out[2] = ctrlX;
    out[3] = ctrlY;
    out[4] = x2;
    out[5] = y2;
  }

  function strokeSub(
    x0: number,
    y0: number,
    ctrlX: number,
    ctrlY: number,
    x2: number,
    y2: number,
    a: number,
    b: number,
  ): void {
    if (b <= a + 1e-5) return;
    quadSub(x0, y0, ctrlX, ctrlY, x2, y2, a, b, subScratch);
    webCtx!.beginPath();
    webCtx!.moveTo(subScratch[0], subScratch[1]);
    webCtx!.quadraticCurveTo(subScratch[2], subScratch[3], subScratch[4], subScratch[5]);
    webCtx!.stroke();
  }

  function drawWires(t: number, p: number, holdEnd: number, still: boolean): void {
    if (!scene || !webCtx) return;
    const ctx = webCtx;
    const wires = scene.wires;
    const inVortex = t >= holdEnd;
    const pulseFade = still ? 0 : pulseFadeFor(p);
    const ink = palette.ink;
    const carmine = palette.carmine;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    for (let wi = 0; wi < wires.length; wi++) {
      const w = wires[wi];
      const progress = clamp((t - w.start) / w.dur, 0, 1);
      if (progress <= 0) continue;
      const dissolve = inVortex
        ? smoothstep(w.dissolveStart, w.dissolveStart + w.dissolveSpan, p)
        : 0;
      if (dissolve >= 0.999) continue;

      wireGeometry(w, dissolve, geomScratch);
      const x0 = geomScratch[0];
      const y0 = geomScratch[1];
      const ctrlX = geomScratch[2];
      const ctrlY = geomScratch[3];
      const x2 = geomScratch[4];
      const y2 = geomScratch[5];

      const wAlpha = w.alpha * Math.pow(1 - dissolve, 1.25);
      ctx.strokeStyle = rgba(ink, wAlpha);
      ctx.lineWidth = w.width;
      ctx.lineCap = "round";

      if (dissolve > 0.06) {
        // the wire fractures at its two joints first, then breaks into flecks
        const gap = dissolve * 0.075;
        const segs: [number, number][] = [
          [0, w.gapA - gap],
          [w.gapA + gap, w.gapB - gap],
          [w.gapB + gap, 1],
        ];
        if (dissolve > 0.22) {
          ctx.setLineDash([
            Math.max(1, 26 * (1 - dissolve)),
            1 + 21 * dissolve,
          ]);
          ctx.lineDashOffset = w.seed * 23;
        }
        for (let s = 0; s < segs.length; s++) {
          const a = segs[s][0];
          const b = Math.min(segs[s][1], progress);
          if (b > a + 0.006) strokeSub(x0, y0, ctrlX, ctrlY, x2, y2, a, b);
        }
        ctx.setLineDash([]);
      } else {
        strokeSub(x0, y0, ctrlX, ctrlY, x2, y2, 0, progress);
      }

      // the nib: a small ink bead riding the growing tip of a drawing wire
      if (progress < 1 && t < holdEnd) {
        quadPoint(x0, y0, ctrlX, ctrlY, x2, y2, progress, ptScratch);
        const tipA = 0.6 * smoothstep(0, 0.08, progress) * (1 - smoothstep(0.9, 1, progress));
        if (tipA > 0.01) {
          ctx.fillStyle = rgba(ink, tipA);
          ctx.beginPath();
          ctx.arc(ptScratch[0], ptScratch[1], 1.15 + w.seed * 0.5, 0, TAU);
          ctx.fill();
        }
      }

      if (progress >= 1 && pulseFade > 0.01 && !still) {
        const base = w.start + w.dur + 0.06;
        if (t >= base) {
          const kMax = Math.floor((t - base) / w.pulseGap);
          const kMin = Math.max(0, Math.ceil((t - w.pulseDur - base) / w.pulseGap));
          for (let k = kMin; k <= kMax; k++) {
            const s = (t - (base + k * w.pulseGap)) / w.pulseDur;
            if (s < 0 || s > 1) continue;
            const edge = smoothstep(0, 0.1, s) * (1 - smoothstep(0.9, 1, s));
            const pa = edge * pulseFade;
            if (pa < 0.01) continue;
            const tailLen = clamp(12 / w.length, 0.04, 0.2);
            const ta = Math.max(0, s - tailLen);
            if (s - ta > 1e-4) {
              quadSub(x0, y0, ctrlX, ctrlY, x2, y2, ta, s, subScratch);
              ctx.strokeStyle = rgba(carmine, 0.34 * pa);
              ctx.lineWidth = 1.15;
              ctx.beginPath();
              ctx.moveTo(subScratch[0], subScratch[1]);
              ctx.quadraticCurveTo(subScratch[2], subScratch[3], subScratch[4], subScratch[5]);
              ctx.stroke();
            }
            quadPoint(x0, y0, ctrlX, ctrlY, x2, y2, s, ptScratch);
            ctx.fillStyle = rgba(carmine, 0.86 * pa);
            ctx.beginPath();
            ctx.arc(ptScratch[0], ptScratch[1], 1.45 + 0.5 * w.seed, 0, TAU);
            ctx.fill();
          }
        }
      }
    }
  }

  function drawLabels(t: number, still: boolean): void {
    if (!scene || !webCtx) return;
    const ctx = webCtx;
    const nodes = scene.nodes;
    const fadeStart = scene.labelFadeStart;
    const fadeDur = scene.labelFadeDur;
    const out = still ? 1 : 1 - smoothstep(fadeStart, fadeStart + fadeDur, t);
    if (out <= 0.005) return;
    ctx.font = view.compact ? LABEL_FONT_COMPACT : LABEL_FONT_DESKTOP;
    ctx.textBaseline = "middle";
    (ctx as CanvasRenderingContext2D & { letterSpacing?: string }).letterSpacing = LABEL_TRACKING;
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      const u = clamp((t - (n.appearAt + TIMELINE.labelDelay)) / TIMELINE.labelIn, 0, 1);
      const alpha = smoothstep(0, 1, u) * out * 0.8;
      if (alpha <= 0.01) continue;
      ctx.fillStyle = rgba(palette.ink, alpha);
      ctx.textAlign = n.labelAlign === "left" ? "left" : n.labelAlign === "right" ? "right" : "center";
      const rise = (1 - easeOutCubic(u)) * 3;
      ctx.fillText(n.label, n.labelX, n.labelY + rise);
    }
    (ctx as CanvasRenderingContext2D & { letterSpacing?: string }).letterSpacing = "0em";
  }

  function drawNodes(still: boolean): void {
    if (!scene || !webCtx) return;
    const ctx = webCtx;
    const nodes = scene.nodes;
    const ink = palette.ink;
    const carmine = palette.carmine;
    const compact = view.compact;
    const glyphW = compact ? 0.98 : 1.12;
    ctx.lineCap = "round";

    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      const ga = nGlyphA[i];
      if (ga <= 0.005) continue;
      const x = nX[i];
      const y = nY[i];
      const R = n.glyphR * nGlyphScale[i];
      if (R < 0.2) continue;
      const glow = still ? 0 : clamp(nGlow[i], 0, 1.6);

      // soft carmine aura when lit
      if (glow > 0.02) {
        ctx.fillStyle = rgba(carmine, 0.07 * glow * ga);
        ctx.beginPath();
        ctx.arc(x, y, R + 7 + 2.5 * glow, 0, TAU);
        ctx.fill();
        ctx.strokeStyle = rgba(carmine, 0.46 * glow * ga);
        ctx.lineWidth = 1.35;
        ctx.beginPath();
        ctx.arc(x, y, R + 1.1, 0, TAU);
        ctx.stroke();

        const age = nRippleAge[i];
        if (age >= 0 && age < 0.55) {
          ctx.strokeStyle = rgba(carmine, (1 - age / 0.55) * 0.34 * ga);
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.arc(x, y, R + 4.5 + age * 20, 0, TAU);
          ctx.stroke();
        }
      }

      if (n.kind === "service") {
        ctx.strokeStyle = rgba(ink, 0.86 * ga);
        ctx.lineWidth = glyphW;
        ctx.beginPath();
        ctx.arc(x, y, R, 0, TAU);
        ctx.stroke();
        ctx.fillStyle = rgba(ink, 0.92 * ga);
        ctx.beginPath();
        ctx.arc(x, y, Math.max(1.05, R * 0.2), 0, TAU);
        ctx.fill();
        if (glow > 0.02) {
          ctx.fillStyle = rgba(carmine, 0.7 * Math.min(glow, 1) * ga);
          ctx.beginPath();
          ctx.arc(x, y, Math.max(1.05, R * 0.2) + 0.3, 0, TAU);
          ctx.fill();
        }
      } else {
        // spark / asterisk: four long rays + four short ticks, hand-set
        const rot = (n.seed - 0.5) * 0.5;
        ctx.strokeStyle = rgba(ink, 0.86 * ga);
        ctx.lineWidth = glyphW * 1.05;
        ctx.beginPath();
        for (let k = 0; k < 4; k++) {
          const a = rot + (k * Math.PI) / 4;
          const len = (k % 2 === 0 ? 1.24 : 0.95) * R;
          const c = Math.cos(a) * len;
          const s = Math.sin(a) * len;
          ctx.moveTo(x - c, y - s);
          ctx.lineTo(x + c, y + s);
        }
        for (let k = 0; k < 4; k++) {
          const a = rot + Math.PI / 8 + (k * Math.PI) / 4;
          const len = 0.46 * R;
          const c = Math.cos(a) * len;
          const s = Math.sin(a) * len;
          ctx.moveTo(x - c, y - s);
          ctx.lineTo(x + c, y + s);
        }
        ctx.stroke();
        ctx.fillStyle = rgba(ink, 0.92 * ga);
        ctx.beginPath();
        ctx.arc(x, y, Math.max(1.2, R * 0.22), 0, TAU);
        ctx.fill();
        if (glow > 0.02) {
          ctx.fillStyle = rgba(carmine, 0.72 * Math.min(glow, 1) * ga);
          ctx.beginPath();
          ctx.arc(x, y, Math.max(1.2, R * 0.22) + 0.35, 0, TAU);
          ctx.fill();
        }
      }
    }
  }

  /* ————————————————————————————————————————————
     The frame
     ———————————————————————————————————————————— */

  function drawAt(t: number, opts: DrawOptions = {}): void {
    if (!scene || !webCtx || disposed) return;
    const ctx = webCtx;
    const still = opts.still === true;
    const tt = still ? stillTime : t;
    const pRaw = (tt - scene.holdEnd) / TIMELINE.vortex;
    const p = still ? 0 : clamp(pRaw, 0, 1);
    const preE = still ? 0 : smoothstep(scene.preEchoStart, scene.holdEnd, tt);
    const holdEnd = scene.holdEnd;
    const px = opts.deterministic ? 0 : panX;
    const py = opts.deterministic ? 0 : panY;

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, web.width, web.height);
    ctx.setTransform(view.dpr, 0, 0, view.dpr, px * view.dpr, py * view.dpr);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";

    computeNodes(tt, p, preE, holdEnd);
    computeNodeLight(tt, holdEnd);

    // the swarm condenses out of the pre-echo and takes over during the vortex
    threadsShown = 0;
    if (!still && (tt > scene.preEchoStart || p > 0)) {
      drawSwarm(tt, p, preE, scene.center.x, scene.center.y);
    }

    drawWires(tt, p, holdEnd, still);
    drawLabels(tt, still);
    drawNodes(still);
  }

  /* ————————————————————————————————————————————
     Opacity: lazy fade-in and the scroll fade
     ———————————————————————————————————————————— */

  function computeScrollFade(): number {
    if (reducedMotion) return 1;
    const r = root.getBoundingClientRect();
    const h = r.height || 1;
    const out = clamp(-r.top / (h * 0.85), 0, 1);
    return 1 - 0.62 * smoothstep(0, 1, out);
  }

  function applyOpacity(): void {
    if (disposed) return;
    scrollFade = computeScrollFade();
    const reveal = reducedMotion ? 1 : smoothstep(0, 0.42, elapsed);
    const webO = Math.round(clamp(reveal * scrollFade, 0, 1) * 1000) / 1000;
    const groundO = Math.round(scrollFade * 1000) / 1000;
    if (webO !== lastWebOpacity) {
      web.style.opacity = String(webO);
      lastWebOpacity = webO;
    }
    if (groundO !== lastGroundOpacity) {
      ground.style.opacity = String(groundO);
      lastGroundOpacity = groundO;
    }
  }

  function onScroll(): void {
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      applyOpacity();
    });
  }

  /* ————————————————————————————————————————————
     The clock: only runs while visible, visible tab, not paused
     ———————————————————————————————————————————— */

  function isActive(): boolean {
    return (
      !disposed && visible && !document.hidden && !userPaused && !manualSeek && !reducedMotion
    );
  }

  function tick(now: number): void {
    raf = 0;
    if (!isActive()) {
      running = false;
      return;
    }
    const dt = clamp((now - lastNow) / 1000, 0, 0.05);
    lastNow = now;
    if (dt > 0) {
      elapsed += dt;
      if (dt < 0.05 || dtEma === 0) {
        fpsEma = fpsEma ? fpsEma + (1 / dt - fpsEma) * 0.05 : 1 / dt;
        dtEma = dtEma ? dtEma + (dt - dtEma) * 0.08 : dt;
      }
    }
    if (!reducedMotion) {
      const k = 1 - Math.exp(-dt / 0.22);
      panX += (targetPanX - panX) * k;
      panY += (targetPanY - panY) * k;
    }
    const t0 = performance.now();
    drawAt(elapsed);
    lastFrameMs = performance.now() - t0;
    frameMsEma = frameMsEma ? frameMsEma + (lastFrameMs - frameMsEma) * 0.08 : lastFrameMs;
    frames++;
    applyOpacity();
    raf = requestAnimationFrame(tick);
  }

  function startLoop(): void {
    if (disposed || running || !isActive()) return;
    running = true;
    lastNow = performance.now();
    raf = requestAnimationFrame(tick);
  }

  function stopLoop(): void {
    running = false;
    if (raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
  }

  function drawStill(): void {
    if (disposed) return;
    drawAt(stillTime, { still: true, deterministic: true });
    frames++;
    applyOpacity();
  }

  /** Redraw one frame when the loop is not running (paused, hidden, reduced). */
  function redrawIdle(): void {
    if (disposed) return;
    if (reducedMotion) {
      drawStill();
      return;
    }
    if (!running) {
      drawAt(elapsed, { deterministic: manualSeek || userPaused || !visible });
      applyOpacity();
    }
  }

  /* ————————————————————————————————————————————
     Events
     ———————————————————————————————————————————— */

  function onIntersect(entries: IntersectionObserverEntry[]): void {
    const entry = entries[entries.length - 1];
    visible = entry ? entry.isIntersecting : true;
    if (isActive()) startLoop();
    else {
      stopLoop();
      if (reducedMotion) drawStill();
      else applyOpacity();
    }
  }

  function onVisibilityChange(): void {
    if (document.hidden) {
      stopLoop();
      applyOpacity();
    } else if (isActive()) {
      startLoop();
    } else if (reducedMotion) {
      drawStill();
    }
  }

  function onReducedChange(e: MediaQueryListEvent): void {
    reducedMotion = e.matches;
    panX = 0;
    panY = 0;
    targetPanX = 0;
    targetPanY = 0;
    if (reducedMotion) {
      stopLoop();
      drawStill();
    } else {
      userPaused = false;
      manualSeek = false;
      startLoop();
    }
  }

  function onThemeAttr(): void {
    refreshTheme();
  }

  function onColorSchemeChange(): void {
    refreshTheme();
  }

  function onPointerMove(e: PointerEvent): void {
    if (reducedMotion || e.pointerType === "touch") return;
    const r = root.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return;
    const nx = clamp(((e.clientX - r.left) / r.width) * 2 - 1, -1, 1);
    const ny = clamp(((e.clientY - r.top) / r.height) * 2 - 1, -1, 1);
    targetPanX = -nx * (view.compact ? 2.6 : 5.5);
    targetPanY = -ny * (view.compact ? 1.8 : 3.6);
  }

  function onPointerLeave(): void {
    targetPanX = 0;
    targetPanY = 0;
  }

  let resizeRaf = 0;
  function scheduleRelayout(): void {
    if (resizeRaf || disposed) return;
    resizeRaf = requestAnimationFrame(() => {
      resizeRaf = 0;
      relayout();
    });
  }

  function onPageHide(): void {
    stopLoop();
  }

  function onPageShow(): void {
    if (disposed) return;
    if (reducedMotion) drawStill();
    else if (isActive()) startLoop();
  }

  /* ————————————————————————————————————————————
     Disposal
     ———————————————————————————————————————————— */

  let io: IntersectionObserver | null = null;
  let ro: ResizeObserver | null = null;
  let themeMo: MutationObserver | null = null;

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    stopLoop();
    if (scrollRaf) cancelAnimationFrame(scrollRaf);
    if (resizeRaf) cancelAnimationFrame(resizeRaf);
    io?.disconnect();
    ro?.disconnect();
    themeMo?.disconnect();
    window.removeEventListener("resize", scheduleRelayout);
    window.removeEventListener("scroll", onScroll);
    window.removeEventListener("pagehide", onPageHide);
    window.removeEventListener("pageshow", onPageShow);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    document.removeEventListener("astro:before-swap", dispose);
    root.removeEventListener("pointermove", onPointerMove);
    root.removeEventListener("pointerleave", onPointerLeave);
    reducedQuery.removeEventListener?.("change", onReducedChange);
    darkQuery.removeEventListener?.("change", onColorSchemeChange);
    delete root.dataset.heroMounted;
    if (window.__heroNetwork === handle) window.__heroNetwork = null;
    nodeDotsDebug = [];
  }

  /* ————————————————————————————————————————————
     Boot
     ———————————————————————————————————————————— */

  visible = (() => {
    const r = root.getBoundingClientRect();
    return r.bottom > 0 && r.top < (window.innerHeight || 0) && r.right > 0 && r.left < (window.innerWidth || 0);
  })();
  reducedMotion = reducedQuery.matches;
  applyPalette(readTheme());
  build(measure());
  root.dataset.heroMounted = "1";

  io = new IntersectionObserver(onIntersect, { threshold: 0 });
  ro = new ResizeObserver(scheduleRelayout);
  themeMo = new MutationObserver(onThemeAttr);

  io.observe(root);
  ro.observe(root);
  themeMo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  window.addEventListener("resize", scheduleRelayout, { passive: true });
  window.addEventListener("scroll", onScroll, { passive: true });
  window.addEventListener("pagehide", onPageHide);
  window.addEventListener("pageshow", onPageShow);
  document.addEventListener("visibilitychange", onVisibilityChange);
  document.addEventListener("astro:before-swap", dispose);
  root.addEventListener("pointermove", onPointerMove, { passive: true });
  root.addEventListener("pointerleave", onPointerLeave);
  reducedQuery.addEventListener?.("change", onReducedChange);
  darkQuery.addEventListener?.("change", onColorSchemeChange);

  if (document.fonts?.ready) {
    document.fonts.ready.then(() => {
      if (disposed) return;
      measureLabelGuard();
      if (!running) redrawIdle();
    });
  }

  if (reducedMotion) {
    drawStill();
  } else {
    drawAt(0, { deterministic: true });
    applyOpacity();
  }
  // If the observer's first callback never fires (e.g. height 0 at boot), the
  // loop still starts for an on-screen hero.
  if (!reducedMotion) startLoop();

  /* ————————————————————————————————————————————
     Debug handle
     ———————————————————————————————————————————— */

  const getPhase = (t: number): HeroPhase => {
    if (reducedMotion) return "still";
    if (!scene) return "build";
    if (t < scene.buildEnd) return "build";
    if (t < scene.holdEnd) return "hold";
    if (t < scene.vortexEnd) return "vortex";
    return "swarm";
  };

  const handle: HeroNetworkDebug = {
    mounted: true,
    timeline: TIMELINE,
    metrics(): HeroMetrics {
      const t = reducedMotion ? stillTime : elapsed;
      let joined = 0;
      let marks = 0;
      if (scene) {
        if (!reducedMotion && t >= scene.vortexEnd) joined = scene.nodes.length;
        for (let i = 0; i < nDotMix.length; i++) if (nDotMix[i] > 0.02) marks++;
      }
      let vp = 0;
      let swirlScale = 1;
      let sweepX = 0;
      let sweepY = 0;
      let flowRate = 1;
      let flowAdvance = 0;
      if (scene && !reducedMotion) {
        vp = clamp((t - scene.holdEnd) / (scene.vortexEnd - scene.holdEnd), 0, 1);
        swirlScale = vp > 0 ? bloomAt(vp) : 1;
        const preFrac = VORTEX_PRE_DRIFT_PX / Math.max(1, scene.driftX);
        const main = vp > 0 ? driftMain(vp) : 0;
        const k =
          vp > 0
            ? main + preFrac * (1 - smoothstep(0, 0.34, vp))
            : 0;
        sweepX = -scene.driftX * k;
        sweepY = scene.driftY * k + scene.driftY * DRIFT_ARC * Math.sin(Math.PI * main);
        if (t > scene.holdEnd) {
          if (t < scene.vortexEnd) {
            flowRate = flowRateAt(vp, scene.compact);
            flowAdvance = flowOffsetAt(vp);
          } else {
            flowAdvance = flowTable[NODE_TABLE_STEPS] + (t - scene.vortexEnd);
          }
        }
      }
      return {
        mounted: true,
        phase: getPhase(t),
        elapsed,
        buildEnd: scene?.buildEnd ?? 0,
        holdEnd: scene?.holdEnd ?? 0,
        vortexEnd: scene?.vortexEnd ?? 0,
        nodes: scene?.nodes.length ?? 0,
        wires: scene?.wires.length ?? 0,
        swirlDots: scene?.particles.length ?? 0,
        nodeDots: scene?.nodes.length ?? 0,
        totalDots: (scene?.particles.length ?? 0) + (scene?.nodes.length ?? 0),
        threads: scene?.threads.length ?? 0,
        compact: view.compact,
        reducedMotion,
        theme,
        dpr: view.dpr,
        width: view.width,
        height: view.height,
        running,
        visible,
        paused: userPaused || manualSeek,
        frames,
        fps: fpsEma,
        frameMs: frameMsEma,
        lastFrameMs,
        joinedNodes: joined,
        nodeDotMarks: marks,
        threadsShown,
        vortexProgress: vp,
        swirlScale,
        figureSweep: { x: sweepX, y: sweepY },
        flowRate,
        flowAdvance,
        webOpacity: lastWebOpacity,
        scrollFade,
        pointer: { x: panX, y: panY },
      };
    },
    seek(seconds: number): void {
      if (!scene) return;
      userPaused = false;
      manualSeek = true;
      stopLoop();
      elapsed = clamp(seconds, 0, 100000);
      if (reducedMotion) {
        drawStill();
      } else {
        drawAt(elapsed, { deterministic: true });
        applyOpacity();
      }
      frames++;
    },
    play(): void {
      manualSeek = false;
      userPaused = false;
      if (reducedMotion) return;
      if (elapsed >= (scene?.vortexEnd ?? 0) + 60) elapsed = 0;
      lastNow = performance.now();
      startLoop();
      if (!running) {
        // offscreen or hidden: draw the current frame so state is current
        drawAt(elapsed, { deterministic: true });
        applyOpacity();
      }
    },
    pause(): void {
      userPaused = true;
      stopLoop();
      if (!reducedMotion) {
        drawAt(elapsed, { deterministic: true });
        applyOpacity();
      }
    },
    restart(): void {
      elapsed = 0;
      frames = 0;
      fpsEma = 0;
      dtEma = 0;
      frameMsEma = 0;
      lastFrameMs = 0;
      panX = 0;
      panY = 0;
      targetPanX = 0;
      targetPanY = 0;
      userPaused = false;
      manualSeek = false;
      if (reducedMotion) {
        drawStill();
        return;
      }
      drawAt(0, { deterministic: true });
      applyOpacity();
      lastNow = performance.now();
      startLoop();
    },
    dispose,
    bench(framesWanted = 120, start?: number) {
      if (!scene || !webCtx) {
        return { frames: 0, start: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0, dots: 0 };
      }
      const n = Math.max(1, Math.min(600, Math.floor(framesWanted)));
      const t0Start = start ?? scene.holdEnd + 0.9;
      const times: number[] = [];
      for (let i = 0; i < n; i++) {
        const t = t0Start + i / 60;
        const t0 = performance.now();
        drawAt(t, { deterministic: true });
        // force canvas work to flush so the measurement includes raster cost
        webCtx.getImageData(0, 0, 1, 1);
        times.push(performance.now() - t0);
      }
      times.sort((a, b) => a - b);
      const sum = times.reduce((s, v) => s + v, 0);
      if (!reducedMotion) drawAt(elapsed, { deterministic: true });
      return {
        frames: n,
        start: t0Start,
        avgMs: sum / n,
        p50Ms: times[Math.floor(n * 0.5)],
        p95Ms: times[Math.min(n - 1, Math.floor(n * 0.95))],
        maxMs: times[n - 1],
        dots: (scene?.particles.length ?? 0) + (scene?.nodes.length ?? 0),
      };
    },
    nodeDots(): NodeDotSample[] {
      return nodeDotsDebug.map((d) => ({ ...d }));
    },
    nodePositions(): { id: string; x: number; y: number; glyph: number; dot: number }[] {
      if (!scene) return [];
      return scene.nodes.map((n, i) => ({
        id: n.id,
        x: nX[i],
        y: nY[i],
        glyph: nGlyphA[i],
        dot: nDotMix[i],
      }));
    },
  };

  return {
    root,
    instance: { dispose },
    handle,
  };
}

interface HeroInstance {
  dispose(): void;
}

let activeInstance: HeroInstance | null = null;

/* ————————————————————————————————————————————————
   Mount
   ———————————————————————————————————————————————— */

export function mountHeroNetwork(rootArg?: HTMLElement | null): HeroNetworkDebug | null {
  if (typeof window === "undefined" || typeof document === "undefined") return null;
  const root =
    rootArg ??
    document.querySelector<HTMLElement>("[data-hero-network]") ??
    null;
  if (!root) return null;

  // Already mounted on this element (double script / view transition): reuse.
  if (root.dataset.heroMounted === "1" && window.__heroNetwork?.mounted) {
    return window.__heroNetwork;
  }
  if (activeInstance) {
    activeInstance.dispose();
    activeInstance = null;
  }

  const created = createHeroNetwork(root);
  if (!created) return null;
  activeInstance = created.instance;
  window.__heroNetwork = created.handle;
  return created.handle;
}

export default mountHeroNetwork;
