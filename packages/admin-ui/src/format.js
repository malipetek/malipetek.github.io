/* Labels, formatting and the routing rules the views share. */
import { billOf, money, priceOf, clock, ATTENTION } from '../../../src/lib/pricing.js';

export { billOf, money, priceOf, clock, ATTENTION };

/** What the client is charged for a ticket. A first preview is on us, so this is zero for it. */
export const chargeOf = (t) =>
  billOf({
    humanSeconds: t.human_seconds ?? 0,
    aiMicroUsd: t.ai_micro_usd ?? 0,
    firstPreview: Boolean(t.first_preview),
  });

export const STATUSES = ['new', 'approved', 'in_progress', 'review', 'done', 'declined'];
/** The verb for a status move, used on the button that performs it. */
export const STATUS_ACTION = {
  new: 'Reopen',
  approved: 'Approve',
  in_progress: 'Start',
  review: 'Send to review',
  done: 'Mark done',
  declined: 'Decline',
};

export const STATUS_LABEL = {
  new: 'New',
  approved: 'Approved',
  in_progress: 'In progress',
  review: 'In review',
  done: 'Done',
  declined: 'Declined',
};
/** What a status means for the person looking at the board. */
export const STATUS_HINT = {
  new: 'Waiting for you to approve or decline',
  approved: 'In the queue; a node picks it up',
  in_progress: 'An agent is working on it',
  review: 'The agent finished; check its work',
  done: 'Closed',
  declined: 'Closed without work',
};
/** Moves the client is emailed about. */
export const CLIENT_VISIBLE = ['approved', 'declined', 'done'];

/**
 * The client wrote last on a filed ticket and no one has answered. Closed
 * work (done or declined) is not waiting on anyone.
 */
export const clientWaiting = (t) =>
  Boolean(t.client_waiting_since) && !['new', 'done', 'declined'].includes(t.status);

/** Queue a ticket for the fleet again; it resumes the last run with what was added since. */
export const RUN_AGAIN = 'Send back to fleet';
/** Work Ali filed for himself, one label wherever it is tagged. */
export const MINE_LABEL = 'My task';

export const PRIORITIES = [
  { value: -10, label: 'Low' },
  { value: 0, label: 'Normal' },
  { value: 10, label: 'High' },
  { value: 50, label: 'Urgent' },
];
export const priorityName = (v) => PRIORITIES.find((p) => p.value === v)?.label ?? `p${v}`;
/** Every executor a node may offer (the fleet's chips). */
export const EXECUTORS = ['dsh-go', 'dsh', 'dsh-claude', 'dsh-devin', 'dsh-opencode', 'claude', 'opencode', 'devin'];
/**
 * The ticket's Agent choices. All run in the Harness, so each run has a
 * conversation. Auto: Flash reads the task and sends hard work to Opus.
 */
export const AGENTS = [
  { value: null, label: 'Auto', hint: 'Flash reads the brief and picks Flash or Opus.' },
  { value: 'dsh-go', label: 'Flash', hint: 'DeepSeek v4.1 flash: the everyday choice.' },
  { value: 'dsh-claude', label: 'Opus', hint: 'Claude Code on Opus: for hard work.' },
  { value: 'dsh', label: 'DeepSeek', hint: 'The DeepSeek account, pay as you go.' },
  { value: 'dsh-devin', label: 'SWE-2', hint: 'Devin SWE-2, free.' },
];
/** AGENTS, plus a ticket's older pin so it still shows as selected. */
export const agentOptions = (current) =>
  current && !AGENTS.some((a) => a.value === current) ? [...AGENTS, { value: current, label: current, hint: 'An older pin' }] : AGENTS;

export function span(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}
export const ago = (unix) => (unix ? span(Date.now() / 1000 - unix) : '—');
export const usd = (micro = 0) => `$${(micro / 1_000_000).toFixed(micro && micro < 10_000 ? 4 : 2)}`;
export const when = (unix) =>
  unix ? new Date(unix * 1000).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';

