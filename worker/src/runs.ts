/*
 * Agentic run tracking.
 *
 * A ticket is the unit of client work; a run is one attempt at it by one
 * executor. Two callers use this module — the fleet nodes (`/node/*`, shared
 * secret; claims live in queue.ts) and the Harness admin session (`/admin/*`) —
 * so a run claimed from either place is recorded the same way and lands in one history.
 *
 * Mail is deliberately not sent from here: the caller owns notification, which
 * keeps this module free of imports from portal.ts (portal.ts imports it).
 */
import { now, type Env } from './shared.ts';
import { billOf } from '../../src/lib/pricing.js';
import { ADMIN_LEASE_SECONDS, getSettings } from './queue.ts';
import { consecutiveFailedRunsSinceHuman, LOOP_BREAKER_LIMIT } from './factory.ts';
import { withFiles, type FileMeta } from './files.ts';
import { ensureProjectTenant } from './grants.ts';
import { projectClientOwned } from './projectAccess.ts';
import { appendJournal } from './changePolicy.ts';
import { recordMeterEvent } from './meter.ts';
import { enqueueAgentEventSafely } from './agentEvents.ts';

/** Bounds on what a run may report. A bad report must not be able to bill nonsense. */
export const MAX_SUMMARY = 8000;
export const MAX_DIFFSTAT = 4000;
export const MAX_DIFF = 40000;
export const MAX_RUN_COST_USD = 50;
export const MAX_EXECUTOR = 40;
export const MAX_MODEL = 80;
export const BOT_LEASE_SECONDS = 3600;

/** A stable bot id: lowercase letters, digits and inner hyphens. */
const BOT_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;

export function cleanBotId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  return BOT_ID_RE.test(id) ? id : null;
}

/** One message of the brief an executor works from. */
export interface BriefMessage {
  id?: number;
  files?: FileMeta[];
  author: string;
  body: string;
  internal: number;
  created_at: number;
}

/**
 * An earlier run on the same ticket, as the next run needs to know it: what
 * was done, where the work is, and whether it worked. Without this a follow-up
 * ("now change the logo") looks like the whole task again, and every run
 * redoes the first one.
 */
export interface PriorRun {
  id: number;
  status: string;
  executor: string;
  node_id: string | null;
  branch: string | null;
  commit_sha: string | null;
  shared_to: 'origin' | 'bundle' | null;
  shared_ref: string | null;
  /** The Harness session it worked in, and whether its log is in R2. */
  session_id: string | null;
  session_dir: string | null;
  session_log: number;
  summary: string;
  finished_at: number | null;
}

const PRIOR_SUMMARY_CHARS = 1500;

/** Finished runs on a ticket, oldest first, excluding the one just opened. */
export async function priorRuns(env: Env, ticketId: number, currentRunId: number): Promise<PriorRun[]> {
  const { results } = await env.DB.prepare(
    `SELECT id, status, executor, node_id, branch, commit_sha, shared_to, shared_ref, session_id, session_dir, session_log, substr(coalesce(summary, ''), 1, ?) AS summary, finished_at
       FROM ticket_runs
      WHERE ticket_id = ? AND id <> ? AND status IN ('ok', 'failed')
      ORDER BY id`,
  )
    .bind(PRIOR_SUMMARY_CHARS, ticketId, currentRunId)
    .all<PriorRun>();
  return results ?? [];
}

/** What a claim hands back. */
export interface Claimed {
  ticket: {
    id: number;
    title: string;
    status: string;
    attention: string;
    budget_cents: number | null;
    slug: string | null;
    project_name: string | null;
    bot_id: string | null;
    review_of: number | null;
    review_run_id: number | null;
  };
  messages: BriefMessage[];
  /** Earlier runs on this ticket, oldest first. */
  previousRuns: PriorRun[];
  runId: number;
  executor: string;
  model: string | null;
  leaseSeconds: number;
}

/** The project's own verify command, as the node ran it. */
export interface RunVerify {
  command: string;
  /** null when the command did not finish (cancelled or timed out). */
  ok: boolean | null;
  output: string;
}

/** The structured call a review run may make on the work it judged. */
export type ReviewVerdict = 'ship' | 'fix';

/** A normalized run report. */
export interface RunReport {
  ok: boolean;
  summary: string;
  branch: string;
  /** The commit the run left, when it changed files. */
  commit: string;
  /** Where the next run can fetch it: the repo's remote, an R2 bundle, or nowhere. */
  sharedTo: 'origin' | 'bundle' | null;
  /** The branch on origin: the run's work branch, or the branch the project pushes to. */
  sharedRef: string;
  diffStat: string;
  diff: string;
  costUsd: number;
  executor: string;
  model: string | null;
  /** The Harness session the run worked in, when it ran through the Harness. */
  sessionId: string;
  /** That session's folder name under ~/.dsh/sessions/ on the node. */
  sessionDir: string;
  /** The node says it uploaded the session log (node.ts checks R2 before keeping it). */
  sessionLog: boolean;
  /** The project's build gate, so the pre-review can trust a pass. */
  verify: RunVerify | null;
  /** A review ticket's verdict on the work it judged; null on every other run. */
  verdict: ReviewVerdict | null;
}

/** Which running attempt the caller owns. Nodes name their node; bot sessions name the session. */
export type RunOwner =
  | { runId: number; nodeId: string; sessionId?: undefined }
  | { runId: number; sessionId: string; nodeId?: undefined };

/** The claim options any caller may pass. */
export interface Executor {
  executor?: unknown;
  model?: unknown;
  botId?: unknown;
  sessionId?: unknown;
}

/**
 * Name the thing that did the work. Free text, bounded — a new executor should
 * not need a migration.
 */
