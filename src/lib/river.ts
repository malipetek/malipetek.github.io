/*
 * The river: every track on one timeline.
 *
 * The front page lays plugins, knowledgebase entries, client work, products
 * and writing on a single horizontal axis — 2017 at the source on the left,
 * today at the mouth on the right. Each track is a stream: a filled band that
 * swells where the work was dense and thins where it was quiet. Everything
 * below is pure geometry: the same numbers drive the SVG streams, the HTML
 * marks and the minimap, so they can never disagree.
 */
import type { CoverSeed } from './covers';

export type LaneId = 'plugins' | 'kb' | 'clients' | 'products' | 'writing';

export interface RiverItem {
  id: string;
  lane: LaneId;
  /** ms UTC — the real date of the thing. */
  at: number;
  title: string;
  href: string;
  external?: boolean;
  /** Short truth about what it is: "post · linux", "entry · solved". */
  kind: string;
  /** One line for the specimen readout; may be ''. */
  blurb: string;
  /** The date as it should read; a bare year for products. */
  iso: string;
  /** The same seeded cover the grids print for this item, so the art on the
   *  river is the art on the shelf (src/lib/covers.ts). */
  cover?: CoverSeed;
}

export interface RiverJob {
  /** ms UTC start and end; `to` is clamped to now. */
  from: number;
  to: number;
  name: string;
  years: string;
  where: string;
  href?: string;
}

/* World geometry, in CSS pixels. The world is wider than any viewport and
   pans inside a scroll port; the estuary right of "now" is clear water where
   the lane names and the mouth live. */
export const SCENE_H = 500;
export const X_NOW = 5680;
export const WORLD_W = 6040;

const DAY = 86400000;
const HALF_BASE = 7;
const HALF_MAX = 44;
/** Items closer than this in a lane are one school and fan out vertically. */
const CLUSTER_GAP = 26 * DAY;
/** Two labels in a lane may not sit closer than this, in world px. */
const LABEL_MIN = 165;

export interface LaneDef {
  id: LaneId;
  label: string;
  href: string;
  external?: boolean;
  cy: number;
  /** Density falloff for the stream's swell, in days. 0 = not item-driven. */
  sigmaDays: number;
}

export const LANES: LaneDef[] = [
  { id: 'plugins', label: 'Harness plugins', href: '/plugins', cy: 84, sigmaDays: 24 },
  { id: 'kb', label: 'Knowledgebase', href: '/kb', cy: 180, sigmaDays: 20 },
  { id: 'clients', label: 'Client work', href: 'https://ptechsolutions.net', external: true, cy: 276, sigmaDays: 0 },
  { id: 'products', label: 'Products', href: '/projects', cy: 366, sigmaDays: 38 },
  { id: 'writing', label: 'Writing', href: '/blog', cy: 452, sigmaDays: 24 },
];

export interface MarkGeom {
  item: RiverItem;
  x: number;
  y: number;
  /** The newest, roomiest marks carry their title in the stream itself. */
  labelled: boolean;
  side: 'l' | 'r';
}

export interface TickGeom {
  x: number;
  year: string;
}

export interface BandGeom {
  x: number;
  w: number;
  name: string;
  years: string;
  href?: string;
  /** PTech is the company rather than an employer; its water is warmer. */
  own?: boolean;
}

export interface RiverGeom {
  width: number;
  height: number;
  xNow: number;
  t0: number;
  t1: number;
  lanes: { def: LaneDef; fill: string; ridge: string }[];
  marks: MarkGeom[];
  ticks: TickGeom[];
  bands: BandGeom[];
}

/** A job span like [2021, 2024.9] becomes ms: the fraction is of that year. */
export function spanMs(edge: number): number {
  const year = Math.floor(edge);
  const start = Date.UTC(year, 0, 1);
  return start + (edge - year) * (Date.UTC(year + 1, 0, 1) - start);
}

const r = (n: number) => Math.round(n * 10) / 10;