/** A ticket's `requires`, which arrives as a JSON string or an array. */
export function listOf(value) {
  if (Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(String(value ?? '[]'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export const slugify = (text) =>
  text.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63);

const ERRORS = {
  network: 'Could not reach the portal.',
  offline: 'The portal endpoint is not configured.',
  unauthorized: 'Your session expired. Sign in again.',
  signed_out: 'Not signed in to the portal.',
  forbidden: 'This is not an admin session.',
  not_found: 'That no longer exists.',
  open_tickets: 'This project still has open requests. Finish, decline or move them first.',
  bad_status: 'That is not a status the portal accepts.',
  nothing_new: 'Nothing was added since the last run, so the agent would get the same instructions. Add a note saying what should change.',
  bad_message: 'Write something first.',
  bad_project: 'Pick a project.',
  bad_budget: 'That budget is not valid.',
  bad_routing: 'That routing is not valid.',
  bad_settings: 'One of those settings is not valid.',
  not_running: 'That run already finished.',
  meter_closed: 'The meter is closed on finished work.',
  file_type: 'That type of file is not accepted (no SVG or HTML).',
  file_too_large: 'A file is over 10 MB.',
  too_many_files: 'Too many files: 5 per message, 30 per ticket.',
  files_unavailable: 'Attachments are not set up on the Worker (no R2 binding).',
  product_is_default: 'A default product cannot receive projects. Name it first.',
  product_not_empty: 'This product still has projects. Move them to another product first.',
};
export function errorText(error) {
  const code = error?.code ?? error?.message;
  return ERRORS[code] ?? (typeof error?.message === 'string' && error.message !== code ? error.message : `Something went wrong (${code ?? 'unknown'}).`);
}

/** Where an item would go: the Worker's claim rule, run on the loaded state. */
export function predict(nodes, { slug, requires, executor, kind }) {
  if (!slug) return { state: 'bad', text: 'No project.' };
  if (!nodes.length) return { state: 'bad', text: 'No node has ever connected.' };
  const holders = nodes.filter((n) => n.slugs.includes(slug));
  if (!holders.length) return { state: 'bad', text: `No node has ${slug} yet. Nodes clone it once the portal knows its repo.` };
  const capable = holders.filter((n) => requires.every((r) => n.capabilities.includes(r)));
  if (!capable.length) return { state: 'bad', text: `No node with ${slug} has ${requires.join(' + ')}.` };
  // Unpinned client work takes CLIENT_ORDER (claude first, then the rest), so
  // any node advertising an executor can claim it — only a pin narrows it.
  const needs = executor;
  const runnable = needs ? capable.filter((n) => n.executors.includes(needs)) : capable;
  if (!runnable.length) return { state: 'bad', text: `No capable node runs ${needs}.` };
  const live = runnable.filter((n) => n.online && !n.draining);
  if (!live.length) return { state: 'warn', text: `Waits for ${runnable.map((n) => n.id).join(' or ')} (offline or draining).` };
  const free = live.filter((n) => n.running.length < n.slots);
  if (!free.length) return { state: 'ok', text: `Queued behind work on ${live.map((n) => n.id).join(' or ')}.` };
  return { state: 'ok', text: `Starts on ${free.map((n) => n.id).join(' or ')} within 30s.` };
}

/** Anything that needs Ali, most urgent first. */
export function needsYou(data) {
  const t = Date.now() / 1000;
  const stuckRun = new Set(data.queue.filter((q) => !q.eligible.length).map((q) => q.id));
  return {
    // The client wrote last on a filed ticket and has had no answer.
    waiting: data.tickets.filter(clientWaiting),
    review: data.tickets.filter((x) => x.status === 'review'),
    new: data.tickets.filter((x) => x.status === 'new'),
    stalled: data.tickets.filter((x) => x.status === 'in_progress' && t - x.updated_at > 45 * 60),
    stuck: data.tickets.filter((x) => x.status === 'approved' && stuckRun.has(x.id)),
    offline: data.nodes.filter((n) => !n.online),
  };
}
