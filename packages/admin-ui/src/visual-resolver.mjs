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

/**
 * What a project is made of, from the fields the portal already has.
 * ui: 'mobile' | 'web' | 'none'.
 */
export function projectShape(project = {}) {
  // `solutions` are the catalog ids the client picked (web, shopify,
  // mobile-ios, server, aws, ai-workspace…); `kind` is a free-text fallback.
  const sol = new Set((Array.isArray(project?.solutions) ? project.solutions : []).map((s) => (typeof s === 'string' ? s : s?.id)));
  const kind = String(project?.kind || '').toLowerCase();
  const has = (...ids) => ids.some((id) => sol.has(id));
  const web = has('web', 'shopify');
  const mobile = project?.mobile === true || has('mobile-ios', 'mobile-android', 'mobile-cross', 'app-release') || /\b(mobile|ios|android|app)\b/.test(kind);
  const automation = !mobile && !web && (project?.automation === true || has('ai-workspace') || /automation|integration|workflow|email/.test(kind));
  const backend = !mobile && !web && !automation && (project?.backend === true || has('server', 'aws', 'gcp') || /\b(api|backend|worker|service|server)\b/.test(kind));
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

/** The identity chain for one project: what people recognize it by. */
export function identityOf(project = {}, ctx = {}) {
  const shape = projectShape(project);
  const fresh = { lastDeployAt: project?.lastDeployAt || 0, now: ctx.now };
  const shot = project?.homeShot || project?.identityShot;
  if (shape.ui !== 'none' && usableShot(shot, fresh)) {
    return { visual: 'identity.screenshot', data: { shot, device: shape.ui === 'mobile' ? 'phone' : 'browser' } };
  }
  if (shape.backend) return { visual: 'identity.rack', data: {} };
  if (shape.automation) return { visual: 'identity.flow', data: {} };
  if (hasParts(project)) return { visual: 'identity.diagram', data: { parts: project.parts ?? [] } };
  return { visual: 'identity.monogram', data: { initials: initials(project?.name) } };
}

const points = (metric) =>
  Array.isArray(metric?.points) ? metric.points.filter((p) => Number.isFinite(Number(typeof p === 'object' ? p?.value : p))) : [];

/** Strip cells must read at 140 px: a headline number, the after-capture, or a marked diagram. */
function stripCell(d = {}, ctx) {
  if (d.metric && points(d.metric).length >= 1) return { visual: 'gauge', title: d.title ?? '', data: { metric: d.metric } };
  if (d.visible && usableShot(d.after, { now: ctx.now })) return { visual: 'screenshot', title: d.title ?? '', data: { shot: d.after } };
  return { visual: 'identity.diagram', title: d.title ?? '', data: { parts: ctx.parts ?? [], changed: d.part ?? null } };
}

/** A change that is ready to look at, in rule order. */
function changeVisual(change = {}, ctx) {
  const deliverables = Array.isArray(change.deliverables) ? change.deliverables : [];
  if (deliverables.length >= 2) return { visual: 'strip', data: { cells: deliverables.slice(0, 4).map((d) => stripCell(d, ctx)) } };
  if (deliverables.length === 1) return changeVisual(deliverables[0], ctx);
  const metric = change.metric;
  if (metric) {
    const n = points(metric).length;
    if (n >= 2) return { visual: 'chart', data: { metric } };
    if (n === 1 && (metric.target != null || metric.limit != null)) return { visual: 'gauge', data: { metric } };
  }
  const after = usableShot(change.after, { now: ctx.now }) ? change.after : null;
  if (change.publish || change.rollback) {
    return after ? { visual: 'screenshot', data: { shot: after } } : { visual: 'none', data: { link: change.previewUrl ?? null } };
  }
  if (change.textOnly && change.oldText != null && change.newText != null) {
    return { visual: 'text_diff', data: { oldText: change.oldText, newText: change.newText } };
  }
  if (change.visible) {
    if (!after) return { visual: 'none', data: { link: change.previewUrl ?? null, captureMissing: true } };
    if (usableShot(change.before, { now: ctx.now })) return { visual: 'before_after', data: { before: change.before, after } };
    return { visual: 'screenshot', data: { shot: after } };
  }
  return { visual: 'diagram.delta', data: { parts: ctx.parts ?? [], changed: change.part ?? null } };
}

/**
 * The resolver. `spot` describes one place on one surface:
 *   surface: 'portal' | 'admin' | 'email' | 'social'
 *   place:   'tile' | 'row' | 'picker' | 'chip' | 'main' | 'destination' | 'ticket' | 'email' | 'social'
 *   need:    'identify' | 'change' | 'sequence' | 'overview' | 'live' | 'problem'
 *            | 'health' | 'measure' | 'history' | 'read' | 'alert'
 * plus the facts for that need: project, change, steps/current, items, metric, events, problem.
 */
export function resolveVisual(spot = {}, ctx = {}) {
  const c = { now: ctx.now ?? Date.now() / 1000, parts: Array.isArray(spot.project?.parts) ? spot.project.parts : [] };
  const place = spot.place || 'main';
  const size = SMALL_PLACES.has(place) ? 'small' : 'large';

  if (spot.need === 'alert' || spot.need === 'read') return out('none', null);

  // Rows, tiles, chips and pickers carry identity only.
  if (size === 'small') {
    if (spot.need !== 'identify' || !spot.project) return out('none', null);
    const id = identityOf(spot.project, c);
    // A tile already prints the name; initials above it add nothing.
    if (place === 'tile' && id.visual === 'identity.monogram') return out('none', null);
    return out(id.visual, 'small', id.data);
  }

  switch (spot.need) {
    case 'identify': {
      const id = identityOf(spot.project, c);
      return out(id.visual, size, id.data);
    }
    case 'change': {
      const v = changeVisual(spot.change, c);
      if (spot.surface === 'social' && !['before_after', 'chart', 'screenshot'].includes(v.visual)) return out('none', null);
      return out(v.visual, size, v.data);
    }
    case 'sequence':
      return Array.isArray(spot.steps) && spot.steps.length ? out('stepper', size, { steps: spot.steps, current: spot.current ?? null }) : out('none', null);
    case 'overview':
      return out('pipeline', size, { project: spot.project ?? null });
    case 'live': {
      const shape = projectShape(spot.project);
      // An explicit `shot: null` means this destination has no capture of its own.
      const shot = 'shot' in spot ? spot.shot : spot.project?.homeShot ?? spot.project?.identityShot;
      if (shape.ui !== 'none' && usableShot(shot, { lastDeployAt: spot.project?.lastDeployAt || 0, now: c.now })) {
        return out('screenshot', size, { shot, device: shape.ui === 'mobile' ? 'phone' : 'browser' });
      }
      if (shape.backend) return out('identity.rack', size);
      if (shape.automation) return out('identity.flow', size);
      return hasParts(spot.project) ? out('identity.diagram', size, { parts: spot.project.parts ?? [] }) : out('none', null);
    }
    case 'problem':
      return spot.problem?.visible && usableShot(spot.problem?.shot, { now: c.now })
        ? out('screenshot.annotated', size, { shot: spot.problem.shot, mark: spot.problem.mark ?? null })
        : out('none', null);
    case 'health':
      return Array.isArray(spot.items) && spot.items.length ? out('status_list', size, { items: spot.items }) : out('none', null);
    case 'measure': {
      const n = points(spot.metric).length;
      if (n >= 2) return out('chart', size, { metric: spot.metric });
      if (n === 1 && (spot.metric.limit != null || spot.metric.target != null)) return out('gauge', size, { metric: spot.metric });
      return out('none', null);
    }
    case 'history':
      return Array.isArray(spot.events) && spot.events.length ? out('timeline', size, { events: spot.events }) : out('none', null);
    default:
      return out('none', null);
  }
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
