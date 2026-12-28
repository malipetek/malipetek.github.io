/*
 * Merging tickets.
 *
 * A project collects many small requests (a tester's feedback, one screen at a
 * time). Merging moves several of them into one ticket so a single run does
 * them together:
 *
 *   - each merged ticket's messages are copied into the target, private and
 *     marked with where they came from, their pictures and recordings with
 *     them. A client's words stay a client's (author 'client'), so the run
 *     still reads them as untrusted request text;
 *   - each merged ticket is closed as done, with `merged_into` set and a line
 *     saying where its work goes on. No client mail and no bill: nothing was
 *     done on it yet;
 *   - with `run`, the target is approved, so the fleet takes it now.
 *
 * Only tickets of one project, none running, none already closed.
 */
import { now, type Env } from './shared.ts';
import { closeReviewStatements } from './runs.ts';
import { enqueueAgentEventSafely } from './agentEvents.ts';
import { storeFiles, type Upload } from './files.ts';

export const MERGE_LIMIT = 20;

export type MergeResult =
  | { ok: true; target: number; merged: number[]; skipped: { id: number; why: string }[]; approved: boolean }
  | { ok: false; error: string };

interface TicketRow {
  id: number;
  title: string;
  title_en: string | null;
  status: string;
  project_id: string | null;
  merged_into: number | null;
  bot_id: string | null;
}

const OPEN = new Set(['new', 'approved', 'review']);

/** Why a ticket cannot be merged into `target`, or null when it can. */
export function mergeRefusal(source: TicketRow | null, target: TicketRow): string | null {
  if (!source) return 'not found';
  if (source.id === target.id) return 'is the target';
  if (source.merged_into) return `already merged into #${source.merged_into}`;
  if (source.project_id !== target.project_id) return 'is on another project';
  if (source.status === 'in_progress') return 'is running';
  if (!OPEN.has(source.status)) return `is ${source.status}`;
  return null;
}

async function copyFiles(env: Env, fromTicket: number, messageId: number): Promise<Upload[]> {
  if (!env.FILES) return [];
  const { results } = await env.DB.prepare('SELECT id, name, type FROM ticket_files WHERE ticket_id = ? AND message_id = ? ORDER BY created_at, id')
    .bind(fromTicket, messageId)
    .all<{ id: string; name: string; type: string }>();
  const out: Upload[] = [];
  for (const file of results ?? []) {
    const object = await env.FILES.get(`tickets/${fromTicket}/${file.id}`);
    if (object) out.push({ name: file.name, type: file.type, data: await object.arrayBuffer() });
  }
  return out;
}

export async function mergeTickets(env: Env, targetId: number, sourceIds: number[], opts: { run?: boolean } = {}): Promise<MergeResult> {
  const select = 'SELECT id, title, title_en, status, project_id, merged_into, bot_id FROM tickets WHERE id = ?';
  const target = await env.DB.prepare(select).bind(targetId).first<TicketRow>();
  if (!target) return { ok: false, error: 'not_found' };
  if (target.merged_into) return { ok: false, error: 'target_merged' };
  if (target.status === 'in_progress') return { ok: false, error: 'target_running' };
  if (!OPEN.has(target.status)) return { ok: false, error: 'target_closed' };
  const ids = [...new Set(sourceIds.filter((n) => Number.isInteger(n) && n > 0))].slice(0, MERGE_LIMIT);
  if (!ids.length) return { ok: false, error: 'nothing_to_merge' };

  const merged: number[] = [];
  const skipped: { id: number; why: string }[] = [];
  const t = now();
  for (const id of ids) {
    const source = await env.DB.prepare(select).bind(id).first<TicketRow>();
    const why = mergeRefusal(source, target);
    if (why || !source) {
      skipped.push({ id, why: why ?? 'not found' });
      continue;
    }
    const title = source.title_en || source.title;
    const { results: messages } = await env.DB.prepare(
      `SELECT id, author, COALESCE((SELECT x.body FROM message_translations x WHERE x.message_id = ticket_messages.id AND x.locale = 'en-US'), body) AS body
         FROM ticket_messages WHERE ticket_id = ? AND author IN ('client', 'ali') ORDER BY id`,
    )
      .bind(id)
      .all<{ id: number; author: 'client' | 'ali'; body: string }>();
    await env.DB.prepare(`INSERT INTO ticket_messages (ticket_id, author, body, internal, created_at) VALUES (?, 'ali', ?, 1, ?)`)
      .bind(targetId, `Merged #${id} — ${title}. Its messages follow, marked [#${id}]; do it in this run too.`, t)
      .run();
    for (const m of messages ?? []) {
      const row = await env.DB.prepare(
        `INSERT INTO ticket_messages (ticket_id, author, body, internal, created_at) VALUES (?, ?, ?, 1, ?) RETURNING id`,
      )
        .bind(targetId, m.author, `[#${id}] ${m.body}`, t)
        .first<{ id: number }>();
      const files = await copyFiles(env, id, m.id);
      if (row && files.length) await storeFiles(env, targetId, row.id, files);
    }
    await env.DB.batch([
      env.DB.prepare(`UPDATE tickets SET status = 'done', merged_into = ?, price_cents = NULL, updated_at = ? WHERE id = ?`).bind(targetId, t, id),
      env.DB.prepare(`INSERT INTO ticket_messages (ticket_id, author, body, internal, created_at) VALUES (?, 'system', ?, 0, ?)`)
        .bind(id, `Merged into #${targetId}, where this request is done together with others.`, t),
      ...closeReviewStatements(env, id, t),
    ]);
    merged.push(id);
  }

  let approved = false;
  if (merged.length && opts.run && target.status !== 'approved') {
    await env.DB.batch([
      env.DB.prepare(`UPDATE tickets SET status = 'approved', proposed = 0, updated_at = ? WHERE id = ?`).bind(t, targetId),
      env.DB.prepare(`INSERT INTO ticket_messages (ticket_id, author, body, internal, created_at) VALUES (?, 'system', 'Status changed to “Approved”.', 0, ?)`)
        .bind(targetId, t),
      ...closeReviewStatements(env, targetId, t),
    ]);
    // The merge approved the target: paid work starts, so say so — unless a
    // bot owns it, whose work never reaches the attention lane.
    if (!target.bot_id) await enqueueAgentEventSafely(env, {
      // A merged target leaves `approved` only by moving on, and coming back
      // requires another merge; the key names the merge round so a replayed
      // request cannot double-emit while a later merge still reports itself.
      key: `ticket:${targetId}:approved:merge:${merged.join(',')}`,
      kind: 'request.approved',
      ticketId: targetId,
      projectId: target.project_id ?? null,
      actorKind: 'automation',
      summary: `Request #${targetId} approved by merge (${merged.length} request${merged.length === 1 ? '' : 's'} folded in)`,
      payload: { merge: true, merged },
    });
    approved = true;
  } else if (merged.length && opts.run) approved = true;
  return { ok: true, target: targetId, merged, skipped, approved };
}
