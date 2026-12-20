/*
 * The portal's attention outbox: a small, durable record of things the
 * operator's Superagent may need to notice. The Worker writes it beside the
 * portal state change. PTech Admin claims a batch with a lease, turns it into
 * one brief, then acknowledges or releases it.
 *
 * This is an attention pointer, not a transcript. It carries ids, a short
 * summary and a tiny payload only: no message bodies, no credentials, no
 * private run details.
 */

import { now, randomToken, type Env } from './shared.ts';
import { getSettings } from './queue.ts';

export const AGENT_EVENT_KINDS = [
  'request.created',
  'request.client_reply',
  'request.approved',
  'request.preview_ready',
  'request.run_failed',
  'request.stalled',
] as const;
export type AgentEventKind = (typeof AGENT_EVENT_KINDS)[number];

export const AGENT_EVENT_STATUSES = ['pending', 'claimed', 'briefed', 'done', 'dismissed'] as const;
export type AgentEventStatus = (typeof AGENT_EVENT_STATUSES)[number];

export interface AgentEventInput {
  key: string;
  kind: AgentEventKind;
  ticketId?: number | null;
  projectId?: string | null;
  actorKind?: 'client' | 'client_assistant' | 'owner' | 'system' | 'automation' | 'pairlink_guest';
  actorId?: string | null;
  summary: string;
  payload?: Record<string, unknown>;
  createdAt?: number;
}

export interface AgentEvent {
  id: number;
  event_key: string;
  kind: string;
  ticket_id: number | null;
  project_id: string | null;
  actor_kind: string;
  actor_id: string | null;
  summary: string;
  payload: Record<string, unknown>;
  status: string;
  attempts: number;
  claimed_by: string | null;
  claimed_at: number | null;
  lease_expires_at: number | null;
  briefed_at: number | null;
  session_id: string | null;
  closed_at: number | null;
  created_at: number;
  updated_at: number;
  ticket_title?: string | null;
  ticket_status?: string | null;
  project_name?: string | null;
  project_slug?: string | null;
}

export interface AgentEventCounts {
  pending: number;
  claimed: number;
  briefed: number;
  done: number;
  dismissed: number;
  paused: boolean;
}

type Row = Record<string, unknown>;

const EVENT_SELECT = `SELECT e.id, e.event_key, e.kind, e.ticket_id, e.project_id,
       e.actor_kind, e.actor_id, e.summary, e.payload_json, e.status, e.attempts,
       e.claimed_by, e.claimed_at, e.lease_expires_at, e.briefed_at, e.session_id, e.closed_at,
       e.created_at, e.updated_at,
       t.title AS ticket_title, t.status AS ticket_status,
       p.name AS project_name, p.slug AS project_slug
  FROM agent_events e
  LEFT JOIN tickets t ON t.id = e.ticket_id
  LEFT JOIN projects p ON p.id = e.project_id`;

function numberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function parsePayload(value: unknown): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(String(value ?? '{}'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function toAgentEvent(row: Row): AgentEvent {
  return {
    id: Number(row.id),
    event_key: String(row.event_key),
    kind: String(row.kind),
    ticket_id: numberOrNull(row.ticket_id),
    project_id: row.project_id == null ? null : String(row.project_id),
    actor_kind: String(row.actor_kind ?? 'system'),
    actor_id: row.actor_id == null ? null : String(row.actor_id),
    summary: String(row.summary ?? ''),
    payload: parsePayload(row.payload_json),
    status: String(row.status),
    attempts: Number(row.attempts ?? 0),
    claimed_by: row.claimed_by == null ? null : String(row.claimed_by),
    claimed_at: numberOrNull(row.claimed_at),
    lease_expires_at: numberOrNull(row.lease_expires_at),
    briefed_at: numberOrNull(row.briefed_at),
    session_id: row.session_id == null ? null : String(row.session_id),
    closed_at: numberOrNull(row.closed_at),
    created_at: Number(row.created_at ?? 0),
    updated_at: Number(row.updated_at ?? 0),
    ...(row.ticket_title !== undefined ? { ticket_title: row.ticket_title == null ? null : String(row.ticket_title) } : {}),
    ...(row.ticket_status !== undefined ? { ticket_status: row.ticket_status == null ? null : String(row.ticket_status) } : {}),
    ...(row.project_name !== undefined ? { project_name: row.project_name == null ? null : String(row.project_name) } : {}),
    ...(row.project_slug !== undefined ? { project_slug: row.project_slug == null ? null : String(row.project_slug) } : {}),
  };
}

/**
 * The INSERT statement, exposed separately so a caller that is already building
 * a D1 batch can put the event in the same batch as the state change.
 */
export function agentEventStatement(env: Env, input: AgentEventInput): D1PreparedStatement {
  const t = input.createdAt ?? now();
  return env.DB.prepare(
    `INSERT OR IGNORE INTO agent_events
       (event_key, kind, ticket_id, project_id, actor_kind, actor_id, summary,
        payload_json, status, attempts, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
  ).bind(
    input.key,
    input.kind,
    input.ticketId ?? null,
    input.projectId ?? null,
    input.actorKind ?? 'system',
    input.actorId ?? null,
    input.summary,
    JSON.stringify(input.payload ?? {}),
    t,
    t,
  );
}

/** Record an attention event. Repeating the same key is a no-op. */
export async function enqueueAgentEvent(env: Env, input: AgentEventInput): Promise<{ id: number | null; duplicate: boolean }> {
  const result = await agentEventStatement(env, input).run();
  const row = await env.DB.prepare('SELECT id FROM agent_events WHERE event_key = ?')
    .bind(input.key)
    .first<{ id: number }>();
  return { id: row?.id ?? null, duplicate: Number(result?.meta?.changes ?? 0) === 0 };
}

/**
 * The portal write already happened before the attention event is written.
 * A broken outbox must never turn that committed write into an error and make
 * the client retry a duplicate ticket or reply. Delivery is best effort here
 * (and logged); a missing event is an attention loss, not a data loss.
 */
export async function enqueueAgentEventSafely(env: Env, input: AgentEventInput): Promise<boolean> {
  try {
    const result = await enqueueAgentEvent(env, input);
    return result.id !== null;
  } catch (error) {
    console.error('[agent-events] could not record event', input.kind, input.key, error);
    return false;
  }
}

export interface ClaimAgentEventsOptions {
  claimant: string;
  limit?: number;
  leaseSeconds?: number;
}

/**
 * Claim pending events (or a claimed event whose lease has expired).
 *
 * The UPDATE ... RETURNING is the claim; SQLite serialises the write, so two
 * pollers cannot receive the same row. A unique per-call claim token is what
 * makes the acknowledgement unambiguous.
 */
export async function claimAgentEvents(
  env: Env,
  options: ClaimAgentEventsOptions,
): Promise<{ claimToken: string | null; items: AgentEvent[]; paused: boolean }> {
  const claimant = String(options.claimant ?? '').trim().slice(0, 120);
  if (!claimant) throw new Error('claimant is required');
  if ((await getSettings(env)).agentEventsPaused) return { claimToken: null, items: [], paused: true };

  const limit = Math.max(1, Math.min(25, Math.floor(Number(options.limit ?? 10) || 10)));
  const leaseSeconds = Math.max(15, Math.min(1800, Math.floor(Number(options.leaseSeconds ?? 120) || 120)));
  const t = now();
  const claimToken = `ac_${randomToken()}`;

  const claimed = await env.DB.prepare(
    `UPDATE agent_events
        SET status = 'claimed', claimed_by = ?, claim_token = ?, claimed_at = ?,
            lease_expires_at = ?, attempts = attempts + 1, updated_at = ?
      WHERE id IN (
        SELECT id FROM agent_events
         WHERE status = 'pending'
            OR (status = 'claimed' AND (lease_expires_at IS NULL OR lease_expires_at < ?))
         ORDER BY id ASC
         LIMIT ?
      )
      RETURNING id`,
  )
    .bind(claimant, claimToken, t, t + leaseSeconds, t, t, limit)
    .all<{ id: number }>();

  if (!claimed.results?.length) return { claimToken: null, items: [], paused: false };
  const rows = await env.DB.prepare(`${EVENT_SELECT} WHERE e.claim_token = ? ORDER BY e.id ASC`)
    .bind(claimToken)
    .all<Row>();
  return { claimToken, items: (rows.results ?? []).map(toAgentEvent), paused: false };
}

/** Mark a claimed event handled. The claim token must be the one that claimed it. */
export async function closeAgentEvent(
  env: Env,
  id: number,
  claimToken: string,
  outcome: 'done' | 'dismissed' = 'done',
): Promise<AgentEvent | null> {
  if (!Number.isInteger(id) || id <= 0) return null;
  const t = now();
  const row = await env.DB.prepare(
    `UPDATE agent_events
        SET status = ?, closed_at = ?, lease_expires_at = NULL, updated_at = ?
      WHERE id = ? AND status = 'claimed' AND claim_token = ?
      RETURNING id`,
  )
    .bind(outcome, t, t, id, claimToken)
    .first<{ id: number }>();
  if (!row) return null;
  const event = await env.DB.prepare(`${EVENT_SELECT} WHERE e.id = ?`).bind(id).first<Row>();
  return event ? toAgentEvent(event) : null;
}

/** Mark a claimed event as delivered to a session (prompt accepted, not yet evidence of a result). */
export async function briefAgentEvent(
  env: Env,
  id: number,
  claimToken: string,
  sessionId: string,
): Promise<AgentEvent | null> {
  if (!Number.isInteger(id) || id <= 0) return null;
  const sid = String(sessionId ?? '').trim().slice(0, 160);
  if (!sid) return null;
  const t = now();
  const row = await env.DB.prepare(
    `UPDATE agent_events
        SET status = 'briefed', briefed_at = ?, session_id = ?,
            lease_expires_at = NULL, updated_at = ?
      WHERE id = ? AND status = 'claimed' AND claim_token = ?
      RETURNING id`,
  )
    .bind(t, sid, t, id, claimToken)
    .first<{ id: number }>();
  if (!row) return null;
  const event = await env.DB.prepare(`${EVENT_SELECT} WHERE e.id = ?`).bind(id).first<Row>();
  return event ? toAgentEvent(event) : null;
}

/**
 * Brief a whole claimed group in one statement. A group is the unit the poller
 * turns into one session; marking only half of it briefed on a transient error
 * would let the next poll start a second session for the same ticket. The
 * count subquery makes the update all-or-none: if any id is no longer claimed
 * with this token, none of them move.
 */
export async function briefAgentEvents(
  env: Env,
  ids: number[],
  claimToken: string,
  sessionId: string,
): Promise<{ ok: boolean; items: AgentEvent[] }> {
  const valid = ids.filter((id) => Number.isInteger(id) && id > 0);
  const unique = [...new Set(valid)];
  if (unique.length !== valid.length || unique.length === 0 || unique.length > 25) return { ok: false, items: [] };
  const sid = String(sessionId ?? '').trim().slice(0, 160);
  if (!sid || !claimToken) return { ok: false, items: [] };
  const placeholders = unique.map(() => '?').join(',');
  const t = now();
  const updated = await env.DB.prepare(
    `UPDATE agent_events
        SET status = 'briefed', briefed_at = ?, session_id = ?,
            lease_expires_at = NULL, updated_at = ?
      WHERE id IN (${placeholders}) AND status = 'claimed' AND claim_token = ?
        AND (SELECT count(*) FROM agent_events WHERE id IN (${placeholders}) AND status = 'claimed' AND claim_token = ?) = ?
      RETURNING id`,
  )
    .bind(t, sid, t, ...unique, claimToken, ...unique, claimToken, unique.length)
    .all<{ id: number }>();
  if ((updated.results?.length ?? 0) !== unique.length) return { ok: false, items: [] };
  const rows = await env.DB.prepare(
    `${EVENT_SELECT} WHERE e.id IN (${placeholders}) AND e.claim_token = ? ORDER BY e.id ASC`,
  )
    .bind(...unique, claimToken)
    .all<Row>();
  return { ok: true, items: (rows.results ?? []).map(toAgentEvent) };
}

/** Give a claimed event back to the queue (for example after a transient wake failure). */
export async function releaseAgentEvent(env: Env, id: number, claimToken: string): Promise<boolean> {
  if (!Number.isInteger(id) || id <= 0) return false;
  const row = await env.DB.prepare(
    `UPDATE agent_events
        SET status = 'pending', claimed_by = NULL, claim_token = NULL,
            claimed_at = NULL, lease_expires_at = NULL, updated_at = ?
      WHERE id = ? AND status = 'claimed' AND claim_token = ?
      RETURNING id`,
  )
    .bind(now(), id, claimToken)
    .first<{ id: number }>();
  return Boolean(row);
}

/** The control room's list: newest events, optionally filtered by status. */
export async function listAgentEvents(
  env: Env,
  options: { status?: string | null; limit?: number } = {},
): Promise<AgentEvent[]> {
  const status = options.status && (AGENT_EVENT_STATUSES as readonly string[]).includes(options.status) ? options.status : null;
  const limit = Math.max(1, Math.min(200, Math.floor(Number(options.limit ?? 50) || 50)));
  const rows = await env.DB.prepare(
    `${EVENT_SELECT} ${status ? 'WHERE e.status = ?' : ''} ORDER BY e.id DESC LIMIT ?`,
  )
    .bind(...(status ? [status] : []), limit)
    .all<Row>();
  return (rows.results ?? []).map(toAgentEvent);
}

/** Cheap counters for the control room header. */
export async function agentEventCounts(env: Env): Promise<AgentEventCounts> {
  const { results } = await env.DB.prepare(
    `SELECT status, count(*) AS n FROM agent_events GROUP BY status`,
  ).all<{ status: string; n: number }>();
  const counts: AgentEventCounts = { pending: 0, claimed: 0, briefed: 0, done: 0, dismissed: 0, paused: false };
  for (const row of results ?? []) {
    if (row.status === 'pending' || row.status === 'claimed' || row.status === 'briefed' || row.status === 'done' || row.status === 'dismissed') {
      counts[row.status] = Number(row.n ?? 0);
    }
  }
  counts.paused = (await getSettings(env)).agentEventsPaused;
  return counts;
}
