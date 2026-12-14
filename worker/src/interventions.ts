/*
 * Project interventions: the three ways a person steps into a stuck ticket —
 * retry, handoff or unblock. A row is written only when the ticket belongs to
 * the project, in one INSERT ... SELECT, so a foreign ticket can never be
 * logged against it and no free text is stored.
 */

import { now, type Env } from './shared.ts';

export type InterventionKind = 'retry' | 'handoff' | 'unblock';

export interface Intervention {
  id: number;
  projectId: string;
  ticketId: number;
  actorId: string;
  kind: InterventionKind;
  createdAt: number;
}

interface InterventionRow {
  id: number;
  project_id: string;
  ticket_id: number;
  actor_id: string;
  kind: InterventionKind;
  created_at: number;
}

function toIntervention(row: InterventionRow): Intervention {
  return {
    id: row.id,
    projectId: row.project_id,
    ticketId: row.ticket_id,
    actorId: row.actor_id,
    kind: row.kind,
    createdAt: row.created_at,
  };
}

/**
 * Record one intervention. The insert selects the ticket itself, so it lands
 * atomically and only for a ticket the project owns; anything else writes
 * nothing and returns false.
 */
export async function recordIntervention(
  env: Env,
  projectId: string,
  actorId: string,
  ticketId: number,
  kind: InterventionKind,
): Promise<boolean> {
  const result = await env.DB.prepare(
    `INSERT INTO interventions (project_id, ticket_id, actor_id, kind, created_at)
     SELECT ?, t.id, ?, ?, ? FROM tickets t WHERE t.id = ? AND t.project_id = ?`,
  )
    .bind(projectId, actorId, kind, now(), ticketId, projectId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

/** The project's interventions, newest first, capped at 50. */
export async function listInterventions(env: Env, projectId: string): Promise<Intervention[]> {
  const { results } = await env.DB.prepare(
    `SELECT id, project_id, ticket_id, actor_id, kind, created_at
       FROM interventions WHERE project_id = ? ORDER BY id DESC LIMIT 50`,
  )
    .bind(projectId)
    .all<InterventionRow>();
  return (results ?? []).map(toIntervention);
}
