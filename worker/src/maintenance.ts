/*
 * Maintenance: what to do about a failing health check.
 *
 * A check that fails names its fix. There are three kinds:
 *   - auto:   safe and idempotent; the health cron applies it (at most every
 *             half hour per check) and the row says what came of it.
 *   - action: one button in Admin → Health, or the superagent's `health_fix`.
 *   - manual: something only a person can do (sign an agent in on a machine);
 *             the row says exactly what, and where.
 *
 * Fixes that touch a machine go to its node as a command (update, clean,
 * recheck) on the next heartbeat; the node reports back with the outcome.
 *
 * This module stays free of imports from portal.ts so the unit suite can load
 * it; what needs portal.ts (filing feedback) is passed in.
 */
import { now, type Env } from './shared.ts';
import { closeReviewStatements } from './runs.ts';
import { enqueueAgentEventSafely } from './agentEvents.ts';

export const NODE_COMMANDS = ['update', 'clean', 'recheck'] as const;
export type NodeCommand = (typeof NODE_COMMANDS)[number];

export type FixAction = 'node-command' | 'retry-tickets' | 'pull-feedback';

export type Fix =
  | { kind: 'auto' | 'action'; label: string; action: FixAction; args: Record<string, unknown> }
  | { kind: 'manual'; label: string; command?: string; node?: string };

/** What a node command does, in the words every surface uses. */
export const NODE_COMMAND_TEXT: Record<NodeCommand, string> = {
  update: 'update to master and restart when idle',
  clean: 'clean up old run folders and git worktrees',
  recheck: 'recheck which agents are installed and signed in',
};

export const nodeCommandFix = (kind: 'auto' | 'action', node: string, command: NodeCommand, label?: string): Fix => ({
  kind,
  label: label ?? `Ask ${node} to ${NODE_COMMAND_TEXT[command]}`,
  action: 'node-command',
  args: { node, command },
});

/* ——————————————————————— why a run failed ——————————————————————— */

export type RunCauseId = 'signed-out' | 'quota' | 'disk' | 'folder' | 'clone' | 'lost' | 'timeout' | 'unknown';

export interface RunCause {
  id: RunCauseId;
  /** One line a person reads: what went wrong, and where. */
  text: string;
}

const CAUSES: { id: RunCauseId; test: RegExp; text: (node: string) => string }[] = [
  { id: 'signed-out', test: /authentication required|not logged in|please run \/login|invalid api key|401 unauthorized/i, text: (n) => `the agent on ${n} is signed out` },
  { id: 'quota', test: /usage limit|rate limit|quota|credit balance|429/i, text: (n) => `the agent account used on ${n} hit its usage limit` },
  { id: 'disk', test: /ENOSPC|no space left/i, text: (n) => `${n} ran out of disk` },
  { id: 'folder', test: /ENOTEMPTY|EBUSY|EPERM|EACCES|worktree .*(locked|already)|could not lock/i, text: (n) => `${n} could not prepare the run folder` },
  { id: 'clone', test: /could not clone|repository not found|could not read from remote|fatal: (unable|could not) access/i, text: (n) => `${n} could not fetch the repo` },
  { id: 'lost', test: /stopped reporting|lease (lapsed|expired)/i, text: (n) => `${n} stopped reporting mid-run (restarted, asleep or offline)` },
  { id: 'timeout', test: /timed out/i, text: (n) => `the run on ${n} ran out of time` },
];

/** Read a failed run's summary for its cause. Pure. */
export function runFailureCause(summary: string | null, nodeId: string | null): RunCause {
  const node = nodeId || 'the node';
  const text = summary ?? '';
  for (const cause of CAUSES) if (cause.test.test(text)) return { id: cause.id, text: cause.text(node) };
  const first = text.replace(/\s+/g, ' ').trim().slice(0, 100);
  return { id: 'unknown', text: first ? `${node}: ${first}` : `failed on ${node} without a reason` };
}

/* ——————————————————————— node commands ——————————————————————— */

/** Queue a command for a node, unless the same one is already waiting. */
export async function queueNodeCommand(env: Env, nodeId: string, command: NodeCommand, by: string): Promise<{ id: number; queued: boolean }> {
  const open = await env.DB.prepare('SELECT id FROM node_commands WHERE node_id = ? AND command = ? AND done_at IS NULL')
    .bind(nodeId, command)
    .first<{ id: number }>();
  if (open) return { id: open.id, queued: false };
  const row = await env.DB.prepare(
    'INSERT INTO node_commands (node_id, command, requested_by, requested_at) VALUES (?, ?, ?, ?) RETURNING id',
  ).bind(nodeId, command, by, now()).first<{ id: number }>();
  return { id: row!.id, queued: true };
}

/**
 * The commands a node should run now: every open one. One the node took but
 * never answered for 15 minutes (it restarted) is handed out again.
 */
export async function takeNodeCommands(env: Env, nodeId: string): Promise<{ id: number; command: NodeCommand }[]> {
  const t = now();
  const { results } = await env.DB.prepare(
    `UPDATE node_commands SET taken_at = ?
      WHERE node_id = ? AND done_at IS NULL AND (taken_at IS NULL OR taken_at < ?)
      RETURNING id, command`,
  ).bind(t, nodeId, t - 15 * 60).all<{ id: number; command: NodeCommand }>();
  return (results ?? []).filter((r) => (NODE_COMMANDS as readonly string[]).includes(r.command));
}

