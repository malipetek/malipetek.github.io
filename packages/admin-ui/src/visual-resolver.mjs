/*
 * Which visual a spot shows. One pure function for the portal, the admin
 * workbench and the Worker's emails, so every surface answers the same
 * question the same way: what is relevant to this item, in the form people
 * already recognize? Rules: docs/visual-selection.md.
 *
 * resolveVisual(spot) → { visual, size, data }
 *   visual: one of VISUALS; size: 'small' | 'large' | null (for 'none').
 */

export const VISUALS = [
  'none',
  'identity.screenshot',
  'identity.rack',
  'identity.flow',
  'identity.diagram',
  'identity.monogram',
  'pipeline',
  'stepper',
  'screenshot',
  'screenshot.annotated',
  'before_after',
  'text_diff',
  'diagram.delta',
  'chart',
  'gauge',
  'timeline',
  'strip',
  'status_list',
];

const DAY = 86400;
const MAX_SHOT_AGE = 30 * DAY;
const SMALL_PLACES = new Set(['tile', 'row', 'picker', 'chip', 'strip_cell']);

const out = (visual, size, data = {}) => ({ visual, size: visual === 'none' ? null : size, data });
const none = () => out('none', null);

/**
 * A capture counts only if it is real, newer than the last deploy, at most
 * 30 days old and did not fail. `shot` = { url, createdAt (s), failed? }.
 */
export function usableShot(shot, { lastDeployAt = 0, now = Date.now() / 1000 } = {}) {
  if (!shot || !shot.url || shot.failed) return false;
  const at = Number(shot.createdAt) || 0;
  if (!at) return false;
  if (lastDeployAt && at < lastDeployAt) return false;
  return now - at <= MAX_SHOT_AGE;
}

/* ——— project shape ————————————————————————————————————————— */

const MOBILE_KIND = /\b(mobile|ios|android|app)\b/;
const AUTOMATION_KIND = /automation|integration|workflow|email/;
const BACKEND_KIND = /\b(api|backend|worker|service|server)\b/;

const solutionsOf = (project) =>
  new Set((Array.isArray(project?.solutions) ? project.solutions : []).map((s) => (typeof s === 'string' ? s : s?.id)));
const kindOf = (project) => String(project?.kind || '').toLowerCase();
const hasSolution = (sol, ...ids) => ids.some((id) => sol.has(id));

const looksMobile = (project, kind, sol) =>
  project?.mobile === true || hasSolution(sol, 'mobile-ios', 'mobile-android', 'mobile-cross', 'app-release') || MOBILE_KIND.test(kind);

const looksAutomation = (project, kind, sol) =>
  project?.automation === true || hasSolution(sol, 'ai-workspace') || AUTOMATION_KIND.test(kind);

const looksBackend = (project, kind, sol) =>
  project?.backend === true || hasSolution(sol, 'server', 'aws', 'gcp') || BACKEND_KIND.test(kind);

/**
 * What a project is made of, from the fields the portal already has.
 * ui: 'mobile' | 'web' | 'none'.
 */
export function projectShape(project = {}) {
  // `solutions` are the catalog ids the client picked (web, shopify,
  // mobile-ios, server, aws, ai-workspace…); `kind` is a free-text fallback.
  const sol = solutionsOf(project);
  const kind = kindOf(project);
  const web = hasSolution(sol, 'web', 'shopify');
  const mobile = looksMobile(project, kind, sol);
  const automation = !mobile && !web && looksAutomation(project, kind, sol);
  const backend = !mobile && !web && !automation && looksBackend(project, kind, sol);
  return { ui: mobile ? 'mobile' : automation || backend ? 'none' : 'web', automation, backend };
}

