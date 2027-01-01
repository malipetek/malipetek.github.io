/*
 * The active-run guard shared by every route that can move a ticket's project
 * or a project's repo: a run in flight reads the ticket's project for the
 * repo its land step pushes to, so neither may change underneath it.
 */
import type { Env } from './shared.ts';

/**
 * A ticket a run is working on right now: in progress, or holding a run that
 * has not finished.
 */
export async function ticketRunActive(env: Env, ticket: { id: number; status: string }): Promise<boolean> {
  if (ticket.status === 'in_progress') return true;
  const run = await env.DB.prepare(
    `SELECT 1 AS ok FROM ticket_runs WHERE ticket_id = ? AND status = 'running' AND finished_at IS NULL LIMIT 1`,
  )
    .bind(ticket.id)
    .first<{ ok: number }>();
  return Boolean(run);
}

/** The same guard for a whole project: any ticket mid-run freezes its repo. */
export async function projectRunActive(env: Env, projectId: string): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT 1 AS ok FROM tickets t
      WHERE t.project_id = ?
        AND (t.status = 'in_progress'
             OR EXISTS (SELECT 1 FROM ticket_runs r
                         WHERE r.ticket_id = t.id AND r.status = 'running' AND r.finished_at IS NULL))
      LIMIT 1`,
  )
    .bind(projectId)
    .first<{ ok: number }>();
  return Boolean(row);
}