export async function finishNodeCommand(env: Env, nodeId: string, id: number, ok: boolean, output: string): Promise<boolean> {
  const res = await env.DB.prepare(
    'UPDATE node_commands SET done_at = ?, ok = ?, output = ? WHERE id = ? AND node_id = ? AND done_at IS NULL',
  ).bind(now(), ok ? 1 : 0, output.slice(0, 2000), id, nodeId).run();
  return (res.meta?.changes ?? 0) > 0;
}

/* ——————————————————————— applying a fix ——————————————————————— */

export interface FixDeps {
  /** File what is new from one feedback source; returns its error, if any. */
  pullFeedback(projectId: string, source: string): Promise<{ error: string | null; filed: number }>;
}

/** Re-approve failed tickets, with a note saying why, so the loop breaker sees new input. */
export async function retryTickets(env: Env, ids: number[], reason: string): Promise<string> {
  const t = now();
  let n = 0;
  for (const id of ids.slice(0, 20)) {
    const ticket = await env.DB.prepare("SELECT status, bot_id FROM tickets WHERE id = ? AND status = 'review'").bind(id)
      .first<{ status: string; bot_id: string | null }>();
    if (!ticket) continue;
    // The update is its own statement so its result is known: a ticket that
    // moved on between the read and the write must not report a retry it never
    // made, and must not put an approval on the attention lane.
    const moved = await env.DB.prepare(
      "UPDATE tickets SET status = 'approved', proposed = 0, updated_at = ? WHERE id = ? AND status = 'review' RETURNING id",
    )
      .bind(t, id)
      .first<{ id: number }>();
    if (!moved) continue;
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO ticket_messages (ticket_id, author, body, internal, created_at) VALUES (?, 'ali', ?, 1, ?)`)
        .bind(id, `Retried by maintenance: ${reason}`, t),
      env.DB.prepare(`INSERT INTO ticket_messages (ticket_id, author, body, internal, created_at) VALUES (?, 'system', 'Status changed to “Approved”.', 0, ?)`)
        .bind(id, t),
      ...closeReviewStatements(env, id, t),
    ]);
    // Re-approving restarts paid work: the attention lane sees it too — unless
    // a bot owns the ticket, whose work never reaches that lane.
    if (!ticket.bot_id) await enqueueAgentEventSafely(env, {
      // `review` -> `approved` happens once per retry round; the key carries the
      // round's timestamp so two retries of the same request stay distinct
      // while a replayed call does not duplicate the event.
      key: `ticket:${id}:approved:maintenance:${t}`,
      kind: 'request.approved',
      ticketId: id,
      actorKind: 'automation',
      summary: `Request #${id} re-approved by maintenance: ${String(reason).replace(/\s+/g, ' ').slice(0, 160)}`,
      payload: { maintenance: true, reason },
    });
    n++;
  }
  return n ? `${n} ticket${n === 1 ? '' : 's'} back in the queue` : 'nothing to retry any more';
}

/** Apply a fix. Manual fixes cannot be applied; they are done by a person. */
export async function applyFix(env: Env, fix: Fix, by: string, deps: FixDeps): Promise<{ ok: boolean; note: string }> {
  if (fix.kind === 'manual') return { ok: false, note: 'This one needs a person: ' + fix.label };
  const args = fix.args ?? {};
  switch (fix.action) {
    case 'node-command': {
      const node = String(args.node ?? '');
      const command = String(args.command ?? '') as NodeCommand;
      if (!node || !NODE_COMMANDS.includes(command)) return { ok: false, note: 'bad node command' };
      const { queued } = await queueNodeCommand(env, node, command, by);
      return { ok: true, note: queued ? `asked ${node} to ${NODE_COMMAND_TEXT[command]}` : `${node} already has this waiting` };
    }
    case 'retry-tickets': {
      const ids = (Array.isArray(args.tickets) ? args.tickets : []).map(Number).filter((n) => Number.isInteger(n) && n > 0);
      return { ok: true, note: await retryTickets(env, ids, String(args.reason ?? 'the cause was fixed')) };
    }
    case 'pull-feedback': {
      const sources = Array.isArray(args.sources) ? (args.sources as { project?: unknown; source?: unknown }[]) : [];
      const notes: string[] = [];
      for (const s of sources.slice(0, 10)) {
        if (typeof s.project !== 'string' || typeof s.source !== 'string') continue;
        const result = await deps.pullFeedback(s.project, s.source);
        notes.push(result.error ? `${s.source}: ${result.error}` : `${s.source}: ${result.filed} new`);
      }
      return { ok: notes.every((n) => !/: (?!\d+ new)/.test(n)), note: notes.join(' · ') || 'nothing to pull' };
    }
  }
  return { ok: false, note: 'unknown fix' };
}

/** How long an auto fix waits before it is applied again to the same failure. */
export const AUTO_FIX_EVERY_SECONDS = 30 * 60;

export function parseFix(json: string | null): Fix | null {
  if (!json) return null;
  try {
    const fix = JSON.parse(json);
    return fix && typeof fix === 'object' && typeof fix.label === 'string' ? (fix as Fix) : null;
  } catch {
    return null;
  }
}