export function cleanExecutor(value: unknown, fallback = 'runner'): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim().slice(0, MAX_EXECUTOR);
  return trimmed.length > 0 ? trimmed : fallback;
}

/** A provider model id, when the executor can name one. */
export function cleanModel(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().slice(0, MAX_MODEL);
  return trimmed.length > 0 ? trimmed : null;
}

const str = (value: unknown, max: number) => (typeof value === 'string' ? value.slice(0, max) : '');

/**
 * Read a report off a request body, bounding everything and keeping a bad cost
 * from being billed.
 * @param body - the parsed request body.
 * @param fallbackExecutor - used when the caller named no executor.
 * @returns the normalized report.
 */
export function normalizeReport(body: unknown, fallbackExecutor = 'runner'): RunReport {
  const raw = (body ?? {}) as Record<string, unknown>;
  const ok = raw.ok === true;
  const summary = str(raw.summary, MAX_SUMMARY).trim() || (ok ? 'Done, no summary.' : 'Failed, no details.');
  const costUsd =
    typeof raw.costUsd === 'number' && Number.isFinite(raw.costUsd) && raw.costUsd > 0 && raw.costUsd <= MAX_RUN_COST_USD
      ? raw.costUsd
      : 0;
  return {
    ok,
    summary,
    branch: str(raw.branch, 200),
    ...sharing(raw),
    diffStat: str(raw.diffStat, MAX_DIFFSTAT).trim(),
    diff: str(raw.diff, MAX_DIFF),
    costUsd,
    executor: cleanExecutor(raw.executor, fallbackExecutor),
    model: cleanModel(raw.model),
    ...session(raw),
    verify: cleanVerify(raw.verify),
    verdict: cleanVerdict(raw.verdict),
  };
}

/** The review verdict, or null when the report did not carry a valid one. */
export function cleanVerdict(value: unknown): ReviewVerdict | null {
  return value === 'ship' || value === 'fix' ? value : null;
}

/** A bounded verify report; an absent one means the project had no gate. */
export function cleanVerify(raw: unknown): RunVerify | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const command = str(value.command, 300).trim();
  const ok = typeof value.ok === 'boolean' ? value.ok : null;
  const output = str(value.output, 4000).trim();
  if (!command && ok === null && !output) return null;
  return { command, ok, output };
}

/*
 * The Harness session a run reports. Both values are stored, sent back in
 * headers and used by the Harness to name a folder, so they are held to a
 * strict shape: no slashes, no `..`, nothing a header or a path could misread.
 * A bad value is dropped, never a reason to reject the report.
 */
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const SESSION_DIR_RE = /^--[A-Za-z0-9._~-]{1,400}--$/;

export function cleanSessionId(value: unknown): string {
  return typeof value === 'string' && SESSION_ID_RE.test(value) && !value.includes('..') ? value : '';
}

export function cleanSessionDir(value: unknown): string {
  return typeof value === 'string' && SESSION_DIR_RE.test(value) && !value.includes('..') && !value.includes('/') ? value : '';
}

/** Where a run's session log lives in R2 (`FILES`). Written by node.ts, read by the admin download. */
export const sessionKey = (ticketId: number, runId: number) => `sessions/tickets/${ticketId}/run-${runId}.jsonl.zstd`;

function session(raw: Record<string, unknown>): Pick<RunReport, 'sessionId' | 'sessionDir' | 'sessionLog'> {
  return { sessionId: cleanSessionId(raw.sessionId), sessionDir: cleanSessionDir(raw.sessionDir), sessionLog: raw.sessionLog === true };
}

/*
 * A branch a run may report as shared: its own work branch, or the repo's
 * default branch. Bounded to what git accepts and a node would send — the
 * value is stored and printed, never used as a path.
 */
const SHARED_REF_RE = /^(?:malipetek\/(?:task|ticket)-\d+|[A-Za-z0-9][A-Za-z0-9._/-]{0,99})$/;

/** The commit and where it was shared, or nothing when any part is off. */
function sharing(raw: Record<string, unknown>): Pick<RunReport, 'commit' | 'sharedTo' | 'sharedRef'> {
  const commit = typeof raw.commit === 'string' && /^[0-9a-f]{40}$/.test(raw.commit) ? raw.commit : '';
  const sharedRef = typeof raw.sharedRef === 'string' && SHARED_REF_RE.test(raw.sharedRef) ? raw.sharedRef : '';
  const sharedTo = commit && (raw.sharedTo === 'origin' ? sharedRef !== '' : raw.sharedTo === 'bundle') ? (raw.sharedTo as 'origin' | 'bundle') : null;
  return { commit, sharedTo, sharedRef: sharedTo === 'origin' ? sharedRef : '' };
}

/** One line on where a run's work is, for the note and the email. */
export function sharedLine(report: Pick<RunReport, 'commit' | 'sharedTo' | 'sharedRef' | 'branch'>, nodeId?: string): string {
  const sha = report.commit.slice(0, 8);
  if (report.sharedTo === 'origin') {
    if (report.sharedRef.startsWith('malipetek/')) {
      return `Pushed to origin ${report.sharedRef} (${sha}); the next run starts from it on any node.`;
    }
    if (report.sharedRef === 'main' || report.sharedRef === 'master') {
      return `Pushed to origin ${report.sharedRef} (${sha}) — this run is on the project's main line.`;
    }
    return `Pushed to origin ${report.sharedRef} (${sha}) — visible there without touching production.`;
  }
  if (report.sharedTo === 'bundle') return `Saved as a git bundle in the portal (${sha}); the next run starts from it on any node.`;
  return report.branch ? `Only on ${nodeId ?? 'the node'}, branch ${report.branch}: not pushed, so a run on another node will not see it.` : '';
}

