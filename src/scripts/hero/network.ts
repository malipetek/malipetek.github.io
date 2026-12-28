/* ————————————————————————————————————————————————
   HERO — THE ORCHESTRATION.

   A vellum sheet (paper.ts) carrying a living wiring diagram. Around
   the portrait stand the services a small business already runs
   (email, sheets, shop, crm, …) and a handful of agents. The agents
   wire them: first the spokes to the portrait, then the mesh, pair by
   pair, until every service is connected to every other. Work then
   travels the wires: an ink pulse runs edge to edge and lights the
   node it reaches, so the diagram never sits still.

   And the easter egg: once the last wire is drawn the diagram holds
   for five seconds — then the vortex takes it. One law governs every
   body in the egg: the dots and the thirteen diagram nodes alike turn
   at ω(r) (faster inside) with the ring's spin-up, breathe on the same
   wobble clocks, and each sits in its own slightly tilted orbital
   plane — which is what gives the swarm its scattered, three-dimensional
   volume. The figure is special only in its initial conditions: its
   angle is swept round to a small cluster at the left of the portrait
   and its radius drifts there over five seconds; its nodes land as
   ring dots and carry on with the swarm for good. A few dots are web
   nodes: short threads fade in and out between nearby nodes, some
   never reaching full ink, and some nodes never take a thread.

   Drawn on a 2D canvas — no meshes, no shader, no images. The
   medallion is plain HTML (first paint and the centre), the vellum is
   its own canvas. Pauses offscreen and on hidden tabs, disposes on
   pagehide, remounts from the bfcache; reduced motion gets one
   finished still.
—————————————————————————————————————————————— */


import { PAPERS, drawPaper, type PaperPal } from './paper';

const TAU = Math.PI * 2;
const JOIN_T = 5.0;
const RING_INNER = 5;
const RING_OUTER = 20.2;
/** Saturn's ringlets: each is a thin concentric track of dots —
    r the orbit radius in eye radii, w its half-thickness, share of
    the swarm, and its ink weight and dot size. */
interface Ringlet { r: number; w: number; share: number; op: number; sz: number; }
const RINGLETS: Ringlet[] = [
  // C ring — faint, fine inner ringlets
  { r: 5.6,  w: 0.10, share: 0.05, op: 0.42, sz: 0.8 },
  { r: 6.3,  w: 0.11, share: 0.05, op: 0.5,  sz: 0.85 },
  { r: 7.0,  w: 0.12, share: 0.05, op: 0.55, sz: 0.85 },
  // B ring — broad and bright
  { r: 8.1,  w: 0.18, share: 0.08, op: 0.95, sz: 1.0 },
  { r: 8.9,  w: 0.20, share: 0.09, op: 1.0,  sz: 1.05 },
  { r: 9.7,  w: 0.22, share: 0.10, op: 1.0,  sz: 1.05 },
  { r: 10.5, w: 0.22, share: 0.10, op: 0.95, sz: 1.0 },
  { r: 11.3, w: 0.18, share: 0.08, op: 0.9,  sz: 0.95 },
  { r: 11.9, w: 0.11, share: 0.05, op: 0.8,  sz: 0.9 },
  // A ring
  { r: 13.7, w: 0.15, share: 0.06, op: 0.85, sz: 0.9 },
  { r: 14.6, w: 0.16, share: 0.06, op: 0.85, sz: 0.9 },
  { r: 15.5, w: 0.16, share: 0.06, op: 0.8,  sz: 0.9 },
  { r: 16.6, w: 0.15, share: 0.05, op: 0.8,  sz: 0.85 },
  { r: 17.6, w: 0.14, share: 0.05, op: 0.75, sz: 0.85 },
  // F ring — one thin bright thread
  { r: 19.6, w: 0.07, share: 0.07, op: 0.55, sz: 0.75 },
];
const RING_SHARE = RINGLETS.reduce((a, g) => a + g.share, 0);
function pickRinglet(rnd: () => number): Ringlet {
  let pick = rnd() * RING_SHARE;
  for (let i = 0; i < RINGLETS.length; i++) {
    const g = RINGLETS[i];
    if (pick < g.share || i === RINGLETS.length - 1) return g;
    pick -= g.share;
  }
  return RINGLETS[RINGLETS.length - 1];
}
function ringAt(r: number): Ringlet {
  let near = RINGLETS[0];
  for (const g of RINGLETS) if (Math.abs(g.r - r) < Math.abs(near.r - r)) near = g;
  return near;
}
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const easeOut = (t: number) => 1 - Math.pow(1 - t, 3);
const smooth = (t: number) => t * t * (3 - 2 * t);

const LABELS_WIDE = ['email', 'sheets', 'shop', 'crm', 'calendar', 'invoices', 'drive', 'chat'];
const LABELS_NARROW = ['email', 'sheets', 'shop', 'crm', 'invoices'];

/** Small deterministic PRNG, so the diagram lays out the same on every load. */
function mulberry32(a: number) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface HNode {
  x: number;
  y: number;
  r: number;
  kind: 'service' | 'agent';
  label?: string;
  /** when it fades in (seconds since mount) */
  appear: number;
  phase: number;
  /** when a pulse last arrived */
  pulse: number;
}

interface HEdge {
  ax: number; ay: number;
  bx: number; by: number;
  cx: number; cy: number;
  t0: number;
  dur: number;
  accent: boolean;
  aNode: number;
  bNode: number;
  len: number;
  next: number;
  pulseT: number;
  pulseDur: number;
  dir: number;
}

/** One of the dots spinning around the portrait in the swarm. */
interface SwarmDot {
  r: number;       // orbit radius, in eye radii
  a: number;       // angle in the orbit plane
  w: number;       // angular speed
  inc: number;     // orbit inclination (rad)
  roll: number;    // where that inclined orbit is turned to
  size: number;    // radius in CSS px at scale 1
  accent: boolean;
  phase: number;
  appear: number;
  lonely: boolean; // never takes a link
  yo: number;      // height off the disk plane, in eye radii
  op: number;      // baseline opacity of its ring band
  link: boolean;   // a web node: takes links (bigger and brighter)
  ci: number; si: number; cr: number; sr: number;  // its orbit plane, precomputed
}

