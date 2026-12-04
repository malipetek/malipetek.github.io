/*
 * The river, redrawn as a git graph: every track is a branch off one trunk.
 *
 * The front page lays plugins, knowledgebase entries, client work, products
 * and writing on a single horizontal axis — 2017 at the source on the left,
 * today at the mouth on the right. The career runs as the main trunk, a job
 * a node on it; each track forks off the trunk at the date its work began
 * and runs as a clean line to now. Every dot is a real commit of work at its
 * real date; dots that would overlap merge into a ×N burst or spread a few
 * pixels along the branch, never stack into a column. A product that shipped
 * merges back into the trunk.
 *
 * Everything below is pure geometry: the same numbers drive the SVG lines,
 * the HTML marks and the minimap, so they can never disagree.
 */
import type { CoverSeed } from './covers';

export type LaneId = 'plugins' | 'kb' | 'clients' | 'products' | 'writing';

export interface RiverItem {
  id: string;
  lane: LaneId;
  /** ms UTC — the real date of the thing. */
  at: number;
  title: string;
  /** Absent for work that has no page yet: the dot shows a title and a date. */
  href?: string;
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
   the branch pills and the HEAD tag live. */
export const SCENE_H = 400;
export const X_NOW = 5680;
export const WORLD_W = 6040;
/** The career trunk's y. Branches live below it and fork down out of it. */
export const TRUNK_Y = 92;

const DAY = 86400000;
/** Commits closer than this would overlap; two or three spread along the
    branch, four or more fold into a ×N burst. */
const COMMIT_GAP = 15;
/** Spacing given to spread commits, in px. */
const SPREAD_GAP = 17;
/** A burst may not span more than this before it splits into two. */
const CLUSTER_MAX = 52;
/** Two labels on a branch may not sit closer than this, in world px. */
const LABEL_MIN = 170;
/** Horizontal run of a fork curve from trunk to branch. */
const FORK_RUN = 110;

export interface LaneDef {
  id: LaneId;
  /** The branch's name, as a git ref would read. */
  label: string;
  href: string;
  external?: boolean;
  cy: number;
  /** Density falloff for the track strip's swell, in days. 0 = not item-driven. */
  sigmaDays: number;
}

export const LANES: LaneDef[] = [
  { id: 'plugins', label: 'plugins', href: '/plugins', cy: 172, sigmaDays: 24 },
  { id: 'kb', label: 'kb', href: '/kb', cy: 216, sigmaDays: 20 },
  { id: 'clients', label: 'client-work', href: 'https://ptechsolutions.net', external: true, cy: 260, sigmaDays: 0 },
  { id: 'products', label: 'products', href: '/projects', cy: 304, sigmaDays: 38 },
  { id: 'writing', label: 'writing', href: '/blog', cy: 348, sigmaDays: 24 },
];

export interface MarkGeom {
  /** The item this commit stands for — the newest of a merged burst. */
  item: RiverItem;
  /** Every item folded into this commit; one for an ordinary dot. */
  items: RiverItem[];
  count: number;
  x: number;
  y: number;
  /** The branch's tip commit is filled; the rest are rings. */
  head: boolean;
  /** The newest, roomiest commits carry their title beside the dot. */
  labelled: boolean;
  side: 'l' | 'r';
}

export interface LaneGeom {
  def: LaneDef;
  /** The branch: a curve down off the trunk, then a clean run to now. */
  branch: string;
}

export interface GlowGeom {
  lane: LaneId;
  x: number;
  y: number;
  rx: number;
}

export interface TrunkNode {
  x: number;
  name: string;
  years: string;
  href?: string;
  /** PTech is the company rather than an employer; its node runs warm. */
  own?: boolean;
  /** Label row under the trunk: 0 or 1, staggered so labels never collide. */
  row: number;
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
  own?: boolean;
}

export interface RiverGeom {
  width: number;
  height: number;
  xNow: number;
  trunkY: number;
  t0: number;
  t1: number;
  lanes: LaneGeom[];
  glows: GlowGeom[];
  marks: MarkGeom[];
  nodes: TrunkNode[];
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

/** A branch's fork: leaves the trunk at fx, settles onto the lane at fx+run. */
function fork(fx: number, cy: number): string {
  const land = fx + FORK_RUN;
  return `M ${r(fx)} ${TRUNK_Y} C ${r(fx + 40)} ${TRUNK_Y} ${r(land - 40)} ${cy} ${r(land)} ${cy} H ${X_NOW}`;
}

export function buildRiver(items: RiverItem[], jobs: RiverJob[], now = Date.now()): RiverGeom {
  const starts = items.map((i) => i.at).concat(jobs.map((j) => j.from));
  const t0 = Math.min(Date.UTC(2017, 0, 1), ...starts);
  const t1 = now;
  const span = t1 - t0;
  const x = (t: number) => ((t - t0) / span) * X_NOW;

  /* ————— the branches ————— */

  const lanes = LANES.map((def) => {
    const own = items.filter((i) => i.lane === def.id).map((i) => i.at);
    // Client work is the running record, not a set of dated things: its
    // branch peels off the trunk where the career itself began.
    const firstAt = own.length
      ? Math.min(...own)
      : def.id === 'clients' && jobs.length
        ? Math.min(...jobs.map((j) => j.from))
        : t1;
    const fx = Math.max(12, x(firstAt) - FORK_RUN - 14);
    return { def, branch: fork(fx, def.cy) };
  });

  /* ————— the commits ————— */

  const marks: MarkGeom[] = [];
  const glows: GlowGeom[] = [];

  for (const lane of LANES) {
    const laneItems = items.filter((i) => i.lane === lane.id).sort((a, b) => a.at - b.at);
    if (!laneItems.length) continue;

    /* Cluster the burst: items closer than a dot's width fold together, but
       a burst may only span CLUSTER_MAX before it splits — a season of work
       reads as several commits, not one fat pill. */
    const clusters: RiverItem[][] = [];
    let lastX = -Infinity;
    let cStart = -Infinity;
    for (const item of laneItems) {
      const px = x(item.at);
      const school = clusters.at(-1);
      if (school && px - lastX < COMMIT_GAP && px - cStart < CLUSTER_MAX) school.push(item);
      else {
        clusters.push([item]);
        cStart = px;
      }
      lastX = px;
    }

    const placed: MarkGeom[] = [];
    for (const school of clusters) {
      const n = school.length;
      if (n >= 4) {
        /* A real burst becomes one commit with a ×N count, set at the
           burst's middle so it reads as a span of work, not a moment. */
        const mx = (x(school[0].at) + x(school.at(-1)!.at)) / 2;
        placed.push({ item: school.at(-1)!, items: school, count: n, x: mx, y: lane.cy, head: false, labelled: false, side: 'r' });
        glows.push({ lane: lane.id, x: mx, y: lane.cy, rx: Math.min(58, 18 + n * 1.8) });
      } else {
        /* Two or three close commits spread just enough along the branch to
           never overlap — a small, honest nudge. */
        const cx = school.reduce((s, i) => s + x(i.at), 0) / n;
        school.forEach((item, i) => {
          const px = n > 1 ? cx + (i - (n - 1) / 2) * SPREAD_GAP : x(item.at);
          placed.push({ item, items: [item], count: 1, x: px, y: lane.cy, head: false, labelled: false, side: 'r' });
        });
      }
    }

    // The lane's tip commit — the newest item's mark — is the filled head.
    const tip = placed.find((m) => m.items.includes(laneItems.at(-1)!));
    if (tip) tip.head = true;

    // Newest first claims the labels; a label needs open water around it and
    // only rides a lone commit — a burst already says its piece with ×N.
    let lastLabelX = Infinity;
    for (let i = placed.length - 1; i >= 0; i--) {
      const m = placed[i];
      if (m.count === 1 && lastLabelX - m.x > LABEL_MIN) {
        m.labelled = true;
        lastLabelX = m.x;
      }
    }
    for (const m of placed) m.side = m.x / X_NOW > 0.76 ? 'l' : 'r';

    marks.push(...placed);
  }

  /* ————— the trunk's nodes: each job starts a commit on main ————— */

  const nodes: TrunkNode[] = jobs
    .slice()
    .sort((a, b) => a.from - b.from)
    .map((j) => ({
      x: Math.max(10, x(j.from)),
      name: j.name,
      years: j.years,
      href: j.href,
      own: j.name === 'PTech Solutions',
      row: 0,
    }));

  /* Labels stagger over two rows under the trunk; when both rows are taken
     the freer one wins — a label may never be dropped. */
  const rowEnd = [-Infinity, -Infinity];
  for (const n of nodes) {
    const w = (n.name.length + n.years.length + 3) * 5.6;
    let row = rowEnd.findIndex((end) => n.x - end > 22);
    if (row === -1) row = rowEnd[0] <= rowEnd[1] ? 0 : 1;
    n.row = row;
    rowEnd[row] = Math.max(rowEnd[row], n.x + w);
  }

  /* ————— year ticks and career bands (the minimap still reads the bands) ————— */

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

  return {
    width: WORLD_W,
    height: SCENE_H,
    xNow: X_NOW,
    trunkY: TRUNK_Y,
    t0,
    t1,
    lanes,
    glows,
    marks,
    nodes,
    ticks,
    bands,
  };
}

/* ————— the track strip: one branch, thin, for an index page's head ————— */

/**
 * Every index page opens with its own branch drawn on the track's own axis —
 * first item at the left, now at the right — so five pages read as five
 * branches cut from the same history. The dots are real commits at their
 * real dates, merged into a ×N count only when they would sit on one another,
 * each dot linking to the newest item it stands for.
 */
export const STRIP_W = 1000;

/** Marks whose mouths sit closer than this (in strip units) share one dot. */
const STRIP_MERGE = 9;

export interface StripMark {
  x: number;
  items: RiverItem[];
}

export interface StripGeom {
  width: number;
  height: number;
  /** The branch line at the strip's centre row. */
  branch: string;
  cy: number;
  marks: StripMark[];
  /** One per January (or month on a young track), like a chart axis. */
  ticks: { x: number; yy: string }[];
  /** Career spans behind the line, for the work record's strip. */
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

  const cy = Math.round(height * 0.42);

  /* The branch: a straight line the whole run. */
  const branch = `M 0 ${cy} H ${r(plotW)}`;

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

  return { width: STRIP_W, height, branch, cy, marks, ticks, spans, nowX: x(t1), from: t0 };
}
