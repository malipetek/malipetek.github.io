/*
 * HERO NETWORK — the plate's geometry and clock.
 *
 * Everything here is deterministic: nodes, 51 wires, the Saturn ringlets and
 * the vortex's shared angular-speed law are computed from a handful of fixed
 * seeds, so the composition is the same on every load and every resize.
 *
 * The single physical law is `omegaForRadius()`: a CCW vortex whose inner
 * bands turn faster than its outer ones. The stipple swarm, the figure's
 * leftward arc and the 13 persistent node-dots all read from it.
 */

export const TAU = Math.PI * 2;

export type ThemeName = "light" | "dark";
export type InkRgb = readonly [number, number, number];
export type Random = () => number;

export interface InkPalette {
  theme: ThemeName;
  paperBase: string;
  paperGlow: string;
  paperEdge: string;
  shade: InkRgb;
  ink: InkRgb;
  inkSoft: InkRgb;
  carmine: InkRgb;
  grainDark: InkRgb;
  grainLight: InkRgb;
  swirlAlpha: readonly [number, number, number, number, number];
}

export const PALETTES: Record<ThemeName, InkPalette> = {
  light: {
    theme: "light",
    paperBase: "#f2e9d6",
    paperGlow: "#fbf5e7",
    paperEdge: "#e6d8bd",
    shade: [118, 92, 54],
    ink: [43, 35, 24],
    inkSoft: [94, 82, 63],
    carmine: [145, 56, 35],
    grainDark: [82, 60, 32],
    grainLight: [255, 251, 240],
    swirlAlpha: [0.26, 0.4, 0.54, 0.68, 0.82],
  },
  dark: {
    theme: "dark",
    paperBase: "#1a1610",
    paperGlow: "#261e14",
    paperEdge: "#12100c",
    shade: [0, 0, 0],
    ink: [220, 207, 180],
    inkSoft: [164, 151, 128],
    carmine: [224, 158, 122],
    grainDark: [0, 0, 0],
    grainLight: [236, 220, 184],
    swirlAlpha: [0.24, 0.38, 0.54, 0.7, 0.85],
  },
};