type M3 = [number, number, number, number, number, number, number, number, number];
const rotX3 = (a: number): M3 => {
  const c = Math.cos(a), s = Math.sin(a);
  return [1, 0, 0, 0, c, -s, 0, s, c];
};
const rotY3 = (a: number): M3 => {
  const c = Math.cos(a), s = Math.sin(a);
  return [c, 0, s, 0, 1, 0, -s, 0, c];
};
const rotZ3 = (a: number): M3 => {
  const c = Math.cos(a), s = Math.sin(a);
  return [c, -s, 0, s, c, 0, 0, 0, 1];
};
const mulM3 = (a: M3, b: M3): M3 => {
  const o = [0, 0, 0, 0, 0, 0, 0, 0, 0] as M3;
  for (let r = 0; r < 3; r++)
    for (let c = 0; c < 3; c++)
      o[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c];
  return o;
};
const applyM3 = (m: M3, x: number, y: number, z: number): [number, number, number] => [
  m[0] * x + m[1] * y + m[2] * z,
  m[3] * x + m[4] * y + m[5] * z,
  m[6] * x + m[7] * y + m[8] * z,
];

export class HeroNetwork {
  private el: HTMLElement;
  private groundC: HTMLCanvasElement;
  private webC: HTMLCanvasElement;
  private medalEl: HTMLElement;
  private copyEl: HTMLElement;
  private marginaliaEl: HTMLElement;

  private ctx: CanvasRenderingContext2D | null = null;
  private reduced: boolean;
  private theme: 'light' | 'dark' =
    document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  private pal: PaperPal = PAPERS[this.theme];

  private w = 0; private h = 0; private W = 0; private H = 0;
  private dpr = 1;
  private narrow = false;
  private heroDocTop = 0;
  private eyeCss = { x: 0, y: 0 };
  private eyeR = 80;
  private copyBox = { x: 0, y: 0, w: 0, h: 0 };
  private avoid: { x: number; y: number; w: number; h: number }[] = [];

  private nodes: HNode[] = [];
  private edges: HEdge[] = [];
  private switchAt = Infinity;
  private swarmDots: SwarmDot[] = [];
  private swarmLinks: { a: number; b: number; start: number; end: number; peak: number; max2: number; fade: number }[] = [];
  private linkNodes: number[] = [];
  private joined = false;
  private dotX: Float32Array | null = null;
  private dotY: Float32Array | null = null;

  private ptrNdc = { x: -2, y: -2 };
  private ptrIn = false;
  private yawE = 0;
  private pitchE = 0;

  private simT = 0;
  private raf = 0;
  private running = false;
  private visible = true;
  private fps = 0; private frames = 0; private fpsT = 0;
  private frameMs = 0;
  private lastT = 0;
  private live = false;
  private liveEase = 0;
  private disposed = false;
  private resizeTimer = 0;

  private io?: IntersectionObserver;
  private mo?: MutationObserver;
  private ro?: ResizeObserver;

  constructor(el: HTMLElement) {
    this.el = el;
    this.reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const q = <T extends HTMLElement>(s: string) => el.querySelector<T>(s)!;
    this.groundC = q<HTMLCanvasElement>('.hero-ground');
    this.webC = q<HTMLCanvasElement>('.hero-web');
    this.medalEl = q('.hero-medal');
    this.copyEl = q('.hero-copy');
    this.marginaliaEl = q('.hero-marginalia');

    // A handhold for verifying the plate from the console.
    (window as unknown as Record<string, unknown>).__heroNetwork = this;

    this.measure();
    this.ctx = this.webC.getContext('2d');
    this.buildPaper();
    this.layout();
    this.wire();

    if (this.reduced) {
      this.still();
    } else {
      this.start();
    }
  }

  /* ————— sizing ————— */

  private measure() {
    const rect = this.el.getBoundingClientRect();
    this.w = rect.width;
    this.h = rect.height;
    this.narrow = this.w < 760;
    this.dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    if (this.w * this.dpr > 2200) this.dpr = 2200 / this.w;
    this.W = Math.max(2, Math.round(this.w * this.dpr));
    this.H = Math.max(2, Math.round(this.h * this.dpr));
    this.heroDocTop = rect.top + window.scrollY;
    this.groundC.width = this.W;
    this.groundC.height = this.H;
    this.webC.width = this.W;
    this.webC.height = this.H;

    // the portrait sits where the HTML medallion is
    this.eyeCss.x = this.medalEl.offsetLeft;
    this.eyeCss.y = this.medalEl.offsetTop;
    const disc = this.el.querySelector<HTMLElement>('.medal-disc');
    this.eyeR = Math.max(20, (disc?.offsetWidth ?? 150) / 2);

    // the copy block is a quiet zone; marginalia chips are avoided too
    const rel = (n: Element) => {
      const r = n.getBoundingClientRect();
      return { x: r.left - rect.left, y: r.top - rect.top, w: r.width, h: r.height };
    };
    this.copyBox = rel(this.copyEl);
    this.avoid = [this.copyBox];
    for (const sel of ['.hm-note', '.hm-tl', '.hm-tr']) {
      const n = this.el.querySelector(sel);
      if (n && n.getClientRects().length) this.avoid.push(rel(n));
    }
  }

  private buildPaper() {
    const ctx = this.groundC.getContext('2d');
    if (ctx) drawPaper(ctx, this.W, this.H, this.pal);
  }

  /* ————— the diagram: services, agents, and the wires between them ————— */