/**
 * The private note a finished run leaves on the ticket.
 * @param report - the normalized report.
 * @returns the note body.
 */
export function runNote(report: RunReport, nodeId?: string): string {
  return [
    report.ok
      ? `${report.executor} finished${report.branch ? ` on branch ${report.branch}` : ''}.`
      : `${report.executor} failed.`,
    sharedLine(report, nodeId),
    '',
    report.summary,
    // The diff and file list stay on the run (git graph, run detail); the note
    // is for a reviewer, who tests the change rather than reads it.
  ]
    .filter((part) => part !== '')
    .join('\n');
}

/**
 * The brief an executor works from: what the client asked, plus Ali's guidance,
 * with their times so the newest instruction can be told from the background.
 * Earlier runs travel separately (priorRuns), summarised, not as raw notes.
 */
async function brief(env: Env, ticketId: number): Promise<BriefMessage[]> {
  const { results } = await env.DB.prepare(
    `SELECT id, author, COALESCE((SELECT x.body FROM message_translations x WHERE x.message_id = ticket_messages.id AND x.locale = 'en-US'), body) AS body,
            internal, created_at FROM ticket_messages
      WHERE ticket_id = ? AND author IN ('client', 'ali') ORDER BY id`,
  )
    .bind(ticketId)
    .all<BriefMessage & { id: number }>();
  const { results: verdicts } = await env.DB.prepare(
    `SELECT 'review' AS author, 'Review of run ' || t.review_run_id || ': ' || r.summary AS body, 1 AS internal, r.finished_at AS created_at
       ${REVIEW_VERDICTS} ORDER BY r.id`,
  )
    .bind(ticketId)
    .all<BriefMessage>();
  const messages: BriefMessage[] = await withFiles(env, ticketId, results ?? [], true);
  return verdicts?.length ? [...messages, ...verdicts].sort((a, b) => a.created_at - b.created_at) : messages;
}

/**
 * Finished reviews of one ticket (bind its id). A review the owner's decision
 * closed first is `declined`, and its late report is not a verdict.
 */
const REVIEW_VERDICTS = `FROM tickets t JOIN ticket_runs r ON r.ticket_id = t.id AND r.status = 'ok'
      WHERE t.review_of = ? AND t.status IN ('review', 'done')`;

/** Whether a review of this ticket finished after `since` (unix seconds). */
export async function reviewedSince(env: Env, ticketId: number, since: number): Promise<boolean> {
  return Boolean(await env.DB.prepare(`SELECT 1 ${REVIEW_VERDICTS} AND r.finished_at > ? LIMIT 1`).bind(ticketId, since).first());
}

/**
 * Settle a ticket's open reviews when the work is decided on or sent back: a
 * finished review is done, one that has not reported has nothing left to
 * judge, and a running one is told to stop. Safe to repeat.
 */
export function closeReviewStatements(env: Env, ticketId: number, t: number) {
  return [
    env.DB.prepare(
      `UPDATE ticket_runs SET cancel_requested = 1, lease_expires_at = MIN(COALESCE(lease_expires_at, ?), ?)
        WHERE status = 'running' AND ticket_id IN (SELECT id FROM tickets WHERE review_of = ?)`,
    ).bind(t + 60, t + 60, ticketId),
    env.DB.prepare(
      `UPDATE tickets SET status = CASE WHEN status = 'review' THEN 'done' ELSE 'declined' END, updated_at = ?
        WHERE review_of = ? AND status NOT IN ('done', 'declined')`,
    ).bind(t, ticketId),
  ];
}

/** Everything a claim returns about the ticket it took. */
async function claimedTicket(env: Env, ticketId: number) {
  return env.DB.prepare(
    `SELECT t.id, COALESCE(t.title_en, t.title) AS title, t.status, t.attention, t.budget_cents,
            p.slug, p.name AS project_name, t.bot_id, t.review_of, t.review_run_id
       FROM tickets t LEFT JOIN projects p ON p.id = t.project_id
      WHERE t.id = ?`,
  )
    .bind(ticketId)
    .first<Claimed['ticket']>();
}

/**
 * Claim one specific ticket for a named executor.
 *
 * The guarded insert and status flip ride one D1 batch, so two executors racing
 * for the same ticket cannot both win, and a failed claim cannot leave the
 * ticket in progress without a run. A bot ticket needs its own botId and a
 * sessionId; ordinary claims cannot take a bot ticket.
 *
 * @returns the ticket, its brief, and the run that now owns it; or an error code.
 */
