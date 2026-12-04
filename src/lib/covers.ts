/*
 * Generative covers — one deterministic plate per piece of work, each kind in
 * its own visual grammar, built from what that data actually IS.
 *
 * Every item on the site (a KB entry, a post, a plugin, a product, a job, the
 * editor himself) gets a cover drawn from a seeded PRNG, so the same slug
 * always produces the same picture and no two items share one. The old
 * covers all spoke one dialect — rings, polygons, scattered tiles in the
 * same ink + orange. These speak six, distinguished by SHAPE first and a
 * restrained lane tint second (the river's lane inks, river.css):
 *
 *   kb    → a problem→fix flow diagram. solved: paths converge into one
 *           closed node (a filled dot inside a rounded terminal). worka-
 *           round: the trunk hits a gap and a detour arc bridges it, the
 *           terminal's dot left open. unsolvable: paths stop at a wall,
 *           cut short, one attempt X-ed, nothing beyond.
 *   plugin → a module faceplate: one rounded block with port pads and
 *           stubs on its edges, a slug band, and a parametric grid of
 *           panel slots — the manifest version (build-time glob of the
 *           packages manifests) drives the slot detail count, while the
 *           band prints a caller-approved release version or `preview`.
 *   post   → the category's own world. hardware: a chip footprint —
 *           package body, pin rows, 45° traces to pads, a silkscreen
 *           border. linux: a terminal window — chrome bar, prompt rows,
 *           a live cursor. anything else: a page proof — headline,
 *           columns of text bars, one figure block.
 *   project → the bold plate: one large SOLID figure per product kind
 *           (a play wedge for a game, a phone, a shop bag, a socket
 *           block for a tool, an asterisk for an experiment) with a
 *           misregistered ghost; the content file's real status prints
 *           as a chip — LIVE with a filled lane dot, BETA an open ring.
 *   job    → a span drawn literally: a fixed 2016–2028 year axis, the
 *           chapter's bar where its years actually are, its length the
 *           duration, an open-ended bar running to a NOW bead.
 *   editor → the plate of marks: one micro-glyph per piece of work,
 *           each glyph the tiny form of its kind's grammar.
 *
 * Cloudflare-style parametric detail throughout: a fine dotted ground,
 * registration ticks at the safe corners, small mono labels baked into
 * the art (KB-042, v1.0.0, 2026–now), soft rounded corners, hairlines of
 * 1–1.25px. Nothing heavier than a wall bar or a filled figure.
 *
 * Real data rides in without touching a single caller: plugin detail comes
 * from the package manifests and project status/year from the
 * content files, both read at build time with import.meta.glob; jobs
 * carry their year span inside the seed string itself. Callers may also
 * pass the new optional fields (lang, version, status) to override. A plugin
 * version prints only when the caller passes one; otherwise the plate says preview.
 *
 * Everything is inline SVG at SSR time; ink comes from the theme tokens
 * (currentColor / var(--rule-strong)) and each kind's lane from
 * --ca-lane (set per kind class in src/styles/covers.css), so covers
 * follow the dark theme for free. Elements tagged `ca-draw` carry
 * pathLength="1" so CSS can redraw them on hover; `ca-shift` elements
 * get a small drift. Both are no-ops under prefers-reduced-motion (see
 * src/styles/covers.css). Key marks stay inside the crop-safe band
 * (x 40–280, y 52–188): the 21:9 lead cell and the square chips slice
 * the viewBox, everything must read inside it.
 */

export type CoverKind = 'kb' | 'post' | 'plugin' | 'project' | 'job' | 'editor';

export interface CoverSeed {
  kind: CoverKind;
  /** The item's slug — the seed. Same slug, same cover, forever. */
  seed: string;
  /** The flavour: a kb status, a post category, a project kind. */
  sub?: string;
  /** kb: the entry's language, when the caller knows it — a corner chip. */
  lang?: string;
  /** plugin: a release version approved for print — also drives detail count. */
  version?: string;
  /** project: live / beta / wip / archived — a status mark; else read from the content file. */
  status?: string;
}

/* ————— seeded randomness ————— */