  private layout() {
    const { w, h } = this;
    if (w < 10 || h < 10) return;

    const narrow = this.narrow;
    const rnd = mulberry32(narrow ? 0x5eed1 : 0x51f15e);
    const eye = this.eyeCss;
    const er = this.eyeR;
    const labels = narrow ? LABELS_NARROW : LABELS_WIDE;
    const nAgents = narrow ? 3 : 5;
    const minSvc = narrow ? 64 : 150;
    const minAg = narrow ? 44 : 100;

    const blocked = (x: number, y: number, pad: number) =>
      this.avoid.some(
        (r) => x > r.x - pad && x < r.x + r.w + pad && y > r.y - pad && y < r.y + r.h + pad,
      );

    const nodes: HNode[] = [];
    const place = (minDist: number): { x: number; y: number } | null => {
      for (let k = 0; k < 5000; k++) {
        const x = w * (0.035 + rnd() * 0.93);
        const y = h * (0.06 + rnd() * 0.88);
        if (blocked(x, y, narrow ? 26 : 48)) continue;
        if (Math.hypot(x - eye.x, y - eye.y) < er * (narrow ? 1.75 : 2.0)) continue;
        if (nodes.some((n) => Math.hypot(n.x - x, n.y - y) < minDist)) continue;
        return { x, y };
      }
      return null;
    };

    labels.forEach((label, i) => {
      const p = place(minSvc);
      if (p) {
        nodes.push({
          x: p.x, y: p.y, r: 5, kind: 'service', label,
          appear: 0.15 + i * 0.15, phase: rnd() * TAU, pulse: -99,
        });
      }
    });

    for (let i = 0; i < nAgents; i++) {
      const p = place(minAg);
      if (p) {
        nodes.push({
          x: p.x, y: p.y, r: 6, kind: 'agent',
          appear: 0.9 + i * 0.24, phase: rnd() * TAU, pulse: -99,
        });
      }
    }

    const edges: HEdge[] = [];
    const svc: number[] = [];
    const ag: number[] = [];
    nodes.forEach((n, i) => (n.kind === 'service' ? svc : ag).push(i));

    const add = (a: number, b: number, t0: number, accent: boolean, bendK: number) => {
      const A = a < 0 ? eye : nodes[a];
      const B = b < 0 ? eye : nodes[b];
      const dx = B.x - A.x;
      const dy = B.y - A.y;
      const len = Math.hypot(dx, dy) || 1;
      const bend = (rnd() * 2 - 1) * clamp(len * 0.16, 10, 55) * bendK;
      const nx = -dy / len;
      const ny = dx / len;
      edges.push({
        ax: A.x, ay: A.y, bx: B.x, by: B.y,
        cx: (A.x + B.x) / 2 + nx * bend,
        cy: (A.y + B.y) / 2 + ny * bend,
        t0, dur: 0.85, accent, aNode: a, bNode: b, len,
        next: t0 + 0.85 + 0.7 + rnd() * 2.4,
        pulseT: -1, pulseDur: 1, dir: 1,
      });
    };

    // the portrait first: a spoke from every service to the eye
    svc.forEach((i, k) => add(i, -1, 0.45 + k * 0.22, false, 0.4));

    // then the mesh: every pair of services, drawn in a shuffled order
    const pairs: [number, number][] = [];
    for (let i = 0; i < svc.length; i++)
      for (let j = i + 1; j < svc.length; j++) pairs.push([svc[i], svc[j]]);
    for (let i = pairs.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      [pairs[i], pairs[j]] = [pairs[j], pairs[i]];
    }
    const nPairs = pairs.length || 1;
    pairs.forEach(([a, b], k) => {
      add(a, b, 1.25 + (k / nPairs) * 6.6, rnd() < 0.12, 1);
    });

    // the agents: each wires itself to its three nearest services
    ag.forEach((ai, k) => {
      const near = svc
        .slice()
        .sort(
          (p, q) =>
            Math.hypot(nodes[p].x - nodes[ai].x, nodes[p].y - nodes[ai].y) -
            Math.hypot(nodes[q].x - nodes[ai].x, nodes[q].y - nodes[ai].y),
        )
        .slice(0, 3);
      near.forEach((s, m) => add(ai, s, 2.0 + k * 0.7 + m * 0.25, m === 0, 0.8));
    });

    this.nodes = nodes;
    this.edges = edges;

    // the hold after the last wire, then the easter egg
    let wireEnd = 0;
    for (const e of edges) wireEnd = Math.max(wireEnd, e.t0 + e.dur);
    this.switchAt = wireEnd + 5;

    // the swarm: Saturn's rings around the portrait — a flat, dense disk in
    // four bands with a clear gap between the inner rings and the A ring,
    // tilted in depth and turning as one.
    const nDots = narrow ? 3200 : 12000;
    const dotInc = 1.06;
    const dotRoll = 0.4;
    const dots: SwarmDot[] = [];
    for (let i = 0; i < nDots; i++) {
      const g = pickRinglet(rnd);
      const r = g.r + (rnd() - 0.5) * 3.8 * g.w;
      const rn = clamp((r - RING_INNER) / (RING_OUTER - RING_INNER), 0, 1);
      // a web node: six in a hundred dots carry threads, and a fifth of
      // those never take one at all
      const link = rnd() < 0.06;
      // every dot is in its own orbital plane: the shared tilt, slightly
      // scattered — that scatter is what makes the cloud a volume
      const inc = dotInc + (rnd() - 0.5) * 0.48;
      const roll = dotRoll + (rnd() - 0.5) * 0.3;
      dots.push({
        r,
        a: rnd() * TAU,
        w: this.vortexOmega(r) + (rnd() - 0.5) * 0.015,
        inc,
        roll,
        ci: Math.cos(inc), si: Math.sin(inc), cr: Math.cos(roll), sr: Math.sin(roll),
        yo: (rnd() - 0.5) * (0.35 + 0.35 * (r / 20)),
        size: (0.85 + rnd() * 1.45) * g.sz * (link ? 1.45 : 1),
        accent: rnd() < (link ? 0.12 : 0.05),
        phase: rnd() * TAU,
        appear: this.switchAt + 0.15 + rn * 1.1 + rnd() * 0.5,
        lonely: link && rnd() < 0.2,
        op: link ? Math.max(g.op, 0.85) : g.op,
        link,
      });
    }
    this.swarmDots = dots;
    this.linkNodes = [];
    for (let i = 0; i < dots.length; i++) if (dots[i].link) this.linkNodes.push(i);
  }

  /* ————— wiring ————— */