export async function claimTicketById(
  env: Env,
  ticketId: number,
  options: Executor = {},
): Promise<{ ok: true; claimed: Claimed } | { ok: false; error: string }> {
  const executor = cleanExecutor(options.executor);
  const model = cleanModel(options.model);
  const hasBotId = options.botId !== undefined && options.botId !== null;
  const botId = hasBotId ? cleanBotId(options.botId) : null;
  if (hasBotId && botId === null) return { ok: false, error: 'bad_bot_id' };
  const hasSessionId = options.sessionId !== undefined && options.sessionId !== null;
  const sessionId = hasSessionId ? cleanSessionId(options.sessionId) : '';
  if (hasSessionId && !sessionId) return { ok: false, error: 'bad_session_id' };
  if (botId && !sessionId) return { ok: false, error: 'session_required' };
  const leaseSeconds = botId ? BOT_LEASE_SECONDS : ADMIN_LEASE_SECONDS;
  const t = now();
  const insertBot = botId ? "AND t.kind = 'system' AND t.bot_id = ?" : 'AND t.bot_id IS NULL';
  const updateBot = botId ? "AND kind = 'system' AND bot_id = ?" : 'AND bot_id IS NULL';
  const botBinds = botId ? [botId] : [];

  const [inserted, updated] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO ticket_runs (ticket_id, executor, model, status, lease_expires_at, attempt, started_at, session_id)
       SELECT t.id, ?, ?, 'running', ?, (SELECT count(*) + 1 FROM ticket_runs WHERE ticket_id = t.id AND released = 0), ?, ?
         FROM tickets t
        WHERE t.id = ? AND t.status = 'approved' ${insertBot}
       RETURNING id`,
    ).bind(executor, model, t + leaseSeconds, t, sessionId || null, ticketId, ...botBinds),
    env.DB.prepare(
      `UPDATE tickets SET status = 'in_progress', updated_at = ?, stalled_alerted_at = NULL
        WHERE id = ? AND status = 'approved' ${updateBot}
       RETURNING id`,
    ).bind(t, ticketId, ...botBinds),
  ]);
  const runId = Number((inserted?.results?.[0] as { id?: number } | undefined)?.id ?? 0);
  if (!runId || !updated?.results?.length) return { ok: false, error: 'not_claimable' };

  await env.DB.prepare(`INSERT INTO ticket_messages (ticket_id, author, body, created_at) VALUES (?, 'system', ?, ?)`)
    .bind(ticketId, 'Status changed to “In progress”.', t)
    .run();

  const ticket = await claimedTicket(env, ticketId);
  if (!ticket) return { ok: false, error: 'not_found' };

  return {
    ok: true,
    claimed: { ticket, messages: await brief(env, ticketId), previousRuns: await priorRuns(env, ticketId, runId), runId, executor, model, leaseSeconds },
  };
}

const reviewTitle = (title: string, titleEn: string | null) =>
  `Review: ${String(titleEn || title).replace(/\s+/g, ' ').trim()}`.slice(0, 140);

/**
 * The review handoff insert. It is guarded twice — the WHERE clause refuses a
 * second handoff for the same source ticket and run, and the unique
 * (review_of, review_run_id) index catches a race the check missed.
 *
 * The review ticket belongs to the first admin, never to the source ticket's
 * client: a client must not find internal review work in their portal.
 */
function reviewHandoffStatement(env: Env, ticketId: number, botId: string, runId: number, title: string, t: number) {
  return env.DB.prepare(
    `INSERT INTO tickets
       (user_id, project_id, title, status, kind, source, priority, requires, attention,
        created_at, updated_at, bot_id, review_of, review_run_id)
     SELECT COALESCE((SELECT u.id FROM users u WHERE u.role = 'admin' ORDER BY u.created_at LIMIT 1), t.user_id),
            t.project_id, ?, 'approved', 'system', 'dsh', t.priority, t.requires, 'auto',
            ?, ?, 'review', t.id, ?
       FROM tickets t
      WHERE t.id = ? AND t.bot_id = ? AND t.bot_id <> 'review' AND t.status = 'in_progress'
        AND EXISTS (SELECT 1 FROM ticket_runs r WHERE r.id = ? AND r.ticket_id = t.id)
        AND NOT EXISTS (SELECT 1 FROM tickets r WHERE r.review_of = t.id AND r.review_run_id = ?)
     RETURNING id`,
  ).bind(title, t, t, runId, ticketId, botId, runId, runId);
}

/**
 * Close the run that owns a ticket and move the ticket to review.
 *
 * A ticket Ali already moved on wins over a late report: the run is closed and
 * its cost counted, but the ticket stays where he put it. A report that arrives
 * with no open run (a claim from an older runner, or a crashed claim) still
 * records one while the ticket is in progress, so the history has no holes.
 *
 * A node names the run it holds. That report is only accepted while the run is
 * still running and still the node's — a node that slept through its lease
 * cannot report over the run that replaced it.
 *
 * A bot ticket must name both the run and the session that claimed it; without
 * those it never falls back to "the newest running run".
 *
 * @returns the cost recorded, in micro-dollars, and the ticket title for the
 * caller's notification; or an error code.
 */
export async function finishRun(
  env: Env,
  ticketId: number,
  report: RunReport,
  owner?: RunOwner,
): Promise<{ ok: true; costMicroUsd: number; title: string; late: boolean; runId: number; loopBroken: boolean; reviewTicketId: number | null; autoDeliver: 'land' | 'retry' | 'hold' | null } | { ok: false; error: string }> {
  const ticket = await env.DB.prepare(`SELECT id, title, title_en, status, bot_id, review_of, review_run_id FROM tickets WHERE id = ?`)
    .bind(ticketId)
    .first<{ id: number; title: string; title_en: string | null; status: string; bot_id: string | null; review_of: number | null; review_run_id: number | null }>();
  if (!ticket) return { ok: false, error: 'not_found' };

  // A verdict is the review ticket's call; on any other ticket it means nothing.
  const verdict = report.verdict ?? null;
  if (verdict !== null && ticket.review_of === null) return { ok: false, error: 'verdict_not_review' };

  const botTicket = typeof ticket.bot_id === 'string' && ticket.bot_id.length > 0;
  if (botTicket && (!Number.isInteger(owner?.runId) || (owner?.runId ?? 0) <= 0 || !owner?.sessionId)) {
    return { ok: false, error: 'run_owner_required' };
  }
  if (botTicket && report.sessionId !== owner?.sessionId) return { ok: false, error: 'session_mismatch' };

  const t = now();
  const costMicroUsd = Math.round(report.costUsd * 1_000_000);
  let open: { id: number } | null;
  if (owner) {
    const clauses = ['id = ?', 'ticket_id = ?', "status = 'running'"];
    const binds: unknown[] = [owner.runId, ticketId];
    if (owner.nodeId) {
      clauses.push('node_id = ?');
      binds.push(owner.nodeId);
    }
    if (owner.sessionId) {
      clauses.push('session_id = ?');
      binds.push(owner.sessionId);
    }
    open = await env.DB.prepare(`SELECT id FROM ticket_runs WHERE ${clauses.join(' AND ')}`)
      .bind(...binds)
      .first<{ id: number }>();
  } else {
    open = await env.DB.prepare(
      `SELECT id FROM ticket_runs WHERE ticket_id = ? AND status = 'running' ORDER BY id DESC LIMIT 1`,
    )
      .bind(ticketId)
      .first<{ id: number }>();
  }
  if (owner && !open) return { ok: false, error: 'lease_lost' };
  // A report with no run of its own only counts while the ticket is being worked on.
  if (!open && ticket.status !== 'in_progress') return { ok: false, error: 'not_in_progress' };

  // A run Ali moved past (he changed the status while it worked, or requeued it
  // and another run took it) is still recorded and its AI cost still counts —
  // the money was spent — but it does not move the ticket. Done and declined
  // tickets have a closed bill, so a late cost there is noted, not added.
  const superseded = open
    ? await env.DB.prepare(`SELECT 1 FROM ticket_runs WHERE ticket_id = ? AND status = 'running' AND id > ?`)
        .bind(ticketId, open.id)
        .first()
    : null;
  const late = ticket.status !== 'in_progress' || Boolean(superseded);
  const billable = ticket.status !== 'done' && ticket.status !== 'declined';

  const statements = [];
  if (open) {
    statements.push(
      env.DB.prepare(
        `UPDATE ticket_runs
            SET executor = ?, model = ?, status = ?, cost_usd = ?, cost_micro_usd = ?,
                branch = ?, commit_sha = ?, shared_to = ?, shared_ref = ?,
                session_id = ?, session_dir = ?, session_log = ?, diff_stat = ?, diff = ?, summary = ?,
                verify_ok = ?, verify_command = ?, verify_output = ?, finished_at = ?
          WHERE id = ? AND status = 'running'`,
      ).bind(
        report.executor,
        report.model,
        report.ok ? 'ok' : 'failed',
        report.costUsd,
        costMicroUsd,
        report.branch || null,
        report.commit || null,
        report.sharedTo,
        report.sharedRef || null,
        report.sessionId || null,
        report.sessionDir || null,
        report.sessionLog ? 1 : 0,
        report.diffStat || null,
        report.diff || null,
        report.summary,
        report.verify?.ok === null || report.verify?.ok === undefined ? null : report.verify.ok ? 1 : 0,
        report.verify?.command || null,
        report.verify?.output || null,
        t,
        open.id,
      ),
    );
  } else {
    statements.push(
      env.DB.prepare(
        `INSERT INTO ticket_runs
           (ticket_id, executor, model, status, cost_usd, cost_micro_usd, branch, commit_sha, shared_to, shared_ref,
            session_id, session_dir, session_log, diff_stat, diff, summary,
            verify_ok, verify_command, verify_output, started_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        ticketId,
        report.executor,
        report.model,
        report.ok ? 'ok' : 'failed',
        report.costUsd,
        costMicroUsd,
        report.branch || null,
        report.commit || null,
        report.sharedTo,
        report.sharedRef || null,
        report.sessionId || null,
        report.sessionDir || null,
        report.sessionLog ? 1 : 0,
        report.diffStat || null,
        report.diff || null,
        report.summary,
        report.verify?.ok === null || report.verify?.ok === undefined ? null : report.verify.ok ? 1 : 0,
        report.verify?.command || null,
        report.verify?.output || null,
        t,
        t,
      ),
    );
  }

  statements.push(
    env.DB.prepare(
      `INSERT INTO ticket_messages (ticket_id, author, body, internal, created_at) VALUES (?, 'runner', ?, 1, ?)`,
    ).bind(ticketId, runNote(report, owner?.nodeId), t),
  );
  if (late) {
    if (billable && costMicroUsd > 0) {
      statements.push(
        env.DB.prepare('UPDATE tickets SET ai_micro_usd = ai_micro_usd + ? WHERE id = ?').bind(costMicroUsd, ticketId),
      );
    }
    statements.push(
      env.DB.prepare(`INSERT INTO ticket_messages (ticket_id, author, body, internal, created_at) VALUES (?, 'system', ?, 1, ?)`).bind(
        ticketId,
        `Run ${open!.id} reported after the ticket had moved on; the status was left as it is.` +
          (costMicroUsd > 0 ? (billable ? '' : ` Its AI cost ($${report.costUsd.toFixed(4)}) was not added: the bill is closed.`) : ''),
        t,
      ),
    );
    await env.DB.batch(statements);
    const runId = open?.id ?? (await newestRunId(env, ticketId));
    return { ok: true, costMicroUsd: billable ? costMicroUsd : 0, title: ticket.title, late: true, runId, loopBroken: false, reviewTicketId: null, autoDeliver: null };
  }
  // The owner can move the ticket between the read above and this batch. Each
  // statement below checks the status itself, and the move to review goes last,
  // so a decision made meanwhile stands and nothing is handed off.
  const guarded = (query: string, ...values: unknown[]) =>
    env.DB.prepare(`${query} WHERE EXISTS (SELECT 1 FROM tickets WHERE id = ? AND status = 'in_progress')`).bind(...values, ticketId);
  // A successful review of an auto-deliver ticket acts on its verdict instead
  // of waiting for the owner: ship closes the source and asks the fleet to land
  // it, fix sends it back to the queue inside the same attempt cap the reaper
  // uses. Eligibility is checked again here, at verdict time: the project flag
  // may have been switched off, the ticket may have been moved onto a client's
  // project, or the run the review judged may no longer be the newest — any of
  // those holds the source in review for a person instead of acting. Every
  // source write is guarded on the source still being in review and this
  // review ticket still being in progress, so a decision the owner made
  // meanwhile is never overwritten.
  let autoDeliver: 'land' | 'retry' | 'hold' | null = null;
  let autoHoldReason: string | null = null;
  let source: { id: number; human_seconds: number; ai_micro_usd: number; first_preview: number } | null = null;
  if (report.ok && verdict !== null && ticket.review_of !== null) {
    const row = await env.DB.prepare(
      `SELECT t.id, t.kind, t.project_id, t.human_seconds, t.ai_micro_usd, t.first_preview,
              (SELECT p.auto_deliver FROM projects p WHERE p.id = t.project_id) AS project_auto_deliver,
              (SELECT r.id FROM ticket_runs r WHERE r.ticket_id = t.id ORDER BY r.started_at DESC, r.id DESC LIMIT 1) AS latest_run_id
         FROM tickets t WHERE t.id = ? AND t.auto_deliver = 1`,
    )
      .bind(ticket.review_of)
      .first<{
        id: number;
        kind: string;
        project_id: string | null;
        human_seconds: number;
        ai_micro_usd: number;
        first_preview: number;
        project_auto_deliver: number | null;
        latest_run_id: number | null;
      }>();
    if (row) {
      source = { id: row.id, human_seconds: row.human_seconds, ai_micro_usd: row.ai_micro_usd, first_preview: row.first_preview };
      if (row.kind !== 'system' || row.project_auto_deliver !== 1 || (await projectClientOwned(env, row.project_id ?? ''))) {
        autoDeliver = 'hold';
        autoHoldReason = 'Auto delivery no longer applies to this ticket or its project; it stays in review for a person.';
      } else if (ticket.review_run_id !== null && row.latest_run_id !== ticket.review_run_id) {
        autoDeliver = 'hold';
        autoHoldReason = 'This review judged an older run; the ticket stays in review for a person.';
      } else if (verdict === 'ship') {
        autoDeliver = 'land';
      } else {
        const { maxAttempts } = await getSettings(env);
        const sourceAttempts = Number(
          (await env.DB.prepare('SELECT count(*) AS n FROM ticket_runs WHERE ticket_id = ? AND released = 0').bind(source.id).first<{ n: number }>())
            ?.n ?? 0,
        );
        autoDeliver = sourceAttempts < maxAttempts ? 'retry' : 'hold';
        autoHoldReason =
          autoDeliver === 'hold'
            ? `Review asked for a fix, but the ticket already used its ${maxAttempts} attempts; it stays in review for a person.`
            : null;
      }
    }
  }

  const costIndex = statements.length;
  if (costMicroUsd > 0) {
    // Re-runs add up: the client pays for every run it took.
    statements.push(
      env.DB.prepare(`UPDATE tickets SET ai_micro_usd = ai_micro_usd + ? WHERE id = ? AND status NOT IN ('done', 'declined')`).bind(costMicroUsd, ticketId),
    );
  }
  const nextStatus = autoDeliver !== null ? 'done' : 'review';
  statements.push(
    guarded(
      `INSERT INTO ticket_messages (ticket_id, author, body, created_at) SELECT ?, 'system', ?, ?`,
      ticketId,
      nextStatus === 'done' ? 'Status changed to “Done”.' : 'Status changed to “In review”.',
      t,
    ),
  );
  // The verdict belongs on the ticket it judges. The next run reads it from the
  // review itself (see brief), so the note keeps its real author.
  if (ticket.review_of !== null) {
    statements.push(
      guarded(
        `INSERT INTO ticket_messages (ticket_id, author, body, internal, created_at) SELECT ?, 'runner', ?, 1, ?`,
        ticket.review_of,
        `Review #${ticketId} of run ${ticket.review_run_id ?? '?'}${report.ok ? '' : ' did not finish'}:\n\n${report.summary}`,
        t,
      ),
    );
  }

  // A successful bot run hands off to Review in the same batch: the run close,
  // the ticket move and the handoff ticket commit or roll back together, so a
  // failure can never leave a finished run without its review ticket. The bot
  // ticket always has an open run here (owner claims require one), so open.id
  // is the run the handoff names.
  const wantsHandoff = report.ok && botTicket && ticket.bot_id !== 'review' && open !== null;
  const handoffIndex = statements.length;
  if (wantsHandoff) {
    statements.push(reviewHandoffStatement(env, ticketId, ticket.bot_id as string, open!.id, reviewTitle(ticket.title, ticket.title_en), t));
  }

  /* The auto-delivery writes on the source ticket. Every one is guarded twice:
   * the source must still be in review, and this review ticket must still be
   * in progress — an owner who declined or moved either one between the read
   * and the batch leaves every write unapplied. The note goes first and the
   * status update second so the check runs before the flip it protects.
   * `autoGuardIndex` is the statement whose change count says whether the
   * verdict applied. */
  const autoGuard = `WHERE EXISTS (SELECT 1 FROM tickets WHERE id = ? AND status = 'review' AND auto_deliver = 1)
    AND EXISTS (SELECT 1 FROM tickets WHERE id = ? AND status = 'in_progress')`;
  const autoSourceWhere = `WHERE id = ? AND status = 'review' AND auto_deliver = 1
    AND EXISTS (SELECT 1 FROM tickets WHERE id = ? AND status = 'in_progress')`;
  let autoGuardIndex = -1;
  if (autoDeliver === 'land' && source) {
    const doneBill = billOf({
      humanSeconds: source.human_seconds,
      aiMicroUsd: source.ai_micro_usd,
      firstPreview: source.first_preview === 1,
    });
    statements.push(
      env.DB.prepare(`INSERT INTO ticket_messages (ticket_id, author, body, created_at) SELECT ?, 'system', ?, ? ${autoGuard}`).bind(
        source.id,
        'Status changed to “Done”.',
        t,
        source.id,
        ticketId,
      ),
      env.DB.prepare(
        `UPDATE tickets SET status = 'done', price_cents = ?, land_requested_at = ?, landed_ref = NULL, landed_sha = NULL,
                client_waiting_since = NULL, updated_at = ? ${autoSourceWhere}`,
      ).bind(doneBill.totalCents, t, t, source.id, ticketId),
    );
    autoGuardIndex = statements.length - 1;
  } else if (autoDeliver === 'retry' && source) {
    statements.push(
      env.DB.prepare(`INSERT INTO ticket_messages (ticket_id, author, body, created_at) SELECT ?, 'system', ?, ? ${autoGuard}`).bind(
        source.id,
        'Status changed to “Approved”.',
        t,
        source.id,
        ticketId,
      ),
      env.DB.prepare(`UPDATE tickets SET status = 'approved', updated_at = ? ${autoSourceWhere}`).bind(
        t,
        source.id,
        ticketId,
      ),
    );
    autoGuardIndex = statements.length - 1;
  } else if (autoDeliver === 'hold' && source) {
    statements.push(
      env.DB.prepare(`INSERT INTO ticket_messages (ticket_id, author, body, internal, created_at) SELECT ?, 'system', ?, 1, ? ${autoGuard}`).bind(
        source.id,
        autoHoldReason,
        t,
        source.id,
        ticketId,
      ),
    );
    autoGuardIndex = statements.length - 1;
  }

  statements.push(
    env.DB.prepare(`UPDATE tickets SET status = ?, updated_at = ? WHERE id = ? AND status = 'in_progress'`).bind(nextStatus, t, ticketId),
  );

  const batch = await env.DB.batch(statements);
  const runId = open?.id ?? (await newestRunId(env, ticketId));
  if (!batch[statements.length - 1]?.meta?.changes) {
    const billed = costMicroUsd > 0 && Boolean(batch[costIndex]?.meta?.changes);
    return { ok: true, costMicroUsd: billed ? costMicroUsd : 0, title: ticket.title, late: true, runId, loopBroken: false, reviewTicketId: null, autoDeliver: null };
  }
  // The source moved between the read and the batch: the verdict applied to
  // nothing, so the review closes but no land or send-back was recorded.
  if (autoDeliver !== null && source && !batch[autoGuardIndex]?.meta?.changes) {
    autoDeliver = 'hold';
    await env.DB.prepare(`INSERT INTO ticket_messages (ticket_id, author, body, internal, created_at) VALUES (?, 'system', ?, 1, ?)`)
      .bind(
        source.id,
        'The review verdict arrived after this ticket moved on; auto delivery was skipped.',
        t,
      )
      .run();
  }
  const handoffRow = wantsHandoff ? (batch[handoffIndex]?.results?.[0] as { id?: number } | undefined) : undefined;
  const reviewTicketId = typeof handoffRow?.id === 'number' ? handoffRow.id : null;

  // Phase 1 control-plane hooks: append-only decision journal (P8) and
  // attributed meter event (P10). Best-effort so legacy/ownerless fixtures
  // never block run completion.
  try {
    const tRow = await env.DB.prepare('SELECT project_id FROM tickets WHERE id = ?')
      .bind(ticketId)
      .first<{ project_id: string | null }>();
    const projectId = tRow?.project_id ?? null;
    const tenantId = projectId ? await ensureProjectTenant(env, projectId).catch(() => null) : null;
    await appendJournal(env, {
      tenantId,
      entityType: 'ticket',
      entityId: String(ticketId),
      event: report.ok ? 'verifying' : 'halted',
      actorType: 'agent',
      actorId: report.model || report.executor,
      payload: { runId, ok: report.ok, costMicroUsd, executor: report.executor, model: report.model },
    });
    if (tenantId && costMicroUsd > 0) {
      await recordMeterEvent(env, {
        tenantId,
        projectId: projectId ?? undefined,
        changeId: String(ticketId),
        runId,
        principalId: owner?.nodeId ?? report.executor,
        category: 'model_tokens',
        units: 1,
        costMicroUsd,
      });
    }
    if (!botTicket) {
      await enqueueAgentEventSafely(env, {
        key: `ticket:${ticketId}:run:${runId}:${report.ok ? 'ready' : 'failed'}`,
        kind: report.ok ? 'request.preview_ready' : 'request.run_failed',
        ticketId,
        projectId,
        actorKind: 'automation',
        summary: report.ok
          ? `Run #${runId} finished for request #${ticketId} — ready for review: ${String(ticket.title).replace(/\s+/g, ' ').slice(0, 160)}`
          : `Run #${runId} failed for request #${ticketId}: ${String(ticket.title).replace(/\s+/g, ' ').slice(0, 160)}`,
        payload: { runId, ok: report.ok, executor: report.executor, model: report.model },
      });
    }
  } catch {
    /* non-fatal bookkeeping */
  }

  // Loop breaker: enough consecutive failures with no new human input pauses
  // the work for a senior look instead of burning the budget on another round.
  let loopBroken = false;
  if (!report.ok) {
    const failedStreak = await consecutiveFailedRunsSinceHuman(env, ticketId);
    if (failedStreak >= LOOP_BREAKER_LIMIT) {
      loopBroken = true;
      await env.DB.prepare(
        `INSERT INTO ticket_messages (ticket_id, author, body, internal, created_at) VALUES (?, 'system', ?, 1, ?)`,
      )
        .bind(ticketId, `Loop breaker: ${failedStreak} consecutive runs failed without new input. Paused for senior engineer review.`, t)
        .run();
    }
  }
  return { ok: true, costMicroUsd, title: ticket.title, late: false, runId, loopBroken, reviewTicketId, autoDeliver };
}

