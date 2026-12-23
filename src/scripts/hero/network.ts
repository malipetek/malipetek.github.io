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
   for five seconds — then the figure recedes into the distance and
   the plate pulls back, revealing Saturn's rings of dots around the
   portrait in 3D — a dense flat disk of ~4200 of them in bands with a
   gap. Local links blink on and off between neighbours, some never
   reaching full ink. The figure hangs with them a while, then drifts
   in and melts away node by node into the ring.

   Drawn on a 2D canvas — no meshes, no shader, no images. The
   medallion is plain HTML (first paint and the centre), the vellum is
   its own canvas. Pauses offscreen and on hidden tabs, disposes on
   pagehide, remounts from the bfcache; reduced motion gets one
   finished still.
—————————————————————————————————————————————— */


import { PAPERS, drawPaper, type PaperPal } from './paper';

const TAU = Math.PI * 2;
const RING_INNER = 5;
const RING_OUTER = 20.2;
const RING_BANDS = [
  { lo: 5.0, hi: 7.8, share: 0.16, op: 0.55, sz: 0.8 },   // C ring
  { lo: 7.8, hi: 12.2, share: 0.46, op: 1, sz: 1 },        // B ring
  { lo: 13.4, hi: 18.2, share: 0.32, op: 0.85, sz: 0.9 },  // A ring
  { lo: 19.0, hi: 20.2, share: 0.06, op: 0.5, sz: 0.75 },  // F ring
];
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
  private swarmLinks: { a: number; b: number; start: number; end: number; peak: number }[] = [];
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
    const nDots = narrow ? 6000 : 24000;
    const dotInc = 1.06;
    const dotRoll = 0.4;
    const bands = RING_BANDS;
    const dots: SwarmDot[] = [];
    for (let i = 0; i < nDots; i++) {
      let pick = rnd(), bi = 0;
      while (bi < bands.length - 1 && pick > bands[bi].share) { pick -= bands[bi].share; bi++; }
      const bd = bands[bi];
      const r = bd.lo + Math.pow(rnd(), 0.85) * (bd.hi - bd.lo);
      const rn = clamp((r - RING_INNER) / (RING_OUTER - RING_INNER), 0, 1);
      dots.push({
        r,
        a: rnd() * TAU,
        w: 0.3 + 0.55 * (1 - rn) + rnd() * 0.05,
        inc: dotInc,
        roll: dotRoll,
        yo: (rnd() - 0.5) * (0.12 + 0.16 * (r / 20)),
        size: (0.8 + rnd() * 1.5) * bd.sz,
        accent: rnd() < 0.1,
        phase: rnd() * TAU,
        appear: this.switchAt + 0.2 + rn * 1.2 + rnd() * 0.5,
        lonely: rnd() < 0.2,
        op: bd.op,
      });
    }
    this.swarmDots = dots;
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
    for (let i = links.length - 1; i >= 0; i--) {
      if (t >= links[i].end) links.splice(i, 1);
    }
    const n = this.swarmDots.length;
    const target = this.narrow ? 220 : 820;
    let add = Math.min(10, target - links.length);
    while (add-- > 0 && n > 1) {
      const a = (Math.random() * n) | 0;
      if (this.swarmDots[a].lonely) continue;
      const b = this.linkPartner(a);
      if (b < 0) continue;
      const start = t + Math.random() * 0.08;
      links.push({
        a,
        b,
        start,
        end: start + 1.2 + Math.random() * 1.9,
        peak: 0.1 + Math.random() * 0.5,
      });
    }
  }

  /** A nearby dot for a — short reach so links stay local, sampling a few
      candidates and preferring the nearer one, lightly biased toward dots
      already in the web so links knot together instead of pairing off. */
  private linkPartner(a: number): number {
    const xs = this.dotX, ys = this.dotY;
    if (!xs || !ys) return -1;
    const n = this.swarmDots.length;
    const ax = xs[a], ay = ys[a];
    const reach = 26 + Math.random() * 34;
    const r2 = reach * reach;
    const cand: number[] = [];
    const candD: number[] = [];
    for (let i = 0; i < n; i++) {
      if (i === a || this.swarmDots[i].lonely) continue;
      const dx = xs[i] - ax, dy = ys[i] - ay;
      const d2 = dx * dx + dy * dy;
      if (d2 < r2) { cand.push(i); candD.push(Math.sqrt(d2)); }
    }
    if (!cand.length) return -1;
    const links = this.swarmLinks;
    let best = -1, bestScore = -Infinity;
    for (let k = 0; k < 4; k++) {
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
    const k = smooth(clamp(st / 2.2, 0, 1));
    const zoom = 1 - 0.44 * smooth(clamp(st / 2.6, 0, 1));
    const spin = st < 1.8 ? (st * st) / (2 * 1.8) : st - 0.9;
    const labelA = 1 - smooth(clamp(st / 0.8, 0, 1));
    const ink = this.pal.ink;
    const accent = this.pal.accent;
    const eye = this.eyeCss;
    const er = this.eyeR;
    const D = 56;

    // the dots spinning around the portrait
    const n = this.swarmDots.length;
    const dx = new Float32Array(n);
    const dy = new Float32Array(n);
    const dsz = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const d = this.swarmDots[i];
      const th = d.a + d.w * spin + 0.1 * Math.sin(t * 0.6 + d.phase);
      const rr = d.r * (1 + 0.05 * Math.sin(t * 0.5 + d.phase * 1.7));
      const px = Math.cos(th) * rr;
      const py = Math.sin(th) * rr;
      const cr = Math.cos(d.roll), sr = Math.sin(d.roll);
      const qx = px * cr - py * sr;
      const qy = px * sr + py * cr + d.yo + 0.05 * Math.sin(t * 0.5 + d.phase) * (d.r / 5);
      const wy = qy * Math.cos(d.inc);
      const wz = qy * Math.sin(d.inc);
      const s = Math.min(2.4, zoom * D / Math.max(1.2, D - wz));
      dx[i] = eye.x + qx * s * er;
      dy[i] = eye.y + wy * s * er;
      dsz[i] = s;
    }
    this.dotX = dx;
    this.dotY = dy;

    // local links: they draw on, hold at their own strength, then fade out
    ctx.strokeStyle = ink;
    ctx.lineWidth = 1;
    for (const l of this.swarmLinks) {
      if (t < this.swarmDots[l.a].appear || t < this.swarmDots[l.b].appear) continue;
      const p = smooth(clamp((t - l.start) / 0.35, 0, 1));
      const out = smooth(clamp((l.end - t) / 0.35, 0, 1));
      const a = Math.min(p, out) * l.peak;
      if (a <= 0.001) continue;
      ctx.globalAlpha = a;
      ctx.beginPath();
      ctx.moveTo(dx[l.a], dy[l.a]);
      ctx.lineTo(dx[l.a] + (dx[l.b] - dx[l.a]) * p, dy[l.a] + (dy[l.b] - dy[l.a]) * p);
      ctx.stroke();
    }

    // the dots themselves — bucketed by alpha and colour, so the whole
    // field is a dozen fills a frame instead of tens of thousands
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
        ctx.moveTo(dx[i] + r, dy[i]);
        ctx.arc(dx[i], dy[i], r, 0, TAU);
      }
      ctx.fill();
    }

    // the intro figure goes back into depth, hangs there a moment, then
    // its nodes fly into the ring and become dots among the others
    const melt = smooth(clamp((st - 4.2) / 2.4, 0, 1));
    if (melt < 1) {
      const rot = mulM3(
        rotX3(0.35 * k + 0.22 * k * Math.sin(t * 0.27)),
        mulM3(
          rotY3(0.28 * k + 0.18 * k * Math.sin(t * 0.21 + 1)),
          rotZ3(0.12 * k + 0.14 * k * Math.sin(t * 0.17)),
        ),
      );
      let meltTo: Float32Array | null = null;
      if (melt > 0) {
        if (!this.meltTo) this.buildMeltTargets();
        const fn = this.nodes.length + 1;
        meltTo = new Float32Array(fn * 3);
        const cR = Math.cos(0.4), sR = Math.sin(0.4);
        const cI = Math.cos(1.06), sI = Math.sin(1.06);
        for (let i = 0; i < fn; i++) {
          const mt = this.meltTo[i];
          const th = mt.a + mt.w * spin;
          const px = Math.cos(th) * mt.r, py = Math.sin(th) * mt.r;
          const qx = px * cR - py * sR;
          const qy = px * sR + py * cR + mt.yo;
          meltTo[i * 3] = qx;
          meltTo[i * 3 + 1] = qy * cI;
          meltTo[i * 3 + 2] = qy * sI;
        }
      }
      this.drawFigure(
        ctx,
        0.18 * k * Math.sin(t * 0.16),
        -0.8 * k + 0.16 * k * Math.sin(t * 0.41),
        -16 * k,
        rot,
        1 - 0.05 * k,
        1,
        labelA,
        zoom,
        t,
        1.7,
        0,
        melt,
        meltTo,
      );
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

  /** Where each node (and the hub, index n) lands in the ring — sampled
      from the same bands and speeds as the swarm dots themselves. */
  private meltTo: { r: number; a: number; w: number; yo: number }[] | null = null;

  private buildMeltTargets() {
    const fn = this.nodes.length + 1;
    const out: { r: number; a: number; w: number; yo: number }[] = [];
    for (let i = 0; i < fn; i++) {
      let pick = Math.random(), bi = 0;
      while (bi < RING_BANDS.length - 1 && pick > RING_BANDS[bi].share) { pick -= RING_BANDS[bi].share; bi++; }
      const bd = RING_BANDS[bi];
      const r = bd.lo + Math.pow(Math.random(), 0.85) * (bd.hi - bd.lo);
      out.push({
        r,
        a: Math.random() * TAU,
        w: 0.3 + 0.55 * (1 - clamp((r - RING_INNER) / (RING_OUTER - RING_INNER), 0, 1)) + Math.random() * 0.05,
        yo: (Math.random() - 0.5) * (0.12 + 0.16 * (r / 20)),
      });
    }
    this.meltTo = out;
  }

  /**
   * The intro figure, in 3D. Every node has its own depth and drift (so the
   * wires stretch through space); the whole thing is projected with
   * perspective and the ink is depth-shaded.
   */
  private drawFigure(
    ctx: CanvasRenderingContext2D,
    ox: number, oy: number, oz: number,
    rot: M3, scale: number, alpha: number, labelA: number, zoom: number,
    t: number, seed: number, amp: number, melt = 0,
    meltTo: Float32Array | null = null,
  ) {
    const eye = this.eyeCss;
    const er = this.eyeR;
    const D = 56;
    const ink = this.pal.ink;
    const accent = this.pal.accent;
    const n = this.nodes.length;

    const sx: number[] = [], sy: number[] = [], ss: number[] = [], sn: number[] = [];
    const wx: number[] = [], wy: number[] = [], wz: number[] = [];
    const eh: number[] = [];

    const h = (i: number, c: number) => {
      const x = Math.sin((seed * 13.7 + i * 7.3 + c * 3.1) * 12.9898) * 43758.5453;
      return x - Math.floor(x);
    };

    for (let i = 0; i < n; i++) {
      const nd = this.nodes[i];
      const lx = (nd.x - eye.x + Math.sin(t * 0.21 + nd.phase) * 2.2) / er;
      const ly = (nd.y - eye.y + Math.cos(t * 0.17 + nd.phase * 1.3) * 2.2) / er;
      const wp = h(i, 4) * TAU;
      const wf = 0.35 + h(i, 5) * 0.5;
      const jx = (h(i, 1) - 0.5) * 0.55 + Math.sin(t * wf + wp) * 0.28;
      const jy = (h(i, 2) - 0.5) * 0.55 + Math.cos(t * wf * 0.9 + wp * 1.3) * 0.22;
      const jz = (h(i, 3) - 0.5) * 1.0 + Math.sin(t * wf * 0.8 + wp * 0.7) * 0.42;
      const lx2 = lx + jx * amp;
      const ly2 = ly + jy * amp;
      const lz2 = jz * amp;
      wx.push(lx2); wy.push(ly2); wz.push(lz2);
      const p = applyM3(rot, lx2, ly2, lz2);
      let X = ox + p[0] * scale;
      let Y = oy + p[1] * scale;
      let Z = oz + p[2] * scale;
      let e = 0;
      if (meltTo) {
        // the node leaves its place in the figure and lands on a ring dot
        e = smooth(clamp((melt - h(i, 41) * 0.25) / 0.75, 0, 1));
        X += (meltTo[i * 3] - X) * e;
        Y += (meltTo[i * 3 + 1] - Y) * e;
        Z += (meltTo[i * 3 + 2] - Z) * e;
      }
      eh.push(e);
      const s = Math.min(2.4, zoom * D / Math.max(1.2, D - Z));
      sx.push(eye.x + X * s * er);
      sy.push(eye.y + Y * s * er);
      ss.push(s * scale);
      sn.push(s);
    }

    /* the wires: while whole, each bows through depth; as the nodes fly
       into the ring the wires let go first and simply fade */
    if (meltTo) {
      const ea = 1 - smooth(clamp(melt / 0.62, 0, 1));
      if (ea > 0.001) {
        const eHub = smooth(clamp((melt - h(n, 41) * 0.25) / 0.75, 0, 1));
        const hX = ox + (meltTo[n * 3] - ox) * eHub;
        const hY = oy + (meltTo[n * 3 + 1] - oy) * eHub;
        const hZ = oz + (meltTo[n * 3 + 2] - oz) * eHub;
        const hs = Math.min(2.4, zoom * D / Math.max(1.2, D - hZ));
        const hubX = eye.x + hX * hs * er;
        const hubY = eye.y + hY * hs * er;
        ctx.lineWidth = 1;
        for (let ei = 0; ei < this.edges.length; ei++) {
          const e = this.edges[ei];
          if (h(ei, 9) < 0.08 * amp) continue;
          const ax = e.aNode < 0 ? hubX : sx[e.aNode];
          const ay = e.aNode < 0 ? hubY : sy[e.aNode];
          const bx = e.bNode < 0 ? hubX : sx[e.bNode];
          const by = e.bNode < 0 ? hubY : sy[e.bNode];
          ctx.strokeStyle = e.accent ? accent : ink;
          ctx.globalAlpha = (e.accent ? 0.5 : 0.42) * alpha * ea;
          ctx.beginPath();
          ctx.moveTo(ax, ay);
          ctx.lineTo(bx, by);
          ctx.stroke();
        }
      }
    } else {
      for (let ei = 0; ei < this.edges.length; ei++) {
        const e = this.edges[ei];
        if (h(ei, 9) < 0.08 * amp) continue;

        const l0x = e.aNode < 0 ? 0 : wx[e.aNode];
        const l0y = e.aNode < 0 ? 0 : wy[e.aNode];
        const l0z = e.aNode < 0 ? 0 : wz[e.aNode];
        const l1x = e.bNode < 0 ? 0 : wx[e.bNode];
        const l1y = e.bNode < 0 ? 0 : wy[e.bNode];
        const l1z = e.bNode < 0 ? 0 : wz[e.bNode];
        const clx = (e.cx - eye.x) / er;
        const cly = (e.cy - eye.y) / er;
        const clz = ((h(ei, 12) - 0.5) * 1.5 + Math.sin(t * 0.5 + h(ei, 13) * TAU) * 0.5) * amp;

        const pa = applyM3(rot, l0x, l0y, l0z);
        const pc = applyM3(rot, clx, cly, clz);
        const pb = applyM3(rot, l1x, l1y, l1z);
        const AX = ox + pa[0] * scale, AY = oy + pa[1] * scale, AZ = oz + pa[2] * scale;
        const CX = ox + pc[0] * scale, CY = oy + pc[1] * scale, CZ = oz + pc[2] * scale;
        const BX = ox + pb[0] * scale, BY = oy + pb[1] * scale, BZ = oz + pb[2] * scale;

        const N = 6;
        ctx.beginPath();
        for (let k = 0; k <= N; k++) {
          const u = k / N, v = 1 - u;
          const X = v * v * AX + 2 * v * u * CX + u * u * BX;
          const Y = v * v * AY + 2 * v * u * CY + u * u * BY;
          const Z = v * v * AZ + 2 * v * u * CZ + u * u * BZ;
          const s = Math.min(2.4, zoom * D / Math.max(1.2, D - Z));
          const px = eye.x + X * s * er;
          const py = eye.y + Y * s * er;
          if (k === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
        }
        const midS = Math.min(2.4, zoom * D / Math.max(1.2, D - CZ));
        const dep = clamp(midS / zoom, 0.5, 1.2);
        const inkD = clamp(dep * 1.25, 0.75, 1.2);
        ctx.strokeStyle = e.accent ? accent : ink;
        ctx.globalAlpha = (e.accent ? 0.5 : 0.42) * alpha * inkD;
        ctx.lineWidth = Math.max(0.55, (e.accent ? 1.1 : 1) * scale * zoom * inkD);
        ctx.stroke();
      }
    }

    /* the nodes; while melting they shrink toward the size of a ring dot
       and fade as they arrive at their dot's place in the ring */
    for (let i = 0; i < n; i++) {
      const nd = this.nodes[i];
      const ndA = meltTo ? 1 - smooth(clamp((melt - 0.78) / 0.22, 0, 1)) : 1;
      if (ndA <= 0.001) continue;
      const dep = clamp(sn[i] / zoom, 0.5, 1.25);
      const sh = 1 - 0.5 * eh[i];
      ctx.globalAlpha = 0.9 * alpha * dep * ndA;
      ctx.strokeStyle = ink;
      ctx.fillStyle = ink;
      ctx.lineWidth = Math.max(0.45, 1.2 * ss[i] * dep);

      if (nd.kind === 'service') {
        const r = Math.max(1.35, 5 * ss[i]) * sh;
        ctx.beginPath();
        ctx.arc(sx[i], sy[i], Math.max(0.5, r), 0, TAU);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(sx[i], sy[i], Math.max(0.4, 1.5 * ss[i] * sh), 0, TAU);
        ctx.fill();
      } else {
        const r = Math.max(2.0, 6.2 * ss[i]) * sh;
        ctx.beginPath();
        ctx.moveTo(sx[i], sy[i] - r); ctx.lineTo(sx[i], sy[i] + r);
        ctx.moveTo(sx[i] - r, sy[i]); ctx.lineTo(sx[i] + r, sy[i]);
        ctx.moveTo(sx[i] - r * 0.72, sy[i] - r * 0.72); ctx.lineTo(sx[i] + r * 0.72, sy[i] + r * 0.72);
        ctx.moveTo(sx[i] - r * 0.72, sy[i] + r * 0.72); ctx.lineTo(sx[i] + r * 0.72, sy[i] - r * 0.72);
        ctx.stroke();
      }

      const age = t - nd.pulse;
      if (age >= 0 && age < 1.1) {
        const q = age / 1.1;
        ctx.globalAlpha = (1 - q) * 0.45 * alpha * ndA;
        ctx.strokeStyle = accent;
        ctx.lineWidth = 1.3;
        ctx.beginPath();
        ctx.arc(sx[i], sy[i], 7 + 16 * q, 0, TAU);
        ctx.stroke();
      }

      if (labelA > 0.01 && nd.label) {
        ctx.globalAlpha = 0.8 * labelA * alpha * ndA;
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