/** Catmull-Rom sampled points as a cubic path: smooth, through every point. */
function line(pts: { x: number; y: number }[]): string {
  if (!pts.length) return '';
  let d = `M ${r(pts[0].x)} ${r(pts[0].y)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] ?? pts[i];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[i + 2] ?? p2;
    d += ` C ${r(p1.x + (p2.x - p0.x) / 6)} ${r(p1.y + (p2.y - p0.y) / 6)} ${r(
      p2.x - (p3.x - p1.x) / 6,
    )} ${r(p2.y - (p3.y - p1.y) / 6)} ${r(p2.x)} ${r(p2.y)}`;
  }
  return d;
}

export function buildRiver(items: RiverItem[], jobs: RiverJob[], now = Date.now()): RiverGeom {
  const starts = items.map((i) => i.at).concat(jobs.map((j) => j.from));
  const t0 = Math.min(Date.UTC(2017, 0, 1), ...starts);
  const t1 = now;
  const span = t1 - t0;
  const x = (t: number) => ((t - t0) / span) * X_NOW;

  /* ————— the streams ————— */

  const step = Math.max(7 * DAY, span / 380);
  const samples: number[] = [];
  for (let t = t0; t < t1; t += step) samples.push(t);
  samples.push(t1);

  /** Concurrent jobs at t: client work ran under every employer. */
  const overlap = (t: number) => jobs.filter((j) => j.from <= t && t < j.to).length;

  const lanes = LANES.map((def) => {
    const times = items.filter((i) => i.lane === def.id).map((i) => i.at);
    const half = (t: number): number => {
      if (def.id === 'clients') {
        // A steady current, not a set of marks: it widens with the number of
        // jobs running at once — the 2022–23 era had three.
        return Math.min(HALF_MAX, 6 + 9 * overlap(t));
      }
      const sigma = def.sigmaDays * DAY;
      let w = 0;
      for (const ti of times) {
        const d = (t - ti) / sigma;
        if (d > -3 && d < 3) w += Math.exp(-d * d);
      }
      return Math.min(HALF_MAX, HALF_BASE + 12 * w);
    };

    const top: { x: number; y: number }[] = [];
    const ridge: { x: number; y: number }[] = [];
    const bottom: { x: number; y: number }[] = [];
    for (const t of samples) {
      const px = x(t);
      const h = half(t);
      top.push({ x: px, y: def.cy - h });
      ridge.push({ x: px, y: def.cy });
      bottom.push({ x: px, y: def.cy + h });
    }
    // The fill walks the top edge downstream and the bottom edge home.
    const fill = `${line(top)} ${line(bottom.reverse()).replace(/^M/, 'L')} Z`;
    return { def, fill, ridge: line(ridge) };
  });

  /* ————— the marks ————— */

  const marks: MarkGeom[] = [];
  const halfAt = (lane: LaneDef, t: number): number => {
    if (lane.id === 'clients') return 6;
    const sigma = lane.sigmaDays * DAY;
    let w = 0;
    for (const i of items) {
      if (i.lane !== lane.id) continue;
      const d = (t - i.at) / sigma;
      if (d > -3 && d < 3) w += Math.exp(-d * d);
    }
    return Math.min(HALF_MAX, HALF_BASE + 12 * w);
  };

  for (const lane of LANES) {
    const laneItems = items.filter((i) => i.lane === lane.id).sort((a, b) => a.at - b.at);
    if (!laneItems.length) continue;

    // Cluster the school: a run of items each within CLUSTER_GAP of the last.
    const clusters: RiverItem[][] = [];
    for (const item of laneItems) {
      const school = clusters.at(-1);
      if (school && item.at - school.at(-1)!.at < CLUSTER_GAP) school.push(item);
      else clusters.push([item]);
    }

    const placed: MarkGeom[] = [];
    for (const school of clusters) {
      const n = school.length;
      school.forEach((item, i) => {
        const slot = i - (n - 1) / 2;
        const room = Math.max(0, halfAt(lane, item.at) - 10);
        const gap = n > 1 ? Math.min(15, (room * 2) / (n - 1)) : 0;
        placed.push({ item, x: x(item.at), y: lane.cy + slot * gap, labelled: false, side: 'r' });
      });
    }

    // Newest first claims the labels; a label needs open water around it.
    // Even inside a burst the freshest mark of a school may carry one —
    // the mouth of the river is where titles must stay readable.
    let lastLabelX = Infinity;
    for (let i = placed.length - 1; i >= 0; i--) {
      const m = placed[i];
      const school = clusters.find((c) => c.includes(m.item))!;
      const freshestOfSchool = m.item === school.at(-1);
      if ((school.length <= 2 || freshestOfSchool) && lastLabelX - m.x > LABEL_MIN) {
        m.labelled = true;
        lastLabelX = m.x;
      }
    }
    for (const m of placed) m.side = m.x / X_NOW > 0.76 ? 'l' : 'r';
    marks.push(...placed);
  }

  /* ————— year ticks and career bands ————— */

  const ticks: TickGeom[] = [];
  for (let y = new Date(t0).getUTCFullYear() + 1; y <= new Date(t1).getUTCFullYear(); y++) {
    ticks.push({ x: x(Date.UTC(y, 0, 1)), year: String(y) });
  }

  const bands: BandGeom[] = jobs.map((j) => ({
    x: x(j.from),
    w: Math.max(6, x(Math.min(j.to, t1)) - x(j.from)),
    name: j.name,
    years: j.years,
    href: j.href,
    own: j.name === 'PTech Solutions',
  }));

  return { width: WORLD_W, height: SCENE_H, xNow: X_NOW, t0, t1, lanes, marks, ticks, bands };
}

/* ————— the track strip: one lane, thin, for an index page's head ————— */

/**
 * Every index page opens with its own track drawn on the same axis the river
 * uses — 2017 at the left, now at the right — so five pages read as five
 * cuts of one current. The band swells where the work was dense; the dots
 * are real items at their real dates, merged only when they would overlap,
 * each dot linking to the newest item it swallowed.
 */
export const STRIP_W = 1000;

/** Marks whose mouths sit closer than this (in strip units) share one dot. */
const STRIP_MERGE = 7;

export interface StripMark {
  x: number;
  items: RiverItem[];
}

export interface StripGeom {
  width: number;
  height: number;
  fill: string;
  ridge: string;
  marks: StripMark[];
  /** One per January: two-digit year, like a chart axis. */
  ticks: { x: number; yy: string }[];
  /** Career spans behind the water, for the work record's strip. */
  spans: { x: number; w: number; own?: boolean }[];
  nowX: number;
  from: number;
}

export function buildStrip(
  lane: LaneDef,
  items: RiverItem[],
  jobs: RiverJob[] = [],
  now = Date.now(),
): StripGeom {
  const height = lane.id === 'clients' ? 84 : 64;
  const marginR = 26; // clear water right of the mouth
  const plotW = STRIP_W - marginR;
  const starts = items.map((i) => i.at).concat(jobs.map((j) => j.from));
  // A track's strip spans that track's own life, not the whole river: the KB
  // is weeks old, and on a 2017 axis all of it would sit in one pixel.
  // Career strips (/experience) keep the full run.
  const own = items.filter((i) => i.lane === lane.id).map((i) => i.at);
  const first = own.length && lane.id !== 'clients' ? Math.min(...own) : Math.min(Date.UTC(2017, 0, 1), ...starts);
  const t0 = own.length && lane.id !== 'clients' ? first - Math.max(14 * DAY, (now - first) * 0.08) : first;
  const t1 = now;
  const span = t1 - t0;
  const x = (t: number) => Math.max(0, Math.min(plotW, ((t - t0) / span) * plotW));

  /* The band: the same density falloff as the big river, drawn thin. */
  const cy = Math.round(height * 0.42);
  const step = Math.max(DAY / 2, span / 240);
  const samples: number[] = [];
  for (let t = t0; t < t1; t += step) samples.push(t);
  samples.push(t1);

  const overlap = (t: number) => jobs.filter((j) => j.from <= t && t < j.to).length;
  const half = (t: number): number => {
    if (lane.id === 'clients') return Math.min(13, 2.5 + 2.6 * overlap(t));
    const sigma = Math.min(lane.sigmaDays * DAY, span / 30);
    let w = 0;
    for (const i of items) {
      if (i.lane !== lane.id) continue;
      const d = (t - i.at) / sigma;
      if (d > -3 && d < 3) w += Math.exp(-d * d);
    }
    return Math.min(14, 3.5 + 5 * w);
  };

  const top: { x: number; y: number }[] = [];
  const ridge: { x: number; y: number }[] = [];
  const bottom: { x: number; y: number }[] = [];
  for (const t of samples) {
    const px = x(t);
    const h = half(t);
    top.push({ x: px, y: cy - h });
    ridge.push({ x: px, y: cy });
    bottom.push({ x: px, y: cy + h });
  }
  const fill = `${line(top)} ${line(bottom.reverse()).replace(/^M/, 'L')} Z`;

  /* The dots: real items, merged only when they would sit on one another. */
  const marks: StripMark[] = [];
  for (const item of items.filter((i) => i.lane === lane.id).sort((a, b) => a.at - b.at)) {
    const px = x(item.at);
    const last = marks.at(-1);
    if (last && px - last.x < STRIP_MERGE) last.items.push(item);
    else marks.push({ x: px, items: [item] });
  }

  /* Year ticks on a long strip; month ticks when the track is under three years old. */
  const ticks: { x: number; yy: string }[] = [];
  if (span > 3 * 365 * DAY) {
    for (let y = new Date(t0).getUTCFullYear(); y <= new Date(t1).getUTCFullYear(); y++) {
      ticks.push({ x: x(Date.UTC(y, 0, 1)), yy: String(y).slice(2) });
    }
  } else {
    const MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    const d0 = new Date(t0);
    const months = Math.ceil(span / (30 * DAY));
    const every = months > 18 ? 3 : months > 9 ? 2 : 1;
    for (let y = d0.getUTCFullYear(), m = d0.getUTCMonth() + 1; Date.UTC(y, m, 1) <= t1; m++) {
      if (m > 11) { m = 0; y++; }
      if (m % every) continue;
      ticks.push({ x: x(Date.UTC(y, m, 1)), yy: m === 0 ? String(y) : MON[m] });
    }
  }

  const spans = jobs.map((j) => ({
    x: x(j.from),
    w: Math.max(3, x(Math.min(j.to, t1)) - x(j.from)),
    own: j.name === 'PTech Solutions',
  }));

  return { width: STRIP_W, height, fill, ridge: line(ridge), marks, ticks, spans, nowX: x(t1), from: t0 };
}
