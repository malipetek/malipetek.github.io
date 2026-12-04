/* ————————————————————————————————————————————————
   The drafting table: a flock of small mechanical agents that draws
   renaissance studies in ink on vellum, holds them, lets them dry, and
   starts the next plate.

   Per-frame budget is one rAF pass: boids over a spatial hash (typed
   arrays, counting sort, no allocations), ink strokes batched two pens
   to a canvas that fades by subtraction, agents blitted from a sprite
   atlas. The cursor is a lodestone the flock orbits; a compass follows
   it with eased lag. Click, tap, Enter or Space turns the page to the
   next study. Offscreen or hidden tabs pause the whole thing.
   ———————————————————————————————————————————————— */

import { FIGURES, frameOf, type Plate } from './figures';
import { drawPaper, PAPERS, type PaperPal } from './paper';
import { buildAtlas, drawBot, FRAMES, type Atlas } from './sprites';

const TAU = Math.PI * 2;

/* The plate cycle: assemble, hold, then the flock releases and drifts. */
const ASSEMBLE_MS = 4400;
const HOLD_MS = 3600;
const DRIFT_MS = 1800;

/* boids radii, hero px */
const R_SEP = 8, R_SEP2 = R_SEP * R_SEP;
const R_AL = 30, R_AL2 = R_AL * R_AL;
const R_LODE = 150, R_LODE2 = R_LODE * R_LODE;

/* speeds, px per 16.7ms tick */
const V_ASSEMBLE = 2.9;
const V_DRIFT = 2.1;
const V_PERCH = 0.9;

/* how fast the ink dries: the trail layer is subtracted every 30
   frames (half a second) at a strength the 8-bit alpha registers — a
   per-frame 1/255 would quantise to nothing on faint ink and never
   dry it. 0.065 per step ≈ a 5s half-life: a plate holds while the
   agents keep working it, and a released study dries away as the
   next is drawn. */
const FADE_STEP = 30;
const FADE = 0.065;
const FADE_FAST = 0.35;

/* Agents are drawn at half their atlas size: small enough to read as a
   swarm of instruments over the drawing, not as insects on it. */
const BOT_SCALE = 0.5;
/* The pen: each finished hop inks the plate's own segment, so the study
   reads as clean geometry; the flight paths stay a faint breath. */
const INK_SEG = 0.42;
const INK_SEG_WARM = 0.46;
const INK_TRAIL = 0.028;