/**
 * Renew a session-owned run's lease. The same session must still be the current
 * running attempt: a cancelled run, a moved ticket, an expired lease, or a
 * superseded run gets `stop: true` and no lease extension.
 */
export async function renewRunBySession(
  env: Env,
  runId: number,
  sessionId: string,
): Promise<{ ok: true; stop: boolean } | { ok: false; error: 'not_found' | 'forbidden' }> {
  const run = await env.DB.prepare(
    `SELECT r.id, r.ticket_id, r.session_id, r.status, r.cancel_requested, r.lease_expires_at,
            t.status AS ticket_status, t.bot_id,
            EXISTS (SELECT 1 FROM ticket_runs n
                     WHERE n.ticket_id = r.ticket_id AND n.status = 'running' AND n.id > r.id) AS superseded
       FROM ticket_runs r JOIN tickets t ON t.id = r.ticket_id
      WHERE r.id = ?`,
  )
    .bind(runId)
    .first<{
      id: number;
      ticket_id: number;
      session_id: string | null;
      status: string;
      cancel_requested: number;
      lease_expires_at: number | null;
      ticket_status: string;
      bot_id: string | null;
      superseded: number;
    }>();
  if (!run) return { ok: false, error: 'not_found' };
  if (!sessionId || run.session_id !== sessionId) return { ok: false, error: 'forbidden' };

  const t = now();
  // An expired lease is already lost even before the reaper marks the run:
  // renewing it would let a session outlive the lease that replaced it.
  const stop =
    run.status !== 'running' ||
    run.ticket_status !== 'in_progress' ||
    run.cancel_requested === 1 ||
    (run.lease_expires_at !== null && run.lease_expires_at <= t) ||
    Boolean(run.superseded);
  if (stop) return { ok: true, stop: true };

  const leaseSeconds = run.bot_id ? BOT_LEASE_SECONDS : ADMIN_LEASE_SECONDS;
  const row = await env.DB.prepare(
    `UPDATE ticket_runs
        SET lease_expires_at = ?
      WHERE id = ? AND session_id = ? AND status = 'running' AND cancel_requested = 0
        AND (lease_expires_at IS NULL OR lease_expires_at > ?)
        AND ticket_id IN (SELECT id FROM tickets WHERE status = 'in_progress')
        AND NOT EXISTS (SELECT 1 FROM ticket_runs n
                         WHERE n.ticket_id = ticket_runs.ticket_id AND n.status = 'running' AND n.id > ticket_runs.id)
      RETURNING id`,
  )
    .bind(t + leaseSeconds, runId, sessionId, t)
    .first<{ id: number }>();
  return { ok: true, stop: !row };
}

