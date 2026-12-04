/* ————————————————————————————————————————————————
   The studies the swarm draws. Three renaissance plates, each built
   from geometry alone — no image assets — as a set of ink strokes
   sampled into point clouds the agents fly to. A plate also knows how
   to lay its own faint construction drawing (compass arcs, guides,
   registration marks) on the layer behind the ink.
   ———————————————————————————————————————————————— */

export interface Frame {
  cx: number;
  cy: number;
  r: number;
  mobile: boolean;
}

/** Where a study sits on the sheet: right of centre on a desk, centred
    and higher on a phone (the copy block owns the bottom). */
export function frameOf(w: number, h: number): Frame {
  const mobile = w < 720;
  const cx = mobile ? w * 0.5 : w * 0.62;
  // On a phone the copy owns the lower half: the plate sits above it.
  const cy = mobile ? h * 0.3 : h * 0.46;
  const r = mobile ? Math.min(w * 0.36, h * 0.21) : Math.min(w * 0.26, h * 0.36);
  return { cx, cy, r, mobile };
}

export interface Sub {
  /** Flat x,y pairs in hero-space pixels, with a hand wobble baked in. */
  xy: Float32Array;
  closed: boolean;
  /** Red-chalk (sanguine) strokes: the accent pen gets these points. */
  warm: boolean;
}

export interface Plate {
  subs: Sub[];
  /** Total sampled points across all strokes. */
  count: number;
}

const TAU = Math.PI * 2;

/** A plate under construction. Every stroke is sampled at drawing
    density — enough points that an agent perching on each one, or a
    line joining them, reads as one continuous pen stroke. */
class Pen {
  subs: Sub[] = [];
  count = 0;

  push(pts: number[], closed: boolean, warm: boolean) {
    // A pen stroke is never quite straight: bake a ~1.2px wobble in,
    // so the ink the agents leave looks drawn, not plotted.
    const a = new Float32Array(pts.length);
    for (let i = 0; i < a.length; i++) a[i] = pts[i] + (Math.random() * 2 - 1) * 1.2;
    this.subs.push({ xy: a, closed, warm });
    this.count += a.length / 2;
  }

  circle(cx: number, cy: number, r: number, n: number, warm = false) {
    this.ellipse(cx, cy, r, r, 0, n, warm);
  }

  ellipse(
    cx: number, cy: number, rx: number, ry: number, rot: number, n: number, warm = false,
  ) {
    const pts: number[] = [];
    const c = Math.cos(rot), s = Math.sin(rot);
    for (let i = 0; i < n; i++) {
      const t = (i / n) * TAU;
      const x = Math.cos(t) * rx, y = Math.sin(t) * ry;
      pts.push(cx + x * c - y * s, cy + x * s + y * c);
    }
    this.push(pts, true, warm);
  }

  /** An open arc (part of an ellipse, from a0 to a1 radians). */
  arc(
    cx: number, cy: number, rx: number, ry: number, rot: number,
    a0: number, a1: number, n: number, warm = false,
  ) {
    const pts: number[] = [];
    const c = Math.cos(rot), s = Math.sin(rot);
    for (let i = 0; i <= n; i++) {
      const t = a0 + ((a1 - a0) * i) / n;
      const x = Math.cos(t) * rx, y = Math.sin(t) * ry;
      pts.push(cx + x * c - y * s, cy + x * s + y * c);
    }
    this.push(pts, false, warm);
  }

  line(x1: number, y1: number, x2: number, y2: number, n: number, warm = false) {
    const pts: number[] = [];
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      pts.push(x1 + (x2 - x1) * t, y1 + (y2 - y1) * t);
    }
    this.push(pts, false, warm);
  }

  plate(): Plate {
    return { subs: this.subs, count: this.count };
  }
}

/** The engraver's ground shadow: a fan of short strokes under the
    study, as on a printed plate. */
function hatchGround(p: Pen, cx: number, cy: number, r: number) {
  const y = cy + r * 1.12;
  for (let k = -4; k <= 4; k++) {
    const len = r * 0.52 * (1 - Math.abs(k) / 5.4);
    const x = cx + k * r * 0.13;
    p.line(x - len / 2, y + Math.abs(k) * 1.6, x + len / 2, y + Math.abs(k) * 1.6, 5);
  }
}

/* ————— fig. 1 — the armillary sphere ————— */