function hexToRgb(hex: string): [number, number, number] {
  const v = parseInt(hex.slice(1), 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}
function rgba(hex: string, a: number): string {
  const [r, g, b] = hexToRgb(hex);
  return `rgba(${r},${g},${b},${a})`;
}

interface Excl { x: number; y: number; w: number; h: number }

class Swarm {
  private el: HTMLElement;
  private groundC: HTMLCanvasElement;
  private consC: HTMLCanvasElement;
  private trailC: HTMLCanvasElement;
  private botsC: HTMLCanvasElement;
  private gctx: CanvasRenderingContext2D;
  private cctx: CanvasRenderingContext2D;
  private tctx: CanvasRenderingContext2D;
  private bctx: CanvasRenderingContext2D;

  private agentsEl: HTMLElement | null;
  private phaseEl: HTMLElement | null;
  private plateEl: HTMLElement | null;
  private figEl: HTMLElement | null;
  private metricsEl: HTMLElement | null;
  private coordsEl: HTMLElement | null;
  private marginalia: HTMLElement | null;
  private copyEl: HTMLElement | null;

  private w = 0; private h = 0; private W = 0; private H = 0; private dpr = 1;
  private heroDocTop = 0;

  private theme: 'light' | 'dark' = 'light';
  private pal: PaperPal = PAPERS.light;
  private atlas: Atlas;

  /* the flock, flat arrays */
  private n = 0;
  private px = new Float32Array(0); private py = new Float32Array(0);
  private vx = new Float32Array(0); private vy = new Float32Array(0);
  private rot = new Float32Array(0);
  private prevx = new Float32Array(0); private prevy = new Float32Array(0);
  private tx = new Float32Array(0); private ty = new Float32Array(0);
  private delay = new Float32Array(0);
  private dwell = new Float32Array(0);
  private state = new Uint8Array(0);
  /** pen down (1) or lifted for a long dry flight (0) */
  private inking = new Uint8Array(0);
  private pen = new Uint8Array(0);
  private phoff = new Float32Array(0);

  /* spatial hash */
  private cs = 46;
  private cols = 1; private rows = 1;
  private cellIdx = new Uint32Array(0);
  private cellCount = new Int32Array(0);
  private cellStart = new Int32Array(0);
  private cellCursor = new Int32Array(0);
  private order = new Int32Array(0);

  /* the plate being drawn */
  private figIdx = 0;
  private pts = new Float32Array(0);
  private subStart = new Int32Array(0);
  private subEnd = new Int32Array(0);
  private warmSub = new Int32Array(0);
  private coolSub = new Int32Array(0);
  private banned = new Uint8Array(0);
  /** each agent's stroke, and its point within it */
  private psub = new Uint16Array(0);
  private pidx = new Int32Array(0);
  /** the point an agent left, to ink the segment it walked */
  private lastPi = new Int32Array(0);
  private subWarm = new Uint8Array(0);
  private subClosed = new Uint8Array(0);
  /** segments finished this frame, x1 y1 x2 y2, and their pen */
  private segs = new Float32Array(0);
  private segPen = new Uint8Array(0);
  private segN = 0;

  /* 0 assemble · 1 hold · 2 drift */
  private mode = 0;
  private modeStart = 0;
  private targetsOn = true;
  private fastFadeUntil = 0;

  /* the lodestone */
  private ptrX = -999; private ptrY = -999;
  private easeX = 0; private easeY = 0;
  private ptrActive = false; private ptrSeen = false;
  private compassA = 0;

  /* parallax */
  private parX = 0; private parY = 0;
  private lastCoordWrite = 0;

  private raf = 0;
  private running = false;
  private frame = 0;
  private lastT = 0;
  private visible = true;
  private reduced: boolean;

  private excl: Excl = { x: 0, y: 0, w: 0, h: 0 };
  private cohSmooth = 0;
  private speedSum = 0;

  constructor(el: HTMLElement) {
    this.el = el;
    this.reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const q = <T extends HTMLElement>(s: string) => el.querySelector<T>(s)!;
    this.groundC = q<HTMLCanvasElement>('.hero-ground');
    this.consC = q<HTMLCanvasElement>('.hero-cons');
    this.trailC = q<HTMLCanvasElement>('.hero-trail');
    this.botsC = q<HTMLCanvasElement>('.hero-bots');
    this.gctx = this.groundC.getContext('2d')!;
    this.cctx = this.consC.getContext('2d')!;
    this.tctx = this.trailC.getContext('2d')!;
    this.bctx = this.botsC.getContext('2d')!;
    this.agentsEl = q('[data-hero-agents]');
    this.phaseEl = q('[data-hero-phase]');
    this.plateEl = q('[data-hero-plate]');
    this.figEl = q('[data-hero-fig]');
    this.metricsEl = q('[data-hero-metrics]');
    this.coordsEl = q('[data-hero-coords]');
    this.marginalia = q('.hero-marginalia');
    this.copyEl = q('.hero-copy');
    this.theme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
    this.pal = PAPERS[this.theme];
    this.atlas = buildAtlas(this.pal);
    // A small handhold for verifying the plate from the console.
    (window as unknown as Record<string, unknown>).__heroSwarm = this;
    this.measure();
    this.spawn();
    this.assignFigure(0, true);
    this.rebuildPaper();
    this.rebuildCons();

    if (this.reduced) {
      this.still();
      // A click still turns the page — as one still plate replacing
      // another, with no motion between them.
      this.el.addEventListener('click', () => { this.figIdx = (this.figIdx + 1) % FIGURES.length; this.still(); });
      this.el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          this.figIdx = (this.figIdx + 1) % FIGURES.length;
          this.still();
        }
      });
      // A turned sheet is redrawn once, never animated.
      let resizeStill = 0;
      window.addEventListener('resize', () => {
        clearTimeout(resizeStill);
        resizeStill = window.setTimeout(() => { this.measure(); this.still(); }, 220);
      });
      return;
    }

    this.wire();
    this.start();
  }

  /* ————— sizing, paper, construction ————— */

  private measure() {
    const rect = this.el.getBoundingClientRect();
    this.w = rect.width;
    this.h = rect.height;
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    // Cap the backing store so a 4K window cannot quadruple the fill.
    if (this.w * this.dpr > 2800) this.dpr = 2800 / this.w;
    this.W = Math.round(this.w * this.dpr);
    this.H = Math.round(this.h * this.dpr);
    this.heroDocTop = rect.top + window.scrollY;
    for (const c of [this.groundC, this.consC, this.trailC, this.botsC]) {
      c.width = this.W;
      c.height = this.H;
    }
    this.tctx.lineCap = 'round';
    this.bctx.lineCap = 'round';
    this.measureExcl();
  }

  private measureExcl() {
    // The copy block is a no-fly zone: the type stays clean and the
    // agents flow around it, as ink avoids a pasted label.
    if (!this.copyEl) return;
    const hr = this.el.getBoundingClientRect();
    const cr = this.copyEl.getBoundingClientRect();
    const pad = 34;
    this.excl = {
      x: cr.left - hr.left - pad,
      y: cr.top - hr.top - pad,
      w: cr.width + pad * 2,
      h: cr.height + pad * 2,
    };
  }

  private rebuildPaper() {
    this.gctx.setTransform(1, 0, 0, 1, 0, 0);
    drawPaper(this.gctx, this.W, this.H, this.pal);
  }

  private rebuildCons() {
    const ctx = this.cctx;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.w, this.h);
    ctx.lineCap = 'round';
    FIGURES[this.figIdx].construction(ctx, this.w, this.h, {
      cons: rgba(this.pal.ink, 0.5),
      accent: rgba(this.pal.accent, 0.5),
    });
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }

  /* ————— the flock ————— */

  private spawn() {
    const area = this.w * this.h;
    let n = Math.round(area / 2300);
    const cores = navigator.hardwareConcurrency || 4;
    if (cores <= 4) n = Math.round(n * 0.7);
    n = Math.max(300, Math.min(900, n));
    if (this.w < 720) n = Math.min(n, 330);
    this.n = n;
    this.px = new Float32Array(n); this.py = new Float32Array(n);
    this.vx = new Float32Array(n); this.vy = new Float32Array(n);
    this.prevx = new Float32Array(n); this.prevy = new Float32Array(n);
    this.rot = new Float32Array(n);
    this.tx = new Float32Array(n); this.ty = new Float32Array(n);
    this.delay = new Float32Array(n); this.dwell = new Float32Array(n);
    this.state = new Uint8Array(n);
    this.inking = new Uint8Array(n);
    this.psub = new Uint16Array(n);
    this.pidx = new Int32Array(n);
    this.lastPi = new Int32Array(n).fill(-1);
    this.segs = new Float32Array(n * 4);
    this.segPen = new Uint8Array(n);
    this.pen = new Uint8Array(n);
    this.phoff = new Float32Array(n);
    // The flock wakes around the study it is about to draw, not in
    // the sheet's far corners: the first plate assembles at once,
    // and the drift beat is what carries agents out wide.
    const f = frameOf(this.w, this.h);
    const sx = f.r * 1.25, sy = f.r * 1.05;
    for (let i = 0; i < n; i++) {
      this.px[i] = Math.min(Math.max(f.cx + (Math.random() - 0.5) * 2 * sx, 20), this.w - 20);
      this.py[i] = Math.min(Math.max(f.cy + (Math.random() - 0.5) * 2 * sy, 20), this.h - 20);
      this.vx[i] = (Math.random() - 0.5) * 0.8;
      this.vy[i] = (Math.random() - 0.5) * 0.8;
      this.prevx[i] = this.px[i]; this.prevy[i] = this.py[i];
      // One agent in six draws in red chalk; the rest in iron-gall.
      this.pen[i] = Math.random() < 0.17 ? 1 : 0;
      this.phoff[i] = Math.random() * FRAMES;
    }
    // Spatial hash buckets.
    this.cs = this.w < 720 ? 40 : 46;
    this.cols = Math.ceil(this.w / this.cs) + 2;
    this.rows = Math.ceil(this.h / this.cs) + 2;
    const cells = this.cols * this.rows;
    this.cellIdx = new Uint32Array(n);
    this.cellCount = new Int32Array(cells);
    this.cellStart = new Int32Array(cells + 1);
    this.cellCursor = new Int32Array(cells);
    this.order = new Int32Array(n);
    if (this.agentsEl) this.agentsEl.textContent = `agents: ${n}`;
  }

  /** Lays out the current figure's point cloud and hands each agent a
      stroke of it to work along. Sanguine pens take the red-chalk
      strokes; every agent then walks its stroke point by point,
      inking as it goes. */
  private assignFigure(idx: number, labels = true) {
    this.figIdx = idx;
    const plate: Plate = FIGURES[idx].build(this.w, this.h);
    const count = plate.count;
    this.pts = new Float32Array(count * 2);
    const ns = plate.subs.length;
    this.subStart = new Int32Array(ns);
    this.subEnd = new Int32Array(ns);
    this.banned = new Uint8Array(count);
    this.subWarm = new Uint8Array(ns);
    this.subClosed = new Uint8Array(ns);
    const warmSubs: number[] = [];
    const coolSubs: number[] = [];
    const ex = this.excl, pad = 26;
    let p = 0, s = 0;
    for (const sub of plate.subs) {
      this.subStart[s] = p / 2;
      this.subWarm[s] = sub.warm ? 1 : 0;
      this.subClosed[s] = sub.closed ? 1 : 0;
      (sub.warm ? warmSubs : coolSubs).push(s);
      for (let k = 0; k < sub.xy.length; k += 2) {
        const x = sub.xy[k], y = sub.xy[k + 1];
        this.pts[p] = x; this.pts[p + 1] = y; p += 2;
        // The type owns its ground: no agent perches inside the copy
        // block's padded rect, so the figure parts around the words.
        if (x > ex.x - pad && x < ex.x + ex.w + pad && y > ex.y - pad && y < ex.y + ex.h + pad) {
          this.banned[p / 2 - 1] = 1;
        }
      }
      this.subEnd[s] = p / 2;
      s++;
    }
    this.warmSub = Int32Array.from(warmSubs);
    this.coolSub = Int32Array.from(coolSubs.length ? coolSubs : warmSubs);
    // The ink builds rather than flashes: each agent sets out a beat
    // after the last, within the first second and a bit, from a
    // random point of a stroke handed out in round-robin.
    // Each agent takes its own stretch of the plate, evenly strided
    // over every stroke, so the figure fills in all at once rather than
    // bunching on a few strokes; its pen follows the stroke it lands on.
    const now = performance.now();
    for (let i = 0; i < this.n; i++) {
      let pi = Math.min(count - 1, Math.floor(((i + 0.5) * count) / this.n));
      let guard = count;
      while (this.banned[pi] && guard-- > 0) pi = (pi + 1) % count;
      let lo = 0, hi = ns - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (this.subStart[mid] <= pi) lo = mid; else hi = mid - 1;
      }
      this.psub[i] = lo;
      this.pidx[i] = pi;
      this.pen[i] = this.subWarm[lo];
      this.lastPi[i] = -1;
      this.delay[i] = now + Math.random() * 900;
      this.setTarget(i);
    }
    this.targetsOn = true;
    if (labels) this.setFigureLabels();
  }

  /** Aims agent i at its current point index, pen down only for a
      short hop — long flights travel dry, so the plate never grows
      connective scribble between its strokes. */
  private setTarget(i: number) {
    const pi = this.pidx[i];
    // Each agent holds the point a little off its exact centre — the
    // hand wobble that keeps a repeated stroke from looking plotted.
    this.tx[i] = this.pts[pi * 2] + (Math.random() - 0.5) * 5;
    this.ty[i] = this.pts[pi * 2 + 1] + (Math.random() - 0.5) * 5;
    const dx = this.tx[i] - this.px[i], dy = this.ty[i] - this.py[i];
    this.inking[i] = dx * dx + dy * dy < 70 * 70 ? 1 : 0;
    this.state[i] = 0;
    this.dwell[i] = 0;
  }

  /** The next point along the stroke; at a stroke's end, a lift of
      the pen and a move to a fresh stroke of the agent's own pen. */
  private hop(i: number) {
    const s = this.psub[i];
    const from = this.pidx[i];
    let np = from + 1;
    if (np >= this.subEnd[s] && this.subClosed[s] && Math.random() < 0.7) np = this.subStart[s];
    while (np < this.subEnd[s] && this.banned[np]) np++;
    this.lastPi[i] = np < this.subEnd[s] && !this.banned[from] ? from : -1;
    if (np >= this.subEnd[s]) {
      this.lastPi[i] = -1;
      let ns: number;
      if (this.pen[i] === 1 && this.warmSub.length > 0) {
        ns = this.warmSub[(Math.random() * this.warmSub.length) | 0];
      } else {
        ns = this.coolSub[(Math.random() * this.coolSub.length) | 0];
      }
      const len = this.subEnd[ns] - this.subStart[ns];
      np = this.subStart[ns] + ((Math.random() * Math.max(1, len)) | 0);
      let tries = 8;
      while (this.banned[np] && tries-- > 0) {
        np = this.subStart[ns] + ((Math.random() * Math.max(1, len)) | 0);
      }
      this.psub[i] = ns;
      this.pen[i] = this.subWarm[ns];
    }
    this.pidx[i] = np;
    this.setTarget(i);
  }

  private setFigureLabels() {
    const f = FIGURES[this.figIdx];
    const short = f.label.split('— ')[1] ?? f.label;
    if (this.figEl) this.figEl.textContent = f.label;
    if (this.plateEl) this.plateEl.textContent = `plate ${f.roman} — ${short}`;
    if (this.phaseEl) this.phaseEl.textContent = 'flock: assembling';
  }

  /* ————— interaction ————— */

  private wire() {
    this.el.addEventListener('pointermove', (e) => {
      const top = this.heroDocTop - window.scrollY;
      this.ptrX = e.clientX;
      this.ptrY = e.clientY - top;
      this.ptrActive = true;
      this.ptrSeen = true;
    });
    this.el.addEventListener('pointerleave', () => { this.ptrActive = false; });
    this.el.addEventListener('click', () => this.advance(true));
    this.el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); this.advance(true); }
    });

    // Pause fully offscreen and on hidden tabs.
    new IntersectionObserver((es) => {
      this.visible = es[0].isIntersecting;
      this.sync();
    }, { rootMargin: '80px' }).observe(this.el);
    document.addEventListener('visibilitychange', () => this.sync());

    // By candlelight: rebuild the sheet and the pens when the theme
    // turns. The ink already down dries at once and the flock redraws
    // the plate in the new light.
    new MutationObserver(() => {
      const t = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
      if (t === this.theme) return;
      this.theme = t;
      this.pal = PAPERS[t];
      this.atlas = buildAtlas(this.pal);
      this.tctx.setTransform(1, 0, 0, 1, 0, 0);
      this.tctx.clearRect(0, 0, this.W, this.H);
      this.rebuildPaper();
      this.rebuildCons();
    }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

    let resizeTimer = 0;
    new ResizeObserver(() => {
      clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        const ow = this.w, oh = this.h;
        this.measure();
        if (this.reduced) { this.still(); return; }
        const kx = ow > 0 ? this.w / ow : 1;
        const ky = oh > 0 ? this.h / oh : 1;
        for (let i = 0; i < this.n; i++) {
          this.px[i] *= kx; this.py[i] *= ky;
          this.prevx[i] = this.px[i]; this.prevy[i] = this.py[i];
        }
        this.tctx.clearRect(0, 0, this.W, this.H);
        this.rebuildPaper();
        this.assignFigure(this.figIdx, false);
        this.rebuildCons();
      }, 220);
    }).observe(this.el);

    // The title's font swaps in late: re-measure the no-fly zone then.
    document.fonts?.ready.then(() => this.measureExcl());
  }

  private advance(user: boolean) {
    if (user && !this.reduced) this.swirl();
    this.assignFigure((this.figIdx + 1) % FIGURES.length);
    this.mode = 0;
    this.modeStart = performance.now();
    this.fastFadeUntil = this.modeStart + 1200;
  }

  /** A satisfying swirl: the whole flock is thrown around the sheet's
      heart before it reforms on the next plate. */
  private swirl() {
    const cx = this.w / 2, cy = this.h / 2;
    for (let i = 0; i < this.n; i++) {
      const dx = this.px[i] - cx, dy = this.py[i] - cy;
      const d = Math.sqrt(dx * dx + dy * dy) + 1e-4;
      const k = 2.3;
      this.vx[i] = this.vx[i] * 0.35 + (-dy / d) * k + (Math.random() - 0.5) * 0.7;
      this.vy[i] = this.vy[i] * 0.35 + (dx / d) * k + (Math.random() - 0.5) * 0.7;
      this.state[i] = 0;
    }
  }

  private sync() {
    const active = this.visible && !document.hidden && !this.reduced;
    if (active && !this.running) {
      this.running = true;
      this.lastT = performance.now();
      this.raf = requestAnimationFrame((t) => this.loop(t));
    } else if (!active && this.running) {
      this.running = false;
      cancelAnimationFrame(this.raf);
    }
  }

  private start() {
    this.modeStart = performance.now();
    this.running = true;
    this.lastT = performance.now();
    this.raf = requestAnimationFrame((t) => this.loop(t));
  }

  /* ————— the loop ————— */

  private loop(now: number) {
    if (!this.running) return;
    const dtf = Math.min(Math.max((now - this.lastT) / 16.667, 0.25), 2.2);
    this.lastT = now;
    this.frame++;

    this.tickPhases(now);
    this.boids(now, dtf);
    this.paintInk();
    this.paintBots(now);

    this.parallax(now, dtf);
    this.annotations(now);

    this.raf = requestAnimationFrame((t) => this.loop(t));
  }

  private tickPhases(now: number) {
    const el = now - this.modeStart;
    if (this.mode === 0 && el > ASSEMBLE_MS) {
      this.mode = 1;
      if (this.phaseEl) this.phaseEl.textContent = 'flock: holding';
    } else if (this.mode === 1 && el > ASSEMBLE_MS + HOLD_MS) {
      this.mode = 2;
      this.targetsOn = false;
      // Released: every pen lifts, and the flock moves as pure
      // motion while the plate it drew dries away beneath it.
      this.inking.fill(0);
      if (this.phaseEl) this.phaseEl.textContent = 'flock: adrift';
    } else if (this.mode === 2 && el > ASSEMBLE_MS + HOLD_MS + DRIFT_MS) {
      this.assignFigure((this.figIdx + 1) % FIGURES.length);
      this.mode = 0;
      this.modeStart = now;
      this.fastFadeUntil = now + 1200;
    }
  }

  /* ————— boids over a spatial hash ————— */

  private boids(now: number, dtf: number) {
    const n = this.n, cs = this.cs, cols = this.cols, rows = this.rows;
    const px = this.px, py = this.py, vx = this.vx, vy = this.vy;
    const cellIdx = this.cellIdx, cellCount = this.cellCount;
    const cellStart = this.cellStart, cellCursor = this.cellCursor, order = this.order;
    const cells = cellCount.length;

    // Counting-sort the flock into hash cells.
    cellCount.fill(0);
    for (let i = 0; i < n; i++) {
      let gx = (px[i] / cs) | 0, gy = (py[i] / cs) | 0;
      if (gx < 0) gx = 0; else if (gx >= cols - 2) gx = cols - 3;
      if (gy < 0) gy = 0; else if (gy >= rows - 2) gy = rows - 3;
      const c = gy * cols + gx;
      cellIdx[i] = c;
      cellCount[c]++;
    }
    let acc = 0;
    for (let c = 0; c < cells; c++) {
      cellStart[c] = acc;
      cellCursor[c] = acc;
      acc += cellCount[c];
    }
    cellStart[cells] = acc;
    for (let i = 0; i < n; i++) order[cellCursor[cellIdx[i]]++] = i;

    const targetsOn = this.targetsOn;
    const tX = this.tx, tY = this.ty, st = this.state, dw = this.dwell;
    const delay = this.delay, rot = this.rot;
    const ex = this.excl;
    const ptrActive = this.ptrActive;
    const pcx = this.easeX, pcy = this.easeY;
    const wob = now * 0.001;
    let speedSum = 0;
    let cohSum = 0;

    for (let i = 0; i < n; i++) {
      const x = px[i], y = py[i];
      let ax = 0, ay = 0;

      // — neighbours, nine cells around —
      let sepX = 0, sepY = 0, ns = 0;
      let aliX = 0, aliY = 0, cohX = 0, cohY = 0, na = 0;
      const gx = cellIdx[i] % cols, gy = (cellIdx[i] / cols) | 0;
      let visited = 0;
      outer:
      for (let oy = -1; oy <= 1; oy++) {
        const yy = gy + oy;
        if (yy < 0 || yy >= rows) continue;
        for (let ox = -1; ox <= 1; ox++) {
          const xx = gx + ox;
          if (xx < 0 || xx >= cols) continue;
          const c = yy * cols + xx;
          for (let k = cellStart[c], e = cellStart[c + 1]; k < e; k++) {
            const j = order[k];
            if (j === i) continue;
            const ddx = px[j] - x, ddy = py[j] - y;
            const d2 = ddx * ddx + ddy * ddy;
            if (d2 < R_SEP2 && d2 > 0.01) {
              sepX -= ddx / d2; sepY -= ddy / d2; ns++;
            }
            if (d2 < R_AL2) {
              aliX += vx[j]; aliY += vy[j];
              cohX += px[j]; cohY += py[j];
              na++;
            }
            if (++visited > 14) break outer;
          }
        }
      }
      if (ns > 0) {
        // Separation is directional and bounded: enough to keep the
        // sprites apart, never enough to blow an agent off the point
        // it is drawing. A perched agent barely listens to it.
        const sl = Math.hypot(sepX, sepY) || 1;
        const kk = (st[i] === 1 ? 0.16 : 0.55) * Math.min(1, sl / 1.2);
        ax += (sepX / sl) * kk;
        ay += (sepY / sl) * kk;
      }
      if (na > 0 && !targetsOn) {
        ax += (aliX / na - vx[i]) * 0.04;
        ay += (aliY / na - vy[i]) * 0.04;
        const cdx = cohX / na - x, cdy = cohY / na - y;
        const cl = Math.hypot(cdx, cdy) || 1;
        ax += (cdx / cl) * 0.012;
        ay += (cdy / cl) * 0.012;
      }
      cohSum += na > 8 ? 1 : na / 8;

      // — the plate: seek the assigned point, perch, then move on —
      let vmax = V_DRIFT;
      if (targetsOn && now >= delay[i]) {
        vmax = V_ASSEMBLE;
        if (st[i] === 1) {
          dw[i] -= dtf;
          if (dw[i] <= 0) {
            this.hop(i);
          } else {
            // Perched: a faint tremble of the pen, holding the point.
            ax += (tX[i] - x) * 0.05 + Math.sin(wob * 7 + i) * 0.012;
            ay += (tY[i] - y) * 0.05 + Math.cos(wob * 6.3 + i * 1.7) * 0.012;
            vmax = V_PERCH;
          }
        } else {
          const dx = tX[i] - x, dy = tY[i] - y;
          const d = Math.sqrt(dx * dx + dy * dy);
          if (d < 5.5) {
            st[i] = 1;
            dw[i] = 9 + Math.random() * 14;
            const lp = this.lastPi[i];
            if (lp >= 0 && this.inking[i]) {
              const k = this.segN++ * 4, pi = this.pidx[i];
              this.segs[k] = this.pts[lp * 2]; this.segs[k + 1] = this.pts[lp * 2 + 1];
              this.segs[k + 2] = this.pts[pi * 2]; this.segs[k + 3] = this.pts[pi * 2 + 1];
              this.segPen[this.segN - 1] = this.pen[i];
              this.lastPi[i] = -1;
            }
          } else {
            ax += (dx / d * vmax - vx[i]) * 0.075;
            ay += (dy / d * vmax - vy[i]) * 0.075;
          }
        }
      } else {
        // Adrift: a slow wander with a pull to the sheet's heart.
        // A wide, slow murmuration around the plate's heart: a wander,
        // a gentle orbit, and only a breath of pull, so the flock opens
        // out instead of balling up.
        ax += Math.sin(wob * 1.1 + i * 0.61) * 0.08;
        ay += Math.cos(wob * 0.9 + i * 1.13) * 0.08;
        const ocx = x - this.w * 0.62, ocy = y - this.h * 0.46;
        ax += -ocy * 0.0007 - ocx * 0.00012;
        ay += ocx * 0.0007 - ocy * 0.00012;
      }

      // — the lodestone: orbit the cursor, never snap to it —
      if (ptrActive) {
        const dx = x - pcx, dy = y - pcy;
        const d2 = dx * dx + dy * dy;
        if (d2 < R_LODE2 && d2 > 1) {
          const d = Math.sqrt(d2);
          const f = 1 - d / R_LODE;
          ax += (-dy / d) * 0.11 * f + (dx / d) * 0.03 * f;
          ay += (dx / d) * 0.11 * f + (dy / d) * 0.03 * f;
        }
      }

      // — the type's no-fly zone —
      if (x > ex.x && x < ex.x + ex.w && y > ex.y && y < ex.y + ex.h) {
        const dl = x - ex.x, dr = ex.x + ex.w - x;
        const dtp = y - ex.y, db = ex.y + ex.h - y;
        const m = Math.min(dl, dr, dtp, db);
        if (m === dl) ax -= 0.16; else if (m === dr) ax += 0.16;
        else if (m === dtp) ay -= 0.16; else ay += 0.16;
      }

      // — the sheet's edges —
      if (x < 8) ax += (8 - x) * 0.012;
      else if (x > this.w - 8) ax -= (x - (this.w - 8)) * 0.012;
      if (y < 8) ay += (8 - y) * 0.012;
      else if (y > this.h - 8) ay -= (y - (this.h - 8)) * 0.012;

      // — integrate —
      let nvx = (vx[i] + ax * dtf) * (1 - 0.012 * dtf);
      let nvy = (vy[i] + ay * dtf) * (1 - 0.012 * dtf);
      const s2 = nvx * nvx + nvy * nvy;
      if (s2 > vmax * vmax) {
        const k = vmax / Math.sqrt(s2);
        nvx *= k; nvy *= k;
      }
      vx[i] = nvx; vy[i] = nvy;
      px[i] = x + nvx * dtf;
      py[i] = y + nvy * dtf;
      const sp = Math.sqrt(s2);
      speedSum += sp;
      if (sp > 0.14) rot[i] = Math.atan2(nvy, nvx);
    }

    this.speedSum = speedSum;
    this.cohSmooth += (cohSum / n - this.cohSmooth) * 0.12;
  }

  /* ————— ink ————— */

  private paintInk() {
    const t = this.tctx;
    const dpr = this.dpr;
    // Two pens, two batched paths: iron-gall and red chalk.
    const inks = [rgba(this.pal.ink, INK_TRAIL), rgba(this.pal.accent, INK_TRAIL)];
    const widths = [1.35 * dpr, 1.1 * dpr];
    const px = this.px, py = this.py, ppx = this.prevx, ppy = this.prevy;
    const st = this.state, ink4 = this.inking, pen = this.pen, frame = this.frame;
    for (let p = 0; p < 2; p++) {
      t.strokeStyle = inks[p];
      t.lineWidth = widths[p];
      t.beginPath();
      for (let i = 0; i < this.n; i++) {
        if (pen[i] !== p || ink4[i] === 0) continue;
        if (st[i] === 0) {
          const mx = px[i] - ppx[i], my = py[i] - ppy[i];
          if (mx * mx + my * my > 0.16) {
            t.moveTo(ppx[i] * dpr, ppy[i] * dpr);
            t.lineTo(px[i] * dpr, py[i] * dpr);
          }
        } else if ((frame + i) % 7 === 0) {
          // A perched agent keeps wetting its point, so held ink stays.
          t.moveTo(px[i] * dpr, py[i] * dpr);
          t.lineTo(px[i] * dpr + 0.7 * dpr, py[i] * dpr + 0.4 * dpr);
        }
      }
      t.stroke();
    }
    for (let i = 0; i < this.n; i++) { ppx[i] = px[i]; ppy[i] = py[i]; }

    // The plate itself: every segment an agent walked this frame.
    if (this.segN > 0) {
      const segInks = [rgba(this.pal.ink, INK_SEG), rgba(this.pal.accent, INK_SEG_WARM)];
      const sg = this.segs;
      for (let p = 0; p < 2; p++) {
        t.strokeStyle = segInks[p];
        t.lineWidth = (p ? 1.05 : 1.25) * dpr;
        t.beginPath();
        for (let k = 0; k < this.segN; k++) {
          if (this.segPen[k] !== p) continue;
          t.moveTo(sg[k * 4] * dpr, sg[k * 4 + 1] * dpr);
          t.lineTo(sg[k * 4 + 2] * dpr, sg[k * 4 + 3] * dpr);
        }
        t.stroke();
      }
      this.segN = 0;
    }

    // The drying: subtract from the whole trail layer, but only every
    // half-second and at a strength the 8-bit alpha can actually
    // register — a per-frame 1/255 quantises to nothing on faint ink
    // and never dries it. 0.065 per step ≈ a 5s half-life.
    t.setTransform(1, 0, 0, 1, 0, 0);
    if (this.frame % FADE_STEP === 0) {
      t.globalCompositeOperation = 'destination-out';
      t.globalAlpha = performance.now() < this.fastFadeUntil ? FADE_FAST : FADE;
      t.fillStyle = '#000';
      t.fillRect(0, 0, this.W, this.H);
      t.globalAlpha = 1;
      t.globalCompositeOperation = 'source-over';
    }
  }

  /* ————— the agents and the compass ————— */

  private paintBots(now: number) {
    const b = this.bctx;
    b.setTransform(1, 0, 0, 1, 0, 0);
    b.clearRect(0, 0, this.W, this.H);
    const dpr = this.dpr;
    const t = now * 0.001;
    const px = this.px, py = this.py, rot = this.rot, st = this.state, pen = this.pen;
    const ph = this.phoff;
    for (let i = 0; i < this.n; i++) {
      const rate = st[i] === 1 ? 3 : 13;
      const f = ((t * rate + ph[i]) % FRAMES + FRAMES) % FRAMES | 0;
      drawBot(b, this.atlas, px[i] * dpr, py[i] * dpr, rot[i], f, pen[i], dpr * BOT_SCALE);
    }
    b.setTransform(1, 0, 0, 1, 0, 0);

    // The compass follows the lodestone with eased lag.
    const target = this.ptrActive ? 1 : 0;
    this.compassA += (target - this.compassA) * 0.07;
    if (this.compassA > 0.015) {
      const r = Math.max(38, Math.min(this.w, this.h) * 0.072);
      const cx = this.easeX * dpr, cy = this.easeY * dpr;
      b.globalAlpha = this.compassA * 0.5;
      b.strokeStyle = this.pal.ink;
      b.lineWidth = 1 * dpr;
      b.beginPath();
      b.arc(cx, cy, r * dpr, 0, TAU);
      b.stroke();
      b.beginPath();
      for (let k = 0; k < 24; k++) {
        const a = (k / 24) * TAU;
        const len = (k % 6 === 0 ? 9 : 4.5) * dpr;
        const c = Math.cos(a), s = Math.sin(a);
        b.moveTo(cx + c * (r * dpr - len), cy + s * (r * dpr - len));
        b.lineTo(cx + c * r * dpr, cy + s * r * dpr);
      }
      b.stroke();
      // The needle's north, in red chalk.
      b.strokeStyle = this.pal.accent;
      b.beginPath();
      b.moveTo(cx, cy - r * dpr + 12 * dpr);
      b.lineTo(cx, cy - r * dpr + 2 * dpr);
      b.stroke();
      b.fillStyle = this.pal.accent;
      b.beginPath();
      b.arc(cx, cy, 2.2 * dpr, 0, TAU);
      b.fill();
      // A short crosshair at the heart.
      b.strokeStyle = this.pal.ink;
      b.beginPath();
      b.moveTo(cx - 8 * dpr, cy); b.lineTo(cx - 4 * dpr, cy);
      b.moveTo(cx + 4 * dpr, cy); b.lineTo(cx + 8 * dpr, cy);
      b.moveTo(cx, cy - 8 * dpr); b.lineTo(cx, cy - 4 * dpr);
      b.moveTo(cx, cy + 4 * dpr); b.lineTo(cx, cy + 8 * dpr);
      b.stroke();
      b.globalAlpha = 1;
    }
  }

  /* ————— parallax and the sheet's response ————— */

  private parallax(now: number, dtf: number) {
    const k = 1 - Math.pow(0.86, dtf);
    // The eased lodestone the flock feels.
    this.easeX += (this.ptrX - this.easeX) * k;
    this.easeY += (this.ptrY - this.easeY) * k;

    // Parallax: pointer from centre, and scroll.
    const ox = this.ptrActive ? (this.ptrX / this.w - 0.5) : 0;
    const oy = this.ptrActive ? (this.ptrY / this.h - 0.5) : 0;
    this.parX += (ox - this.parX) * k;
    this.parY += (oy - this.parY) * k;
    const scroll = Math.min(window.scrollY, this.h);

    const set = (elm: HTMLElement | null, mx: number, my: number, sy: number) => {
      if (!elm) return;
      elm.style.transform = `translate3d(${(this.parX * mx).toFixed(1)}px,${(this.parY * my + scroll * sy).toFixed(1)}px,0)`;
      elm.style.opacity = fade.toFixed(3);
    };
    // The sheet recedes as the page scrolls past it.
    const prog = Math.min(Math.max((scroll - this.h * 0.12) / (this.h * 0.72), 0), 1);
    const fade = 1 - prog * prog;
    set(this.groundC, 7, 7, 0.05);
    set(this.consC, 14, 14, 0.1);
    set(this.trailC, 20, 20, 0.16);
    set(this.botsC, 20, 20, 0.16);
    set(this.marginalia, 11, 11, 0.12);
    set(this.copyEl, 6, 6, 0.24);
    void now;
  }

  /* ————— marginalia ————— */

  private annotations(now: number) {
    if (this.frame % 40 === 0 && this.metricsEl) {
      const coh = Math.min(Math.max(this.cohSmooth, 0), 1).toFixed(2);
      const v = (this.speedSum / this.n).toFixed(2);
      this.metricsEl.textContent = `cohesion ${coh} · v ${v} px/f`;
    }
    if (
      this.coordsEl && this.ptrSeen && now - this.lastCoordWrite > 120 &&
      (Math.abs(this.ptrX - this.easeX) > 0.5 || Math.abs(this.ptrY - this.easeY) > 0.5)
    ) {
      this.lastCoordWrite = now;
      const fx = String(Math.max(0, Math.round(this.ptrX))).padStart(4, '0');
      const fy = String(Math.max(0, Math.round(this.ptrY))).padStart(4, '0');
      this.coordsEl.textContent = `x ${fx} · y ${fy}`;
    }
  }

  /* ————— the still plate (reduced motion) ————— */

  private still() {
    this.assignFigure(this.figIdx, true);
    this.rebuildCons();
    // The plate, fully inked: every stroke of the study drawn through,
    // dense enough to read as one confident pen pass.
    const c = this.tctx;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, this.W, this.H);
    c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    c.lineCap = 'round';
    c.lineJoin = 'round';
    const plate = FIGURES[this.figIdx].build(this.w, this.h);
    for (const sub of plate.subs) {
      c.strokeStyle = sub.warm ? rgba(this.pal.accent, 0.62) : rgba(this.pal.ink, 0.66);
      c.lineWidth = sub.warm ? 1.05 : 1.3;
      c.beginPath();
      const a = sub.xy;
      c.moveTo(a[0], a[1]);
      for (let k = 2; k < a.length; k += 2) c.lineTo(a[k], a[k + 1]);
      if (sub.closed) c.closePath();
      c.stroke();
    }
    c.setTransform(1, 0, 0, 1, 0, 0);

    // The agents at rest upon it, striding the point cloud so no two
    // crowd one stroke.
    const b = this.bctx;
    b.setTransform(1, 0, 0, 1, 0, 0);
    b.clearRect(0, 0, this.W, this.H);
    const count = plate.count;
    const stride = Math.max(1, (count / this.n) | 0);
    for (let i = 0; i < this.n; i++) {
      const j = ((i * stride) % count) * 2;
      const bx = this.pts[j] + (Math.random() - 0.5) * 3;
      const by = this.pts[j + 1] + (Math.random() - 0.5) * 3;
      const nxt = (j + 2) % (count * 2);
      const rot = Math.atan2(this.pts[nxt + 1] - this.pts[j + 1], this.pts[nxt] - this.pts[j]);
      drawBot(b, this.atlas, bx * this.dpr, by * this.dpr, rot, 2, this.pen[i], this.dpr * BOT_SCALE);
    }
    b.setTransform(1, 0, 0, 1, 0, 0);

    if (this.phaseEl) this.phaseEl.textContent = 'flock: at rest';
    if (this.metricsEl) this.metricsEl.textContent = 'still plate · reduced motion';
    if (this.coordsEl) this.coordsEl.textContent = 'x ·· y';
  }
}

export function mountHeroSwarm() {
  const el = document.querySelector<HTMLElement>('[data-hero-swarm]');
  if (!el || el.dataset.swarmLive) return;
  el.dataset.swarmLive = '1';
  new Swarm(el);
}