export function rgba(rgb: InkRgb, alpha: number): string {
  const a = Math.max(0, Math.min(1, alpha));
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${a.toFixed(3)})`;
}

export const clamp = (v: number, lo: number, hi: number): number =>
  v < lo ? lo : v > hi ? hi : v;

export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

/** Smooth Hermite ramp; clamps outside [a, b]. */
export const smoothstep = (a: number, b: number, x: number): number => {
  const t = clamp((x - a) / (b - a || 1e-6), 0, 1);
  return t * t * (3 - 2 * t);
};

export const easeOutCubic = (t: number): number => {
  const x = clamp(t, 0, 1);
  return 1 - Math.pow(1 - x, 3);
};

export const easeInOutSine = (t: number): number => {
  const x = clamp(t, 0, 1);
  return 0.5 - 0.5 * Math.cos(Math.PI * x);
};

/** Wrap an angle into (-PI, PI]. */
export function wrapAngle(a: number): number {
  let x = (a + Math.PI) % TAU;
  if (x < 0) x += TAU;
  return x - Math.PI;
}

/** Small fast seeded PRNG, so the plate is identical from load to load. */
export function mulberry32(seed: number): Random {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Roughly gaussian in [-1, 1], mean 0. */
export const gaussian = (rand: Random): number =>
  (rand() + rand() + rand() - 1.5) / 1.5;

/* ————————————————————————————————————————————————
   The clock (seconds since the hero became visible)
   ———————————————————————————————————————————————— */

export const TIMELINE = {
  nodeStart: 0.14,
  nodeStaggerDesktop: 0.042,
  nodeStaggerCompact: 0.065,
  nodeAppear: 0.55,
  labelDelay: 0.22,
  labelIn: 0.46,
  wireStartDesktop: 0.62,
  wireStaggerDesktop: 0.074,
  wireStartCompact: 0.56,
  wireStaggerCompact: 0.17,
  hold: 5,
  labelOutDelay: 0.28,
  labelOutDur: 0.95,
  preEchoDur: 2,
  vortex: 4.8,
  webFade: 0.6,
} as const;

/* ————————————————————————————————————————————————
   Node specs. Offsets are from the medallion centre, designed at 1440×828
   and scaled with the sheet. The lower-left stays clear for the copy.
   ———————————————————————————————————————————————— */

interface NodeSpec {
  id: string;
  kind: "service" | "agent";
  label: string;
  ox: number;
  oy: number;
  lx: number;
  ly: number;
  align: "left" | "right" | "center";
}

const DESKTOP_NODES: readonly NodeSpec[] = [
  { id: "chat", kind: "service", label: "chat", ox: -331, oy: -66, lx: -12, ly: -11, align: "right" },
  { id: "agent-1", kind: "agent", label: "agent", ox: -243, oy: -171, lx: -10, ly: -12, align: "right" },
  { id: "email", kind: "service", label: "email", ox: -146, oy: -241, lx: -10, ly: -12, align: "right" },
  { id: "sheets", kind: "service", label: "sheets", ox: 29, oy: -261, lx: 0, ly: -17, align: "center" },
  { id: "agent-2", kind: "agent", label: "agent", ox: 189, oy: -221, lx: 10, ly: -14, align: "left" },
  { id: "shop", kind: "service", label: "shop", ox: 299, oy: -136, lx: 12, ly: -2, align: "left" },
  { id: "agent-3", kind: "agent", label: "agent", ox: 364, oy: -26, lx: 12, ly: 2, align: "left" },
  { id: "crm", kind: "service", label: "crm", ox: 329, oy: 79, lx: 12, ly: 4, align: "left" },
  { id: "agent-4", kind: "agent", label: "agent", ox: 189, oy: 114, lx: -11, ly: -7, align: "right" },
  { id: "calendar", kind: "service", label: "calendar", ox: 154, oy: 199, lx: -10, ly: -10, align: "right" },
  { id: "invoices", kind: "service", label: "invoices", ox: -1, oy: 224, lx: 11, ly: 5, align: "left" },
  { id: "drive", kind: "service", label: "drive", ox: -151, oy: 194, lx: -11, ly: -9, align: "right" },
  { id: "agent-5", kind: "agent", label: "agent", ox: -231, oy: 94, lx: 12, ly: -3, align: "left" },
];

/* Narrow plates keep five services and no separate agent marks; the swirl is
   compressed to the same elliptical grammar. */
const COMPACT_NODES: readonly NodeSpec[] = [
  { id: "email", kind: "service", label: "email", ox: -115, oy: -50, lx: -9, ly: -11, align: "right" },
  { id: "sheets", kind: "service", label: "sheets", ox: 25, oy: -92, lx: 0, ly: -15, align: "center" },
  { id: "shop", kind: "service", label: "shop", ox: 122, oy: -12, lx: 10, ly: 0, align: "left" },
  { id: "crm", kind: "service", label: "crm", ox: 68, oy: 72, lx: 9, ly: 10, align: "left" },
  { id: "invoices", kind: "service", label: "invoices", ox: -62, oy: 86, lx: -8, ly: 10, align: "right" },
];

/* ————————————————————————————————————————————————
   The vortex law
   ———————————————————————————————————————————————— */

const OMEGA_INNER = 0.52; // rad/s — innermost ringlet (≈12s per turn)
const OMEGA_OUTER = 0.07; // rad/s — outermost skirt (≈90s per turn)

export function omegaForRadius(r: number, rIn: number, rOut: number): number {
  const x = clamp((r - rIn) / Math.max(1, rOut - rIn), 0, 1);
  return OMEGA_OUTER + (OMEGA_INNER - OMEGA_OUTER) * Math.pow(1 - x, 1.35);
}

/* Ten loose ringlets + inter-band dust — a Saturn-like alternation of tight
   bright rings and dark gaps, deliberately uneven: widths, gaps, brightness
   and share jump around so the swirl never reads as a perfect target.
   c/w/z/warp are fractions of the ring's radial span / outer radius, so the
   same bands fit every plate. */
interface BandDef {
  c: number;
  w: number;
  share: number;
  z: number;
  warp: number;
  size: number;
}

const BAND_DEFS: readonly BandDef[] = [
  { c: 0.05, w: 0.022, share: 0.06, z: 0.07, warp: 0.016, size: 0.9 },
  { c: 0.122, w: 0.048, share: 0.11, z: 0.064, warp: 0.02, size: 0.94 },
  { c: 0.218, w: 0.019, share: 0.05, z: 0.08, warp: 0.014, size: 0.96 },
  { c: 0.31, w: 0.06, share: 0.15, z: 0.06, warp: 0.024, size: 0.95 },
  { c: 0.43, w: 0.03, share: 0.07, z: 0.075, warp: 0.018, size: 0.98 },
  { c: 0.522, w: 0.044, share: 0.11, z: 0.062, warp: 0.021, size: 1.0 },
  { c: 0.632, w: 0.021, share: 0.055, z: 0.078, warp: 0.015, size: 1.02 },
  { c: 0.74, w: 0.068, share: 0.165, z: 0.057, warp: 0.026, size: 1.04 },
  { c: 0.868, w: 0.034, share: 0.085, z: 0.07, warp: 0.019, size: 1.05 },
  { c: 0.962, w: 0.023, share: 0.05, z: 0.066, warp: 0.016, size: 1.02 },
];

const BAND_SHARE_TOTAL = BAND_DEFS.reduce((sum, b) => sum + b.share, 0); // 0.905
const DUST_SHARE = 1 - BAND_SHARE_TOTAL; // 0.095 — loose dust between the ringlets

/* ————————————————————————————————————————————————
   Scene types
   ———————————————————————————————————————————————— */

export interface Point {
  x: number;
  y: number;
}

export interface NodeLayout {
  id: string;
  kind: "service" | "agent";
  label: string;
  x: number;
  y: number;
  labelX: number;
  labelY: number;
  labelAlign: "left" | "right" | "center";
  glyphR: number;
  appearAt: number;
  seed: number;
  /* How the node rides the vortex once it lets go. */
  planeR0: number;
  phi0: number;
  targetBand: number;
  targetR: number;
  omega: number;
  z0: number;
  dotR: number;
  dotSeed: number;
}

export interface Wire {
  index: number;
  kind: "spoke" | "service" | "agent";
  from: number;
  to: number;
  ctrlX: number;
  ctrlY: number;
  start: number;
  dur: number;
  alpha: number;
  width: number;
  pulseDur: number;
  pulseGap: number;
  dissolveStart: number;
  dissolveSpan: number;
  gapA: number;
  gapB: number;
  seed: number;
  length: number;
}

export interface SwirlBand {
  index: number;
  r: number;
  halfWidth: number;
  zAmp: number;
  warpAmp: number;
  size: number;
  phase: number;
  wavePhase: number;
  warpPhase: number;
  zPhase: number;
}

export interface SwirlParticle {
  band: number; // -1 = dust between ringlets
  dust: boolean;
  r: number;
  phi0: number;
  omega: number;
  z: number;
  size: number;
  twinkle: number;
  bucketBias: number;
}

export interface SwirlThread {
  a: number;
  b: number;
  period: number;
  offset: number;
  alpha: number;
  bow: number;
}

export interface SceneConfig {
  width: number;
  height: number;
  compact: boolean;
  center: Point;
  medalR: number;
  spokeEndR: number;
  nodeScale: number;
  geomScale: number;
  rIn: number;
  rOut: number;
  tilt: number;
  squash: number;
  cosT: number;
  sinT: number;
  sinI: number;
  nodes: NodeLayout[];
  wires: Wire[];
  bands: SwirlBand[];
  particles: SwirlParticle[];
  threads: SwirlThread[];
  totalDots: number;
  buildEnd: number;
  holdEnd: number;
  vortexEnd: number;
  preEchoStart: number;
  labelFadeStart: number;
  labelFadeDur: number;
  driftX: number;
  driftY: number;
}

export interface SceneInput {
  width: number;
  height: number;
  center: Point;
  medalR: number;
  compact: boolean;
  withSwirl: boolean;
}

/* ————————————————————————————————————————————————
   Scene builder
   ———————————————————————————————————————————————— */

function sampleQuad(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  t: number,
): Point {
  const u = 1 - t;
  return {
    x: u * u * x0 + 2 * u * t * x1 + t * t * x2,
    y: u * u * y0 + 2 * u * t * y1 + t * t * y2,
  };
}

export function buildScene(input: SceneInput): SceneConfig {
  const { width, height, center, medalR, compact, withSwirl } = input;

  const geomScale = compact
    ? clamp(width / 390, 1, 1.4)
    : clamp(Math.min(width / 1440, height / 828), 0.56, 1.18);
  const nodeScale = compact ? clamp(width / 390, 1, 1.38) : geomScale;
  const labelScale = compact ? nodeScale : clamp(geomScale, 0.86, 1.12);

  const tilt = compact ? 0.22 : 0.27;
  const squash = compact ? 0.36 : 0.34;
  const cosT = Math.cos(tilt);
  const sinT = Math.sin(tilt);
  const sinI = Math.sqrt(1 - squash * squash);

  const rOut = compact
    ? clamp(width * 0.52, 185, 400)
    : Math.max(220, 480 * geomScale);
  const rIn = compact ? medalR + 28 : Math.max(medalR + 30, 108 * geomScale);
  const spokeEndR = medalR + (compact ? 10 : 13);

  const swirlRand = mulberry32(0x51a7e11d);

  /* — bands — */
  const bands: SwirlBand[] = BAND_DEFS.map((def, index) => ({
    index,
    r: lerp(rIn, rOut, def.c),
    halfWidth: def.w * (rOut - rIn),
    zAmp: def.z * rOut,
    warpAmp: def.warp * rOut,
    size: def.size,
    phase: swirlRand() * TAU,
    wavePhase: swirlRand() * TAU,
    warpPhase: swirlRand() * TAU,
    zPhase: swirlRand() * TAU,
  }));

  /* — nodes — */
  const specs = compact ? COMPACT_NODES : DESKTOP_NODES;
  const nodeRand = mulberry32(0x7a1c0de5);
  const nodeStagger = compact ? TIMELINE.nodeStaggerCompact : TIMELINE.nodeStaggerDesktop;
  const nodes: NodeLayout[] = specs.map((spec, i) => {
    const x = center.x + spec.ox * nodeScale;
    const y = center.y + spec.oy * nodeScale;
    const glyphR = (spec.kind === "agent" ? 8.4 : 6.8) * (compact ? 0.78 : clamp(nodeScale, 0.84, 1.1));

    /* Inverse of the tilted/compressed plane → the node's orbit in the vortex. */
    const dx = x - center.x;
    const dy = y - center.y;
    const xr = dx * cosT + dy * sinT;
    const yr = -dx * sinT + dy * cosT;
    const y0 = yr / squash;
    const planeR0 = Math.hypot(xr, y0);
    const phi0 = Math.atan2(y0, xr);

    let targetBand = 0;
    let nearest = Infinity;
    for (const b of bands) {
      const d = Math.abs(b.r - planeR0);
      if (d < nearest) {
        nearest = d;
        targetBand = b.index;
      }
    }
    const targetR = bands[targetBand].r;
    const band = bands[targetBand];
    const seed = nodeRand();

    return {
      id: spec.id,
      kind: spec.kind,
      label: spec.label,
      x,
      y,
      labelX: x + spec.lx * labelScale,
      labelY: y + spec.ly * labelScale,
      labelAlign: spec.align,
      glyphR,
      appearAt: TIMELINE.nodeStart + i * nodeStagger,
      seed,
      planeR0,
      phi0,
      targetBand,
      targetR,
      omega: omegaForRadius(targetR, rIn, rOut),
      z0: gaussian(nodeRand) * band.zAmp * 0.28,
      dotR: (compact ? 1.72 : 2.24) + nodeRand() * 0.42,
      dotSeed: nodeRand(),
    };
  });

  /* — wires: 13 spokes + 28 service pairs + 10 agent links = 51 — */
  const wireRand = mulberry32(0x0b51ea11);
  const angleOf = (idx: number) =>
    Math.atan2(nodes[idx].y - center.y, nodes[idx].x - center.x);
  const radiusOf = (idx: number) =>
    Math.hypot(nodes[idx].x - center.x, nodes[idx].y - center.y);
  const nodeAnchorR = (n: NodeLayout) => n.glyphR + 0.6;

  const staticEnds = (from: number, to: number, kind: Wire["kind"], ctrlX: number, ctrlY: number) => {
    if (kind === "spoke") {
      const n = nodes[to];
      const cdx = ctrlX - center.x;
      const cdy = ctrlY - center.y;
      const cl = Math.hypot(cdx, cdy) || 1;
      const nx = ctrlX - n.x;
      const ny = ctrlY - n.y;
      const nl = Math.hypot(nx, ny) || 1;
      return {
        x0: center.x + (cdx / cl) * spokeEndR,
        y0: center.y + (cdy / cl) * spokeEndR,
        x2: n.x + (nx / nl) * nodeAnchorR(n),
        y2: n.y + (ny / nl) * nodeAnchorR(n),
      };
    }
    const a = nodes[from];
    const b = nodes[to];
    const ax = ctrlX - a.x;
    const ay = ctrlY - a.y;
    const al = Math.hypot(ax, ay) || 1;
    const bx = ctrlX - b.x;
    const by = ctrlY - b.y;
    const bl = Math.hypot(bx, by) || 1;
    return {
      x0: a.x + (ax / al) * nodeAnchorR(a),
      y0: a.y + (ay / al) * nodeAnchorR(a),
      x2: b.x + (bx / bl) * nodeAnchorR(b),
      y2: b.y + (by / bl) * nodeAnchorR(b),
    };
  };

  interface RawWire {
    kind: Wire["kind"];
    from: number;
    to: number;
  }
  const raw: RawWire[] = [];

  /* First: every node to the portrait at the centre. */
  nodes.forEach((_, i) => raw.push({ kind: "spoke", from: i, to: i }));

  /* Then services to one another, nearest neighbours first so the mesh closes
     like a woven ring before the long chords arrive. */
  const serviceIdx = nodes
    .map((n, i) => (n.kind === "service" ? i : -1))
    .filter((i) => i >= 0);
  const pairs: { a: number; b: number; d: number; sum: number }[] = [];
  for (let i = 0; i < serviceIdx.length; i++) {
    for (let j = i + 1; j < serviceIdx.length; j++) {
      const a = serviceIdx[i];
      const b = serviceIdx[j];
      const d = Math.abs(wrapAngle(angleOf(b) - angleOf(a)));
      pairs.push({ a, b, d, sum: a + b });
    }
  }
  pairs.sort((p, q) => p.d - q.d || p.sum - q.sum);
  pairs.forEach((p) => raw.push({ kind: "service", from: p.a, to: p.b }));

  /* Last: the five agent marks, each wiring two services (one in, one out). */
  if (!compact) {
    const links: [number, number][] = [
      [0, 1],
      [1, 2],
      [3, 4],
      [4, 5],
      [5, 6],
      [6, 7],
      [7, 8],
      [8, 9],
      [11, 12],
      [12, 0],
    ];
    links.forEach(([from, to]) => raw.push({ kind: "agent", from, to }));
  }

  const wireStart = compact ? TIMELINE.wireStartCompact : TIMELINE.wireStartDesktop;
  const wireStagger = compact ? TIMELINE.wireStaggerCompact : TIMELINE.wireStaggerDesktop;

  const wires: Wire[] = raw.map((r, index) => {
    const fromNode = nodes[r.from];
    const toNode = nodes[r.to];
    const chord =
      r.kind === "spoke"
        ? Math.hypot(toNode.x - center.x, toNode.y - center.y) - spokeEndR
        : Math.hypot(toNode.x - fromNode.x, toNode.y - fromNode.y);

    let ctrlX = center.x;
    let ctrlY = center.y;

    if (r.kind === "spoke") {
      const ang = angleOf(r.to) - 0.14 - (wireRand() - 0.5) * 0.06;
      const rCtrl = spokeEndR + (radiusOf(r.to) - spokeEndR) * (0.56 + (wireRand() - 0.5) * 0.05);
      ctrlX = center.x + Math.cos(ang) * rCtrl;
      ctrlY = center.y + Math.sin(ang) * rCtrl;
    } else {
      const angA = angleOf(r.from);
      const angB = angleOf(r.to);
      const d = wrapAngle(angB - angA);
      /* Bow outward from the portrait, with a slight CCW twist so the mesh
         already leans the way the vortex will turn. */
      const angMid = angA + d * 0.52 - 0.1 - (wireRand() - 0.5) * 0.07;
      const avgR = (radiusOf(r.from) + radiusOf(r.to)) * 0.5;
      const ctrlR =
        avgR +
        14 * nodeScale +
        0.17 * Math.abs(d) * avgR +
        0.05 * chord +
        (wireRand() - 0.5) * 10 * nodeScale;
      ctrlX = center.x + Math.cos(angMid) * ctrlR;
      ctrlY = center.y + Math.sin(angMid) * ctrlR;
    }

    const ends = staticEnds(r.from, r.to, r.kind, ctrlX, ctrlY);
    let length = 0;
    let prev = sampleQuad(ends.x0, ends.y0, ctrlX, ctrlY, ends.x2, ends.y2, 0);
    for (let s = 1; s <= 20; s++) {
      const p = sampleQuad(ends.x0, ends.y0, ctrlX, ctrlY, ends.x2, ends.y2, s / 20);
      length += Math.hypot(p.x - prev.x, p.y - prev.y);
      prev = p;
    }

    const start = wireStart + index * wireStagger + (wireRand() - 0.5) * 0.016;
    const dur = compact
      ? 0.64 + clamp(length / 780, 0.04, 0.28) + wireRand() * 0.08
      : 0.54 + clamp(length / 950, 0.05, 0.34) + wireRand() * 0.08;

    const isSpoke = r.kind === "spoke";
    const isAgent = r.kind === "agent";
    const alpha = isSpoke
      ? 0.52 + wireRand() * 0.12
      : isAgent
        ? 0.58 + wireRand() * 0.12
        : 0.38 + wireRand() * 0.2;
    const baseWidth = isSpoke
      ? 0.9 + wireRand() * 0.16
      : isAgent
        ? 0.96 + wireRand() * 0.16
        : 0.74 + wireRand() * 0.2;

    const pulseDur = clamp(length / (compact ? 320 : 385), 0.8, 2.0);
    const pulseGap = 0.38 + wireRand() * 0.78;

    return {
      index,
      kind: r.kind,
      from: r.from,
      to: r.to,
      ctrlX,
      ctrlY,
      start,
      dur,
      alpha,
      width: baseWidth * (compact ? 0.94 : clamp(nodeScale, 0.82, 1.08)),
      pulseDur,
      pulseGap,
      dissolveStart: 0.14 + wireRand() * 0.24,
      dissolveSpan: 0.34 + wireRand() * 0.14,
      gapA: 0.29 + wireRand() * 0.1,
      gapB: 0.61 + wireRand() * 0.1,
      seed: wireRand(),
      length,
    };
  });

  const buildEnd = wires.reduce((m, w) => Math.max(m, w.start + w.dur), 0);
  const holdEnd = buildEnd + TIMELINE.hold;
  const vortexEnd = holdEnd + TIMELINE.vortex;
  const preEchoStart = holdEnd - TIMELINE.preEchoDur;
  const labelFadeStart = buildEnd + TIMELINE.labelOutDelay;
  const labelFadeDur = TIMELINE.labelOutDur;

  /* — the swarm — */
  const particles: SwirlParticle[] = [];
  const threads: SwirlThread[] = [];
  let totalDots = 0;

  if (withSwirl) {
    totalDots = compact
      ? Math.round(
          clamp(
            1280 * clamp(width / 390, 0.9, 1.55) * clamp(height / 658, 0.78, 1.22),
            920,
            2300,
          ),
        )
      : Math.round(clamp((width * height) / (1440 * 828), 0.55, 1.18) * 5400);

    const dustCount = Math.round(totalDots * DUST_SHARE);
    const bandTotal = totalDots - dustCount;

    const pushParticle = (
      bandIndex: number,
      dust: boolean,
      r: number,
      z: number,
      size: number,
    ) => {
      const clampedR = clamp(r, rIn - 1, rOut + 4);
      particles.push({
        band: bandIndex,
        dust,
        r: clampedR,
        phi0: swirlRand() * TAU,
        omega: omegaForRadius(clampedR, rIn, rOut),
        z,
        size: size * (compact ? 0.86 : 1),
        twinkle: swirlRand() * TAU,
        bucketBias: dust ? -0.14 : 0,
      });
    };

    let remaining = bandTotal;
    for (let bi = 0; bi < bands.length; bi++) {
      const band = bands[bi];
      const def = BAND_DEFS[bi];
      const count =
        bi === bands.length - 1
          ? remaining
          : Math.round(bandTotal * (def.share / BAND_SHARE_TOTAL));
      remaining -= count;
      for (let k = 0; k < count; k++) {
        /* Loose: a triangular spread inside the ringlet, a few heavier grains. */
        const offset = (swirlRand() + swirlRand() - 1) * band.halfWidth;
        const r = band.r + offset + (swirlRand() - 0.5) * 2.4;
        const z = gaussian(swirlRand) * band.zAmp * 0.62;
        let size = (0.68 + swirlRand() * 0.44) * band.size;
        /* a few heavier grains, like ink that pooled on the plate */
        if (swirlRand() < 0.035) size *= 1.45 + swirlRand() * 0.45;
        pushParticle(bi, false, r, z, size);
      }
    }

    for (let k = 0; k < dustCount; k++) {
      const r = lerp(rIn, rOut, swirlRand());
      const z = gaussian(swirlRand) * rOut * 0.045;
      const size = 0.5 + swirlRand() * 0.34;
      pushParticle(-1, true, r, z, size);
    }

    /* Hair-thin threads: mostly between same-ringlet neighbours (same omega,
       so they stay neighbours), the rest bridging a gap into the next band. */
    const targetThreads = compact ? 11 : 22;
    let attempts = 0;
    while (threads.length < targetThreads && attempts < 14000) {
      attempts++;
      const ia = Math.floor(swirlRand() * particles.length);
      const ib = Math.floor(swirlRand() * particles.length);
      if (ia === ib) continue;
      const a = particles[ia];
      const b = particles[ib];
      if (a.dust || b.dust) continue;
      const bandGap = Math.abs(a.band - b.band);
      if (bandGap > 1) continue;
      /* span the gap on roughly a third of the web */
      if (bandGap === 1 && swirlRand() > 0.45) continue;
      const span = Math.abs(wrapAngle(a.phi0 - b.phi0));
      if (span > (bandGap === 0 ? 0.26 : 0.17)) continue;
      const dr = Math.abs(a.r - b.r);
      if (dr > (bandGap === 0 ? (rOut - rIn) * 0.085 : (rOut - rIn) * 0.18)) continue;
      if (threads.some((t) => t.a === ia || t.a === ib || t.b === ia || t.b === ib)) continue;
      threads.push({
        a: ia,
        b: ib,
        period: 5.5 + swirlRand() * 5.5,
        offset: swirlRand() * 10,
        alpha: 0.1 + swirlRand() * 0.12,
        bow: (swirlRand() - 0.5) * 26 * nodeScale,
      });
    }
  }

  return {
    width,
    height,
    compact,
    center,
    medalR,
    spokeEndR,
    nodeScale,
    geomScale,
    rIn,
    rOut,
    tilt,
    squash,
    cosT,
    sinT,
    sinI,
    nodes,
    wires,
    bands,
    particles,
    threads,
    totalDots,
    buildEnd,
    holdEnd,
    vortexEnd,
    preEchoStart,
    labelFadeStart,
    labelFadeDur,
    /* The long sweep: the figure is carried left and lifted across the open
       plate before the vortex reels it back into the ring. */
    driftX: compact ? clamp(center.x * 0.22, 36, 70) : clamp(center.x * 0.45, 200, 500),
    driftY: compact ? -clamp(height * 0.04, 14, 30) : -clamp(height * 0.12, 45, 115),
  };
}
