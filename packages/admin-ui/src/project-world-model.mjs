/*
 * Pure model & isometric geometry for Admin ProjectWorld (M1 5-station topology).
 * Zero React dependencies so state derivation and projection math can be
 * tested directly with node:test.
 *
 * Station verdicts implemented from docs/admin-ui-refresh/02-isometric-review.md:
 *   - Keep:  request, agent, code, preview, hosting
 *   - Merge: domain + https → hosting (Live site)
 *   - Merge: deploy → preview (build/publish pipeline) & hosting (last published)
 *
 * Admin guarantees:
 *   - No browser HTTPS reachability probe (operator view never pings client sites).
 *   - Supports snake_case admin API aliases (repo_error, repo_wanted).
 *   - Computes operator ticket counts (needsYou, stalled > 45m) for agent/request.
 *   - Honest HTTPS verification: only verified on explicit https:// + ready site
 *     or an explicit ready ssl/https setup check.
 */

export const ISO_COS = Math.cos(Math.PI / 6); // cos(30deg) ≈ 0.8660254
export const ISO_SIN = 0.5; // sin(30deg)

export const DEFAULT_ISO = Object.freeze({
  scale: 48,
  originX: 300,
  originY: 66,
});

export const FLOOR_BOUNDS = Object.freeze({
  minX: 0.2,
  maxX: 6.8,
  minY: 0.2,
  maxY: 4.4,
});

export const OPEN_TICKET_STATUSES = new Set(['new', 'approved', 'in_progress', 'review']);
export const ACTIVE_TICKET_STATUSES = new Set(['in_progress', 'review']);
export const STALL_MS = 45 * 60 * 1000;

/** Pipeline order used for keyboard arrow traversal and the narrow route list. */
export const STATION_ORDER = Object.freeze(['request', 'agent', 'code', 'preview', 'hosting']);

/** `value` when finite, otherwise `fallback` — keeps projection math NaN-safe. */
function finiteOr(value, fallback) {
  return Number.isFinite(value) ? value : fallback;
}

/** Resolve projection opts, filling in DEFAULT_ISO field by field. */
function isoScaleOf(opts) {
  return {
    scale: finiteOr(opts?.scale, DEFAULT_ISO.scale),
    originX: finiteOr(opts?.originX, DEFAULT_ISO.originX),
    originY: finiteOr(opts?.originY, DEFAULT_ISO.originY),
  };
}

/**
 * Isometric projection with 30° axes.
 * +x goes down-right, +y goes down-left, +z goes straight up.
 */