/** The run a report without an open row just created. */
async function newestRunId(env: Env, ticketId: number): Promise<number> {
  const row = await env.DB.prepare('SELECT id FROM ticket_runs WHERE ticket_id = ? ORDER BY id DESC LIMIT 1')
    .bind(ticketId)
    .first<{ id: number }>();
  return row?.id ?? 0;
}

/** Ticket list and detail queries alias tickets as t. Older runs can finish last. */
export const LATEST_RUN_STATUS_SQL = `(SELECT r.status FROM ticket_runs r WHERE r.ticket_id = t.id ORDER BY r.id DESC LIMIT 1) AS latest_run_status`;

/** Every run recorded for one ticket, oldest first. */
export async function ticketRuns(env: Env, ticketId: number) {
  const { results } = await env.DB.prepare(
    `SELECT id, executor, model, status, cost_micro_usd, cost_usd, branch, commit_sha, shared_to, shared_ref, diff_stat, diff, summary, started_at, finished_at,
            node_id, attempt, cancel_requested, session_id, session_dir, session_log,
            verify_ok, verify_command, verify_output
       FROM ticket_runs WHERE ticket_id = ? ORDER BY id`,
  )
    .bind(ticketId)
    .all();
  return results ?? [];
}

/** Runs still going, for the fleet view. */
export async function openRuns(env: Env) {
  const { results } = await env.DB.prepare(
    `SELECT r.id, r.ticket_id, r.executor, r.model, r.started_at, r.node_id, r.lease_expires_at, r.attempt,
            r.cancel_requested, r.session_id, r.session_dir, r.session_log, t.title, t.status AS ticket_status, p.slug
       FROM ticket_runs r
       JOIN tickets t ON t.id = r.ticket_id
       LEFT JOIN projects p ON p.id = t.project_id
      WHERE r.status = 'running' ORDER BY r.started_at`,
  ).all();
  return results ?? [];
}

/** The most recent runs across every ticket, newest first. */
export async function recentRuns(env: Env, limit = 40) {
  const { results } = await env.DB.prepare(
    `SELECT r.id, r.ticket_id, r.executor, r.model, r.status, r.cost_micro_usd, r.started_at, r.finished_at,
            r.node_id, r.attempt, r.session_id, r.session_dir, r.session_log, t.title, t.status AS ticket_status, p.slug
       FROM ticket_runs r
       JOIN tickets t ON t.id = r.ticket_id
       LEFT JOIN projects p ON p.id = t.project_id
      ORDER BY r.id DESC LIMIT ?`,
  )
    .bind(limit)
    .all();
  return results ?? [];
}