/** FNV-1a, 32-bit. */
function hash(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** mulberry32 — tiny, fast, deterministic. */
function rng(seed: string): () => number {
  let a = hash(seed) || 1;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* ————— real data, read at build time (no caller changes) ————— */

/** The packages' manifests — the version each one declares. */
const manifests = import.meta.glob('../../packages/*/package.json', {
  eager: true,
  import: 'default',
}) as Record<string, { name?: string; version?: string }>;

const pluginVersionBySlug = new Map<string, string>();
for (const m of Object.values(manifests)) {
  if (!m?.name || !m.version) continue;
  pluginVersionBySlug.set(m.name.replace(/^@[^/]+\//, ''), m.version);
}

/** src/content/projects/*.mdoc — the status and year each product carries. */
const projectFiles = import.meta.glob('../../src/content/projects/*.mdoc', {
  eager: true,
  query: '?raw',
  import: 'default',
}) as Record<string, string>;

interface ProjectMeta {
  status?: string;
  year?: number;
}

const projectMetaById = new Map<string, ProjectMeta>();
for (const [path, raw] of Object.entries(projectFiles)) {
  const fm = raw.slice(0, raw.indexOf('\n---', 3) > 0 ? raw.indexOf('\n---', 3) : 600);
  const pick = (key: string): string | undefined =>
    fm.match(new RegExp(`^${key}:\\s*(.+)$`, 'm'))?.[1]?.trim();
  const status = pick('status');
  const year = Number(pick('year'));
  projectMetaById.set((path.split('/').pop() ?? '').replace(/\.mdoc$/, ''), {
    ...(status ? { status } : {}),
    ...(Number.isFinite(year) && year > 1900 ? { year } : {}),
  });
}

/* ————— shared vocabulary ————— */

const INK = 'currentColor';
const FAINT = 'var(--rule-strong)';
const LANE = 'var(--ca-lane)';
const PAPER = 'var(--paper)';
const SOFT = 'var(--ink-soft)';

/** Coordinates trimmed to a tenth — keeps the markup small. */
const f = (n: number): number => Math.round(n * 10) / 10;

const P = (pts: number[][]): string => pts.map(([x, y]) => `${f(x)} ${f(y)}`).join(' L ');

const line = (x1: number, y1: number, x2: number, y2: number): string =>
  `M ${f(x1)} ${f(y1)} L ${f(x2)} ${f(y2)}`;

/** A circle as a two-arc path, so pathLength can draw it on hover. */
const circ = (cx: number, cy: number, r: number): string =>
  `M ${f(cx - r)} ${f(cy)} a ${f(r)} ${f(r)} 0 1 0 ${f(2 * r)} 0 a ${f(r)} ${f(r)} 0 1 0 ${f(-2 * r)} 0 Z`;

const path = (d: string, stroke = INK, w = 1.2, extra = ''): string =>
  `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="${w}" ${extra}/>`;

const shape = (d: string, fill: string, extra = ''): string =>
  `<path d="${d}" fill="${fill}" stroke="none" ${extra}/>`;

const dot = (cx: number, cy: number, r: number, fill = INK, extra = ''): string =>
  `<circle cx="${f(cx)}" cy="${f(cy)}" r="${f(r)}" fill="${fill}"${extra ? ` ${extra}` : ''}/>`;

const ring = (cx: number, cy: number, r: number, stroke = INK, w = 1.3, extra = ''): string =>
  path(circ(cx, cy, r), stroke, w, extra);

/** A rounded rectangle as one path — ca-draw (pathLength) works on paths. */
function rrect(x: number, y: number, w: number, h: number, rx: number): string {
  const rr = Math.min(rx, w / 2, h / 2);
  return (
    `M ${f(x + rr)} ${f(y)} H ${f(x + w - rr)} A ${f(rr)} ${f(rr)} 0 0 1 ${f(x + w)} ${f(y + rr)} ` +
    `V ${f(y + h - rr)} A ${f(rr)} ${f(rr)} 0 0 1 ${f(x + w - rr)} ${f(y + h)} ` +
    `H ${f(x + rr)} A ${f(rr)} ${f(rr)} 0 0 1 ${f(x)} ${f(y + h - rr)} ` +
    `V ${f(y + rr)} A ${f(rr)} ${f(rr)} 0 0 1 ${f(x + rr)} ${f(y)} Z`
  );
}

/** A rounded polygon — solid figures with soft Cloudflare corners. */
function rpoly(pts: number[][], rad: number): string {
  const n = pts.length;
  const trim = (a: number[], b: number[], t: number): number[] => {
    const d = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    return [a[0] + ((b[0] - a[0]) / d) * t, a[1] + ((b[1] - a[1]) / d) * t];
  };
  let d = '';
  for (let i = 0; i < n; i++) {
    const p = pts[i];
    const from = trim(p, pts[(i - 1 + n) % n], rad);
    const to = trim(p, pts[(i + 1) % n], rad);
    d += `${i === 0 ? `M ${f(from[0])} ${f(from[1])}` : `L ${f(from[0])} ${f(from[1])}`} Q ${f(p[0])} ${f(p[1])} ${f(to[0])} ${f(to[1])} `;
  }
  return `${d}Z`;
}

/** A six-armed star — the asterisk an experiment casts. */
function star(cx: number, cy: number, ro: number, ri: number): string {
  const pts: number[][] = [];
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2 - Math.PI / 2;
    const rr = i % 2 === 0 ? ro : ri;
    pts.push([cx + rr * Math.cos(a), cy + rr * Math.sin(a)]);
  }
  return rpoly(pts, 4);
}

/** An orthogonal connector with soft 5px bends — the flow-diagram joint. */
function elbow(x0: number, y0: number, x1: number, y1: number, cx: number, rad = 5): string {
  const s = Math.sign(y1 - y0) || 1;
  const v = Math.abs(y1 - y0);
  const rr = Math.max(0, Math.min(rad, v / 2, Math.abs(cx - x0), Math.abs(x1 - cx)));
  return (
    `M ${f(x0)} ${f(y0)} H ${f(cx - rr)} Q ${f(cx)} ${f(y0)} ${f(cx)} ${f(y0 + s * rr)} ` +
    `V ${f(y1 - s * rr)} Q ${f(cx)} ${f(y1)} ${f(cx + rr)} ${f(y1)} H ${f(x1)}`
  );
}

/** A small right-pointing entry chevron. */
const arrow = (x: number, y: number, stroke = INK): string =>
  `<path d="M ${f(x - 6.5)} ${f(y - 4)} L ${f(x - 1)} ${f(y)} L ${f(x - 6.5)} ${f(y + 4)}" fill="none" stroke="${stroke}" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>`;

const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const chipW = (text: string): number => Math.round(10 + text.length * 4.9);

/**
 * A small mono label chip, baked into the plate: rounded box + registration
 * text, with an optional state dot. `tone` picks the ink.
 */
function chip(x: number, y: number, text: string, tone: 'faint' | 'ink' | 'lane' | 'dash' = 'faint', dotKind: 'none' | 'fill' | 'ring' = 'none'): string {
  const t = esc(text.toUpperCase().slice(0, 14));
  const w = chipW(t) + (dotKind === 'none' ? 0 : 9);
  const stroke = tone === 'lane' ? LANE : tone === 'ink' ? INK : FAINT;
  const boxFill = tone === 'lane' ? 'color-mix(in srgb, var(--ca-lane) 12%, var(--paper))' : PAPER;
  const color = tone === 'lane' ? LANE : tone === 'ink' ? INK : 'var(--ink-faint)';
  const dash = tone === 'dash' ? ' stroke-dasharray="3 3"' : '';
  const dx = x + 5.5 + (dotKind === 'none' ? 0 : 9);
  let out = `<rect x="${f(x)}" y="${f(y)}" width="${w}" height="13" rx="3.5" fill="${boxFill}" stroke="${stroke}" stroke-width="1"${dash}/>`;
  if (dotKind === 'fill') out += dot(x + 9.5, y + 6.5, 2.3, tone === 'lane' ? LANE : INK);
  if (dotKind === 'ring') out += `<circle cx="${f(x + 9.5)}" cy="${f(y + 6.5)}" r="2.3" fill="none" stroke="${INK}" stroke-width="1.1"/>`;
  out += `<text class="ca-chip" x="${f(dx)}" y="${f(y + 8.9)}" fill="${color}">${t}</text>`;
  return out;
}

/**
 * The parametric ground every plate shares: a fine dotted grid (lines with
 * round-dot dasharray) and registration crosses at the crop-safe corners.
 */
function plateFrame(r: () => number, opts: { grid?: boolean; ticks?: boolean } = {}): string {
  const { grid = true, ticks = true } = opts;
  void r;
  let out = '';
  if (grid) {
    let d = '';
    for (let y = 24; y <= 216; y += 16) d += `M16 ${y}H304`;
    for (let x = 16; x <= 304; x += 16) d += `M${x} 24V216`;
    out += `<path class="ca-grid" d="${d}" fill="none"/>`;
  }
  if (ticks) {
    const a = 4.5;
    const corners: [number, number][] = [
      [48, 58],
      [272, 58],
      [48, 182],
      [272, 182],
    ];
    const d = corners
      .map(([x, y]) => `M${f(x - a)} ${y}H${f(x + a)}M${x} ${f(y - a)}V${f(y + a)}`)
      .join('');
    out += `<path class="ca-tick" d="${d}" fill="none"/>`;
  }
  return out;
}

/** A source node on the left of a flow: rounded rect or dot, seeded. */
function sourceNode(x: number, y: number, circle: boolean, r: () => number): string {
  if (circle) return ring(x, y, 7 + r() * 1.5, INK, 1.4, `fill="${PAPER}"`);
  const w = 15 + r() * 3;
  return `<rect x="${f(x - w / 2)}" y="${f(y - 5.5)}" width="${f(w)}" height="11" rx="3.5" fill="${PAPER}" stroke="${INK}" stroke-width="1.4"/>`;
}

/* ————— kb: the problem→fix flow diagram ————— */

function kbDiagram(r: () => number, status: string, id: string, lang?: string): string {
  let out = plateFrame(r);
  const circles = r() < 0.4;
  const nx = 66;
  const n = 2 + Math.floor(r() * 3);
  const ys = Array.from({ length: n }, (_, i) =>
    Math.min(162, Math.max(78, 80 + (i * (n > 1 ? 82 / (n - 1) : 0)) + (r() - 0.5) * 10)),
  );

  // The plate's own registration: an entry number seeded by the slug, and
  // the language chip when a caller knows it.
  out += chip(48, 55, `KB-${hash(id) % 899 + 101}`);
  if (lang) {
    const lw = chipW(lang.toUpperCase().slice(0, 10));
    out += chip(272 - lw, 55, lang.slice(0, 10), 'ink');
  }

  if (status === 'workaround') {
    /* ——— the bridge: the trunk runs into a gap; a detour arcs over it ——— */
    const cy = 116 + (r() - 0.5) * 16;
    const mergeX = 122 + r() * 12;
    const gx = 172 + r() * 14;
    const tx = 236 + r() * 12;
    const ty = Math.min(150, Math.max(88, cy + (r() - 0.5) * 40));

    for (let i = 0; i < 2; i++) {
      out += sourceNode(nx, ys[i], circles, r);
      out += path(elbow(nx + 9, ys[i], mergeX - 5, cy, 92 + i * 12 + r() * 8), INK, 1.2);
    }
    out += dot(mergeX, cy, 3.2, INK);

    // The trunk stops short of the gap; a cut tick marks the stub.
    out += path(line(mergeX + 5, cy, gx - 12, cy), INK, 1.6);
    out += path(line(gx - 12, cy - 5, gx - 12, cy + 5), INK, 1.4);
    // The gap itself: two facing dashed brackets over a void.
    out += path(line(gx - 8, cy - 24, gx - 8, cy + 24), FAINT, 1.1, 'stroke-dasharray="3 4"');
    out += path(line(gx + 8, cy - 24, gx + 8, cy + 24), FAINT, 1.1, 'stroke-dasharray="3 4"');
    // Where the direct path would have gone — the ghost, never rebuilt.
    out += path(line(gx + 12, cy, tx - 22, cy), FAINT, 1.1, 'stroke-dasharray="3 5"');

    // The bridge: one lane arc over the gap, into the terminal.
    out += path(
      `M ${f(gx - 24)} ${f(cy)} C ${f(gx - 2)} ${f(cy - 54)}, ${f(gx + 54)} ${f(cy - 54)}, ${f(tx - 20)} ${f(ty)}`,
      LANE,
      1.8,
      'class="ca-draw" pathLength="1" stroke-linecap="round"',
    );
    out += arrow(tx - 15, ty);
    out += `<rect x="${f(tx - 15)}" y="${f(ty - 10)}" width="30" height="20" rx="5" fill="${PAPER}" stroke="${INK}" stroke-width="1.5"/>`;
    // It ships, but the node never truly closed: an open ring, not a dot.
    out += ring(tx, ty, 4.2, INK, 1.4, 'class="ca-shift"');
  } else if (status === 'unsolvable') {
    /* ——— the wall: every path stops; one attempt is X-ed ——— */
    const wx = 198 + r() * 16;
    const accent = Math.floor(r() * n);

    for (let i = 0; i < n; i++) {
      out += sourceNode(nx, ys[i], circles, r);
      const lane = i === accent;
      out += path(
        elbow(nx + 9, ys[i], wx - 10, ys[i], 100 + r() * 34),
        lane ? LANE : INK,
        lane ? 1.5 : 1.2,
        lane ? 'class="ca-draw" pathLength="1"' : '',
      );
      // The cut: a short perpendicular tick where the path ran out.
      if (!lane) out += path(line(wx - 10, ys[i] - 4.5, wx - 10, ys[i] + 4.5), INK, 1.4);
    }
    // The wall itself, hatched beyond — nothing passes.
    out += path(line(wx, 70, wx, 170), INK, 2.3, 'class="ca-draw" pathLength="1" stroke-linecap="round"');
    for (let i = 0; i < 6; i++) {
      const hy = 82 + i * 15 + (r() - 0.5) * 6;
      out += path(line(wx + 9, hy, wx + 19, hy + 8), FAINT, 1);
    }
    // The evidence mark on the last attempt.
    const ax = wx - 26;
    const ay = ys[accent];
    out += path(`${line(ax - 4, ay - 4, ax + 4, ay + 4)} ${line(ax - 4, ay + 4, ax + 4, ay - 4)}`, LANE, 1.6, 'class="ca-shift"');
    // A ghost of the road beyond — dashed, unreached.
    const gy = ys[Math.min(n - 1, accent === 0 ? n - 1 : 0)];
    out += path(line(wx + 26, gy, 258, gy), FAINT, 1.1, 'stroke-dasharray="4 5"');
    out += dot(258, gy, 1.8, FAINT);
  } else {
    /* ——— the resolution: paths converge into one closed node ——— */
    const mx = 154 + r() * 22;
    const my = Math.min(136, Math.max(100, 118 + (r() - 0.5) * 22));
    const tx = 234 + r() * 14;
    const ty = Math.min(150, Math.max(88, my + (r() - 0.5) * 34));

    for (let i = 0; i < n; i++) {
      out += sourceNode(nx, ys[i], circles, r);
      // Staggered bends so the funnel reads as many lines becoming one.
      const cx = Math.max(92, mx - 13 - i * 8 - r() * 5);
      out += path(elbow(nx + 9, ys[i], mx, my, cx), INK, 1.2);
    }
    out += dot(mx, my, 3.2, INK);

    // The trunk: one heavier line from the junction into the terminal.
    out += path(elbow(mx, my, tx - 21, ty, mx + (tx - 21 - mx) * (0.4 + r() * 0.3)), INK, 1.6, 'class="ca-draw" pathLength="1"');
    out += arrow(tx - 15, ty);
    out += `<rect x="${f(tx - 15)}" y="${f(ty - 10)}" width="30" height="20" rx="5" fill="${PAPER}" stroke="${INK}" stroke-width="1.5" class="ca-shift"/>`;
    // The resolution: one filled lane dot — the node closed.
    out += dot(tx, ty, 4.2, LANE);

    // A misregistered ghost ring drifts off the terminal, print-style.
    if (r() < 0.35) {
      out += ring(tx + 12 + r() * 10, ty - 9 - r() * 8, 9, FAINT, 1, 'stroke-dasharray="2 5"');
    }
  }
  return out;
}

/* ————— plugin: the module faceplate ————— */

function pluginModule(r: () => number, slug: string, version?: string, printedVersion?: string): string {
  let out = plateFrame(r);

  // The version drives the plate's own detail: majors add slot rows,
  // minors slot columns, the patch a few mounting dots.
  let major = 0;
  let minor = 0;
  let patch = 0;
  if (version && /^\d+\.\d+\.\d+/.test(version)) {
    [major, minor, patch] = version.split('.').slice(0, 3).map(Number);
  } else {
    major = Math.floor(r() * 2);
    minor = Math.floor(r() * 4);
    patch = Math.floor(r() * 3);
  }

  const bw = 148 + r() * 42;
  const bh = 106 + r() * 18;
  const bx = Math.max(48, 160 - bw / 2 + (r() - 0.5) * 10);
  const by = 118 - bh / 2 + (r() - 0.5) * 8;

  // The block: one rounded faceplate, redrawn edge-on-hover.
  out += `<path d="${rrect(bx, by, bw, bh, 7)}" fill="${PAPER}" stroke="${INK}" stroke-width="1.6" class="ca-draw" pathLength="1"/>`;

  // The name band: the module's own name on the left, its manifest
  // version on the right — the dsh- scope is clipped, like a faceplate
  // silkscreen trimming the vendor prefix.
  out += path(line(bx + 1, by + 22, bx + bw - 1, by + 22), FAINT, 1);
  const name = slug.replace(/^dsh-/, '').slice(0, 17);
  out += `<text class="ca-chip" x="${f(bx + 9)}" y="${f(by + 14.8)}" fill="${SOFT}">${esc(name)}</text>`;
  const print = printedVersion ? `v${printedVersion.slice(0, 10)}` : 'preview';
  out += `<text class="ca-chip" x="${f(bx + bw - 9)}" y="${f(by + 14.8)}" fill="${LANE}" text-anchor="end">${esc(print)}</text>`;
  // Pin 1 — the orientation mark every module carries.
  out += dot(bx + 10.5, by + 10.5, 2.2, LANE);

  // The panel slots: a parametric grid of rounded slots, some populated.
  const rows = 2 + Math.min(major, 2) + (r() < 0.4 ? 1 : 0);
  const cols = 3 + Math.min(minor, 5);
  const sx = bx + 12;
  const sy = by + 30;
  const sw = bw - 24;
  const sh = bh - 42;
  const gap = 5;
  const slotW = (sw - (cols - 1) * gap) / cols;
  const slotH = (sh - (rows - 1) * gap) / rows;
  const laneSlot = Math.floor(r() * rows * cols);
  const filled = new Set<number>();
  const filledN = Math.floor(r() * 3) + (major > 0 ? 1 : 0);
  for (let i = 0; i < filledN; i++) filled.add(Math.floor(r() * rows * cols));

  for (let i = 0; i < rows * cols; i++) {
    const x = sx + (i % cols) * (slotW + gap);
    const y = sy + Math.floor(i / cols) * (slotH + gap);
    if (i === laneSlot) {
      out += `<rect x="${f(x)}" y="${f(y)}" width="${f(slotW)}" height="${f(slotH)}" rx="2" fill="${LANE}" class="ca-shift"/>`;
    } else if (filled.has(i)) {
      out += `<rect x="${f(x)}" y="${f(y)}" width="${f(slotW)}" height="${f(slotH)}" rx="2" fill="${INK}"/>`;
    } else {
      out += `<rect x="${f(x)}" y="${f(y)}" width="${f(slotW)}" height="${f(slotH)}" rx="2" fill="${PAPER}" stroke="${FAINT}" stroke-width="1.1"/>`;
    }
  }

  // Ports: pads straddling the edges, stubs out to contact dots.
  const hot = Math.floor(r() * 2); // which side carries the hot port
  const sides: [number, number][] = [
    [bx, 2 + Math.floor(r() * 3)],
    [bx + bw, 1 + Math.floor(r() * 3)],
  ];
  sides.forEach(([edge, count], side) => {
    const inner0 = by + 36;
    const inner1 = by + bh - 20;
    for (let i = 0; i < count; i++) {
      const py = count === 1 ? (inner0 + inner1) / 2 : inner0 + (i * (inner1 - inner0)) / (count - 1);
      const dir = side === 0 ? -1 : 1;
      const padX = edge - 3.5;
      const isHot = side === hot && i === 0;
      const pad = isHot ? LANE : PAPER;
      const stroke = isHot ? 'none' : INK;
      out += `<rect x="${f(padX)}" y="${f(py - 3.5)}" width="7" height="7" rx="1.8" fill="${pad}"${stroke === 'none' ? '' : ` stroke="${stroke}" stroke-width="1.2"`}/>`;
      out += path(line(edge + dir * 3.5, py, edge + dir * 16, py), isHot ? LANE : INK, isHot ? 1.5 : 1.1);
      out += dot(edge + dir * 16, py, 1.7, isHot ? LANE : INK);
    }
  });

  // Mounting dots — the patch's little parametric share.
  for (let i = 0; i < 2 + (patch % 3); i++) {
    out += dot(bx + 5 + r() * (bw - 10), by + bh - 5 + r() * 2 - 1, 1.3, FAINT);
  }
  return out;
}

/* ————— post, hardware: the chip footprint ————— */

function postChip(r: () => number, id: string): string {
  let out = plateFrame(r);
  const cw = 62 + r() * 18;
  const ch = 62 + r() * 18;
  const cx = 150 + (r() - 0.5) * 22;
  const cy = 118 + (r() - 0.5) * 14;
  const x0 = cx - cw / 2;
  const y0 = cy - ch / 2;

  // Silkscreen: a dashed keep-out border around the part.
  out += `<rect x="${f(x0 - 24)}" y="${f(y0 - 24)}" width="${f(cw + 48)}" height="${f(ch + 48)}" rx="6" fill="none" stroke="${FAINT}" stroke-width="1" stroke-dasharray="2 4"/>`;

  // The package body.
  out += `<path d="${rrect(x0, y0, cw, ch, 5)}" fill="${PAPER}" stroke="${INK}" stroke-width="1.5" class="ca-shift"/>`;
  out += dot(x0 + 8.5, y0 + 8.5, 2.2, LANE); // pin 1
  out += `<text class="ca-chip" x="${f(cx)}" y="${f(cy + 2.4)}" fill="${SOFT}" text-anchor="middle">IC-${hash(id) % 89 + 10}</text>`;

  // Pins along the left and right edges.
  const np = 4 + Math.floor(r() * 3);
  const span = ch - 20;
  const tracePicks = new Set<number>();
  while (tracePicks.size < Math.min(4, np)) tracePicks.add(Math.floor(r() * np));
  let traceNo = 0;

  for (let i = 0; i < np; i++) {
    const py = y0 + 10 + (i * span) / Math.max(1, np - 1);
    for (const side of [-1, 1]) {
      const px = side < 0 ? x0 - 8 : x0 + cw;
      out += `<rect x="${f(px)}" y="${f(py - 2.75)}" width="8" height="5.5" rx="1.5" fill="${PAPER}" stroke="${INK}" stroke-width="1.1"/>`;
      // A few pins carry traces out to pads, 45° like a real board.
      if (tracePicks.has(i) && (side < 0 || i % 2 === 0)) {
        const isLane = traceNo++ === 0;
        const ex = px + (side < 0 ? 0 : 8);
        const len = 12 + r() * 10;
        const drop = r() < 0.5 ? 1 : -1;
        const end = ex + side * (8 + 7 + len);
        const ey = py + drop * 7;
        out += path(
          `M ${f(ex)} ${f(py)} h ${f(side * 8)} l ${f(side * 7)} ${f(drop * 7)} h ${f(side * len)}`,
          isLane ? LANE : INK,
          isLane ? 1.5 : 1.15,
          isLane ? 'class="ca-draw" pathLength="1" stroke-linecap="round"' : '',
        );
        if (r() < 0.55) {
          out += ring(end, ey, 3.8, isLane ? LANE : INK, 1.3);
          out += dot(end, ey, 1.3, isLane ? LANE : INK);
        } else {
          out += `<rect x="${f(end - 3.5)}" y="${f(ey - 3.5)}" width="7" height="7" rx="1" fill="none" stroke="${isLane ? LANE : INK}" stroke-width="1.2"/>`;
        }
      }
    }
  }

  // Silent lands — the pads nothing reached.
  for (let i = 0; i < 3; i++) {
    const s = 5 + r() * 2.5;
    out += `<rect x="${f(56 + r() * 200)}" y="${f(70 + r() * 150)}" width="${f(s)}" height="${f(s)}" rx="1" fill="none" stroke="${FAINT}" stroke-width="1"/>`;
  }
  out += chip(272 - chipW('HW'), 55, 'HW');
  return out;
}

/* ————— post, linux: the terminal window ————— */

function postTerminal(r: () => number): string {
  let out = plateFrame(r);
  const wx = 88;
  const wy = 70;
  const ww = 168;
  const wh = 112;

  // The window, chrome and all.
  out += `<path d="${rrect(wx, wy, ww, wh, 7)}" fill="${PAPER}" stroke="${INK}" stroke-width="1.5" class="ca-draw" pathLength="1"/>`;
  out += path(line(wx + 1, wy + 16, wx + ww - 1, wy + 16), FAINT, 1);
  out += dot(wx + 11, wy + 8, 2.2, INK);
  out += dot(wx + 21, wy + 8, 2.2, INK);
  out += dot(wx + 31, wy + 8, 2.2, LANE);
  out += `<text class="ca-chip" x="${f(wx + ww - 10)}" y="${f(wy + 10.6)}" fill="${SOFT}" text-anchor="end">sh</text>`;

  // The session: prompt chevrons, rows of output, a live cursor.
  const rows = 4 + Math.floor(r() * 2);
  const heavy = 1 + Math.floor(r() * (rows - 2));
  for (let i = 0; i < rows; i++) {
    const y = wy + 32 + i * 14;
    out += path(`M ${f(wx + 13)} ${f(y - 3.6)} l 3.6 3.6 l -3.6 3.6`, INK, 1.2, 'stroke-linecap="round" stroke-linejoin="round"');
    if (i === heavy) {
      out += `<rect x="${f(wx + 23)}" y="${f(y - 2.2)}" width="${f(70 + r() * 60)}" height="4.4" rx="1.6" fill="${INK}"/>`;
    } else if (i === rows - 1) {
      out += `<rect x="${f(wx + 23)}" y="${f(y - 1.6)}" width="${f(22 + r() * 14)}" height="3.2" rx="1.6" fill="${FAINT}"/>`;
      // The cursor — the one live pixel on the plate.
      out += `<rect x="${f(wx + 23 + 26 + r() * 16)}" y="${f(y - 4.8)}" width="6.5" height="9.6" rx="1" fill="${LANE}" class="ca-shift"/>`;
    } else {
      out += `<rect x="${f(wx + 23)}" y="${f(y - 1.6)}" width="${f(60 + r() * 82)}" height="3.2" rx="1.6" fill="${FAINT}"/>`;
    }
  }
  out += chip(48, 55, 'linux');
  return out;
}

/* ————— post, other: the page proof ————— */

function postProof(r: () => number, cat: string): string {
  let out = plateFrame(r);
  const cols = 2 + (r() < 0.35 ? 1 : 0);
  const x0 = 72;
  const span = 196;
  const gutter = 14;
  const colW = (span - (cols - 1) * gutter) / cols;

  // The headline: one heavy bar across the first column.
  out += `<rect x="${f(x0)}" y="64" width="${f(colW)}" height="7" rx="2" fill="${INK}" class="ca-draw" pathLength="1"/>`;
  out += `<rect x="${f(x0)}" y="77" width="${f(colW * 0.72)}" height="3.2" rx="1.6" fill="${FAINT}"/>`;

  // A drop cap opens the body; a proof ruler runs down the left.
  out += `<rect x="${f(x0)}" y="88" width="9" height="9" rx="2" fill="${INK}"/>`;

  const rowYs: number[] = [];
  for (let y = 90; y <= 176; y += 8.4) rowYs.push(y);
  out += rowYs
    .map((y) => `<path class="ca-tick" d="M${f(x0 - 7)} ${f(y)}H${f(x0 - 3.5)}" fill="none"/>`)
    .join('');

  // The figure block — a proof's plate, parked in the outer column.
  const fig = cols === 2 ? { x: x0 + colW + gutter, y: 98 + r() * 8, w: colW, h: 50 } : null;
  if (fig) {
    out += `<rect x="${f(fig.x)}" y="${f(fig.y)}" width="${f(fig.w)}" height="${f(fig.h)}" rx="4" fill="${PAPER}" stroke="${FAINT}" stroke-width="1.1" class="ca-shift"/>`;
    out += path(
      `M ${f(fig.x + 10)} ${f(fig.y + fig.h - 10)} l 11 -13 l 8 9 l 7 -7 l 10 11`,
      FAINT,
      1.2,
      'stroke-linecap="round" stroke-linejoin="round"',
    );
    out += dot(fig.x + fig.w - 12, fig.y + 12, 2.5, FAINT);
    out += `<rect x="${f(fig.x + 8)}" y="${f(fig.y + fig.h + 6)}" width="${f(fig.w * 0.6)}" height="2.6" rx="1.3" fill="${FAINT}"/>`;
  }

  // The body: a column grid of text bars, one heavier drop-cap row.
  let first = true;
  for (let y = 90; y <= 176; y += 8.4) {
    for (let c = 0; c < cols; c++) {
      if (fig && c === 1 && y > fig.y - 12 && y < fig.y + fig.h + 14) continue;
      let bx = x0 + c * (colW + gutter);
      let w = colW * (0.55 + r() * 0.4);
      if (first) {
        // The drop cap opens the first column.
        w = Math.max(18, w - 16);
        bx += 13;
        first = false;
      } else if (r() < 0.18) {
        bx += 10;
        w = Math.max(14, w - 12);
      }
      out += `<rect x="${f(bx)}" y="${f(y - 1.3)}" width="${f(w)}" height="2.6" rx="1.3" fill="${r() < 0.2 ? INK : FAINT}"/>`;
    }
  }

  const label = cat && cat !== 'hardware' && cat !== 'linux' ? cat : 'post';
  out += chip(272 - chipW(label.toUpperCase().slice(0, 14)), 55, label);
  return out;
}

/* ————— project: the bold plate ————— */

/** The figure a product kind casts, as one closed path (fill and ghost). */
function projectFigurePath(kind: string, cx: number, cy: number, r: () => number): { d: string; bounds: [number, number, number, number] } {
  switch (kind) {
    case 'game': {
      const d = rpoly(
        [
          [cx - 32, cy - 46],
          [cx - 32, cy + 46],
          [cx + 46, cy],
        ],
        9,
      );
      return { d, bounds: [cx - 32, cy - 46, 78, 92] };
    }
    case 'mobile-app': {
      const d = rrect(cx - 27, cy - 51, 54, 102, 11);
      return { d, bounds: [cx - 27, cy - 51, 54, 102] };
    }
    case 'shopify-app': {
      // The bag: a rounded body with an arc handle riding above it.
      const d = rrect(cx - 42, cy - 15, 84, 62, 9);
      return { d, bounds: [cx - 42, cy - 38, 84, 85] };
    }
    case 'tool': {
      const d = rrect(cx - 50, cy - 30, 100, 60, 10);
      return { d, bounds: [cx - 50, cy - 30, 100, 60] };
    }
    case 'experiment': {
      const d = star(cx, cy, 58, 21);
      void r;
      return { d, bounds: [cx - 58, cy - 58, 116, 116] };
    }
    default: {
      void r;
      return { d: circ(cx, cy, 52), bounds: [cx - 52, cy - 52, 104, 104] };
    }
  }
}

function projectCover(r: () => number, kind: string, status?: string, year?: number): string {
  let out = plateFrame(r);
  const cx = 156 + (r() - 0.5) * 18;
  const cy = 116 + (r() - 0.5) * 8;
  const solid = kind === 'game' || kind === 'tool' || kind === 'experiment';
  const rot = (r() - 0.5) * (solid ? 12 : 6);
  const { d, bounds } = projectFigurePath(kind, cx, cy, r);
  const [fx, fy, fw, fh] = bounds;

  // A plate hairline around the figure — the whole frame draws on hover.
  out += `<path d="${rrect(fx - 14, fy - 14, fw + 28, fh + 28, 9)}" fill="none" stroke="${FAINT}" stroke-width="1.1" class="ca-draw" pathLength="1"/>`;

  // The misregistered ghost: the same figure one press-pass off register.
  const gx = 9 + r() * 9;
  const gy = -(7 + r() * 7);
  out += `<path d="${d}" transform="translate(${f(gx)} ${f(gy)}) rotate(${f(rot)} ${f(cx)} ${f(cy)})" fill="none" stroke="${FAINT}" stroke-width="1.1" stroke-dasharray="3 5" class="ca-shift"/>`;

  // The figure itself: one solid mass — the boldest plate on the shelf.
  out += `<path d="${d}" transform="rotate(${f(rot)} ${f(cx)} ${f(cy)})" fill="${INK}"/>`;

  // Each kind's own lane mark, pinned to its figure.
  switch (kind) {
    case 'game':
      out += dot(cx - 8, cy, 4.4, LANE);
      break;
    case 'mobile-app': {
      // The screen cut out of the mass, with a live home bar.
      out += `<path d="${rrect(cx - 21, cy - 44, 42, 82, 8)}" transform="rotate(${f(rot)} ${f(cx)} ${f(cy)})" fill="${PAPER}"/>`;
      out += `<rect x="${f(cx - 8)}" y="${f(cy + 30)}" width="16" height="3.2" rx="1.6" fill="${LANE}"/>`;
      out += `<rect x="${f(cx - 12)}" y="${f(cy - 40)}" width="24" height="2.6" rx="1.3" fill="${FAINT}"/>`;
      break;
    }
    case 'shopify-app': {
      out += path(`M ${f(cx - 22)} ${f(cy - 14)} A 22 20 0 0 1 ${f(cx + 22)} ${f(cy - 14)}`, INK, 6.5, 'stroke-linecap="round" class="ca-shift"');
      out += dot(cx, cy + 16, 4.4, LANE);
      break;
    }
    case 'tool': {
      // The socket: a square bite out of the block's right edge.
      out += `<rect x="${f(cx + 24)}" y="${f(cy - 11)}" width="22" height="22" rx="2" fill="${PAPER}" stroke="${FAINT}" stroke-width="1"/>`;
      out += `<rect x="${f(cx + 29)}" y="${f(cy - 6)}" width="12" height="12" rx="1.5" fill="${LANE}"/>`;
      break;
    }
    case 'experiment': {
      out += dot(cx, cy, 5, LANE);
      break;
    }
    default:
      out += dot(cx + 18, cy - 14, 5, LANE);
  }

  // The status mark: LIVE carries a filled lane dot; BETA an open ring.
  if (status) {
    const s = status.toLowerCase();
    if (s === 'live') out += chip(48, 165, 'LIVE', 'lane', 'fill');
    else if (s === 'beta') out += chip(48, 165, 'BETA', 'ink', 'ring');
    else if (s === 'wip') out += chip(48, 165, 'WIP', 'dash');
    else if (s === 'archived') out += chip(48, 165, 'ARCHIVED', 'dash');
  }
  if (year) {
    out += `<text class="ca-label" x="272" y="66" text-anchor="end">${year}</text>`;
  }
  return out;
}

/* ————— job: the span drawn literally ————— */

function jobCover(r: () => number, seed: string): string {
  let out = plateFrame(r);

  // The years ride in the seed string itself: 'Name-2017–2019', 'Name-2026–now'.
  const m = seed.match(/(\d{4})(?:\s*[–—-]\s*(\d{4}|now))?/i);
  const start = m ? Number(m[1]) : 2018 + Math.floor(r() * 6);
  const open = !!m && m[2]?.toLowerCase() === 'now';
  const end = m && m[2] && !open ? Number(m[2]) : start;
  const years = m ? m[0] : `${start}–${start + 1}`;

  // A fixed career axis, 2016 → 2028, so two chapters compare at a glance.
  const A0 = 2016;
  const A1 = 2028;
  const X = (yr: number): number => 44 + ((yr - A0) / (A1 - A0)) * 232;
  const ay = 128;

  out += path(line(44, ay, 276, ay), FAINT, 1.1, 'class="ca-draw" pathLength="1"');
  for (let yr = A0; yr <= A1; yr++) {
    const x = X(yr);
    out += path(line(x, ay - 3, x, ay + 3), FAINT, 1);
    if (yr % 4 === 0) {
      // Clamped into the crop-safe band: a square cell slices the plate.
      const lx = Math.min(272, Math.max(48, x));
      out += `<text class="ca-label" x="${f(lx)}" y="${f(ay + 15)}" text-anchor="middle">'${String(yr).slice(2)}</text>`;
    }
  }

  // The chapter's bar: exactly where its years are, exactly as long.
  const x0 = X(start);
  const x1 = open ? 268 : X(Math.min(A1, end + 1));
  const bw = Math.max(9, x1 - x0);

  // A dotted chapter divider where the span opens.
  out += `<path class="ca-grid" d="M${f(x0)} 76V176" fill="none"/>`;
  out += shape(rrect(x0, ay - 7, bw, 14, 7), INK);
  // The lane tick where the chapter begins.
  out += `<rect x="${f(x0 - 2.5)}" y="${f(ay - 9)}" width="5" height="18" rx="1.5" fill="${LANE}"/>`;

  // Milestones riding the bar — the seeded share of the years.
  const marks = 1 + Math.floor(r() * 2);
  for (let i = 0; i < marks; i++) {
    const t = 0.25 + r() * 0.5;
    const mx = x0 + bw * t;
    out += shape(`M ${f(mx)} ${f(ay - 3.4)} L ${f(mx + 3.4)} ${f(ay)} L ${f(mx)} ${f(ay + 3.4)} L ${f(mx - 3.4)} ${f(ay)} Z`, PAPER);
  }

  if (open) {
    // Now: the bar runs to the bead at the axis' end.
    out += dot(272, ay, 4.2, LANE, 'class="ca-shift"');
    out += `<text class="ca-chip" x="272" y="${f(ay - 13)}" fill="${LANE}" text-anchor="end">NOW</text>`;
  } else {
    // Past: the bar simply ends — its years spent.
    out += `<text class="ca-label" x="${f(x1)}" y="${f(ay + 15)}" text-anchor="middle">'${String(Math.min(A1, end + 1)).slice(2)}</text>`;
  }
  out += `<text class="ca-label" x="${f(x0)}" y="${f(ay + 15)}" text-anchor="middle">'${String(start).slice(2)}</text>`;

  out += chip(48, 55, years);
  return out;
}

/* ————— the editor — a plate made of the work itself ————— */

/** One micro-glyph per item of work: the tiny form of its kind's grammar. */
function miniGlyph(kind: CoverKind, sub: string | undefined, r: () => number, x: number, y: number, s: number): string {
  const cx = x + s / 2;
  const cy = y + s / 2;
  const u = s * 0.36;
  switch (kind) {
    case 'kb': {
      if (sub === 'workaround') {
        return (
          path(line(cx - u, cy, cx - 3, cy), INK, 1.1) +
          path(line(cx + 3, cy, cx + u, cy), INK, 1.1) +
          path(`M ${f(cx - 4)} ${f(cy)} Q ${f(cx)} ${f(cy - u)} ${f(cx + 4)} ${f(cy)}`, LANE, 1.2)
        );
      }
      if (sub === 'unsolvable') {
        return (
          path(line(cx - u, cy, cx + u * 0.4, cy), INK, 1.1) +
          path(line(cx + u * 0.4, cy - 5, cx + u * 0.4, cy + 5), INK, 1.5) +
          path(`${line(cx + u * 0.4 + 4, cy - 2.5, cx + u * 0.4 + 7, cy + 0.5)} ${line(cx + u * 0.4 + 4, cy + 0.5, cx + u * 0.4 + 7, cy - 2.5)}`, LANE, 1.1)
        );
      }
      return (
        dot(cx - u, cy - 4, 1.7, INK) +
        dot(cx - u, cy + 4, 1.7, INK) +
        path(`${line(cx - u + 2, cy - 4, cx + u * 0.5, cy)} ${line(cx - u + 2, cy + 4, cx + u * 0.5, cy)}`, INK, 1.1) +
        ring(cx + u * 0.7, cy, 3.4, INK, 1.1) +
        dot(cx + u * 0.7, cy, 1.5, LANE)
      );
    }
    case 'post': {
      if (sub === 'hardware') {
        return (
          `<rect x="${f(cx - 6)}" y="${f(cy - 4.5)}" width="12" height="9" rx="2" fill="none" stroke="${INK}" stroke-width="1.1"/>` +
          path(`${line(cx - 6, cy - 2.5, cx - 9.5, cy - 2.5)} ${line(cx - 6, cy + 2.5, cx - 9.5, cy + 2.5)} ${line(cx + 6, cy - 2.5, cx + 9.5, cy - 2.5)} ${line(cx + 6, cy + 2.5, cx + 9.5, cy + 2.5)}`, INK, 1.1)
        );
      }
      if (sub === 'linux') {
        return (
          `<rect x="${f(cx - 8)}" y="${f(cy - 6)}" width="16" height="12" rx="2.5" fill="none" stroke="${INK}" stroke-width="1.1"/>` +
          path(line(cx - 7, cy - 3, cx + 7, cy - 3), FAINT, 1) +
          dot(cx - 5.5, cy - 3, 1, INK) +
          `<rect x="${f(cx + 1)}" y="${f(cy + 1)}" width="3" height="4.5" rx="0.8" fill="${LANE}"/>`
        );
      }
      return (
        `<rect x="${f(cx - u)}" y="${f(cy - 4)}" width="${f(u * 1.5)}" height="2.4" rx="1.2" fill="${INK}"/>` +
        `<rect x="${f(cx - u)}" y="${f(cy - 0.4)}" width="${f(u * (0.6 + r() * 0.6))}" height="2.4" rx="1.2" fill="${FAINT}"/>` +
        `<rect x="${f(cx - u)}" y="${f(cy + 3.2)}" width="${f(u * (0.7 + r() * 0.5))}" height="2.4" rx="1.2" fill="${FAINT}"/>`
      );
    }
    case 'plugin': {
      const q = s * 0.24;
      return (
        `<rect x="${f(cx - q)}" y="${f(cy - q * 0.72)}" width="${f(q * 2)}" height="${f(q * 1.44)}" rx="2.5" fill="${PAPER}" stroke="${INK}" stroke-width="1.1"/>` +
        dot(cx - q - 3.5, cy, 1.4, INK) +
        dot(cx + q + 3.5, cy, 1.4, INK) +
        `<rect x="${f(cx - q * 0.5)}" y="${f(cy - q * 0.3)}" width="${f(q)}" height="${f(q * 0.28)}" rx="1" fill="${INK}"/>` +
        `<rect x="${f(cx - q * 0.5)}" y="${f(cy + q * 0.1)}" width="${f(q * 0.6)}" height="${f(q * 0.28)}" rx="1" fill="${LANE}"/>`
      );
    }
    case 'project':
      return shape(rpoly([[cx - u * 0.8, cy - u * 0.7], [cx - u * 0.8, cy + u * 0.7], [cx + u * 0.9, cy]], 2), INK);
    case 'job':
      return (
        path(line(cx - u, cy + 3, cx + u, cy + 3), FAINT, 1) +
        `<rect x="${f(cx - u * 0.7)}" y="${f(cy - 3)}" width="${f(u * 1.2)}" height="4.5" rx="2.25" fill="${INK}"/>` +
        `<rect x="${f(cx - u * 0.7 - 1)}" y="${f(cy - 4.5)}" width="2" height="7.5" rx="1" fill="${LANE}"/>`
      );
    default:
      return dot(cx, cy, 1.4, FAINT);
  }
}

export function editorSvg(seeds: CoverSeed[]): string {
  const cols = 8;
  const rows = 6;
  const mx = 18;
  const my = 14;
  const cw = (320 - 2 * mx) / cols;
  const ch = (240 - 2 * my) / rows;
  const r = rng(`editor|${seeds.length}|${seeds.map((s) => s.seed).join(',')}`);
  const accentCell = Math.floor(r() * cols * rows);
  let out = '';

  for (let i = 0; i < cols * rows; i++) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const x = mx + col * cw;
    const y = my + row * ch;
    const s = Math.min(cw, ch) * 0.78;
    const gx = x + (cw - s) / 2;
    const gy = y + (ch - s) / 2;
    const seed = seeds[i];
    if (i === accentCell) {
      const ax = gx + s / 2;
      const ay = gy + s / 2;
      out += path(`${line(ax - 5, ay, ax + 5, ay)} ${line(ax, ay - 5, ax, ay + 5)}`, LANE, 2.2, 'class="ca-shift"');
      continue;
    }
    if (!seed) {
      out += dot(gx + s / 2, gy + s / 2, 1, FAINT);
      continue;
    }
    const gr = rng(`${seed.kind}|${seed.seed}|${seed.sub ?? ''}`);
    out += miniGlyph(seed.kind, seed.sub, gr, gx, gy, s);
  }

  // The plate's own crop marks.
  for (const [cx, cy] of [[mx - 8, my - 8], [320 - mx + 8, my - 8], [mx - 8, 240 - my + 8], [320 - mx + 8, 240 - my + 8]]) {
    out += path(`${line(cx - 4, cy, cx + 4, cy)} ${line(cx, cy - 4, cx, cy + 4)}`, FAINT, 1);
  }
  return `<svg class="ca ca-editor" viewBox="0 0 320 240" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" focusable="false" preserveAspectRatio="xMidYMid slice">${out}</svg>`;
}

/* ————— dispatch ————— */

export function coverSvg(seedIn: CoverSeed): string {
  const { kind, seed, sub } = seedIn;
  const r = rng(`${kind}|${seed}|${sub ?? ''}`);
  let body: string;
  if (kind === 'kb') {
    body = kbDiagram(r, sub ?? 'solved', seed, seedIn.lang);
  } else if (kind === 'post') {
    if (sub === 'hardware') body = postChip(r, seed);
    else if (sub === 'linux') body = postTerminal(r);
    else body = postProof(r, sub ?? '');
  } else if (kind === 'plugin') {
    body = pluginModule(r, seed, seedIn.version ?? pluginVersionBySlug.get(seed), seedIn.version);
  } else if (kind === 'job') {
    body = jobCover(r, seed);
  } else {
    const meta = projectMetaById.get(seed);
    body = projectCover(r, sub ?? '', seedIn.status ?? meta?.status, meta?.year);
  }
  return `<svg class="ca ca-${kind}" viewBox="0 0 320 240" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" focusable="false" preserveAspectRatio="xMidYMid slice">${body}</svg>`;
}
