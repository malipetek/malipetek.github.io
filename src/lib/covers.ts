/*
 * Generative covers — one deterministic piece of print art per piece of work.
 *
 * Every item on the site (a KB entry, a post, a plugin, a product, a job, the
 * editor himself) gets a cover drawn from a seeded PRNG, so the same slug
 * always produces the same picture and no two items share one. The families
 * share a language — ink strokes on paper, one signal-orange mark — but each
 * kind of work reads differently:
 *
 *   kb, solved      → a resolved figure: concentric rings converging on a dot
 *   kb, workaround  → a bridged figure: a crack held together by stitches
 *   kb, unsolvable  → a broken figure: an open ring, its missing arc adrift
 *   post, hardware  → circuit traces, pads and vias
 *   post, other     → a corrected page: lines of text, one struck, one fixed
 *   plugin          → modular tiles that plug into a grid
 *   project         → a bolder composition: overprinted shapes
 *   job             → a small printer's signature: bar, ring, tick
 *   editor          → a field of the work's own marks, one per item
 *
 * Everything is inline SVG at SSR time; colours come from the theme tokens
 * (currentColor / var(--orange) / var(--rule-strong)) so covers follow the
 * dark theme for free. Elements tagged `ca-draw` carry pathLength="1" so CSS
 * can redraw them on hover; `ca-shift` elements get a small drift. Both are
 * no-ops under prefers-reduced-motion (see src/styles/covers.css).
 */

export type CoverKind = 'kb' | 'post' | 'plugin' | 'project' | 'job' | 'editor';

