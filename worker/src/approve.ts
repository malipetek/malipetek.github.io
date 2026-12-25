/*
 * Auto-approval: a client request starts by itself; the gate is at publishing.
 *
 * When a client asks for something they should see a preview soon, so a node
 * can take the request straight away. Nothing goes live without the publish
 * step. The request no longer waits for Ali.
 *
 * Settings `reviewBeforeStart` (on by default) holds all of it: Ali looks at a
 * request before it goes to the fleet. The client only sees it as queued.
 *
 * When that is off, deliberately narrow:
 *   - only `kind = 'client'` requests (not system tasks, not intake, not proposals),
 *   - a client-set budget above the Settings cap still waits for a human,
 *   - the cap (Settings autoApproveCents) 0 turns the whole thing off.
 */
import { now, type Env } from './shared.ts';
import { getSettings } from './queue.ts';
import { enqueueAgentEventSafely } from './agentEvents.ts';

export interface AutoApproveTicket {
  status: string;
  kind: string;
  attention: string;
  budgetCents: number | null;
}

/** Whether this ticket may start without Ali. Pure, so the rule is testable. */
export function autoApproveDecision(ticket: AutoApproveTicket, capCents: number): boolean {
  if (!Number.isInteger(capCents) || capCents <= 0) return false;
  if (ticket.status !== 'new' || ticket.kind !== 'client') return false;
  const budget = ticket.budgetCents;
  // No budget (the default) starts. A budget at or under the cap starts; a
  // budget above it is the client asking for more than we start alone.
  return budget === null || (Number.isInteger(budget) && budget > 0 && budget <= capCents);
}

/**
 * Approve the ticket when the client's own choices allow it.
 * @returns true when it moved to approved.
 */
export async function maybeAutoApprove(env: Env, ticketId: number): Promise<boolean> {
  const { autoApproveCents, reviewBeforeStart } = await getSettings(env);
  if (reviewBeforeStart || autoApproveCents <= 0) return false;

  const ticket = await env.DB.prepare('SELECT status, kind, attention, budget_cents, proposed FROM tickets WHERE id = ?')
    .bind(ticketId)
    .first<{ status: string; kind: string; attention: string; budget_cents: number | null; proposed: number }>();
  if (!ticket) return false;
  // A team proposal is zero-spend until a human approves it — never auto.
  if (ticket.proposed === 1) return false;

  const decision = autoApproveDecision(
    {
      status: ticket.status,
      kind: ticket.kind,
      attention: ticket.attention,
      budgetCents: ticket.budget_cents,
    },
    autoApproveCents,
  );
  if (!decision) return false;

  const t = now();
  const moved = await env.DB.prepare(
    `UPDATE tickets SET status = 'approved', updated_at = ?, stalled_alerted_at = NULL
      WHERE id = ? AND status = 'new' RETURNING id`,
  )
    .bind(t, ticketId)
    .first<{ id: number }>();
  if (!moved) return false;

  // Internal: the client sees the status change; this is the reason on record.
  await env.DB.prepare(
    `INSERT INTO ticket_messages (ticket_id, author, body, internal, created_at) VALUES (?, 'system', ?, 1, ?)`,
  )
    .bind(
      ticketId,
      `Auto-approved: the request starts without waiting (auto-approve cap $${(autoApproveCents / 100).toFixed(2)}). A node can take it now.`,
      t,
    )
    .run();

  const summary = await env.DB.prepare('SELECT title, project_id FROM tickets WHERE id = ?')
    .bind(ticketId)
    .first<{ title: string; project_id: string | null }>();
  await enqueueAgentEventSafely(env, {
    key: `ticket:${ticketId}:approved:${t}`,
    kind: 'request.approved',
    ticketId,
    projectId: summary?.project_id ?? null,
    actorKind: 'automation',
    summary: `Request #${ticketId} auto-approved: ${String(summary?.title ?? '').replace(/\s+/g, ' ').slice(0, 200)}`,
    payload: { auto: true },
  });
  return true;
}