function buildArmillary(w: number, h: number): Plate {
  const { cx, cy, r } = frameOf(w, h);
  const p = new Pen();
  // The equatorial band, wide face on.
  p.circle(cx, cy, r, 96);
  // Two horizon rings, tilted to and fro.
  p.ellipse(cx, cy, r * 0.99, r * 0.34, 0.42, 56);
  p.ellipse(cx, cy, r * 0.99, r * 0.34, -0.42, 56);
  // Meridians through the poles: one seen edge-on, one turned.
  p.ellipse(cx, cy, r * 0.36, r, 0, 52);
  p.ellipse(cx, cy, r * 0.36, r, 1.25, 44);
  // The polar axis, in red chalk, with its pole caps.
  const ax = Math.cos(-0.41), ay = Math.sin(-0.41);
  p.line(cx - ax * r * 1.16, cy - ay * r * 1.16, cx + ax * r * 1.16, cy + ay * r * 1.16, 24, true);
  p.circle(cx + ax * r * 1.16, cy + ay * r * 1.16, r * 0.04, 8, true);
  p.circle(cx - ax * r * 1.16, cy - ay * r * 1.16, r * 0.04, 8, true);
  // The little earth at the heart.
  p.circle(cx, cy, r * 0.07, 12);
  // Graduation ticks around the equator.
  for (let k = 0; k < 8; k++) {
    const t = k * (TAU / 8) + 0.19;
    p.line(
      cx + Math.cos(t) * r * 0.93, cy + Math.sin(t) * r * 0.93,
      cx + Math.cos(t) * r * 1.04, cy + Math.sin(t) * r * 1.04, 3,
    );
  }
  hatchGround(p, cx, cy, r);
  return p.plate();
}

/* ————— fig. 2 — the vitruvian frame ————— */

function buildVitruvian(w: number, h: number): Plate {
  const { cx, cy, r } = frameOf(w, h);
  const p = new Pen();
  // The circle and the square, the square set into its lower half.
  p.circle(cx, cy, r, 104);
  const s = r * 0.71;
  const sy = cy + r * 0.3;
  p.line(cx - s, sy - s, cx + s, sy - s, 22);
  p.line(cx + s, sy - s, cx + s, sy + s, 22);
  p.line(cx + s, sy + s, cx - s, sy + s, 22);
  p.line(cx - s, sy + s, cx - s, sy - s, 22);
  // The square's diagonals, and radii from the circle's heart to its
  // corners — the proportion guides of the drawing.
  p.line(cx - s, sy - s, cx + s, sy + s, 16);
  p.line(cx + s, sy - s, cx - s, sy + s, 16);
  for (const [kx, ky] of [[-1, -1], [1, -1], [1, 1], [-1, 1]] as const) {
    p.line(cx, cy, cx + kx * s, sy + ky * s, 10);
  }
  // Centre cross, overlong like a construction line.
  p.line(cx, cy - r * 1.24, cx, cy + r * 1.24, 22);
  p.line(cx - r * 1.28, cy, cx + r * 1.28, cy, 22);
  // Proportion chords: chest, navel, knee.
  const chord = (yy: number, k: number, n: number) => {
    const hw = Math.sqrt(Math.max(r * r - (yy - cy) * (yy - cy), 0)) * k;
    p.line(cx - hw, yy, cx + hw, yy, n);
  };
  chord(cy - r * 0.34, 0.9, 16);
  chord(cy, 0.95, 18);
  chord(cy + r * 0.58, 0.88, 13);
  // A very schematic study figure in red chalk: head, spine, one
  // straight arm line, two legs. Geometry, not a man.
  p.circle(cx, cy - r * 0.66, r * 0.08, 12, true);
  p.line(cx, cy - r * 0.56, cx, cy, 9, true);
  p.line(cx - r * 0.88, cy - r * 0.4, cx + r * 0.88, cy - r * 0.4, 17, true);
  p.line(cx, cy, cx - r * 0.58, sy + s * 0.94, 9, true);
  p.line(cx, cy, cx + r * 0.58, sy + s * 0.94, 9, true);
  return p.plate();
}

/* ————— fig. 3 — the wheel & escapement ————— */

/** One gear silhouette as a single closed stroke: pitch, root and tip
    radii with trapezoid teeth between. */