export interface CoverSeed {
  kind: CoverKind;
  /** The item's slug — the seed. Same slug, same cover, forever. */
  seed: string;
  /** The flavour: a kb status, a post category, a project kind. */
  sub?: string;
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

/* ————— shared vocabulary ————— */

const INK = 'currentColor';
const ACCENT = 'var(--orange)';
const FAINT = 'var(--rule-strong)';

/** Coordinates trimmed to a tenth — keeps the markup small. */
const f = (n: number): number => Math.round(n * 10) / 10;

const P = (pts: number[][]): string => pts.map(([x, y]) => `${f(x)} ${f(y)}`).join(' L ');

const line = (x1: number, y1: number, x2: number, y2: number): string =>
  `M ${f(x1)} ${f(y1)} L ${f(x2)} ${f(y2)}`;

/** A circle as a two-arc path, so pathLength can draw it on hover. */
const circ = (cx: number, cy: number, r: number): string =>
  `M ${f(cx - r)} ${f(cy)} a ${f(r)} ${f(r)} 0 1 0 ${f(2 * r)} 0 a ${f(r)} ${f(r)} 0 1 0 ${f(-2 * r)} 0 Z`;

const arc = (cx: number, cy: number, r: number, a0: number, a1: number): string => {
  const rad = (d: number) => (d * Math.PI) / 180;
  const x0 = cx + r * Math.cos(rad(a0));
  const y0 = cy + r * Math.sin(rad(a0));
  const x1 = cx + r * Math.cos(rad(a1));
  const y1 = cy + r * Math.sin(rad(a1));
  const large = Math.abs(a1 - a0) > 180 ? 1 : 0;
  return `M ${f(x0)} ${f(y0)} A ${f(r)} ${f(r)} 0 ${large} 1 ${f(x1)} ${f(y1)}`;
};

const poly = (cx: number, cy: number, r: number, sides: number, rot: number): string => {
  const pts = Array.from({ length: sides }, (_, i) => {
    const a = rot + (i / sides) * Math.PI * 2;
    return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
  });
  return `M ${P(pts)} Z`;
};

const path = (d: string, stroke = INK, w = 1.6, extra = ''): string =>
  `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="${w}" ${extra}/>`;

const shape = (d: string, fill: string, extra = ''): string =>
  `<path d="${d}" fill="${fill}" stroke="none" ${extra}/>`;

const dot = (cx: number, cy: number, r: number, fill = INK): string =>
  `<circle cx="${f(cx)}" cy="${f(cy)}" r="${f(r)}" fill="${fill}"/>`;

const ring = (cx: number, cy: number, r: number, stroke = INK, w = 1.4, extra = ''): string =>
  path(circ(cx, cy, r), stroke, w, extra);

/** A few scattered pin-dots give every plate the same grain. */
function stipple(r: () => number, n: number, x0 = 20, y0 = 20, w = 280, h = 200): string {
  let out = '';
  for (let i = 0; i < n; i++) {
    out += dot(x0 + r() * w, y0 + r() * h, 1.1, FAINT);
  }
  return out;
}

/* ————— kb: solved — a figure that closes ————— */

function kbSolved(r: () => number): string {
  const cx = 160 + (r() - 0.5) * 150;
  const cy = 120 + (r() - 0.5) * 110;
  const rings = 2 + Math.floor(r() * 5);
  const r0 = 16 + r() * 34;
  const step = 11 + r() * 20;
  const rot = r() * Math.PI * 2;
  const drawn = Math.floor(r() * rings);
  // Some plates run all-circles (a true bullseye), others mix polygons in.
  const allCircles = r() < 0.35;
  let out = '';

  for (let i = rings - 1; i >= 0; i--) {
    const rad = r0 + i * step;
    const sides = allCircles ? 0 : [0, 3, 4, 5, 6, 8][Math.floor(r() * 6)];
    const stroke = i === 0 ? INK : i % 2 ? INK : FAINT;
    let d: string;
    if (sides === 0) {
      d = circ(cx, cy, rad);
    } else {
      d = poly(cx, cy, rad, sides, rot + i * 0.13);
    }
    const w = i === 0 ? 2.2 : 1.3;
    out += path(d, stroke, w, i === drawn ? 'class="ca-draw" pathLength="1"' : '');
  }

  // The resolution: one filled signal dot the rings converge on.
  out += dot(cx, cy, 5.5, ACCENT);

  // Orbit marks on the outer ring — registration, like a dial.
  const tm = 4 + Math.floor(r() * 7);
  const tr = r0 + step * (rings - 1) + 6;
  for (let i = 0; i < tm; i++) {
    const a = rot + (i / tm) * Math.PI * 2;
    out += path(
      line(cx + tr * Math.cos(a), cy + tr * Math.sin(a), cx + (tr + 5 + r() * 5) * Math.cos(a), cy + (tr + 5 + r() * 5) * Math.sin(a)),
      INK,
      1.1,
    );
  }

  // Zero to two satellites riding the rings.
  for (let s = 0; s < Math.floor(r() * 3); s++) {
    const sa = r() * Math.PI * 2;
    const sr = r0 + step * (1 + Math.floor(r() * Math.max(1, rings - 1)));
    out += dot(cx + sr * Math.cos(sa), cy + sr * Math.sin(sa), 3, INK);
  }

  // Sometimes a misregistered ghost ring drifts off the figure.
  if (r() < 0.3) {
    const gr = r0 + step * Math.floor(r() * rings);
    out += ring(cx + 14 + r() * 12, cy - 10 - r() * 8, gr, FAINT, 1, 'stroke-dasharray="2 5"');
  }

  out += stipple(r, 4);
  return out;
}

/* ————— kb: workaround — a crack, stitched shut ————— */

function kbWorkaround(r: () => number): string {
  const x0 = 110 + r() * 100;
  const drift = (r() - 0.5) * 60;
  const pts: number[][] = [];
  let x = x0;
  for (let y = -8; y <= 248; y += 28 + r() * 16) {
    pts.push([x, y]);
    x += (r() - 0.5) * 44 + drift / 8;
  }
  pts.push([x0 + drift, 252]);
  const crack = `M ${P(pts)}`;

  let out = '';
  // The ghost of where the seam should have been — offset, faint.
  out += path(crack, FAINT, 1, 'transform="translate(16 4)" stroke-dasharray="3 6"');
  out += path(crack, INK, 1.8, 'class="ca-draw" pathLength="1"');

  // Stitches across the crack; exactly one is the signal.
  const ys = pts.slice(1, -1);
  const accentIx = Math.floor(r() * ys.length);
  ys.forEach(([sx, sy], i) => {
    const len = 13 + r() * 8;
    out += path(
      line(sx - len, sy - (r() - 0.5) * 6, sx + len, sy + (r() - 0.5) * 6),
      i === accentIx ? ACCENT : INK,
      i === accentIx ? 2.4 : 1.9,
      'class="ca-shift"',
    );
  });

  // Knots where the seam runs out.
  const first = pts[0];
  const last = pts[pts.length - 1];
  out += ring(first[0], Math.max(8, first[1]), 3.2, INK, 1.3);
  out += ring(last[0], Math.min(232, last[1]), 3.2, INK, 1.3);
  out += stipple(r, 3);
  return out;
}

/* ————— kb: dead end — an open ring, its arc adrift ————— */

function kbUnsolvable(r: () => number): string {
  const cx = 160 + (r() - 0.5) * 60;
  const cy = 120 + (r() - 0.5) * 40;
  const R = 72 + r() * 20;
  const gap = r() * 360;
  let out = '';

  out += ring(cx, cy, R * 0.52, FAINT, 1.1, 'stroke-dasharray="2 7"');
  out += path(arc(cx, cy, R, gap + 50, gap + 315), INK, 1.9, 'class="ca-draw" pathLength="1"');

  // The piece that never fit: fragments drifting off the open span.
  const frags = 3;
  for (let i = 0; i < frags; i++) {
    const a0 = gap + 4 + i * 12;
    const off = 4 + i * 7;
    const ox = Math.cos((a0 * Math.PI) / 180) * off;
    const oy = Math.sin((a0 * Math.PI) / 180) * off;
    const d = arc(cx + ox, cy + oy, R + i * 5, a0, a0 + 9 - i * 2);
    out += path(d, i === frags - 1 ? ACCENT : i === 1 ? INK : FAINT, 1.7, 'class="ca-shift"');
  }
  out += dot(cx + Math.cos((gap * Math.PI) / 180) * (R + 34), cy + Math.sin((gap * Math.PI) / 180) * (R + 34), 2.2, FAINT);

  // X marked where the trail ended — small, quiet.
  const ex = cx + (r() - 0.5) * 120;
  const ey = cy + (r() - 0.5) * 90;
  if (Math.hypot(ex - cx, ey - cy) > R + 22) {
    out += path(`${line(ex - 5, ey - 5, ex + 5, ey + 5)} ${line(ex - 5, ey + 5, ex + 5, ey - 5)}`, INK, 1.6);
  }
  out += stipple(r, 4);
  return out;
}

/* ————— posts ————— */

/** Hardware writing: circuit traces, pads, vias. */
function postCircuit(r: () => number): string {
  let out = '';
  const traces = 5 + Math.floor(r() * 4);
  const accentIx = Math.floor(r() * traces);
  const drawnIx = (accentIx + 1 + Math.floor(r() * (traces - 1))) % traces;

  // A ground bus along one edge some boards carry.
  if (r() < 0.5) {
    const by = 196 + r() * 22;
    out += path(line(14, by, 306, by), FAINT, 1.2);
    for (let i = 0; i < 3 + Math.floor(r() * 4); i++) {
      const gx = 30 + r() * 260;
      out += path(line(gx, by, gx, by - 8), FAINT, 1.1);
    }
  }

  for (let t = 0; t < traces; t++) {
    // Traces leave from the left or bottom edge, bend only at right angles.
    const fromLeft = r() < 0.72;
    let x = fromLeft ? -6 : 40 + r() * 240;
    let y = fromLeft ? 30 + r() * 180 : 246;
    const pts: number[][] = [[x, y]];
    let horizontal = fromLeft;
    const bends = 2 + Math.floor(r() * 4);
    for (let b = 0; b < bends; b++) {
      if (horizontal) x += 50 + r() * 130;
      else y += (r() < 0.5 ? -1 : 1) * (26 + r() * 76);
      x = Math.min(326, Math.max(20, x));
      y = Math.min(226, Math.max(18, y));
      pts.push([x, y]);
      horizontal = !horizontal;
    }
    const stroke = t === accentIx ? ACCENT : INK;
    const w = t === accentIx ? 2 : 1.5;
    out += path(
      `M ${P(pts)}`,
      stroke,
      w,
      t === drawnIx ? 'class="ca-draw" pathLength="1"' : t === accentIx ? 'class="ca-shift"' : '',
    );

    // Termination: a pad, a square land, or a via.
    const [ex, ey] = pts[pts.length - 1];
    const kind = r();
    if (kind < 0.4) out += dot(ex, ey, 4.6, t === accentIx ? ACCENT : INK);
    else if (kind < 0.72) {
      out += ring(ex, ey, 4.8, t === accentIx ? ACCENT : INK, 1.5);
      out += dot(ex, ey, 1.5, t === accentIx ? ACCENT : INK);
    } else {
      const s = 8;
      out += `<rect x="${f(ex - s / 2)}" y="${f(ey - s / 2)}" width="${s}" height="${s}" fill="none" stroke="${t === accentIx ? ACCENT : INK}" stroke-width="1.6"/>`;
    }
  }

  // Silent lands — the pads nothing reached.
  for (let i = 0; i < 4; i++) {
    const s = 5 + r() * 3;
    out += `<rect x="${f(30 + r() * 260)}" y="${f(26 + r() * 186)}" width="${f(s)}" height="${f(s)}" fill="none" stroke="${FAINT}" stroke-width="1.1"/>`;
  }
  return out;
}

/** Other writing: a corrected page — lines of text, one struck, one fixed. */
function postLedger(r: () => number): string {
  let out = '';
  const x0 = 56 + r() * 20;
  const margin = x0 - 14;
  const y0 = 42 + r() * 12;
  const step = 15 + r() * 3;
  const lines = Math.min(11, Math.floor((224 - y0) / step));
  const fixIx = 2 + Math.floor(r() * (lines - 3));
  const strikeIx = (fixIx + 1 + Math.floor(r() * (lines - 2))) % lines;

  // The margin rule, like a proof sheet.
  out += path(line(margin, 24, margin, 216), FAINT, 1.1, 'stroke-dasharray="1 6"');

  for (let i = 0; i < lines; i++) {
    const y = y0 + i * step;
    const indent = r() < 0.22 ? 16 : 0;
    const w = 56 + r() * (190 - indent);
    const isFix = i === fixIx;
    const isStruck = i === strikeIx;
    const stroke = isFix ? ACCENT : isStruck ? FAINT : r() < 0.75 ? INK : FAINT;
    out += path(
      line(x0 + indent, y, x0 + indent + w, y),
      stroke,
      isFix ? 5.4 : 4.6,
      `stroke-linecap="round"${isFix ? ' class="ca-draw" pathLength="1"' : ''}`,
    );
    if (isStruck) {
      out += path(line(x0 + indent - 4, y + 0.5, x0 + indent + w * 0.82, y - 1), INK, 1.4, 'class="ca-shift"');
    }
    // A paragraph mark opens some lines.
    if (indent) out += `<rect x="${f(x0 - 1)}" y="${f(y - 3)}" width="6" height="6" fill="none" stroke="${INK}" stroke-width="1.2"/>`;
  }
  return out;
}

/* ————— plugins — tiles that plug into a grid ————— */

function pluginTiles(r: () => number): string {
  const g = 3 + Math.floor(r() * 2); // 3×3 or 4×4
  const cell = Math.min(216 / g, 200 / g);
  const ox = 160 - (cell * g) / 2;
  const oy = 120 - (cell * g) / 2;
  const accentIx = Math.floor(r() * g * g);
  const drawnIx = (accentIx + 3) % (g * g);
  let out = '';

  for (let i = 0; i < g * g; i++) {
    const col = i % g;
    const row = Math.floor(i / g);
    const x = ox + col * cell;
    const y = oy + row * cell;
    const m = cell * 0.14;
    const roll = r();

    if (roll < 0.16) {
      // An empty socket: just a pin where a tile could dock.
      out += dot(x + cell / 2, y + cell / 2, 1.4, FAINT);
      continue;
    }

    if (i === accentIx) {
      out += `<rect x="${f(x + m)}" y="${f(y + m)}" width="${f(cell - 2 * m)}" height="${f(cell - 2 * m)}" rx="2" fill="${ACCENT}"/>`;
      continue;
    }

    const fill = roll < 0.42 ? INK : 'none';
    const extra = i === drawnIx ? 'class="ca-draw" pathLength="1"' : roll > 0.8 ? 'class="ca-shift"' : '';
    const d = `M ${f(x + m)} ${f(y + m)} h ${f(cell - 2 * m)} v ${f(cell - 2 * m)} h ${f(-(cell - 2 * m))} Z`;
    out += `<path d="${d}" fill="${fill}" stroke="${INK}" stroke-width="1.5" ${extra}/>`;

    // Connectors: a stub on one edge, or a socket cut into another.
    const edge = Math.floor(r() * 4);
    const cx = x + cell / 2;
    const cy = y + cell / 2;
    if (r() < 0.55) {
      const stubs: [number, number, number, number][] = [
        [cx, y + m - 7, cx, y + m],
        [cx, y + cell - m, cx, y + cell - m + 7],
        [x + m - 7, cy, x + m, cy],
        [x + cell - m, cy, x + cell - m + 7, cy],
      ];
      const [a, b, c, dd] = stubs[edge];
      out += path(line(a, b, c, dd), INK, 1.7);
      out += dot(a, b, 1.8, INK);
    } else {
      const sockets: [number, number][] = [
        [cx, y + m],
        [cx, y + cell - m],
        [x + m, cy],
        [x + cell - m, cy],
      ];
      const [sx, sy] = sockets[edge];
      out += ring(sx, sy, 2.6, INK, 1.3);
    }
  }
  out += stipple(r, 3);
  return out;
}

/* ————— projects — the bolder plates ————— */

function projectPlate(r: () => number): string {
  let out = '';
  const cx = 150 + (r() - 0.5) * 90;
  const cy = 115 + (r() - 0.5) * 60;
  const big = 62 + r() * 30;
  const rot = r() * Math.PI * 2;

  // Mass one: a large filled shape (ink) — circle, half-disk or polygon.
  const massKind = r();
  if (massKind < 0.4) {
    out += shape(circ(cx, cy, big), INK, 'class="ca-shift"');
  } else if (massKind < 0.7) {
    const a0 = (rot * 180) / Math.PI;
    out += shape(`${arc(cx, cy, big, a0, a0 + 180)} Z`, INK, 'class="ca-shift"');
  } else {
    out += shape(poly(cx, cy, big * 1.15, 3 + Math.floor(r() * 3), rot), INK, 'class="ca-shift"');
  }

  // Mass two: an overprint outline, offset — the registration never sits
  // perfect, like a second pass through the press.
  const ox = cx + 26 + r() * 36;
  const oy = cy - 18 - r() * 30;
  const r2 = big * (0.55 + r() * 0.35);
  const overKind = r();
  const over =
    overKind < 0.45
      ? circ(ox, oy, r2)
      : overKind < 0.75
        ? poly(ox, oy, r2 * 1.12, 4, rot * 0.6)
        : arc(ox, oy, r2, (rot * 180) / Math.PI + 40, (rot * 180) / Math.PI + 310);
  out += path(over, 'var(--paper)', 8);
  out += path(over, INK, 1.7, 'class="ca-draw" pathLength="1"');

  // The signal: one small orange geometry anchoring the plate.
  const ax = 60 + r() * 200;
  const ay = 50 + r() * 140;
  const sig = r();
  if (sig < 0.45) out += dot(ax, ay, 7, ACCENT);
  else if (sig < 0.8) {
    const s = 13;
    out += `<rect x="${f(ax - s / 2)}" y="${f(ay - s / 2)}" width="${s}" height="${s}" fill="${ACCENT}"/>`;
  } else {
    out += shape(poly(ax, ay, 9, 3, r() * Math.PI * 2), ACCENT);
  }

  // A ruled corner — the crop marks a cover would carry.
  const hx = r() < 0.5 ? 26 : 320 - 26 - 46;
  const hy = r() < 0.5 ? 26 : 240 - 26 - 34;
  for (let i = 0; i < 5; i++) {
    out += path(line(hx + i * 9, hy, hx + i * 9 + 4, hy + 34), FAINT, 1);
  }
  out += stipple(r, 3);
  return out;
}

/* ————— a job — the printer's signature ————— */

function jobMark(r: () => number): string {
  const cx = 160 + (r() - 0.5) * 80;
  const cy = 120 + (r() - 0.5) * 60;
  const w = 48 + r() * 34;
  const h = 130 + r() * 60;
  let out = '';
  // The slab: one tall rule of ink.
  out += shape(`M ${f(cx - w / 2)} ${f(cy - h / 2)} h ${f(w)} v ${f(h)} h ${f(-w)} Z`, INK, 'class="ca-shift"');
  // The ring it punched — placed to straddle the slab's edge, big enough to
  // read at stamp size.
  const rr = 52 + r() * 30;
  const rx = cx + w / 2 + (r() - 0.4) * 30;
  const ry = cy + (r() - 0.5) * 70;
  out += path(circ(rx, ry, rr), 'var(--paper)', 9);
  out += ring(rx, ry, rr, INK, 2.6, 'class="ca-draw" pathLength="1"');
  // Its tick of signal, pinned to the ring's edge.
  const tx = rx + rr * 0.72;
  const ty = ry - rr * 0.72;
  out += path(`${line(tx - 9, ty, tx + 9, ty)} ${line(tx, ty - 9, tx, ty + 9)}`, ACCENT, 3.2);
  out += stipple(r, 4);
  return out;
}

/* ————— the editor — a plate made of the work itself ————— */

/** One micro-glyph per item of work, seeded by that item. */
function miniGlyph(kind: CoverKind, sub: string | undefined, r: () => number, x: number, y: number, s: number): string {
  const cx = x + s / 2;
  const cy = y + s / 2;
  const u = s * 0.34;
  switch (kind) {
    case 'kb':
      if (sub === 'workaround') {
        return path(`M ${f(x + s * 0.24)} ${f(y + s * 0.2)} L ${f(x + s * 0.55)} ${f(y + s * 0.5)} L ${f(x + s * 0.4)} ${f(y + s * 0.82)}`, INK, 1.1) +
          path(line(cx - u * 0.7, cy, cx + u * 0.7, cy), INK, 1.3);
      }
      if (sub === 'unsolvable') {
        return path(arc(cx, cy, u, r() * 180, r() * 180 + 230), INK, 1.1);
      }
      return ring(cx, cy, u, INK, 1.1) + dot(cx, cy, 1.6, INK);
    case 'post':
      return (
        path(line(x + s * 0.2, cy - u * 0.7, x + s * 0.8, cy - u * 0.7), INK, 1.3) +
        path(line(x + s * 0.2, cy, x + s * (0.5 + r() * 0.3), cy), INK, 1.3) +
        path(line(x + s * 0.2, cy + u * 0.7, x + s * 0.8, cy + u * 0.7), INK, 1.3)
      );
    case 'plugin': {
      const q = s * 0.22;
      return `<rect x="${f(cx - q - 1)}" y="${f(cy - q - 1)}" width="${f(q * 2)}" height="${f(q * 2)}" fill="none" stroke="${INK}" stroke-width="1.1"/>` +
        `<rect x="${f(cx - q * 0.6)}" y="${f(cy - q * 0.6)}" width="${f(q * 1.2)}" height="${f(q * 1.2)}" fill="${INK}"/>`;
    }
    case 'project':
      return shape(poly(cx, cy, u * 1.05, 3 + Math.floor(r() * 3), r() * Math.PI * 2), INK);
    case 'job':
      return path(line(cx, cy - u, cx, cy + u), INK, 2) + ring(cx + u * 0.5, cy, u * 0.5, INK, 1);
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
      out += path(`${line(ax - 5, ay, ax + 5, ay)} ${line(ax, ay - 5, ax, ay + 5)}`, ACCENT, 2.2, 'class="ca-shift"');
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
  return `<svg viewBox="0 0 320 240" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" focusable="false" preserveAspectRatio="xMidYMid slice">${out}</svg>`;
}

/* ————— dispatch ————— */

export function coverSvg({ kind, seed, sub }: CoverSeed): string {
  const r = rng(`${kind}|${seed}|${sub ?? ''}`);
  let body: string;
  if (kind === 'kb') {
    body = sub === 'workaround' ? kbWorkaround(r) : sub === 'unsolvable' ? kbUnsolvable(r) : kbSolved(r);
  } else if (kind === 'post') {
    body = sub === 'hardware' ? postCircuit(r) : postLedger(r);
  } else if (kind === 'plugin') {
    body = pluginTiles(r);
  } else if (kind === 'job') {
    body = jobMark(r);
  } else {
    body = projectPlate(r);
  }
  return `<svg viewBox="0 0 320 240" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" focusable="false" preserveAspectRatio="xMidYMid slice">${body}</svg>`;
}