export function iso(x, y, z = 0, opts = DEFAULT_ISO) {
  const { scale, originX, originY } = isoScaleOf(opts);
  const nx = finiteOr(x, 0);
  const ny = finiteOr(y, 0);
  const nz = finiteOr(z, 0);
  return {
    x: round2(originX + (nx - ny) * ISO_COS * scale),
    y: round2(originY + (nx + ny) * ISO_SIN * scale - nz * scale),
  };
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

/** Convert an array of 3D [x, y, z] points into an SVG polygon points string. */
export function isoPoints(points3d, opts = DEFAULT_ISO) {
  return points3d
    .map(([x, y, z = 0]) => {
      const p = iso(x, y, z, opts);
      return `${p.x},${p.y}`;
    })
    .join(' ');
}

/**
 * Project an axis-aligned 3D box from (x, y, z) with extents (dx, dy, dz)
 * into three visible isometric faces:
 *   - top   (z + dz, lightest tone)
 *   - left  (y + dy, front-left mid tone)
 *   - right (x + dx, front-right shadow tone)
 */
export function isoBox(x, y, z, dx, dy, dz, opts = DEFAULT_ISO) {
  const x1 = x + dx;
  const y1 = y + dy;
  const z1 = z + dz;
  return {
    top: isoPoints(
      [
        [x, y, z1],
        [x1, y, z1],
        [x1, y1, z1],
        [x, y1, z1],
      ],
      opts,
    ),
    left: isoPoints(
      [
        [x, y1, z1],
        [x1, y1, z1],
        [x1, y1, z],
        [x, y1, z],
      ],
      opts,
    ),
    right: isoPoints(
      [
        [x1, y, z1],
        [x1, y1, z1],
        [x1, y1, z],
        [x1, y, z],
      ],
      opts,
    ),
    base: isoPoints(
      [
        [x, y, z],
        [x1, y, z],
        [x1, y1, z],
        [x, y1, z],
      ],
      opts,
    ),
    centerTop: iso(x + dx / 2, y + dy / 2, z1, opts),
  };
}

/**
 * Translation helper: returns the translated string from t(key, vars) if
 * present, falling back to `english` (with {var} interpolation) whenever
 * t(key) returns the key itself.
 */
export function tx(t, key, english, vars) {
  if (typeof t === 'function') {
    const out = vars !== undefined ? t(key, vars) : t(key);
    if (typeof out === 'string' && out !== key && out.length > 0) {
      return out;
    }
  }
  if (!vars) return english;
  return String(english).replace(/\{(\w+)\}/g, (match, name) =>
    vars[name] === undefined || vars[name] === null ? match : String(vars[name]),
  );
}

/** Station grid coordinates arranged along crisp 30° axes (5 functional stations). */
export const STATION_POSITIONS = Object.freeze({
  hosting: { x: 1.3, y: 1.3, padHalf: 0.78, top: -88 },
  preview: { x: 3.5, y: 1.3, padHalf: 0.68, top: -54 },
  code: { x: 5.7, y: 1.3, padHalf: 0.68, top: -84 },
  request: { x: 2.8, y: 3.4, padHalf: 0.66, top: -48 },
  agent: { x: 5.3, y: 3.4, padHalf: 0.72, top: -72 },
});
// `top` is how far (in px at DEFAULT_ISO) the tallest part of the drawing —
// roof, mast, beacon or count badge — rises above the station's floor centre.

/**
 * Where each station's two-line plate sits, in px at DEFAULT_ISO. `side` says
 * which way the plate grows from `edge`: plates on the left grow leftwards and
 * plates on the right grow rightwards, so a longer status line widens the plate
 * into open space instead of into a building. `cy` is the plate's centre line.
 */
export const PLATE_ANCHORS = Object.freeze({
  hosting: { side: 'left', edge: 222, cy: 98 },
  request: { side: 'left', edge: 206, cy: 262 },
  preview: { side: 'right', edge: 424, cy: 88, target: 'top' },
  code: { side: 'right', edge: 552, cy: 222 },
  agent: { side: 'right', edge: 454, cy: 304 },
});
export const PLATE_HEIGHT = 44;
/** Plate type sizes in SVG user units. The map never renders below 1:1, so these are the floor. */
export const PLATE_TYPE = Object.freeze({ name: 13, status: 12 });

/**
 * Text width estimate for SSR and the first paint, before the browser measures.
 * Deliberately generous (≈0.6em), so a plate never starts narrower than its text.
 */
export function estimateTextWidth(text, size) {
  return Math.ceil(String(text ?? '').length * size * 0.62);
}

/** Plate width for a name + status pair (dot + horizontal padding included). */
export function plateWidth(nameW, statusW) {
  return Math.ceil(Math.max(nameW + 34, statusW + 22, 104));
}

/** The floor footprint plus drawing height of a station, in px at DEFAULT_ISO. */
export function stationBounds(key, opts = DEFAULT_ISO) {
  const pos = STATION_POSITIONS[key];
  if (!pos) return null;
  const c = iso(pos.x, pos.y, 0, opts);
  const scale = Number.isFinite(opts?.scale) ? opts.scale : DEFAULT_ISO.scale;
  const halfW = 2 * pos.padHalf * ISO_COS * scale;
  const halfH = 2 * pos.padHalf * ISO_SIN * scale;
  return { x: c.x - halfW, y: c.y + (pos.top ?? -halfH), w: halfW * 2, h: halfH - (pos.top ?? -halfH), cx: c.x, cy: c.y, halfW, halfH };
}

function rectsOverlap(a, b, gap = 0) {
  return a.x < b.x + b.w + gap && b.x < a.x + a.w + gap && a.y < b.y + b.h + gap && b.y < a.y + a.h + gap;
}

/** Plate width: the browser-measured width when usable, else the estimated one. */
function plateWidthFor(s, widths) {
  const measured = widths[s.key];
  if (Number.isFinite(measured) && measured > 0) return measured;
  return plateWidth(
    estimateTextWidth(s.shortLabel, PLATE_TYPE.name),
    estimateTextWidth(s.shortStatus || s.stateText, PLATE_TYPE.status),
  );
}

/** Leader line from the plate edge facing the station to the pad's near corner. */
function plateLeaderFor(a, b) {
  if (a.target === 'top') {
    return { x1: a.edge, y1: a.cy + 8, x2: b.cx, y2: b.cy - b.halfH };
  }
  return {
    x1: a.edge,
    y1: a.cy,
    x2: a.side === 'left' ? b.cx - b.halfW : b.cx + b.halfW,
    y2: b.cy,
  };
}

/** One station's plate plus its drawing's bounding box, or null when unplaceable. */
function plateFor(s, widths) {
  const a = PLATE_ANCHORS[s.key];
  const b = stationBounds(s.key);
  if (!a || !b) return null;
  const w = plateWidthFor(s, widths);
  const x = a.side === 'left' ? a.edge - w : a.edge;
  return {
    plate: {
      x,
      y: a.cy - PLATE_HEIGHT / 2,
      w,
      h: PLATE_HEIGHT,
      side: a.side,
      leader: plateLeaderFor(a, b),
    },
    stationBox: { x: b.x, y: b.y, w: b.w, h: b.h },
  };
}

/** Floor-corner and entry-cue boxes, so the viewBox always holds them. */
function pushFloorBounds(boxes) {
  const floorCorners = [
    iso(FLOOR_BOUNDS.minX, FLOOR_BOUNDS.minY, 0),
    iso(FLOOR_BOUNDS.maxX, FLOOR_BOUNDS.minY, 0),
    iso(FLOOR_BOUNDS.maxX, FLOOR_BOUNDS.maxY, 0),
    iso(FLOOR_BOUNDS.minX, FLOOR_BOUNDS.maxY, 0),
  ];
  for (const pt of floorCorners) {
    boxes.push({ x: pt.x, y: pt.y, w: 0, h: 0 });
  }
  const entry = iso(VISITOR_POS.x, VISITOR_POS.y, 0);
  boxes.push({ x: entry.x - 56, y: entry.y - 8, w: 66, h: 32 });
}

/** Tight viewBox around every box, padded by `margin`. */
function viewBoxFor(boxes, margin) {
  const minX = Math.min(...boxes.map((r) => r.x)) - margin;
  const minY = Math.min(...boxes.map((r) => r.y)) - margin;
  const maxX = Math.max(...boxes.map((r) => r.x + r.w)) + margin;
  const maxY = Math.max(...boxes.map((r) => r.y + r.h)) + margin;
  return {
    x: Math.floor(minX),
    y: Math.floor(minY),
    w: Math.ceil(maxX - minX),
    h: Math.ceil(maxY - minY),
  };
}

/**
 * Lay out every station plate and its leader, and the tight viewBox that holds
 * the floor plate, drawings, entry cue, and all plates. `widths` maps station
 * key → plate width (measured in the browser; estimated otherwise). Pure, so
 * overlap rules are testable.
 */
export function plateLayout(stations = [], widths = {}, { margin = 12 } = {}) {
  const plates = {};
  const boxes = [];
  for (const s of stations) {
    const fit = plateFor(s, widths);
    if (!fit) continue;
    plates[s.key] = fit.plate;
    boxes.push({ x: fit.plate.x, y: fit.plate.y, w: fit.plate.w, h: PLATE_HEIGHT }, fit.stationBox);
  }
  pushFloorBounds(boxes);
  if (!boxes.length) return { plates, viewBox: { x: 0, y: 0, w: 720, h: 385 } };
  return { plates, viewBox: viewBoxFor(boxes, margin) };
}

/** Every collision in a layout: plate↔plate and plate↔station drawing. Empty means legible. */
export function plateCollisions(layout, gap = 2) {
  const hits = [];
  const keys = Object.keys(layout?.plates ?? {});
  for (let i = 0; i < keys.length; i++) {
    const a = layout.plates[keys[i]];
    for (let j = i + 1; j < keys.length; j++) {
      if (rectsOverlap(a, layout.plates[keys[j]], gap)) hits.push(`${keys[i]}~${keys[j]}`);
    }
    for (const k of Object.keys(STATION_POSITIONS)) {
      const b = stationBounds(k);
      if (rectsOverlap(a, b, gap)) hits.push(`${keys[i]}~station:${k}`);
    }
  }
  return hits;
}

export const VISITOR_POS = Object.freeze({ x: 1.3, y: 2.75 });

/** Optional floor dot coordinates (kept exported for compatibility; omitted from M1 SVG). */
export function floorDots(stations = [], step = 0.5, opts = DEFAULT_ISO) {
  const dots = [];
  const activeZones = stations
    .filter((s) => s.state === 'active')
    .map((s) => {
      const pos = STATION_POSITIONS[s.key];
      const r = (pos?.padHalf ?? 0.7) + 0.18;
      return { key: s.key, x: s.x, y: s.y, r };
    });

  for (let gx = FLOOR_BOUNDS.minX + 0.2; gx <= FLOOR_BOUNDS.maxX - 0.1; gx = round2(gx + step)) {
    for (let gy = FLOOR_BOUNDS.minY + 0.2; gy <= FLOOR_BOUNDS.maxY - 0.1; gy = round2(gy + step)) {
      const hit = activeZones.find((z) => Math.abs(gx - z.x) <= z.r && Math.abs(gy - z.y) <= z.r);
      const p = iso(gx, gy, 0, opts);
      dots.push({
        id: `${gx}_${gy}`,
        gx,
        gy,
        x: p.x,
        y: p.y,
        active: Boolean(hit),
        stationKey: hit?.key ?? null,
      });
    }
  }
  return dots;
}

/* ————— site, repo, deploy & ticket inspection helpers ————— */

/** Explicit `sites` list when given, else the project's own sites, else a lone project.site. */
function siteListFor(project, sites) {
  if (Array.isArray(sites) && sites.length > 0) return sites;
  if (Array.isArray(project?.sites) && project.sites.length > 0) return project.sites;
  if (project?.site) return [project.site];
  return [];
}

function pickSite(project, sites) {
  const list = siteListFor(project, sites);
  if (!list.length) return null;
  const primary = list.find((s) => s?.isPrimary);
  if (primary !== undefined) return primary;
  return list.find((s) => s?.state === 'ready') ?? list[0] ?? null;
}

function cleanString(v) {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

function hostnameOf(raw) {
  const s = cleanString(raw);
  if (!s) return null;
  const stripped = s.replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  return stripped || null;
}

function safeHref(raw) {
  const s = cleanString(raw);
  if (!s) return null;
  const ssh = /^git@([^:]+):(.+)$/.exec(s);
  const candidate = ssh ? `https://${ssh[1]}/${ssh[2]}` : /^https?:\/\//i.test(s) ? s : null;
  if (!candidate) return null;
  try {
    const u = new URL(candidate);
    if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password) return null;
    return u.href.replace(/\.git\/?$/, '');
  } catch {
    return null;
  }
}

/** First non-empty cleaned string in priority order, else null. */
function firstCleanString(values) {
  for (const v of values) {
    const s = cleanString(v);
    if (s) return s;
  }
  return null;
}

/** URL candidates that count as explicit scheme evidence (customDomain first). */
function explicitUrlCandidates(site) {
  return [
    cleanString(site.customDomain),
    cleanString(site.productionUrl),
    cleanString(site.cloudflare ? site.cloudflare.productionUrl : null),
    cleanString(site.url),
  ].filter(Boolean);
}

/** Best human-facing address string, whichever field it came from. */
function displayAddressOf(site) {
  return firstCleanString([
    site.customDomain,
    site.domain,
    site.hostname,
    site.productionUrl,
    site.cloudflare ? site.cloudflare.productionUrl : null,
    site.url,
    site.previewUrl,
    site.cloudflare ? site.cloudflare.previewUrl : null,
  ]);
}

function extractAddress(site) {
  if (!site) return { raw: null, hostname: null, hasExplicitHttps: false, hasExplicitHttp: false };

  const urlCandidates = explicitUrlCandidates(site);
  const primaryUrl = urlCandidates[0] ?? null;
  const hasExplicitHttp = Boolean(primaryUrl && /^http:\/\//i.test(primaryUrl));
  const hasExplicitHttps = !hasExplicitHttp && urlCandidates.some((u) => /^https:\/\//i.test(u));
  const displayRaw = displayAddressOf(site);

  return {
    raw: primaryUrl ?? displayRaw,
    hostname: hostnameOf(displayRaw),
    hasExplicitHttps,
    hasExplicitHttp,
  };
}

function shortRepo(repo) {
  const s = cleanString(repo);
  if (!s) return null;
  return s
    .replace(/^https?:\/\/(www\.)?github\.com\//i, '')
    .replace(/^git@github\.com:/i, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '');
}

/** Epoch ms from a count that is already ms (> 1e12) or a whole/Unix second count. */
function msFromSecondsOrMs(n) {
  return n > 1e12 ? n : n * 1000;
}

function normalizeTimestampMs(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return msFromSecondsOrMs(value);
  }
  if (typeof value !== 'string' || !value.trim()) return null;
  const asNum = Number(value);
  if (Number.isFinite(asNum)) return msFromSecondsOrMs(asNum);
  const parsed = Date.parse(value);
  if (Number.isFinite(parsed)) return parsed;
  return null;
}

function formatDeployTime(rawTime, nowMs) {
  const ts = normalizeTimestampMs(rawTime);
  if (ts === null) return null;
  const ref = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  const diffSec = Math.max(0, Math.floor((ref - ts) / 1000));
  if (diffSec < 60) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 14) return `${diffDay}d ago`;
  try {
    return new Date(ts).toISOString().slice(0, 10);
  } catch {
    return null;
  }
}

/** A deploy's own timestamp field, whichever spelling the API used. */
function deployTimeOf(d) {
  return d?.created_at ?? d?.updated_at ?? d?.timestamp ?? d?.time;
}

function latestDeployOf(deploys) {
  if (!Array.isArray(deploys) || deploys.length === 0) return null;
  let best = deploys[0];
  let bestTs = normalizeTimestampMs(deployTimeOf(deploys[0]));
  for (let i = 1; i < deploys.length; i++) {
    const ts = normalizeTimestampMs(deployTimeOf(deploys[i]));
    if (ts === null) continue;
    if (bestTs === null || ts > bestTs) {
      best = deploys[i];
      bestTs = ts;
    }
  }
  return best;
}

function filterProjectTickets(project, tickets) {
  if (!Array.isArray(tickets)) return [];
  const pid = project?.id;
  if (pid === null || pid === undefined) return tickets.filter(Boolean);
  return tickets.filter((tk) => {
    if (!tk) return false;
    if (tk.project_id === null || tk.project_id === undefined) return true;
    return String(tk.project_id) === String(pid);
  });
}

/** Per-status tallies over one project's tickets, including stall detection. */
function countTicketStates(projectTickets, nowMs) {
  const counts = { newCount: 0, reviewCount: 0, inProgressTotal: 0, inProgressTimed: 0, stalledCount: 0 };
  for (const tk of projectTickets) {
    if (tk.status === 'new') {
      counts.newCount += 1;
    } else if (tk.status === 'review') {
      counts.reviewCount += 1;
    } else if (tk.status === 'in_progress') {
      counts.inProgressTotal += 1;
      const updatedMs = normalizeTimestampMs(tk.updated_at);
      if (updatedMs !== null) {
        counts.inProgressTimed += 1;
        if (nowMs - updatedMs > STALL_MS) {
          counts.stalledCount += 1;
        }
      }
    }
  }
  return counts;
}

/**
 * Operator-only ticket counts computable from loaded tickets:
 *   - needsYou: status 'new' or 'review'
 *   - stalled:  status 'in_progress' with updated_at older than 45 min
 *               (null if tickets are not loaded, or if in_progress tickets lack updated_at)
 */
export function operatorTicketCounts(project, tickets, now) {
  if (!Array.isArray(tickets)) {
    return { needsYou: null, stalled: null, newCount: null, reviewCount: null };
  }
  const projectTickets = filterProjectTickets(project, tickets);
  const nowMs = normalizeTimestampMs(now) ?? Date.now();
  const counts = countTicketStates(projectTickets, nowMs);
  return {
    needsYou: counts.newCount + counts.reviewCount,
    stalled: counts.inProgressTotal === 0 || counts.inProgressTimed > 0 ? counts.stalledCount : null,
    newCount: counts.newCount,
    reviewCount: counts.reviewCount,
  };
}

/* ————— setup check mapping (exact keys from worker/src/setup.ts + substrings) ————— */

// Merged 5-station mapping: domain/dns/email/https/ssl → hosting; deploy → preview.
const EXACT_CHECK_STATION = Object.freeze({
  domain: 'hosting',
  dns: 'hosting',
  email: 'hosting',
  mail: 'hosting',
  mx: 'hosting',
  https: 'hosting',
  ssl: 'hosting',
  tls: 'hosting',
  hosting: 'hosting',
  host: 'hosting',
  code: 'code',
  repo: 'code',
  github: 'code',
  preview: 'preview',
  deploy: 'preview',
});

function isHttpsCheck(check) {
  const key = typeof check?.key === 'string' ? check.key.toLowerCase() : '';
  const label = typeof check?.label === 'string' ? check.label.toLowerCase() : '';
  const re = /https|ssl|tls|(?:^|[^a-z])cert(?:ificate)?(?:$|[^a-z])/;
  return re.test(key) || re.test(label);
}

function isDomainCheck(check) {
  const key = typeof check?.key === 'string' ? check.key.toLowerCase() : '';
  const label = typeof check?.label === 'string' ? check.label.toLowerCase() : '';
  const re = /domain|dns|e-?mail|(?:^|[^a-z])mail(?:$|[^a-z])|(?:^|[^a-z])mx(?:$|[^a-z])/;
  return re.test(key) || re.test(label);
}

function matchCheckText(text) {
  if (!text) return null;
  if (/https|ssl|tls|(?:^|[^a-z])cert(?:ificate)?(?:$|[^a-z])/.test(text)) return 'hosting';
  if (/domain|dns|e-?mail|(?:^|[^a-z])mail(?:$|[^a-z])|(?:^|[^a-z])mx(?:$|[^a-z])/.test(text)) return 'hosting';
  if (/repo|github|(?:^|[^a-z])git(?:$|[^a-z])|(?:^|[^a-z])code(?:$|[^a-z])/.test(text)) return 'code';
  if (/preview|staging|deploy|publish/.test(text)) return 'preview';
  if (/hosting|(?:^|[^a-z])host(?:$|[^a-z])|cloudflare/.test(text)) return 'hosting';
  return null;
}

/**
 * Map a project.setup.checks entry onto its matching 5-station world key,
 * or null if the check does not correspond to a mapped infrastructure station.
 */
export function stationForCheck(check) {
  if (!check || typeof check !== 'object') return null;
  const key = typeof check.key === 'string' ? check.key.trim().toLowerCase() : '';
  const label = typeof check.label === 'string' ? check.label.trim().toLowerCase() : '';

  if (key && Object.prototype.hasOwnProperty.call(EXACT_CHECK_STATION, key)) {
    return EXACT_CHECK_STATION[key];
  }
  return matchCheckText(key) ?? matchCheckText(label);
}

/** A check's usable state, or null when the entry or its state should be skipped. */
function usableCheckState(check) {
  if (!check || typeof check !== 'object') return null;
  const state = typeof check.state === 'string' ? check.state.trim().toLowerCase() : '';
  if (!state || state === 'unknown') return null;
  return state;
}

/** The checked-at field of a setup check, whichever spelling the API used. */
function checkTimestampOf(check) {
  return check.checked_at ?? check.checkedAt ?? check.at ?? check.updated_at ?? check.updatedAt ?? check.updated ?? null;
}

/** checkedAt + its localized "Checked {time}" line, both null when unknown. */
function checkTimeTexts(check, t, nowMs) {
  const checkedAt = normalizeTimestampMs(checkTimestampOf(check));
  if (checkedAt === null) {
    return { checkedAt: null, checkedText: null };
  }
  const rel = formatDeployTime(checkedAt, nowMs);
  return { checkedAt, checkedText: rel ? tx(t, 'world.check.checkedAt', 'Checked {time}', { time: rel }) : null };
}

/** owner + localized owner label + "Who: …" line for a setup check. */
function checkOwnerLabel(check, t) {
  const owner = check.owner === 'you' || check.owner === 'us' ? check.owner : null;
  const ownerLabel =
    owner === 'you'
      ? tx(t, 'world.check.owner.you', 'You')
      : owner === 'us'
        ? tx(t, 'world.check.owner.us', 'PTech')
        : null;
  const whoText = ownerLabel ? tx(t, 'world.check.who', 'Who: {who}', { who: ownerLabel }) : null;
  return { owner, ownerLabel, whoText };
}

/** One normalized setup-check entry, ready to attach to its station. */
function normalizeCheck(check, state, stationKey, t, nowMs) {
  const ownerInfo = checkOwnerLabel(check, t);
  const times = checkTimeTexts(check, t, nowMs);
  return {
    key: cleanString(check.key) ?? stationKey,
    label: cleanString(check.label) ?? cleanString(check.key) ?? stationKey,
    detail: cleanString(check.detail) ?? '',
    state,
    owner: ownerInfo.owner,
    ownerLabel: ownerInfo.ownerLabel,
    whoText: ownerInfo.whoText,
    blocking: Boolean(check.blocking),
    checkedAt: times.checkedAt,
    checkedText: times.checkedText,
  };
}

function normalizeSetupChecks(project, t, nowMs) {
  const byStation = new Map();
  const raw = project?.setup?.checks;
  if (!Array.isArray(raw)) return byStation;

  for (const check of raw) {
    const state = usableCheckState(check);
    const stationKey = stationForCheck(check);
    if (!state || !stationKey) continue;

    if (!byStation.has(stationKey)) byStation.set(stationKey, []);
    byStation.get(stationKey).push(normalizeCheck(check, state, stationKey, t, nowMs));
  }

  return byStation;
}

/** HTTPS metadata upgrade for hosting on an explicit ready ssl/https check, else null. */
function httpsMetaFor(station, readyHttpsCheck, t) {
  if (station.key !== 'hosting' || !readyHttpsCheck) return null;
  if (station.meta?.httpsVerified) return null;
  return {
    ...station.meta,
    httpsVerified: true,
    httpsVerifiedByCheck: true,
    httpsText: tx(t, 'world.https.state.ok', 'Locked with HTTPS'),
  };
}

/** Station overlaid with a pending check: warn unless already bad/active. */
function stationWithPendingCheck(station, pendingCheck, meta, checks) {
  let { state, stateText, shortStatus } = station;
  if (state !== 'bad' && state !== 'active') {
    const wasEmpty = state === 'off' || state === 'unknown';
    state = 'warn';
    if (wasEmpty && pendingCheck.label) {
      stateText = pendingCheck.label;
      shortStatus = pendingCheck.label;
    }
  }
  return { ...station, state, stateText, shortStatus, meta, checks };
}

/** Station overlaid with a ready domain check (hosting only, unknown → ok), else unchanged. */
function stationWithDomainReady(station, readyDomainCheck, meta, checks, t) {
  if (station.key !== 'hosting' || !readyDomainCheck || station.state !== 'unknown') {
    return { ...station, state: station.state, stateText: station.stateText, shortStatus: station.shortStatus, meta, checks };
  }
  const nextAddr = readyDomainCheck.detail || tx(t, 'world.domain.state.checkReady', 'Domain ready');
  return {
    ...station,
    state: 'ok',
    stateText: nextAddr,
    shortStatus: station.shortStatus,
    meta: { ...meta, addressText: nextAddr, verifiedByCheck: true },
    checks,
  };
}

function applyStationChecks(station, mappedChecks, t) {
  const checks = Array.isArray(mappedChecks) ? mappedChecks : [];
  if (checks.length === 0) {
    return { ...station, checks: [] };
  }

  const pendingCheck = checks.find((c) => c.state === 'pending');
  const readyHttpsCheck = checks.find((c) => c.state === 'ready' && isHttpsCheck(c));
  const readyDomainCheck = checks.find((c) => c.state === 'ready' && isDomainCheck(c));

  const meta = httpsMetaFor(station, readyHttpsCheck, t) ?? station.meta;
  if (pendingCheck) {
    return stationWithPendingCheck(station, pendingCheck, meta, checks);
  }
  return stationWithDomainReady(station, readyDomainCheck, meta, checks, t);
}

/* ————— site & deploy facts shared by the 5 station views ————— */

/** Latest deploy facts: status word, publish time, and whether any deploy exists. */
const DEPLOY_FAILED_STATUSES = Object.freeze(['failed', 'error', 'canceled', 'cancelled']);
const DEPLOY_BUILDING_STATUSES = Object.freeze(['building', 'running', 'deploying', 'pending', 'queued', 'in_progress']);

function deployContextOf(deploys, now) {
  const latest = latestDeployOf(deploys);
  if (!latest) {
    return { status: '', time: null, hasDeploys: false, failed: false, building: false };
  }
  const status = String(latest.status ?? latest.state ?? '').toLowerCase();
  return {
    status,
    time: formatDeployTime(deployTimeOf(latest), now),
    hasDeploys: true,
    failed: DEPLOY_FAILED_STATUSES.includes(status),
    building: DEPLOY_BUILDING_STATUSES.includes(status),
  };
}

/** Site lifecycle flags; all false when there is no site at all. */
function siteFlagsOf(site) {
  if (!site) {
    return { ready: false, failed: false, building: false };
  }
  const ready = site.state === 'ready';
  const failed = site.state === 'failed';
  return { ready, failed, building: Boolean(!ready && !failed) };
}

/** The site's preview/production deploy ids, cleaned. */
function previewDeployPair(site) {
  return {
    preview: cleanString(site?.previewDeploy),
    production: cleanString(site?.productionDeploy),
  };
}

function isPreviewAhead(flags, deploys) {
  return Boolean(flags.ready && deploys.preview && deploys.preview !== deploys.production);
}

function previewUrlOf(site) {
  return safeHref(site?.previewUrl) ?? safeHref(site?.cloudflare?.previewUrl);
}

function liveUrlOf(addr) {
  return safeHref(addr.raw) ?? (addr.hostname ? `https://${addr.hostname}` : null);
}

/* ————— hosting view (live site: domain + https + provider) ————— */

/** Provider label and kind for the hosting station. */
function hostingIdentityOf(site, t) {
  const isCloudflare = site?.host === 'cloudflare';
  return {
    hostLabel: isCloudflare
      ? tx(t, 'world.hosting.host.cloudflare', 'Cloudflare (your account)')
      : tx(t, 'world.hosting.host.ptech', 'PTech hosting'),
    hostKind: site ? (isCloudflare ? 'cloudflare' : 'ptech') : null,
  };
}

/** Honest HTTPS line: only an explicit https:// + ready site counts as verified. */
function httpsTextFor(site, addr, httpsVerified, flags, t) {
  if (httpsVerified) {
    return tx(t, 'world.https.state.ok', 'Locked with HTTPS');
  }
  if (!site) {
    return tx(t, 'world.https.state.noSite', 'Unknown — no live site yet');
  }
  if (flags.failed) {
    return tx(t, 'world.https.state.failed', 'Unknown — site is not live');
  }
  if (!flags.ready) {
    return tx(t, 'world.https.state.waiting', 'Unknown — checked once live');
  }
  if (addr.hasExplicitHttp) {
    return tx(t, 'world.https.state.http', 'Unknown — address is not HTTPS');
  }
  return tx(t, 'world.https.state.unverified', 'Unknown — HTTPS address not reported');
}

/** Hosting state/address/short from the site's lifecycle: failed, live, unknown or setting up. */
function hostingStateFor(site, addr, hostLabel, previewAhead, flags, t) {
  if (!site) {
    return {
      state: 'off',
      addressText: tx(t, 'world.domain.state.off', 'Not connected yet'),
      hostingText: tx(t, 'world.hosting.state.none', 'No hosting set up yet'),
      short: tx(t, 'world.hosting.short.none', 'Not live'),
    };
  }
  if (flags.failed) {
    return {
      state: 'bad',
      addressText: addr.hostname
        ? tx(t, 'world.domain.state.failedHost', 'Setup stopped for {host}', { host: addr.hostname })
        : tx(t, 'world.domain.state.failed', 'Address setup stopped'),
      hostingText: tx(t, 'world.hosting.state.failed', '{host} — setup stopped', { host: hostLabel }),
      short: tx(t, 'world.hosting.short.failed', 'Setup stopped'),
    };
  }
  if (flags.ready && addr.hostname) {
    return {
      state: 'ok',
      addressText: tx(t, 'world.domain.state.live', 'Live at {host}', { host: addr.hostname }),
      hostingText: previewAhead
        ? tx(t, 'world.hosting.state.livePreview', 'Live at {addr} · {host} (preview ahead)', {
            addr: addr.hostname,
            host: hostLabel,
          })
        : tx(t, 'world.hosting.state.live', 'Live at {addr} · {host}', {
            addr: addr.hostname,
            host: hostLabel,
          }),
      short: addr.hostname,
    };
  }
  if (flags.ready) {
    return {
      state: 'unknown',
      addressText: tx(t, 'world.domain.state.missing', 'No web address reported yet'),
      hostingText: tx(t, 'world.hosting.state.noAddr', 'On {host} — no web address reported yet', { host: hostLabel }),
      short: tx(t, 'world.hosting.short.unknown', 'Address unknown'),
    };
  }
  return {
    state: 'active',
    addressText: addr.hostname
      ? tx(t, 'world.domain.state.settingUpHost', 'Setting up {host}', { host: addr.hostname })
      : tx(t, 'world.domain.state.settingUp', 'Setting up your web address'),
    hostingText: tx(t, 'world.hosting.state.building', 'Setting up on {host}', { host: hostLabel }),
    short: tx(t, 'world.hosting.short.building', 'Setting up…'),
  };
}

function hostingViewFor(site, addr, flags, previewAhead, t) {
  const identity = hostingIdentityOf(site, t);
  const httpsVerified = flags.ready && addr.hasExplicitHttps;
  return {
    ...identity,
    httpsVerified,
    httpsText: httpsTextFor(site, addr, httpsVerified, flags, t),
    ...hostingStateFor(site, addr, identity.hostLabel, previewAhead, flags, t),
  };
}

/* ————— preview view (build/publish pipeline) ————— */

/** Deploy- or site-level trouble that overrides the readiness verdict, else null. */
function previewIssueFor(deploy, site, flags, t) {
  if (deploy.failed) {
    return {
      state: 'bad',
      text: deploy.time
        ? tx(t, 'world.deploy.state.failedAt', 'Last publish failed ({time})', { time: deploy.time })
        : tx(t, 'world.deploy.state.failed', 'Last publish failed'),
      short: tx(t, 'world.preview.short.failed', 'Publish failed'),
    };
  }
  if (deploy.building) {
    return {
      state: 'active',
      text: tx(t, 'world.deploy.state.building', 'Publishing update now'),
      short: tx(t, 'world.preview.short.publishing', 'Publishing…'),
    };
  }
  if (site && flags.failed) {
    return {
      state: 'bad',
      text: tx(t, 'world.preview.state.failed', 'Preview paused — site setup stopped'),
      short: tx(t, 'world.preview.short.paused', 'Paused'),
    };
  }
  if (site && flags.building) {
    return {
      state: 'active',
      text: tx(t, 'world.preview.state.building', 'Setting up preview'),
      short: tx(t, 'world.preview.short.building', 'Building…'),
    };
  }
  return null;
}

/** Preview verdict once no issue applies: ahead (warn), matching live (ok), or off. */
function previewReadinessFor(site, previewDeploy, previewAhead, drift, deployTime, t) {
  if (!site || !previewDeploy) {
    return {
      state: 'off',
      text: tx(t, 'world.preview.state.off', 'No preview yet'),
      short: tx(t, 'world.preview.short.off', 'No preview'),
    };
  }
  if (previewAhead) {
    return {
      state: 'warn',
      text: drift
        ? drift.text
        : tx(t, 'world.preview.state.ahead', 'A newer version is waiting to be published'),
      short: drift
        ? tx(t, 'world.preview.short.unshipped', '{n} unshipped', { n: drift.count })
        : tx(t, 'world.preview.short.ahead', 'Ready to publish'),
    };
  }
  return {
    state: 'ok',
    text: deployTime
      ? tx(t, 'world.preview.state.okAt', 'Matches live · published {time}', { time: deployTime })
      : tx(t, 'world.preview.state.ok', 'Matches your live site'),
    short: tx(t, 'world.preview.short.ok', 'Matches live'),
  };
}

function previewViewFor(world) {
  const issue = previewIssueFor(world.deploy, world.site, world.flags, world.t);
  if (issue) return issue;
  return previewReadinessFor(
    world.site,
    world.deployPair.preview,
    world.previewAhead,
    world.drift,
    world.deploy.time,
    world.t,
  );
}

/* ————— code view (repository connection) ————— */

/** Repository connection facts: slug, url, error and wanted flag (camel+snake). */
function repoConnectionOf(project) {
  return {
    slug: shortRepo(project?.repo),
    url: safeHref(project?.repo),
    error: cleanString(project?.repoError) ?? cleanString(project?.repo_error),
    wanted: Boolean(project?.repoWanted || project?.repo_wanted),
  };
}

function codeViewFor(project, t) {
  const repo = repoConnectionOf(project);
  const isNewKind = project?.kind === 'new';
  let state = 'off';
  let text = tx(t, 'world.code.state.missing', 'Not connected yet');
  let short = tx(t, 'world.code.short.missing', 'Not linked');
  if (repo.error) {
    state = 'bad';
    text = tx(t, 'world.code.state.error', 'Connection problem — needs attention');
    short = tx(t, 'world.code.short.error', 'Connection error');
  } else if (repo.slug) {
    state = 'ok';
    text = tx(t, 'world.code.state.connected', 'Connected: {repo}', { repo: repo.slug });
    short = repo.slug;
  } else if (repo.wanted) {
    state = 'active';
    text = tx(t, 'world.code.state.settingUp', 'Setting up your code repository');
    short = tx(t, 'world.code.short.settingUp', 'Setting up…');
  } else if (isNewKind) {
    state = 'ok';
    text = tx(t, 'world.code.state.ptech', 'Kept by PTech');
    short = tx(t, 'world.code.short.ptech', 'Kept by PTech');
  }
  return {
    state,
    text,
    short,
    slug: repo.slug,
    url: repo.url,
    keptByPTech: !repo.slug && !repo.error && isNewKind,
  };
}

/* ————— agent view (builder + human review) ————— */

function agentShortFor(stalled, inProgressCount, inReviewCount, t) {
  if (stalled > 0) {
    return tx(t, 'world.agent.short.stalled', '{n} stalled', { n: stalled });
  }
  if (inProgressCount > 0) {
    return tx(t, 'world.agent.short.building', 'Building {n}', { n: inProgressCount });
  }
  return tx(t, 'world.agent.short.review', '{n} in review', { n: inReviewCount });
}

function agentTextFor(inProgressCount, inReviewCount, t) {
  const workingCount = inProgressCount + inReviewCount;
  if (inProgressCount > 0 && inReviewCount > 0) {
    return tx(
      t,
      'world.agent.state.both',
      'Working on {count} requests ({building} building, {review} in review)',
      { count: workingCount, building: inProgressCount, review: inReviewCount },
    );
  }
  if (inReviewCount > 0) {
    return inReviewCount === 1
      ? tx(t, 'world.agent.state.reviewOne', '1 request in human review')
      : tx(t, 'world.agent.state.reviewMany', '{count} requests in human review', { count: inReviewCount });
  }
  return inProgressCount === 1
    ? tx(t, 'world.agent.state.buildOne', 'Building 1 request')
    : tx(t, 'world.agent.state.buildMany', 'Building {count} requests', { count: inProgressCount });
}

function agentViewFor(projectTickets, opCounts, t) {
  const inProgressCount = projectTickets.filter((tk) => tk.status === 'in_progress').length;
  const inReviewCount = projectTickets.filter((tk) => tk.status === 'review').length;
  const workingCount = inProgressCount + inReviewCount;
  if (workingCount === 0) {
    return {
      state: 'off',
      text: tx(t, 'world.agent.state.idle', 'Standing by — no active build'),
      short: tx(t, 'world.agent.short.idle', 'Idle'),
      inProgressCount,
      inReviewCount,
      workingCount,
    };
  }
  return {
    state: opCounts.stalled > 0 ? 'bad' : inProgressCount > 0 ? 'active' : 'warn',
    text: agentTextFor(inProgressCount, inReviewCount, t),
    short: agentShortFor(opCounts.stalled, inProgressCount, inReviewCount, t),
    inProgressCount,
    inReviewCount,
    workingCount,
  };
}

/* ————— request view (inbox) ————— */

function requestTextFor(openCount, t) {
  if (openCount === 0) {
    return tx(t, 'world.request.state.none', 'No open requests');
  }
  if (openCount === 1) {
    return tx(t, 'world.request.state.one', '1 open request');
  }
  return tx(t, 'world.request.state.many', '{count} open requests', { count: openCount });
}

function requestShortFor(openCount, needsCount, t) {
  if (needsCount > 0) {
    return tx(t, 'world.request.short.needs', '{n} {verb} you', { n: needsCount, verb: needsCount === 1 ? 'needs' : 'need' });
  }
  if (openCount > 0) {
    return tx(t, 'world.request.short.open', '{n} open', { n: openCount });
  }
  return tx(t, 'world.request.short.none', 'Clear');
}

function requestViewFor(projectTickets, opCounts, t) {
  const openCount = projectTickets.filter((tk) => OPEN_TICKET_STATUSES.has(tk.status)).length;
  const proposedCount = projectTickets.filter(
    (tk) => OPEN_TICKET_STATUSES.has(tk.status) && (tk.proposed === 1 || tk.proposed === true),
  ).length;
  const needsCount = opCounts.needsYou ?? 0;
  return {
    state: needsCount > 0 ? 'warn' : openCount > 0 ? 'ok' : 'off',
    text: requestTextFor(openCount, t),
    short: requestShortFor(openCount, needsCount, t),
    openCount,
    proposedCount,
    needsCount,
  };
}

/* ————— station literals assembled from the views ————— */

function houseRulesCountOf(project) {
  if (Array.isArray(project?.houseRules)) return project.houseRules.length;
  return 0;
}

function requestStation(view, world) {
  return {
    key: 'request',
    title: tx(world.t, 'world.request.title', 'Requests'),
    shortLabel: tx(world.t, 'world.request.short', 'Requests'),
    shortStatus: view.short,
    explain: tx(
      world.t,
      'world.request.explain',
      'Open client and internal work waiting for triage, build, or review.',
    ),
    state: view.state,
    stateText: view.text,
    x: STATION_POSITIONS.request.x,
    y: STATION_POSITIONS.request.y,
    meta: {
      count: view.openCount,
      needsYou: world.opCounts.needsYou,
      stalled: world.opCounts.stalled,
      newCount: world.opCounts.newCount,
      reviewCount: world.opCounts.reviewCount,
      proposedCount: view.proposedCount,
      watchmenEnabled: watchmanLoopEnabled(world.project),
    },
  };
}

function agentStation(view, world) {
  return {
    key: 'agent',
    title: tx(world.t, 'world.agent.title', 'Builder & review'),
    shortLabel: tx(world.t, 'world.agent.short', 'Builder'),
    shortStatus: view.short,
    explain: tx(
      world.t,
      'world.agent.explain',
      'AI agent builds and human review before changes reach preview.',
    ),
    state: view.state,
    stateText: view.text,
    x: STATION_POSITIONS.agent.x,
    y: STATION_POSITIONS.agent.y,
    meta: {
      count: view.workingCount,
      inProgress: view.inProgressCount,
      inReview: view.inReviewCount,
      needsYou: world.opCounts.needsYou,
      stalled: world.opCounts.stalled,
      houseRulesCount: houseRulesCountOf(world.project),
    },
  };
}

function codeStation(view, world) {
  return {
    key: 'code',
    title: tx(world.t, 'world.code.title', 'Code repository'),
    shortLabel: tx(world.t, 'world.code.short', 'Code'),
    shortStatus: view.short,
    explain: tx(
      world.t,
      'world.code.explain',
      'Versioned repository and GitHub connection holding every change.',
    ),
    state: view.state,
    stateText: view.text,
    x: STATION_POSITIONS.code.x,
    y: STATION_POSITIONS.code.y,
    meta: {
      repoSlug: view.slug,
      repoUrl: view.url,
      keptByPTech: view.keptByPTech,
    },
  };
}

function previewStation(view, world) {
  return {
    key: 'preview',
    title: tx(world.t, 'world.preview.title', 'Preview & publish'),
    shortLabel: tx(world.t, 'world.preview.short', 'Preview'),
    shortStatus: view.short,
    explain: tx(
      world.t,
      'world.preview.explain',
      'Private staging copy where builds are verified before publishing live.',
    ),
    state: view.state,
    stateText: view.text,
    x: STATION_POSITIONS.preview.x,
    y: STATION_POSITIONS.preview.y,
    meta: {
      ahead: world.previewAhead,
      previewDeploy: world.deployPair.preview,
      productionDeploy: world.deployPair.production,
      previewUrl: world.previewUrl,
      deployTime: world.deploy.time,
      hasDeploys: world.deploy.hasDeploys,
      driftCount: world.drift?.count ?? 0,
    },
  };
}

function hostingStation(view, world) {
  return {
    key: 'hosting',
    title: tx(world.t, 'world.hosting.title', 'Live site'),
    shortLabel: tx(world.t, 'world.hosting.short', 'Live site'),
    shortStatus: view.short,
    explain: tx(
      world.t,
      'world.hosting.explain',
      'Production web address, HTTPS connection, and hosting provider.',
    ),
    state: view.state,
    stateText: view.hostingText,
    x: STATION_POSITIONS.hosting.x,
    y: STATION_POSITIONS.hosting.y,
    meta: {
      hostLabel: view.hostLabel,
      hostKind: view.hostKind,
      hostname: world.addr.hostname,
      url: world.addr.raw,
      liveUrl: world.liveUrl,
      addressText: view.addressText,
      httpsVerified: view.httpsVerified,
      httpsText: view.httpsText,
      previewAhead: world.previewAhead,
      deployTime: world.deploy.time,
    },
  };
}

/**
 * Derive the 5 functional world stations from real admin/portal project data.
 *
 * Returns an array of:
 *   { key, title, shortLabel, shortStatus, explain, state, stateText, x, y, meta, checks }
 * where state is one of: 'ok' | 'active' | 'warn' | 'bad' | 'off' | 'unknown'.
 * Only genuinely running/building processes use state === 'active'.
 */
export function stationsFor({ project = null, sites = [], tickets = undefined, deploys = null, t = (k) => k, now } = {}) {
  const site = pickSite(project, sites);
  const addr = extractAddress(site);
  const flags = siteFlagsOf(site);
  const deploy = deployContextOf(deploys, now);
  const projectTickets = filterProjectTickets(project, tickets ?? []);
  const opCounts = operatorTicketCounts(project, tickets, now);
  const checksByStation = normalizeSetupChecks(project, t, now);
  const deployPair = previewDeployPair(site);
  const previewAhead = isPreviewAhead(flags, deployPair);
  const drift = unshippedPreview({ project, sites, deploys, tickets: tickets ?? [], t, now });

  const world = {
    project,
    t,
    site,
    addr,
    flags,
    deploy,
    deployPair,
    previewAhead,
    drift,
    liveUrl: liveUrlOf(addr),
    previewUrl: previewUrlOf(site),
    opCounts,
  };

  const requestView = requestViewFor(projectTickets, opCounts, t);
  const agentView = agentViewFor(projectTickets, opCounts, t);
  const codeView = codeViewFor(project, t);
  const previewView = previewViewFor(world);
  const hostingView = hostingViewFor(site, addr, flags, previewAhead, t);

  return [
    requestStation(requestView, world),
    agentStation(agentView, world),
    codeStation(codeView, world),
    previewStation(previewView, world),
    hostingStation(hostingView, world),
  ].map((station) =>
    applyStationChecks(station, checksByStation.get(station.key) ?? [], t),
  );
}

/** Whether the project's standing watchmen loop proposals back into the request inbox. */
export function watchmanLoopEnabled(project) {
  return Boolean(project?.watchmen?.enabled);
}

/* ————— connecting cables/roads ————— */

const HOSTING_CONNECTED_STATES = Object.freeze(['ok', 'active', 'warn']);
const PREVIEW_LIVE_STATES = Object.freeze(['ok', 'warn', 'active']);

/** Station state lookup over a stations array ('off' when missing). */
function stationStateMap(stations) {
  const byKey = Object.fromEntries((stations ?? []).map((s) => [s.key, s]));
  return (k) => byKey[k]?.state ?? 'off';
}

/**
 * Derive the connecting isometric cables/roads showing both flows:
 *   visitor → hosting
 *   request → agent → code → preview → hosting
 */
export function cablesFor(stations) {
  const st = stationStateMap(stations);
  const hosting = st('hosting');
  const preview = st('preview');
  const agent = st('agent');
  const code = st('code');
  const request = st('request');
  const liveSite = hosting === 'ok';
  const buildingSite = hosting === 'active';
  const previewActive = preview === 'active';
  const previewLive = PREVIEW_LIVE_STATES.includes(preview);

  return [
    {
      id: 'visitor-hosting',
      from: 'visitor',
      to: 'hosting',
      flow: 'visitor',
      points: [
        [VISITOR_POS.x, VISITOR_POS.y],
        [STATION_POSITIONS.hosting.x, STATION_POSITIONS.hosting.y],
      ],
      active: buildingSite,
      connected: HOSTING_CONNECTED_STATES.includes(hosting),
    },
    {
      id: 'request-agent',
      from: 'request',
      to: 'agent',
      flow: 'build',
      points: [
        [STATION_POSITIONS.request.x, STATION_POSITIONS.request.y],
        [STATION_POSITIONS.agent.x, STATION_POSITIONS.agent.y],
      ],
      active: agent === 'active',
      connected: request !== 'off' || agent !== 'off',
    },
    {
      id: 'agent-code',
      from: 'agent',
      to: 'code',
      flow: 'build',
      points: [
        [STATION_POSITIONS.agent.x, STATION_POSITIONS.agent.y],
        [STATION_POSITIONS.code.x, STATION_POSITIONS.code.y],
      ],
      active: agent === 'active',
      connected: code === 'ok' || agent !== 'off',
    },
    {
      id: 'code-preview',
      from: 'code',
      to: 'preview',
      flow: 'build',
      points: [
        [STATION_POSITIONS.code.x, STATION_POSITIONS.code.y],
        [STATION_POSITIONS.preview.x, STATION_POSITIONS.preview.y],
      ],
      active: previewActive || buildingSite,
      connected: code === 'ok' && preview !== 'off',
    },
    {
      id: 'preview-hosting',
      from: 'preview',
      to: 'hosting',
      flow: 'build',
      points: [
        [STATION_POSITIONS.preview.x, STATION_POSITIONS.preview.y],
        [STATION_POSITIONS.hosting.x, STATION_POSITIONS.hosting.y],
      ],
      active: previewActive || buildingSite,
      connected: liveSite || previewLive,
    },
  ];
}

/* ————— request journey trace (ticket status → 5 workshop stations) ————— */

export const JOURNEY_STATION_KEYS = Object.freeze([
  'request',
  'agent',
  'code',
  'preview',
  'hosting',
]);

const JOURNEY_CABLE_IDS = Object.freeze([
  'request-agent',
  'agent-code',
  'code-preview',
  'preview-hosting',
]);

const JOURNEY_PLANS = Object.freeze({
  new: { current: 'request', reached: 0 },
  approved: { current: 'request', reached: 0 },
  declined: { current: 'request', reached: 0 },
  in_progress: { current: 'agent', reached: 1 },
  review: { current: 'preview', reached: 3 },
  done: { current: 'hosting', reached: 4 },
});

const JOURNEY_STATUS_SENTENCE = Object.freeze({
  new: ['world.journey.status.new', 'waiting for approval'],
  approved: ['world.journey.status.approved', 'approved, waiting for the builder'],
  in_progress: ['world.journey.status.in_progress', 'being built now'],
  review: ['world.journey.status.review', 'ready for review on the preview'],
  done: ['world.journey.status.done', 'live on your site'],
  declined: ['world.journey.status.declined', 'declined'],
});

function humanReviewMinutes(rawSeconds) {
  const s = Number(rawSeconds);
  if (!Number.isFinite(s) || s <= 0) return 0;
  return Math.max(1, Math.ceil(s / 60));
}

function receiptMoney(cents) {
  const dollars = cents / 100;
  return `$${Number.isInteger(dollars) ? String(dollars) : dollars.toFixed(2)}`;
}

/** The site's primary production URL for a journey link, https-prefixed when bare. */
function journeySiteRaw(site) {
  return cleanString(site?.customDomain) ?? cleanString(site?.productionUrl) ?? cleanString(site?.cloudflare?.productionUrl) ?? cleanString(site?.url);
}

function journeySiteUrl(site) {
  const raw = journeySiteRaw(site);
  if (!raw) return null;
  return /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
}

/** Station keys marked current/reached/ahead for the ticket's journey plan. */
function journeyStations(plan) {
  const stations = {};
  const at = JOURNEY_STATION_KEYS.indexOf(plan.current);
  JOURNEY_STATION_KEYS.forEach((key, idx) => {
    stations[key] = key === plan.current ? 'current' : idx < at ? 'reached' : 'ahead';
  });
  return stations;
}

/** "Asked via {app} {when} → {status sentence} · {min} min of human review". */
function journeySentence(ticket, t, now) {
  const askedBits = [tx(t, 'world.journey.asked', 'Asked')];
  const app = cleanString(ticket.assistant_app);
  if (app) askedBits.push(tx(t, 'world.journey.via', 'via {app}', { app }));
  const askedWhen = formatDeployTime(ticket.created_at, now);
  if (askedWhen) askedBits.push(askedWhen);

  const [tailKey, tailDefault] = JOURNEY_STATUS_SENTENCE[ticket.status];
  let sentence = `${askedBits.join(' ')} → ${tx(t, tailKey, tailDefault)}`;

  const minutes = humanReviewMinutes(ticket.human_seconds);
  if (minutes > 0) {
    sentence = `${sentence} · ${tx(t, 'world.journey.human', '{min} min of human review', { min: minutes })}`;
  }
  return sentence;
}

function journeyPreviewUrl(site) {
  return cleanString(site?.previewUrl) ?? cleanString(site?.cloudflare?.previewUrl) ?? null;
}

export function journeyFor(ticket, { sites = [], t = (k) => k, now } = {}) {
  if (!ticket || typeof ticket !== 'object') return null;
  const plan = JOURNEY_PLANS[ticket.status];
  if (!plan) return null;

  const site = pickSite(null, sites);
  return {
    ticketId: ticket.id ?? null,
    status: ticket.status,
    stations: journeyStations(plan),
    currentKey: plan.current,
    activeCableIds: JOURNEY_CABLE_IDS.slice(0, JOURNEY_STATION_KEYS.indexOf(plan.current)),
    sentence: journeySentence(ticket, t, now),
    previewUrl: journeyPreviewUrl(site),
    siteUrl: journeySiteUrl(site),
  };
}

function ticketStamp(ticket) {
  return normalizeTimestampMs(ticket?.updated_at) ?? normalizeTimestampMs(ticket?.created_at) ?? 0;
}

function sameTicketId(a, b) {
  if (a === null || a === undefined || b === null || b === undefined) return false;
  return String(a) === String(b);
}

function latestTickets(project, tickets, limit = Infinity) {
  const sorted = [...filterProjectTickets(project, tickets)]
    .filter(Boolean)
    .sort((a, b) => ticketStamp(b) - ticketStamp(a));
  return Number.isFinite(limit) ? sorted.slice(0, Math.max(0, limit)) : sorted;
}

export function defaultJourneyTicket(project, tickets) {
  const open = filterProjectTickets(project, tickets).filter((tk) => OPEN_TICKET_STATUSES.has(tk?.status));
  if (open.length === 0) return null;
  return open.reduce((best, tk) => (ticketStamp(tk) > ticketStamp(best) ? tk : best), open[0]);
}

export function journeyPillTickets(project, tickets, { limit = 5, ensure = null } = {}) {
  const sorted = latestTickets(project, tickets);
  const pills = sorted.slice(0, Math.max(0, limit));
  if (ensure !== null && ensure !== undefined && !pills.some((tk) => sameTicketId(tk.id, ensure.id))) {
    const missing = sorted.find((tk) => sameTicketId(tk.id, ensure.id));
    if (missing) {
      if (pills.length < Math.max(0, limit)) pills.push(missing);
      else if (pills.length > 0) pills[pills.length - 1] = missing;
    }
  }
  return pills;
}

export function requestReceipts(project, tickets, { t = (k) => k, now, limit = 3 } = {}) {
  return latestTickets(project, tickets, limit)
    .map((tk) => {
      const app = cleanString(tk.assistant_app);
      const when = formatDeployTime(tk.updated_at ?? tk.created_at, now);
      const id = tk.id ?? null;
      return {
        id,
        title: cleanString(tk.title) ?? (id !== null ? `#${id}` : null),
        via: app ? tx(t, 'world.journey.via', 'via {app}', { app }) : null,
        whenText: when,
      };
    })
    .filter((r) => r.id !== null && r.title);
}

export function agentReceipt(project, tickets, { t = (k) => k } = {}) {
  const eligible = filterProjectTickets(project, tickets).filter(
    (tk) => tk && (tk.status === 'done' || tk.status === 'review'),
  );
  if (eligible.length === 0) return null;
  const latest = eligible.reduce((best, tk) => (ticketStamp(tk) > ticketStamp(best) ? tk : best), eligible[0]);

  const parts = [tx(t, 'world.journey.receipt.built', 'AI built the change')];
  const minutes = humanReviewMinutes(latest.human_seconds);
  if (minutes > 0) {
    parts.push(tx(t, 'world.journey.receipt.human', '{min} min human review', { min: minutes }));
  }
  const rawPrice = latest.price_cents;
  const cents = Number(rawPrice);
  if (
    rawPrice !== null &&
    rawPrice !== undefined &&
    String(rawPrice).trim() !== '' &&
    Number.isFinite(cents) &&
    cents >= 0
  ) {
    parts.push(receiptMoney(cents));
  }
  return parts.join(' · ');
}

/* ————— unshipped preview: what is on the preview and not live yet ————— */

function spanShort(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 3600) return `${Math.max(1, Math.floor(s / 60))}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

/** The site whose preview/live pair defines the drift window, or null when there is none. */
function unshippedWindowSite(site) {
  if (!site || site.state !== 'ready' || !site.previewDeploy) return null;
  if (site.productionDeploy && String(site.previewDeploy) === String(site.productionDeploy)) return null;
  return site;
}

/** Deploys with a usable id, newest first. */
function unshippedDeployList(deploys) {
  if (!Array.isArray(deploys)) return [];
  return deploys.filter((d) => d && d.id !== undefined && d.id !== null);
}

/** The preview deploy and the live deploy it must be compared with, or null. */
function deployWindowOf(site, list) {
  const preview = list.find((d) => String(d.id) === String(site.previewDeploy));
  if (!preview) return null;
  const live = site.productionDeploy ? list.find((d) => String(d.id) === String(site.productionDeploy)) : null;
  if (site.productionDeploy && !live) return null;
  return { preview, live };
}

/** A deploy's created_at as epoch ms (0 when absent). */
function deployCreatedMs(d) {
  return normalizeTimestampMs(d?.created_at) ?? 0;
}

/** Tickets by String(id), for titling deploy rows. */
function ticketMapOf(tickets) {
  const list = Array.isArray(tickets) ? tickets : [];
  return new Map(list.filter(Boolean).map((tk) => [String(tk.id), tk]));
}

/** Row age text ("5m"), or null when the deploy has no timestamp. */
function driftAgeOf(d, nowMs) {
  const stamp = deployCreatedMs(d);
  return stamp ? spanShort(nowMs - stamp) : null;
}

/** One drift row: ticket-titled when the deploy belongs to one, else a direct update. */
function driftItemOf(d, byTicket, t, nowMs) {
  const hasTicket = d.ticket_id !== null && d.ticket_id !== undefined;
  if (!hasTicket) {
    return {
      key: `d:${d.id}`,
      ticketId: null,
      title: tx(t, 'world.drift.direct', 'Direct site update'),
      stamp: deployCreatedMs(d),
      age: driftAgeOf(d, nowMs),
    };
  }
  const tk = byTicket.get(String(d.ticket_id));
  const title = cleanString(tk?.title) ? `#${d.ticket_id} ${cleanString(tk.title)}` : `#${d.ticket_id}`;
  return {
    key: `t:${d.ticket_id}`,
    ticketId: d.ticket_id,
    title,
    stamp: deployCreatedMs(d),
    age: driftAgeOf(d, nowMs),
  };
}

/** Every deploy strictly after the live one and up to the preview, newest first, deduped. */
function driftItems(list, window, byTicket, t, nowMs) {
  const from = window.live ? deployCreatedMs(window.live) : -Infinity;
  const to = deployCreatedMs(window.preview);
  const seen = new Set();
  const items = [];
  for (const d of [...list].sort((a, b) => deployCreatedMs(b) - deployCreatedMs(a))) {
    const stamp = deployCreatedMs(d);
    if (stamp <= from || stamp > to) continue;
    const item = driftItemOf(d, byTicket, t, nowMs);
    if (seen.has(item.key)) continue;
    seen.add(item.key);
    items.push(item);
  }
  return items;
}

/** The drift rows plus their shared nowMs, or null when nothing is unshipped. */
function driftItemsFor(site, list, tickets, t, now) {
  const window = deployWindowOf(site, list);
  if (!window) return null;
  const nowMs = normalizeTimestampMs(now) ?? Date.now();
  const items = driftItems(list, window, ticketMapOf(tickets), t, nowMs);
  if (!items.length) return null;
  return { items, nowMs };
}

/** The older of two drift rows, preferring one that actually has a stamp. */
function oldestStamped(a, b) {
  if (b.stamp && (!a.stamp || b.stamp < a.stamp)) return b;
  return a;
}

/** Direct updates fold into one "{n} direct site updates" row at the first direct slot. */
function foldDirectItems(items, t) {
  const direct = items.filter((i) => i.ticketId === null);
  if (direct.length <= 1) return items;
  const first = items.indexOf(direct[0]);
  const oldestDirect = direct.reduce(oldestStamped);
  const folded = { ...oldestDirect, key: 'direct', title: tx(t, 'world.drift.directMany', '{n} direct site updates', { n: direct.length }) };
  const rest = items.filter((i) => i.ticketId !== null);
  rest.splice(first, 0, folded);
  return rest;
}

/** "1 change on preview" / "{n} changes on preview". */
function driftCountText(count, t) {
  const one = count === 1;
  return tx(t, one ? 'world.drift.one' : 'world.drift.many', one ? '1 change on preview' : '{n} changes on preview', { n: count });
}

/** "unshipped {age} (since #{id})" / "unshipped {age}", or null when untimed. */
function driftSinceText(oldest, t, nowMs) {
  const age = spanShort(nowMs - oldest.stamp);
  if (oldest.ticketId !== null) {
    return tx(t, 'world.drift.sinceTicket', 'unshipped {age} (since #{id})', { age, id: oldest.ticketId });
  }
  return tx(t, 'world.drift.since', 'unshipped {age}', { age });
}

/** "{count} changes on preview · unshipped {age} …". */
function driftSummary(items, t, nowMs) {
  const parts = [driftCountText(items.length, t)];
  const oldest = items.reduce(oldestStamped);
  if (oldest.stamp) {
    parts.push(driftSinceText(oldest, t, nowMs));
  }
  return parts.join(' · ');
}

export function unshippedPreview({ project = null, sites = [], deploys = null, tickets = [], t = (k) => k, now } = {}) {
  const site = unshippedWindowSite(pickSite(project, sites));
  if (!site) return null;
  const drift = driftItemsFor(site, unshippedDeployList(deploys), tickets, t, now);
  if (!drift) return null;
  return {
    count: drift.items.length,
    text: driftSummary(drift.items, t, drift.nowMs),
    items: foldDirectItems(drift.items, t).map(({ stamp, ...rest }) => rest),
  };
}