  private wire() {
    const el = this.el;
    el.addEventListener('pointermove', this.onPtr);
    el.addEventListener('pointerleave', this.onLeave);

    if (!this.reduced) {
      this.io = new IntersectionObserver(
        (es) => {
          this.visible = es[0].isIntersecting;
          this.sync();
        },
        { rootMargin: '120px' },
      );
      this.io.observe(el);
      document.addEventListener('visibilitychange', this.onVis);
    }

    // candlelight: the pens change with the theme
    this.mo = new MutationObserver(this.onTheme);
    this.mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

    this.ro = new ResizeObserver(() => {
      clearTimeout(this.resizeTimer);
      this.resizeTimer = window.setTimeout(() => {
        if (this.disposed) return;
        this.measure();
        this.buildPaper();
        this.layout();
        if (this.reduced) this.still();
      }, 220);
    });
    this.ro.observe(el);

    // the serif italic labels come with the fonts; a still is redrawn then
    document.fonts?.ready.then(() => {
      if (this.disposed) return;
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
    if (t === this.theme) return;
    this.theme = t;
    this.pal = PAPERS[t];
    this.buildPaper();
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
    this.step();

    // eased pointer parallax: a few pixels of drift
    const k = 1 - Math.exp(-dt * 3.4);
    const px = this.ptrIn ? clamp(this.ptrNdc.x, -1, 1) : 0;
    const py = this.ptrIn ? clamp(this.ptrNdc.y, -1, 1) : 0;
    this.yawE += (px * 0.06 - this.yawE) * k;
    this.pitchE += (py * 0.045 - this.pitchE) * k;

    this.draw();
    this.scrollFade();
    this.frameMs = this.frameMs
      ? this.frameMs * 0.92 + (performance.now() - t0) * 0.08
      : performance.now() - t0;

    this.frames++;
    if (wall - this.fpsT >= 1) {
      this.fps = this.frames / (wall - this.fpsT);
      this.frames = 0;
      this.fpsT = wall;
    }

    if (this.live) this.liveEase = Math.min(1, this.liveEase + dt * 0.9);
    this.webC.style.opacity = (this.liveEase * this.fadeK()).toFixed(3);

    this.raf = requestAnimationFrame(this.tick);
  };

  /** Work travels the finished wires: one pulse at a time per edge. */
  private step() {
    const t = this.simT;
    const stopped = t >= this.switchAt;
    for (const e of this.edges) {
      if (t < e.t0 + e.dur) continue;
      if (e.pulseT < 0) {
        if (!stopped && t >= e.next) {
          e.pulseT = t;
          e.pulseDur = clamp(e.len / 160, 0.8, 2.4);
          e.dir = Math.random() < 0.5 ? 1 : -1;
          e.next = t + 2.6 + Math.random() * 4.5;
        }
      } else if (t >= e.pulseT + e.pulseDur) {
        e.pulseT = -1;
        const target = e.dir > 0 ? e.bNode : e.aNode;
        if (target >= 0) this.nodes[target].pulse = t;
      }
    }
    if (t >= this.switchAt) this.stepLinks(t);
  }

  /** Local links: close neighbours connect, fade in, live a while, fade
      out — and none ever reach full ink: every thread peaks between 0.1
      and 0.6, so the web stays soft and hairlike instead of needle-sharp. */
  private stepLinks(t: number) {
    const links = this.swarmLinks;
    const xs = this.dotX, ys = this.dotY;
    for (let i = links.length - 1; i >= 0; i--) {
      const l = links[i];
      if (t >= l.end) { links.splice(i, 1); continue; }
      // dots keep orbiting: when a pair drifts apart the thread lets go
      if (xs && ys && l.fade > 0.12) {
        const ddx = xs[l.a] - xs[l.b], ddy = ys[l.a] - ys[l.b];
        if (ddx * ddx + ddy * ddy > l.max2) { l.fade = 0.12; l.end = t + 0.12; }
      }
    }
    const target = this.narrow ? 420 : 1500;
    let add = Math.min(48, target - links.length);
    const nodes = this.linkNodes;
    while (add-- > 0 && nodes.length > 1) {
      const a = nodes[(Math.random() * nodes.length) | 0];
      const da = this.swarmDots[a];
      if (da.lonely || t < da.appear) continue;
      const b = this.linkPartner(a, t);
      if (b < 0) continue;
      const start = t + Math.random() * 0.08;
      let max2 = 34 * 34;
      if (xs && ys) {
        const ddx = xs[a] - xs[b], ddy = ys[a] - ys[b];
        const len = Math.sqrt(ddx * ddx + ddy * ddy);
        max2 = (len * 1.08 + 2.5) * (len * 1.08 + 2.5);
      }
      links.push({
        a,
        b,
        start,
        end: start + 1.4 + Math.random() * 2.2,
        peak: 0.1 + Math.random() * 0.5,
        max2,
        fade: 0.35,
      });
    }
  }

  /** A web node for a — another visible node within reach, preferring
      nearer ones and those already in the web, so the threads weave
      small local constellations. */
  private linkPartner(a: number, t: number): number {
    const xs = this.dotX, ys = this.dotY;
    if (!xs || !ys) return -1;
    const ax = xs[a], ay = ys[a];
    const reach = 20 + Math.random() * 50;
    const r2 = reach * reach;
    const ra = this.swarmDots[a].r;
    const cand: number[] = [];
    const candD: number[] = [];
    for (const i of this.linkNodes) {
      if (i === a) continue;
      const d = this.swarmDots[i];
      if (d.lonely || t < d.appear) continue;
      // same ringlet: they turn at the same speed and stay a web, not needles
      if (Math.abs(d.r - ra) > 0.55) continue;
      const dx = xs[i] - ax, dy = ys[i] - ay;
      const d2 = dx * dx + dy * dy;
      if (d2 < r2) { cand.push(i); candD.push(Math.sqrt(d2)); }
    }
    if (!cand.length) return -1;
    const links = this.swarmLinks;
    let best = -1, bestScore = -Infinity;
    for (let k = 0; k < 6; k++) {
      const ci = (Math.random() * cand.length) | 0;
      const c = cand[ci];
      let links_ = 0, dup = false;
      for (const l of links) {
        if ((l.a === a && l.b === c) || (l.a === c && l.b === a)) { dup = true; break; }
        if (l.a === c || l.b === c) links_++;
      }
      if (dup) continue;
      // closer wins; being already in the web is only a light tiebreaker
      const score = links_ * 14 - candD[ci];
      if (score > bestScore) { bestScore = score; best = c; }
    }
    return best;
  }

  /* ————— draw ————— */

  private draw() {
    const ctx = this.ctx;
    if (!ctx) return;
    const { w, h, dpr } = this;
    const t = this.simT;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';

    const st = t - this.switchAt;
    if (st < 0) this.drawDiagram(ctx, t);
    else this.drawSwarm(ctx, t, st);

    ctx.globalAlpha = 1;

    /* the copy block is a quiet zone: erase what falls behind it, softly */
    const c = this.copyBox;
    if (c.w > 0) {
      const cx = c.x + c.w / 2;
      const cy = c.y + c.h / 2;
      const rad = Math.max(c.w, c.h) * 0.72;
      const g = ctx.createRadialGradient(cx, cy, rad * 0.28, cx, cy, rad);
      g.addColorStop(0, 'rgba(0,0,0,0.97)');
      g.addColorStop(0.6, 'rgba(0,0,0,0.82)');
      g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.globalCompositeOperation = 'destination-out';
      ctx.fillStyle = g;
      ctx.fillRect(c.x - c.w * 0.2, c.y - c.h * 0.3, c.w * 1.4, c.h * 1.6);
      ctx.globalCompositeOperation = 'source-over';
    }

    if (!this.live) this.live = true;
  }

  /* ————— the diagram, while it is being wired ————— */

  private drawDiagram(ctx: CanvasRenderingContext2D, t: number) {
    const ink = this.pal.ink;
    const accent = this.pal.accent;

    /* the wires: each draws itself in, then stays */
    for (const e of this.edges) {
      if (t < e.t0) continue;
      const p = Math.min(1, (t - e.t0) / e.dur);
      const pe = easeOut(p);
      const n = Math.max(2, Math.round(28 * pe));
      ctx.beginPath();
      for (let i = 0; i <= n; i++) {
        const u = (pe * i) / n;
        const v = 1 - u;
        const x = v * v * e.ax + 2 * v * u * e.cx + u * u * e.bx;
        const y = v * v * e.ay + 2 * v * u * e.cy + u * u * e.by;
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = e.accent ? accent : ink;
      ctx.globalAlpha = e.accent ? 0.5 : 0.42;
      ctx.lineWidth = e.accent ? 1.1 : 1;
      ctx.stroke();

      if (p < 1) {
        const u = pe, v = 1 - u;
        const x = v * v * e.ax + 2 * v * u * e.cx + u * u * e.bx;
        const y = v * v * e.ay + 2 * v * u * e.cy + u * u * e.by;
        ctx.globalAlpha = 0.8;
        ctx.fillStyle = ink;
        ctx.beginPath();
        ctx.arc(x, y, 2.2, 0, TAU);
        ctx.fill();
      }
    }

    /* the pulses: a dot of red chalk travelling a wire */
    for (const e of this.edges) {
      if (e.pulseT < 0) continue;
      const u0 = (t - e.pulseT) / e.pulseDur;
      if (u0 < 0 || u0 > 1) continue;
      const u = e.dir > 0 ? u0 : 1 - u0;
      const v = 1 - u;
      const x = v * v * e.ax + 2 * v * u * e.cx + u * u * e.bx;
      const y = v * v * e.ay + 2 * v * u * e.cy + u * u * e.by;
      ctx.globalAlpha = 0.95;
      ctx.fillStyle = accent;
      ctx.beginPath();
      ctx.arc(x, y, 2.3, 0, TAU);
      ctx.fill();
    }

    /* the nodes */
    for (const nd of this.nodes) {
      if (t < nd.appear) continue;
      const a = Math.min(1, (t - nd.appear) / 0.5);
      const dx = Math.sin(t * 0.21 + nd.phase) * 2.2;
      const dy = Math.cos(t * 0.17 + nd.phase * 1.3) * 2.2;
      const x = nd.x + dx;
      const y = nd.y + dy;

      ctx.globalAlpha = 0.9 * a;
      ctx.strokeStyle = ink;
      ctx.fillStyle = ink;
      ctx.lineWidth = 1.2;

      if (nd.kind === 'service') {
        ctx.beginPath();
        ctx.arc(x, y, 5, 0, TAU);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(x, y, 1.5, 0, TAU);
        ctx.fill();
      } else {
        // an agent: a little spark of four crossing strokes
        const r = 6.2;
        ctx.beginPath();
        ctx.moveTo(x, y - r); ctx.lineTo(x, y + r);
        ctx.moveTo(x - r, y); ctx.lineTo(x + r, y);
        ctx.moveTo(x - r * 0.72, y - r * 0.72); ctx.lineTo(x + r * 0.72, y + r * 0.72);
        ctx.moveTo(x - r * 0.72, y + r * 0.72); ctx.lineTo(x + r * 0.72, y - r * 0.72);
        ctx.stroke();
      }

      // the ring of an arrival
      const age = t - nd.pulse;
      if (age >= 0 && age < 1.1) {
        const q = age / 1.1;
        ctx.globalAlpha = (1 - q) * 0.45 * a;
        ctx.strokeStyle = accent;
        ctx.lineWidth = 1.3;
        ctx.beginPath();
        ctx.arc(x, y, 7 + 16 * q, 0, TAU);
        ctx.stroke();
      }

      if (nd.label) {
        ctx.globalAlpha = 0.8 * a;
        ctx.fillStyle = ink;
        ctx.font = 'italic 500 16px "EB Garamond", Georgia, serif';
        ctx.fillText(nd.label, x, y - 13);
      }
    }
  }

  /* ————— the easter egg: the figure goes back and the swarm appears ————— */

  private drawSwarm(ctx: CanvasRenderingContext2D, t: number, st: number) {
    const TRAVEL_END = JOIN_T;
    const zoom = 1 - 0.44 * smooth(clamp(st / 2.6, 0, 1));
    const spin = st < 1.8 ? (st * st) / (2 * 1.8) : st - 0.9;
    const labelA = 1 - smooth(clamp(st / 0.8, 0, 1));
    const ink = this.pal.ink;
    const accent = this.pal.accent;
    const eye = this.eyeCss;
    const er = this.eyeR;
    const D = 56;

    // once every node has reached its ring-dot place it is simply a dot
    if (st >= TRAVEL_END && !this.joined) {
      if (!this.meltTo) this.buildMeltTargets();
      for (let i = 0; i < this.nodes.length; i++) {
        const mt = this.meltTo![i];
        this.linkNodes.push(this.swarmDots.length);
        this.swarmDots.push({
          r: mt.r, a: mt.a, w: mt.w, inc: mt.inc, roll: mt.roll, yo: mt.yo,
          ci: Math.cos(mt.inc), si: Math.sin(mt.inc),
          cr: Math.cos(mt.roll), sr: Math.sin(mt.roll),
          size: mt.size * 1.45, accent: mt.accent, phase: mt.phase,
          appear: -1e9, lonely: false, op: mt.op, link: true,
        });
      }
      this.joined = true;
    }

    // the dots spinning around the portrait
    const n = this.swarmDots.length;
    const dx = new Float32Array(n);
    const dy = new Float32Array(n);
    const dsz = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const d = this.swarmDots[i];
      const th = d.a + d.w * spin + 0.02 * Math.sin(t * 0.6 + d.phase);
      const rr = d.r * (1 + 0.02 * Math.sin(t * 0.5 + d.phase * 1.7));
      const px = Math.cos(th) * rr;
      const py = Math.sin(th) * rr;
      const qx = px * d.cr - py * d.sr;
      const qy = px * d.sr + py * d.cr + d.yo + 0.05 * Math.sin(t * 0.5 + d.phase) * (d.r / 5);
      const wy = qy * d.ci;
      const wz = qy * d.si;
      const s = Math.min(2.4, zoom * D / Math.max(1.2, D - wz));
      dx[i] = eye.x + qx * s * er;
      dy[i] = eye.y + wy * s * er;
      dsz[i] = s;
    }
    this.dotX = dx;
    this.dotY = dy;

    // local links: single threads between neighbours — draw on, hold at
    // their own strength, then fade out
    {
      const LB = 16;
      const lb: number[][] = [];
      for (let i = 0; i < LB; i++) lb.push([]);
      for (const l of this.swarmLinks) {
        if (t < this.swarmDots[l.a].appear || t < this.swarmDots[l.b].appear) continue;
        const p = smooth(clamp((t - l.start) / 0.35, 0, 1));
        const out = smooth(clamp((l.end - t) / l.fade, 0, 1));
        const a = Math.min(p, out) * l.peak;
        if (a <= 0.001) continue;
        const qi = Math.min(LB - 1, (a * LB) | 0);
        lb[qi].push(
          dx[l.a], dy[l.a],
          dx[l.a] + (dx[l.b] - dx[l.a]) * p, dy[l.a] + (dy[l.b] - dy[l.a]) * p,
        );
      }
      ctx.strokeStyle = ink;
      ctx.lineWidth = 1;
      for (let q = 0; q < LB; q++) {
        const A = lb[q];
        if (!A.length) continue;
        ctx.globalAlpha = (q + 0.5) / LB;
        ctx.beginPath();
        for (let k = 0; k < A.length; k += 4) {
          ctx.moveTo(A[k], A[k + 1]);
          ctx.lineTo(A[k + 2], A[k + 3]);
        }
        ctx.stroke();
      }
    }

    // the dots themselves — bucketed by alpha and colour, so the whole
    // field is a dozen fills a frame instead of tens of thousands
    {
      const NB = 12;
      const buckets: number[][] = [];
      for (let i = 0; i < NB * 2; i++) buckets.push([]);
      for (let i = 0; i < n; i++) {
        const d = this.swarmDots[i];
        if (t < d.appear) continue;
        if (dx[i] < -16 || dx[i] > this.w + 16 || dy[i] < -16 || dy[i] > this.h + 16) continue;
        const f = Math.min(1, (t - d.appear) / 0.8);
        const al = f * d.op * (0.55 + 0.35 * Math.sin(t * 0.3 + d.phase) ** 2);
        const qi = Math.min(NB - 1, (al * NB) | 0);
        buckets[qi * 2 + (d.accent ? 1 : 0)].push(i);
      }
      for (let b = 0; b < NB * 2; b++) {
        const list = buckets[b];
        if (!list.length) continue;
        const qi = (b / 2) | 0;
        ctx.globalAlpha = (qi + 0.5) / NB;
        ctx.fillStyle = b & 1 ? accent : ink;
        ctx.beginPath();
        for (let k = 0; k < list.length; k++) {
          const i = list[k];
          const r = Math.max(0.4, this.swarmDots[i].size * dsz[i]);
          if (r < 1.3) ctx.rect(dx[i] - r, dy[i] - r, r * 2, r * 2);
          else {
            ctx.moveTo(dx[i] + r, dy[i]);
            ctx.arc(dx[i], dy[i], r, 0, TAU);
          }
        }
        ctx.fill();
      }
    }

    // the figure is released into the vortex while the ring spins up
    if (st < TRAVEL_END) {
      if (!this.meltTo) this.buildMeltTargets();
      this.drawFigure(ctx, st, zoom, t, labelA);
    }

    // pulses already on the wire when the figure let go finish their trip
    for (const e of this.edges) {
      if (e.pulseT < 0) continue;
      const u0 = (t - e.pulseT) / e.pulseDur;
      if (u0 < 0 || u0 > 1) continue;
      const u = e.dir > 0 ? u0 : 1 - u0;
      const v = 1 - u;
      const x = v * v * e.ax + 2 * v * u * e.cx + u * u * e.bx;
      const y = v * v * e.ay + 2 * v * u * e.cy + u * u * e.by;
      ctx.globalAlpha = 0.95;
      ctx.fillStyle = accent;
      ctx.beginPath();
      ctx.arc(x, y, 2.3, 0, TAU);
      ctx.fill();
    }
  }

  /**
   * The vortex takes the figure.  Each node's release point is converted
   * back through the ring's tilt, roll and perspective into the vortex
   * plane (r0, th0); its destination is a dot drawn from the same
   * ringlets as the swarm.  The angle it gains on the way is set by the
   * ring's own angular-speed law ω(r) and its spin-up — the same flow
   * that moves the dots — so the drift is the vortex's, not a tween.
   */
  private meltTo: {
    // the dot it becomes
    r: number; a: number; w: number; yo: number;
    phase: number; size: number; accent: boolean; op: number; lonely: boolean;
    // the flow it rides: release radius/angle, destination radius,
    // angular sweep to the left, and the release projection scale
    r0: number; th0: number; rd: number; s0: number; delta: number;
    inc: number; roll: number;
  }[] | null = null;

  /** the ring's angular speed law, the very one the dots turn at */
  private vortexOmega(r: number): number {
    const rn = clamp((r - RING_INNER) / (RING_OUTER - RING_INNER), 0, 1);
    return 0.3 + 0.55 * (1 - rn);
  }

  /** angle gained after flow progress p (0..1) when drifting r0 -> rd:
      the integral of ω(r) over the ring's spin clock (spinT = JOIN_T-0.9) */
  private flowPhi(r0: number, rd: number, p: number): number {
    const N = 8;
    let acc = 0;
    for (let k = 0; k < N; k++) {
      const u = (p * (k + 0.5)) / N;
      acc += this.vortexOmega(r0 + (rd - r0) * smooth(u));
    }
    return (acc * p * (JOIN_T - 0.9)) / N;
  }

  private buildMeltTargets() {
    const eye = this.eyeCss, er = this.eyeR;
    const nn = this.nodes.length;
    const D = 56;
    const cR = Math.cos(0.4), sR = Math.sin(0.4);
    const cI = Math.cos(1.06), sI = Math.sin(1.06);
    const spinT = JOIN_T - 0.9;
    const t0 = this.switchAt;
    const tJoin = t0 + JOIN_T;

    // the figure gathers into a small cluster to the LEFT of the portrait:
    // the diagram scaled about the centre into this point
    const rc = 8.2, thc = Math.PI - 0.1, k = 0.085;
    const cxD = rc * Math.cos(thc), cyD = rc * Math.sin(thc);

    const out: {
      r: number; a: number; w: number; yo: number;
      phase: number; size: number; accent: boolean; op: number; lonely: boolean;
      r0: number; th0: number; rd: number; s0: number; delta: number;
      inc: number; roll: number;
    }[] = [];
    for (let i = 0; i < nn; i++) {
      const nd = this.nodes[i];
      // where the diagram leaves the node at the moment of release (bob in)
      const lx = (nd.x - eye.x + Math.sin(t0 * 0.21 + nd.phase) * 2.2) / er;
      const ly = (nd.y - eye.y + Math.cos(t0 * 0.17 + nd.phase * 1.3) * 2.2) / er;
      // this node's orbit plane (same distribution as the dots)
      const inc = 1.06 + (Math.random() - 0.5) * 0.48;
      const roll = 0.4 + (Math.random() - 0.5) * 0.3;
      const ci = Math.cos(inc), si = Math.sin(inc), cr = Math.cos(roll), sr = Math.sin(roll);
      // invert tilt + roll + perspective: the point in the vortex plane
      // whose projection is exactly the diagram node
      const qy = (ly * D) / (ci * D + ly * si);
      const s0 = D / (D - qy * si);
      const qx = lx / s0;
      const px = qx * cr + qy * sr;
      const py = -qx * sr + qy * cr;
      const r0 = Math.hypot(px, py) || 0.001;
      const th0 = Math.atan2(py, px);

      // the left-hand cluster dot it becomes
      const lx0 = (nd.x - eye.x) / er, ly0 = (nd.y - eye.y) / er;
      const tpx = cxD + lx0 * k, tpy = cyD + ly0 * k;
      const rd = Math.hypot(tpx, tpy) || 0.001;
      const thDes = Math.atan2(tpy, tpx);
      const phase = Math.random() * TAU;
      const rn = clamp((rd - RING_INNER) / (RING_OUTER - RING_INNER), 0, 1);
      const w = 0.3 + 0.55 * (1 - rn) + (Math.random() - 0.5) * 0.015;
      const r = rd / (1 + 0.02 * Math.sin(tJoin * 0.5 + phase * 1.7));
      const a = thDes - w * spinT - 0.02 * Math.sin(tJoin * 0.6 + phase);
      const g = ringAt(rd);
      // how far the vortex carries it round to the left (with the spin)
      let delta = (thDes - th0) % TAU;
      if (delta < 0) delta += TAU;
      out.push({
        r, a, w, yo: 0, phase,
        size: (0.9 + Math.random() * 1.2) * g.sz,
        accent: Math.random() < 0.1,
        op: Math.max(g.op, 0.85),
        lonely: false,
        r0, th0, rd, s0, delta, inc, roll,
      });
    }
    this.meltTo = out;
  }

  /**
   * The intro figure released into the vortex.  Every node is a particle
   * in the same flow that turns the ring: its angle advances by ω(r) —
   * the ring's own law, faster inside — over the ring's spin-up clock,
   * while its radius drifts from its diagram radius to its ringlet.  So
   * the figure shears as it travels: inner nodes overtake outer ones,
   * its wires stretch and let go, and each node becomes an ordinary ring
   * dot where the flow leaves it (same r/a/w/phase/size/op as the dot
   * that takes over, so nothing pops on arrival).
   */
  private drawFigure(
    ctx: CanvasRenderingContext2D,
    st: number, zoom: number, t: number, labelA: number,
  ) {
    const eye = this.eyeCss;
    const er = this.eyeR;
    const D = 56;
    const ink = this.pal.ink;
    const accent = this.pal.accent;
    const n = this.nodes.length;
    const targets = this.meltTo!;
    const cR = Math.cos(0.4), sR = Math.sin(0.4);
    const cI = Math.cos(1.06), sI = Math.sin(1.06);

    const e = clamp(st / JOIN_T, 0, 1);
    const pq = smooth(e);

    const sx: number[] = [], sy: number[] = [], ss: number[] = [], sf: number[] = [];
    for (let i = 0; i < n; i++) {
      const mt = targets[i];
      const r = mt.r0 + (mt.rd - mt.r0) * pq;
      // ws the vortex carries it: the angular progress follows the ring's
      // own ω(r) all the way round to the left-hand landing point
      const phi1 = this.flowPhi(mt.r0, mt.rd, 1) || 1;
      const th = mt.th0 + mt.delta * (this.flowPhi(mt.r0, mt.rd, e) / phi1);
      // the same wobble the dots breathe, switched on as the node detaches
      const tJoin = this.switchAt + JOIN_T;
      const wob = smooth(e);
      const thw = th + 0.02 * wob * (Math.sin(t * 0.6 + mt.phase) - Math.sin(tJoin * 0.6 + mt.phase));
      const rw = r * (1 + 0.02 * wob * (Math.sin(t * 0.5 + mt.phase * 1.7) - Math.sin(tJoin * 0.5 + mt.phase * 1.7)));
      const ci = Math.cos(mt.inc), si = Math.sin(mt.inc);
      const cr = Math.cos(mt.roll), sr = Math.sin(mt.roll);
      const px = Math.cos(thw) * rw, py = Math.sin(thw) * rw;
      const qx = px * cr - py * sr;
      const qy = px * sr + py * cr + wob * 0.05 * Math.sin(t * 0.5 + mt.phase) * (mt.rd / 5);
      const wy = qy * ci, wz = qy * si;
      const s = Math.min(2.4, zoom * D / Math.max(1.2, D - wz));
      sx.push(eye.x + qx * s * er);
      sy.push(eye.y + wy * s * er);
      ss.push(s);
      sf.push(s / mt.s0);
    }

    /* the wires: attached to the drifting figure, bowing from their
       diagram curves toward chords, then letting go as the nodes
       become dots */
    const ea = 1 - smooth(clamp((st - (JOIN_T - 0.6)) / 0.6, 0, 1));
    if (ea > 0.001) {
      // the hub of the figure travels left with it (same vortex-plane point)
      const hubR = 8.2 * smooth(e), hubA = Math.PI - 0.1;
      const hpx = Math.cos(hubA) * hubR, hpy = Math.sin(hubA) * hubR;
      const hqx = hpx * cR - hpy * sR, hqy = hpx * sR + hpy * cR;
      const hwz = hqy * sI, hs = Math.min(2.4, zoom * D / Math.max(1.2, D - hwz));
      const hubX = eye.x + hqx * hs * er, hubY = eye.y + hqy * cI * hs * er;
      const ck = smooth(clamp(e / 0.9, 0, 1));
      for (let ei = 0; ei < this.edges.length; ei++) {
        const ee = this.edges[ei];
        const ax = ee.aNode < 0 ? hubX : sx[ee.aNode];
        const ay = ee.aNode < 0 ? hubY : sy[ee.aNode];
        const bx = ee.bNode < 0 ? hubX : sx[ee.bNode];
        const by = ee.bNode < 0 ? hubY : sy[ee.bNode];
        const c0x = eye.x + (ee.cx - eye.x) * zoom;
        const c0y = eye.y + (ee.cy - eye.y) * zoom;
        const cx = c0x + ((ax + bx) / 2 - c0x) * ck;
        const cy = c0y + ((ay + by) / 2 - c0y) * ck;

        ctx.beginPath();
        const N = 8;
        for (let k = 0; k <= N; k++) {
          const u = k / N, v = 1 - u;
          const x = v * v * ax + 2 * v * u * cx + u * u * bx;
          const y = v * v * ay + 2 * v * u * cy + u * u * by;
          if (k === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        const oLen = Math.hypot(ee.ax - ee.bx, ee.ay - ee.by);
        const stretch = oLen > 2 ? Math.hypot(ax - bx, ay - by) / oLen : 1;
        const alive = 1 - smooth(clamp((stretch - 1.45) / 1.6, 0, 1));
        if (alive < 0.01) continue;
        ctx.strokeStyle = ee.accent ? accent : ink;
        ctx.globalAlpha = (ee.accent ? 0.5 : 0.42) * ea * alive;
        ctx.lineWidth = (ee.accent ? 1.1 : 1) * (1 - 0.4 * e);
        ctx.stroke();
      }
    }

    /* the nodes: diagram shapes first, shrinking with the projection;
       in the last stretch each turns into the filled dot that the swarm
       takes over exactly (dotR = its final dot radius) */
    const m = smooth(clamp((e - 0.8) / 0.2, 0, 1));
    const qe = smooth(e);
    for (let i = 0; i < n; i++) {
      const nd = this.nodes[i];
      const mt = targets[i];
      const s = ss[i];
      const f = sf[i];
      const dep = clamp(f, 0.5, 1.25);
      const dotR = Math.max(0.4, mt.size * 1.45 * s);
      const dotA = mt.op * (0.55 + 0.35 * Math.sin(t * 0.3 + mt.phase) ** 2);

      if (m < 1) {
        ctx.globalAlpha = 0.9 * dep * (1 - m);
        ctx.strokeStyle = ink;
        ctx.fillStyle = ink;
        ctx.lineWidth = Math.max(0.45, 1.2 * f * dep);
        if (nd.kind === 'service') {
          const r = 5 * f + (dotR - 5 * f) * qe;
          ctx.beginPath();
          ctx.arc(sx[i], sy[i], Math.max(0.35, r), 0, TAU);
          ctx.stroke();
          ctx.beginPath();
          ctx.arc(sx[i], sy[i], Math.max(0.3, 1.5 * f + (dotR - 1.5 * f) * qe), 0, TAU);
          ctx.fill();
        } else {
          const r = 6.2 * f + (dotR - 6.2 * f) * qe;
          ctx.beginPath();
          ctx.moveTo(sx[i], sy[i] - r); ctx.lineTo(sx[i], sy[i] + r);
          ctx.moveTo(sx[i] - r, sy[i]); ctx.lineTo(sx[i] + r, sy[i]);
          ctx.moveTo(sx[i] - r * 0.72, sy[i] - r * 0.72); ctx.lineTo(sx[i] + r * 0.72, sy[i] + r * 0.72);
          ctx.moveTo(sx[i] - r * 0.72, sy[i] + r * 0.72); ctx.lineTo(sx[i] + r * 0.72, sy[i] - r * 0.72);
          ctx.stroke();
        }
      }
      if (m > 0) {
        ctx.globalAlpha = dotA * m;
        ctx.fillStyle = mt.accent ? accent : ink;
        ctx.beginPath();
        ctx.arc(sx[i], sy[i], dotR, 0, TAU);
        ctx.fill();
      }

      if (labelA > 0.01 && nd.label) {
        ctx.globalAlpha = 0.8 * labelA;
        ctx.fillStyle = ink;
        ctx.font = 'italic 500 16px "EB Garamond", Georgia, serif';
        ctx.fillText(nd.label, sx[i], sy[i] - 13);
      }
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
    this.webC.style.transform =
      `translate3d(${px.toFixed(1)}px,${(scroll * 0.14 + py).toFixed(1)}px,0)`;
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
    if (!this.ctx) return;
    // the finished diagram, before the easter egg starts
    this.simT = this.switchAt - 1;
    this.yawE = 0;
    this.pitchE = 0;
    this.draw();
    this.scrollFade();
    this.liveEase = 1;
    this.webC.style.opacity = this.fadeK().toFixed(3);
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
  };

  /** Verification handle, from the console or a Playwright probe. */
  metrics() {
    return {
      nodes: this.nodes.length,
      edges: this.edges.length,
      switchAt: +this.switchAt.toFixed(1),
      swarmDots: this.swarmDots.length,
      swarmLinks: this.swarmLinks.length,
      fps: +this.fps.toFixed(1),
      frameMs: +this.frameMs.toFixed(2),
      live: this.live,
      reduced: this.reduced,
    };
  }
}

/* ————— mount ————— */

/* Back/forward cache: pagehide disposed the network; a restored page
   runs no scripts, so remount on pageshow. The 2D canvas keeps its
   context, so it only needs a fresh object. */
let restoreBound = false;
const onRestore = (e: PageTransitionEvent) => {
  if (!e.persisted) return;
  const el = document.querySelector<HTMLElement>('[data-hero-network]');
  if (!el) return;
  delete el.dataset.heroMounted;
  mountHeroNetwork();
};

export function mountHeroNetwork() {
  if (!restoreBound) {
    restoreBound = true;
    window.addEventListener('pageshow', onRestore);
  }
  const el = document.querySelector<HTMLElement>('[data-hero-network]');
  if (!el || el.dataset.heroMounted) return;
  el.dataset.heroMounted = '1';
  // hold the boot until the fonts are in, but never longer than a beat:
  // the vellum and copy are already up.
  const go = () => new HeroNetwork(el);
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