function gearOutline(p: Pen, cx: number, cy: number, teeth: number, rt: number, rr: number) {
  const pts: number[] = [];
  const pitch = TAU / teeth;
  const shape = [rr, rt, rt, rt, rr, rr];
  for (let k = 0; k < teeth; k++) {
    for (let i = 0; i < 6; i++) {
      const a = k * pitch + pitch * (i / 6) * 0.92;
      const rad = shape[i];
      pts.push(cx + Math.cos(a) * rad, cy + Math.sin(a) * rad);
    }
  }
  p.push(pts, true, false);
}

function buildWheel(w: number, h: number): Plate {
  const { cx, cy, r } = frameOf(w, h);
  const p = new Pen();
  // The great wheel.
  gearOutline(p, cx, cy + r * 0.08, 20, r, r * 0.86);
  p.circle(cx, cy + r * 0.08, r * 0.79, 64);
  p.circle(cx, cy + r * 0.08, r * 0.15, 16);
  for (let k = 0; k < 5; k++) {
    const a = k * (TAU / 5) + 0.3;
    p.line(
      cx + Math.cos(a) * r * 0.17, cy + r * 0.08 + Math.sin(a) * r * 0.17,
      cx + Math.cos(a) * r * 0.77, cy + r * 0.08 + Math.sin(a) * r * 0.77, 9,
    );
  }
  // The pinion it drives, meshed at the tangent.
  const px = cx + r * 1.04, py = cy - r * 0.74;
  gearOutline(p, px, py, 10, r * 0.26, r * 0.19);
  p.circle(px, py, r * 0.045, 8);
  // The escapement's pallet arbor above the wheel.
  p.arc(px, py, r * 0.4, r * 0.4, 0, Math.PI * 0.15, Math.PI * 0.85, 16);
  // Engraved shading inside the wheel's lower-left rim.
  for (let k = 0; k < 7; k++) {
    const a = Math.PI * 0.58 + k * 0.052;
    p.line(
      cx + Math.cos(a) * r * 0.63, cy + r * 0.08 + Math.sin(a) * r * 0.63,
      cx + Math.cos(a) * r * 0.77, cy + r * 0.08 + Math.sin(a) * r * 0.77, 3,
    );
  }
  // Axis crosses through both centres.
  p.line(cx - r * 1.06, cy + r * 0.08, cx + r * 1.16, cy + r * 0.08, 18);
  p.line(cx, cy + r * 0.08 - r * 1.0, cx, cy + r * 0.08 + r * 1.0, 18);
  hatchGround(p, cx, cy + r * 0.08, r);
  return p.plate();
}

/* ————— construction drawings (the layer behind the ink) ————— */

export interface ConsPal {
  /** construction hairline, e.g. 'rgba(43,35,24,0.5)' — drawn with
      globalAlpha on top */
  cons: string;
  accent: string;
}

function cons(ctx: CanvasRenderingContext2D, w: number, h: number, draw: (f: Frame, w: number, h: number) => void) {
  ctx.clearRect(0, 0, w, h);
  draw(frameOf(w, h), w, h);
}

/** Shared marginal furniture, on every plate: registration crosses at
    the sheet's corners and a ruler of ticks along the top margin. */
function plateFurniture(ctx: CanvasRenderingContext2D, w: number, h: number) {
  ctx.globalAlpha = 0.5;
  ctx.lineWidth = 1;
  const cross = (x: number, y: number, s: number) => {
    ctx.beginPath();
    ctx.moveTo(x - s, y); ctx.lineTo(x + s, y);
    ctx.moveTo(x, y - s); ctx.lineTo(x, y + s);
    ctx.stroke();
  };
  cross(26, 30, 5); cross(w - 26, 30, 5);
  cross(26, h - 26, 5); cross(w - 26, h - 26, 5);
  // The ruler: a tick every 80px, a long tick every 400px.
  ctx.beginPath();
  for (let x = 80; x < w - 40; x += 80) {
    const long = x % 400 === 0;
    ctx.moveTo(x, 12); ctx.lineTo(x, long ? 22 : 17);
  }
  ctx.stroke();
  ctx.globalAlpha = 1;
}