export const initials = (name = '') =>
  String(name)
    .trim()
    .split(/[\s._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join('') || '?';

// One box with the project's name repeats the title next to it: a diagram
// needs at least two parts to say anything.
const hasParts = (project) => (Array.isArray(project?.parts) && project.parts.length > 1) || Number(project?.specificParts) > 1;

const homeShotOf = (project) => project?.homeShot || project?.identityShot;
const deviceOf = (shape) => (shape.ui === 'mobile' ? 'phone' : 'browser');

/** The project's capture when it is still usable, else null. */
function currentShot(project, ctx) {
  const shot = homeShotOf(project);
  const fresh = usableShot(shot, { lastDeployAt: project?.lastDeployAt || 0, now: ctx.now });
  return fresh ? shot : null;
}

/** The identity chain for one project: what people recognize it by. */
export function identityOf(project = {}, ctx = {}) {
  const shape = projectShape(project);
  const shot = shape.ui === 'none' ? null : currentShot(project, ctx);
  if (shot) return { visual: 'identity.screenshot', data: { shot, device: deviceOf(shape) } };
  if (shape.backend) return { visual: 'identity.rack', data: {} };
  if (shape.automation) return { visual: 'identity.flow', data: {} };
  if (hasParts(project)) return { visual: 'identity.diagram', data: { parts: project.parts ?? [] } };
  return { visual: 'identity.monogram', data: { initials: initials(project?.name) } };
}

const points = (metric) =>
  Array.isArray(metric?.points) ? metric.points.filter((p) => Number.isFinite(Number(typeof p === 'object' ? p?.value : p))) : [];

const hasTarget = (metric) => metric?.target != null || metric?.limit != null;

/** Strip cells must read at 140 px: a headline number, the after-capture, or a marked diagram. */
function stripCell(d = {}, ctx) {
  if (d.metric && points(d.metric).length >= 1) return { visual: 'gauge', title: d.title ?? '', data: { metric: d.metric } };
  if (d.visible && usableShot(d.after, { now: ctx.now })) return { visual: 'screenshot', title: d.title ?? '', data: { shot: d.after } };
  return { visual: 'identity.diagram', title: d.title ?? '', data: { parts: ctx.parts ?? [], changed: d.part ?? null } };
}

/* ——— change visuals, in rule order ——————————————————————————— */

const deltaVisual = (ctx, part) => ({ visual: 'diagram.delta', data: { parts: ctx.parts ?? [], changed: part ?? null } });
const linkVisual = (change, captureMissing = false) => ({
  visual: 'none',
  data: captureMissing ? { link: change.previewUrl ?? null, captureMissing: true } : { link: change.previewUrl ?? null },
});
const screenshotVisual = (shot) => ({ visual: 'screenshot', data: { shot } });

/** A chart for two or more points, a gauge for one point against a target, else nothing. */
function metricChangeVisual(metric) {
  if (!metric) return null;
  const n = points(metric).length;
  if (n >= 2) return { visual: 'chart', data: { metric } };
  if (n === 1 && hasTarget(metric)) return { visual: 'gauge', data: { metric } };
  return null;
}

/** Deliverable cells for a strip; a single deliverable is looked at on its own. */
function stripVisual(deliverables, ctx) {
  return { visual: 'strip', data: { cells: deliverables.slice(0, 4).map((d) => stripCell(d, ctx)) } };
}

const usableAfter = (change, ctx) => (usableShot(change.after, { now: ctx.now }) ? change.after : null);

const isTextChange = (change) => change.textOnly && change.oldText != null && change.newText != null;

function textDiffVisual(change) {
  return { visual: 'text_diff', data: { oldText: change.oldText, newText: change.newText } };
}

/** A visible change: the before/after pair when both captures are usable, else the after alone. */
function visibleVisual(change, ctx, after) {
  if (!after) return linkVisual(change, true);
  return usableShot(change.before, { now: ctx.now }) ? { visual: 'before_after', data: { before: change.before, after } } : screenshotVisual(after);
}

/** A change that is ready to look at, in rule order. */
function changeVisual(change = {}, ctx) {
  const deliverables = Array.isArray(change.deliverables) ? change.deliverables : [];
  if (deliverables.length >= 2) return stripVisual(deliverables, ctx);
  if (deliverables.length === 1) return changeVisual(deliverables[0], ctx);
  const metric = metricChangeVisual(change.metric);
  if (metric) return metric;
  const after = usableAfter(change, ctx);
  if (change.publish || change.rollback) return after ? screenshotVisual(after) : linkVisual(change);
  if (isTextChange(change)) return textDiffVisual(change);
  if (change.visible) return visibleVisual(change, ctx, after);
  return deltaVisual(ctx, change.part);
}

/* ——— the needs ————————————————————————————————————————— */

/** Rows, tiles, chips and pickers carry identity only. */
function smallVisual(spot, ctx, place) {
  if (spot.need !== 'identify' || !spot.project) return none();
  const id = identityOf(spot.project, ctx);
  // A tile already prints the name; initials above it add nothing.
  if (place === 'tile' && id.visual === 'identity.monogram') return none();
  return out(id.visual, 'small', id.data);
}

function identifyNeed(spot, ctx, size) {
  const id = identityOf(spot.project, ctx);
  return out(id.visual, size, id.data);
}

const SOCIAL_PROOF = new Set(['before_after', 'chart', 'screenshot']);

function changeNeed(spot, ctx, size) {
  const v = changeVisual(spot.change, ctx);
  if (spot.surface === 'social' && !SOCIAL_PROOF.has(v.visual)) return none();
  return out(v.visual, size, v.data);
}

function sequenceNeed(spot, ctx, size) {
  return Array.isArray(spot.steps) && spot.steps.length ? out('stepper', size, { steps: spot.steps, current: spot.current ?? null }) : none();
}

function overviewNeed(spot, ctx, size) {
  return out('pipeline', size, { project: spot.project ?? null });
}

/** The destination's own capture when it has one, else identity — never a diagram of one part. */
function liveNeed(spot, ctx, size) {
  const shape = projectShape(spot.project);
  // An explicit `shot: null` means this destination has no capture of its own.
  const shot = 'shot' in spot ? spot.shot : spot.project?.homeShot ?? spot.project?.identityShot;
  if (shape.ui !== 'none' && usableShot(shot, { lastDeployAt: spot.project?.lastDeployAt || 0, now: ctx.now })) {
    return out('screenshot', size, { shot, device: deviceOf(shape) });
  }
  if (shape.backend) return out('identity.rack', size);
  if (shape.automation) return out('identity.flow', size);
  return hasParts(spot.project) ? out('identity.diagram', size, { parts: spot.project.parts ?? [] }) : none();
}

function problemNeed(spot, ctx, size) {
  if (!(spot.problem?.visible && usableShot(spot.problem?.shot, { now: ctx.now }))) return none();
  return out('screenshot.annotated', size, { shot: spot.problem.shot, mark: spot.problem.mark ?? null });
}

function healthNeed(spot, ctx, size) {
  return Array.isArray(spot.items) && spot.items.length ? out('status_list', size, { items: spot.items }) : none();
}

function measureNeed(spot, ctx, size) {
  const n = points(spot.metric).length;
  if (n >= 2) return out('chart', size, { metric: spot.metric });
  if (n === 1 && hasTarget(spot.metric)) return out('gauge', size, { metric: spot.metric });
  return none();
}

function historyNeed(spot, ctx, size) {
  return Array.isArray(spot.events) && spot.events.length ? out('timeline', size, { events: spot.events }) : none();
}

const NEED_VISUALS = {
  identify: identifyNeed,
  change: changeNeed,
  sequence: sequenceNeed,
  overview: overviewNeed,
  live: liveNeed,
  problem: problemNeed,
  health: healthNeed,
  measure: measureNeed,
  history: historyNeed,
};

/** The facts a need is answered with: the clock, and the project's named parts. */
const resolveContext = (spot, ctx) => ({ now: ctx.now ?? Date.now() / 1000, parts: Array.isArray(spot.project?.parts) ? spot.project.parts : [] });

/**
 * The resolver. `spot` describes one place on one surface:
 *   surface: 'portal' | 'admin' | 'email' | 'social'
 *   place:   'tile' | 'row' | 'picker' | 'chip' | 'main' | 'destination' | 'ticket' | 'email' | 'social'
 *   need:    'identify' | 'change' | 'sequence' | 'overview' | 'live' | 'problem'
 *            | 'health' | 'measure' | 'history' | 'read' | 'alert'
 * plus the facts for that need: project, change, steps/current, items, metric, events, problem.
 */
export function resolveVisual(spot = {}, ctx = {}) {
  const place = spot.place || 'main';
  const size = SMALL_PLACES.has(place) ? 'small' : 'large';
  const c = resolveContext(spot, ctx);

  if (spot.need === 'alert' || spot.need === 'read') return none();
  if (size === 'small') return smallVisual(spot, c, place);

  const need = NEED_VISUALS[spot.need];
  return need ? need(spot, c, size) : none();
}

/**
 * The ticket body: a stepper while work runs, the change once there is
 * something to look at. `ticket` uses the portal's fields (status, screenshots).
 */
export const TICKET_STEPS = ['new', 'approved', 'in_progress', 'review', 'done'];

export function ticketSpot(ticket = {}, project = null) {
  const shots = Array.isArray(ticket.screenshots) ? ticket.screenshots : [];
  const newest = shots.reduce((max, s) => Math.max(max, Number(s.runId) || 0), 0);
  const pick = (kind) => shots.find((s) => s.kind === kind && (Number(s.runId) || 0) === newest) ?? null;
  const ready = ticket.status === 'review' || ticket.status === 'done';
  if (!ready) {
    return { surface: 'portal', place: 'ticket', need: 'sequence', steps: TICKET_STEPS, current: ticket.status ?? 'new' };
  }
  const after = pick('after');
  const before = pick('before');
  const shot = (s) => (s ? { url: s.url, createdAt: s.createdAt, pageUrl: s.pageUrl ?? null, failed: Boolean(s.failed) } : null);
  const visible = Boolean(after || before) || (projectShape(project).ui !== 'none' && ticket.change_kind !== 'backend');
  return {
    surface: 'portal',
    place: 'ticket',
    need: 'change',
    project,
    change: { visible, before: shot(before), after: shot(after), previewUrl: ticket.preview_url ?? null, part: ticket.change_part ?? null },
  };
}