const constructionArmillary: FigureDef['construction'] = (ctx, w, h, pal) => {
  cons(ctx, w, h, (f) => {
    ctx.strokeStyle = pal.cons;
    plateFurniture(ctx, w, h);
    // Compass work: the circles the rings were struck from.
    ctx.globalAlpha = 0.42;
    for (const rr of [f.r * 1.14, f.r * 1.32]) {
      ctx.beginPath();
      ctx.arc(f.cx, f.cy, rr, 0, TAU);
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.moveTo(f.cx - f.r * 1.5, f.cy); ctx.lineTo(f.cx + f.r * 1.5, f.cy);
    ctx.moveTo(f.cx, f.cy - f.r * 1.5); ctx.lineTo(f.cx, f.cy + f.r * 1.5);
    ctx.stroke();
    // The axis guide, carried past the poles, in red chalk.
    ctx.strokeStyle = pal.accent;
    ctx.globalAlpha = 0.34;
    ctx.beginPath();
    ctx.moveTo(f.cx - Math.cos(-0.41) * f.r * 1.7, f.cy - Math.sin(-0.41) * f.r * 1.7);
    ctx.lineTo(f.cx + Math.cos(-0.41) * f.r * 1.7, f.cy + Math.sin(-0.41) * f.r * 1.7);
    ctx.stroke();
    // Compass centres marked where the horizon rings cross.
    ctx.strokeStyle = pal.cons;
    ctx.globalAlpha = 0.5;
    ctx.beginPath();
    ctx.arc(f.cx, f.cy, 4, 0, TAU);
    ctx.stroke();
  });
};

const constructionVitruvian: FigureDef['construction'] = (ctx, w, h, pal) => {
  cons(ctx, w, h, (f) => {
    ctx.strokeStyle = pal.cons;
    plateFurniture(ctx, w, h);
    // The golden rectangle around the study, and the square that
    // halves it — the frame the figure is measured against.
    ctx.globalAlpha = 0.4;
    const gw = f.r * 2.6, gh = gw / 1.618;
    ctx.strokeRect(f.cx - gw / 2, f.cy - gh / 2, gw, gh);
    ctx.strokeRect(f.cx - gw / 2, f.cy - gh / 2, gw / 2, gh);
    // A compass arc swung from the square's corner.
    ctx.beginPath();
    ctx.arc(f.cx, f.cy + f.r * 0.3, f.r * 1.62, Math.PI * 1.12, Math.PI * 1.88);
    ctx.stroke();
    // The navel line carries across the whole sheet.
    ctx.beginPath();
    ctx.moveTo(30, f.cy); ctx.lineTo(w - 30, f.cy);
    ctx.stroke();
    ctx.globalAlpha = 1;
  });
};

const constructionWheel: FigureDef['construction'] = (ctx, w, h, pal) => {
  cons(ctx, w, h, (f) => {
    ctx.strokeStyle = pal.cons;
    plateFurniture(ctx, w, h);
    // Pitch circles and the line of centres, as in a gear drawing.
    ctx.globalAlpha = 0.42;
    ctx.beginPath();
    ctx.arc(f.cx, f.cy + f.r * 0.08, f.r * 0.93, 0, TAU);
    ctx.stroke();
    const px = f.cx + f.r * 1.04, py = f.cy - f.r * 0.74;
    ctx.beginPath();
    ctx.arc(px, py, f.r * 0.225, 0, TAU);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(f.cx - f.r * 0.3, f.cy + f.r * 0.08);
    ctx.lineTo(px + f.r * 0.3, py);
    ctx.stroke();
    // Angle guides at every sixth of a turn.
    for (let k = 0; k < 6; k++) {
      const a = k * (Math.PI / 3);
      ctx.beginPath();
      ctx.moveTo(f.cx + Math.cos(a) * f.r * 0.9, f.cy + f.r * 0.08 + Math.sin(a) * f.r * 0.9);
      ctx.lineTo(f.cx + Math.cos(a) * f.r * 1.06, f.cy + f.r * 0.08 + Math.sin(a) * f.r * 1.06);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  });
};

export interface FigureDef {
  id: string;
  /** 'fig. 1 — armillary sphere' */
  label: string;
  roman: string;
  build: (w: number, h: number) => Plate;
  construction: (
    ctx: CanvasRenderingContext2D, w: number, h: number, pal: ConsPal,
  ) => void;
}

export const FIGURES: FigureDef[] = [
  {
    id: 'armillary',
    label: 'fig. 1 — armillary sphere',
    roman: 'i',
    build: buildArmillary,
    construction: constructionArmillary,
  },
  {
    id: 'vitruvian',
    label: 'fig. 2 — vitruvian frame',
    roman: 'ii',
    build: buildVitruvian,
    construction: constructionVitruvian,
  },
  {
    id: 'wheel',
    label: 'fig. 3 — wheel & escapement',
    roman: 'iii',
    build: buildWheel,
    construction: constructionWheel,
  },
];
