/*
 * Owner-chat auto delivery (Phase 2a): the project flag, /admin/work's
 * autoDeliver + originSessionId, the review verdict that closes or sends back
 * an auto ticket, and the land-failure return to review.
 *
 * Runs the real portal routes over SQLite built from every migration.
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { portal } from '../src/portal.ts';
import { node } from '../src/node.ts';
import { claimTicketById } from '../src/runs.ts';
import { sha256 } from '../src/shared.ts';

const ADMIN = 'auto-deliver-admin-token';
const DEV_USER = 'auto-deliver-dev-token';
const RUNNER_TOKEN = 'auto-deliver-runner-token';
const SHA = 'a'.repeat(40);

async function fixture() {
  const sql = new DatabaseSync(':memory:');
  for (const file of readdirSync(new URL('../migrations/', import.meta.url)).filter((f) => f.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  }

  const statements = new Map<object, { query: string; values: unknown[] }>();
  const DB = {
    prepare(query: string) {
      const entry = { query, values: [] as unknown[] };
      const stmt: any = {
        bind(...args: unknown[]) {
          entry.values = args.map((v) => (v === undefined ? null : typeof v === 'boolean' ? Number(v) : v));
          return stmt;
        },
        async first() {
          return sql.prepare(query).get(...(entry.values as never[])) ?? null;
        },
        async all() {
          return { results: sql.prepare(query).all(...(entry.values as never[])) };
        },
        async run() {
          const r = sql.prepare(query).run(...(entry.values as never[]));
          return { meta: { changes: Number(r.changes) } };
        },
      };
      statements.set(stmt, entry);
      return stmt;
    },
    async batch(list: any[]) {
      const out: any[] = [];
      sql.exec('BEGIN');
      try {
        for (const stmt of list) {
          const entry = statements.get(stmt);
          assert.ok(entry, 'batch statement was prepared by this fixture');
          const rows = sql.prepare(entry.query).all(...(entry.values as never[]));
          const changes = Number((sql.prepare('SELECT changes() AS n').get() as { n: number }).n);
          out.push({ results: rows, success: true, meta: { changes } });
        }
        sql.exec('COMMIT');
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
      return out;
    },
  };

  const mail: unknown[] = [];
  const env = {
    DB,
    RUNNER_TOKEN,
    RATE_LIMIT: { async get() { return null; }, async put() {} },
    SESSION_SECRET: 'auto-deliver-test-secret-that-is-long-enough',
    PORTAL_URL: 'https://ptechsolutions.net',
    PORTAL_FROM_EMAIL: 'portal@ptechsolutions.net',
    EMAIL: { async send(message: unknown) { mail.push(message); return true; } },
    MAILER: { async send(message: unknown) { mail.push(message); return true; } },
  } as any;

  sql.exec(`
    INSERT INTO users (id, email, role, created_at, verified_at) VALUES
      ('admin', 'admin@example.com', 'admin', 1, 1),
      ('client', 'client@example.com', 'client', 1, 1),
      ('devuser', 'dev@example.com', 'client', 1, 1);
    INSERT INTO projects (id, slug, name, kind, created_by, created_at)
      VALUES ('p1', 'shop', 'The Shop', 'existing', 'client', 1),
             ('p2', 'internal', 'Internal Tool', 'existing', NULL, 1);
    UPDATE projects SET owner_user_id = 'client' WHERE id = 'p1';
    INSERT INTO user_projects (user_id, project_id) VALUES ('client', 'p1');
    INSERT INTO project_memberships (project_id, user_id, member_type, granted_by, created_at)
      VALUES ('p1', 'devuser', 'trusted_developer', 'admin', 1);
  `);

  const expires = Math.floor(Date.now() / 1000) + 3600;
  const session = sql.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)');
  for (const [token, userId] of [[ADMIN, 'admin'], [DEV_USER, 'devuser']]) {
    session.run(await sha256(token), userId, expires, 1);
  }

  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil(p: Promise<unknown>) { pending.push(p); }, passThroughOnException() {} } as any;
  const request = async (token: string, method: string, path: string, body?: unknown) => {
    const res = await portal.request(
      path,
      {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      },
      env,
      ctx,
    );
    const settled = await Promise.allSettled(pending.splice(0));
    for (const result of settled) if (result.status === 'rejected') throw result.reason;
    return res;
  };
  const admin = (method: string, path: string, body?: unknown) => request(ADMIN, method, path, body);
  const dev = (method: string, path: string, body?: unknown) => request(DEV_USER, method, path, body);
  const nodeCall = (method: string, path: string, body?: unknown) =>
    node.request(
      path,
      {
        method,
        headers: { authorization: `Bearer ${RUNNER_TOKEN}`, 'content-type': 'application/json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      },
      env,
      ctx,
    );

  const ticket = (id: number) => sql.prepare('SELECT * FROM tickets WHERE id = ?').get(id) as any;
  const project = (id: string) => sql.prepare('SELECT * FROM projects WHERE id = ?').get(id) as any;
  const reviewTicket = (sourceId: number) =>
    sql.prepare('SELECT * FROM tickets WHERE review_of = ? ORDER BY id DESC LIMIT 1').get(sourceId) as any;
  const notes = (id: number) =>
    sql.prepare('SELECT * FROM ticket_messages WHERE ticket_id = ? ORDER BY id').all(id) as any[];

  /**
   * File an auto-deliver bot ticket on p2, run it, then claim its review.
   * Returns the review's ticket/run/session ids for the verdict report.
   */
  const runToReview = async (work: Record<string, unknown> = {}) => {
    const res = await admin('POST', '/admin/work', {
      projectId: 'p2',
      title: 'Auto task',
      brief: 'Do auto work',
      botId: 'dev',
      autoDeliver: true,
      originSessionId: 'sess-origin',
      ...work,
    });
    assert.equal(res.status, 201);
    const { id } = (await res.json()) as { id: number };
    const claim = await claimTicketById(env, id, { botId: 'dev', sessionId: 'sess-work', executor: 'dsh' });
    assert.equal(claim.ok, true);
    if (!claim.ok) throw new Error('unreachable');
    const workRes = await admin('POST', `/admin/tickets/${id}/run-result`, {
      ok: true,
      runId: claim.claimed.runId,
      sessionId: 'sess-work',
      summary: 'Work done',
      costUsd: 0.01,
    });
    assert.equal(workRes.status, 200);
    const review = reviewTicket(id);
    assert.ok(review, 'a review ticket was handed off');
    const reviewClaim = await claimTicketById(env, review.id, { botId: 'review', sessionId: 'sess-rev' });
    assert.equal(reviewClaim.ok, true);
    if (!reviewClaim.ok) throw new Error('unreachable');
    return { id, reviewId: review.id, reviewRunId: reviewClaim.claimed.runId };
  };
  const verdict = (reviewId: number, runId: number, extra: Record<string, unknown>) =>
    admin('POST', `/admin/tickets/${reviewId}/run-result`, {
      ok: true,
      runId,
      sessionId: 'sess-rev',
      summary: 'The verdict.',
      ...extra,
    });

  return { sql, env, admin, dev, nodeCall, ticket, project, reviewTicket, notes, runToReview, verdict, mail };
}

/* ——————————————————————— project flag ——————————————————————— */

test('autoDeliver defaults off and only a super-admin may set it on a PTech project', async () => {
  const f = await fixture();
  assert.equal(f.project('p1').auto_deliver, 0);
  assert.equal(f.project('p2').auto_deliver, 0);

  let res = await f.dev('PATCH', '/admin/projects/p1', { autoDeliver: true });
  assert.equal(res.status, 403, 'a trusted developer cannot flip it');

  res = await f.admin('PATCH', '/admin/projects/p1', { autoDeliver: true });
  assert.equal(res.status, 409);
  assert.equal(((await res.json()) as { error: string }).error, 'client_project');
  assert.equal(f.project('p1').auto_deliver, 0, 'a client project never takes the flag');

  res = await f.admin('PATCH', '/admin/projects/p2', { autoDeliver: true });
  assert.equal(res.status, 200);
  const patched = (await res.json()) as { project: { autoDeliver: boolean } };
  assert.equal(patched.project.autoDeliver, true);
  assert.equal(f.project('p2').auto_deliver, 1);

  const detail = (await (await f.admin('GET', '/admin/projects/p2')).json()) as { project: { autoDeliver: boolean } };
  assert.equal(detail.project.autoDeliver, true);
  const list = (await (await f.admin('GET', '/admin/projects')).json()) as { projects: { id: string; autoDeliver: boolean }[] };
  assert.equal(list.projects.find((p) => p.id === 'p2')?.autoDeliver, true);
  assert.equal(list.projects.find((p) => p.id === 'p1')?.autoDeliver, false);

  res = await f.admin('PATCH', '/admin/projects/p2', { autoDeliver: false });
  assert.equal(res.status, 200);
  assert.equal(f.project('p2').auto_deliver, 0);

  res = await f.admin('PATCH', '/admin/projects/p2', { autoDeliver: 'yes' });
  assert.equal(res.status, 400);
});

/* ——————————————————————— /admin/work ——————————————————————— */

test('POST /admin/work validates autoDeliver, originSessionId, the flag and ownership', async () => {
  const f = await fixture();
  await f.admin('PATCH', '/admin/projects/p2', { autoDeliver: true });
  const base = { projectId: 'p2', title: 'Auto task', brief: 'Do it' };

  let res = await f.dev('POST', '/admin/work', { projectId: 'p1', title: 'T', brief: 'B', autoDeliver: true, originSessionId: 'sess-1' });
  assert.equal(res.status, 403, 'auto delivery is super-admin only');

  res = await f.admin('POST', '/admin/work', { ...base, autoDeliver: true });
  assert.equal(res.status, 400, 'auto delivery without an origin session is rejected');
  assert.equal(((await res.json()) as { error: string }).error, 'bad_session_id');

  res = await f.admin('POST', '/admin/work', { ...base, originSessionId: 'sess-1' });
  assert.equal(res.status, 400, 'an origin session without autoDeliver is rejected');
  assert.equal(((await res.json()) as { error: string }).error, 'bad_auto_deliver');

  res = await f.admin('POST', '/admin/work', { projectId: 'p1', title: 'T', brief: 'B', botId: 'dev', autoDeliver: true, originSessionId: 'sess-1' });
  assert.equal(res.status, 409);
  assert.equal(((await res.json()) as { error: string }).error, 'auto_deliver_off');

  // A flagged client project (set past the API gate) is still refused here.
  f.sql.exec(`UPDATE projects SET auto_deliver = 1 WHERE id = 'p1'`);
  res = await f.admin('POST', '/admin/work', { projectId: 'p1', title: 'T', brief: 'B', botId: 'dev', autoDeliver: true, originSessionId: 'sess-1' });
  assert.equal(res.status, 409);
  assert.equal(((await res.json()) as { error: string }).error, 'client_project');

  res = await f.admin('POST', '/admin/work', { ...base, botId: 'dev', autoDeliver: true, originSessionId: 'sess-origin' });
  assert.equal(res.status, 201);
  const created = (await res.json()) as { id: number; status: string; autoDeliver: boolean; originSessionId: string };
  assert.equal(created.status, 'approved');
  assert.equal(created.autoDeliver, true);
  assert.equal(created.originSessionId, 'sess-origin');
  const row = f.ticket(created.id);
  assert.equal(row.auto_deliver, 1);
  assert.equal(row.origin_session_id, 'sess-origin');
  assert.equal(row.kind, 'system');

  res = await f.admin('POST', '/admin/work', base);
  assert.equal(res.status, 201, 'the ordinary path is unchanged');
  const plain = (await res.json()) as { id: number };
  assert.equal(f.ticket(plain.id).auto_deliver, 0);
  assert.equal(f.ticket(plain.id).origin_session_id, null);
});

test('auto delivery requires a bot ticket that will actually run', async () => {
  const f = await fixture();
  await f.admin('PATCH', '/admin/projects/p2', { autoDeliver: true });
  const base = { projectId: 'p2', title: 'Auto task', brief: 'Do it', autoDeliver: true, originSessionId: 'sess-1' };

  let res = await f.admin('POST', '/admin/work', base);
  assert.equal(res.status, 400, 'no bot means no review handoff means no delivery');
  assert.equal(((await res.json()) as { error: string }).error, 'bot_required');

  res = await f.admin('POST', '/admin/work', { ...base, botId: 'review' });
  assert.equal(res.status, 400, 'a review bot ticket never reviews itself');
  assert.equal(((await res.json()) as { error: string }).error, 'bot_required');

  res = await f.admin('POST', '/admin/work', { ...base, botId: 'dev', approve: false });
  assert.equal(res.status, 400, 'an unapproved ticket parks in new where nothing runs it');
  assert.equal(((await res.json()) as { error: string }).error, 'approve_required');
});

/* ——————————————————————— the verdict flow ——————————————————————— */

test('ship verdict closes source and review and requests the land', async () => {
  const f = await fixture();
  await f.admin('PATCH', '/admin/projects/p2', { autoDeliver: true });
  const { id, reviewId, reviewRunId } = await f.runToReview();
  assert.equal(f.ticket(id).status, 'review');

  const res = await f.verdict(reviewId, reviewRunId, { verdict: 'ship' });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { autoDeliver: string | null };
  assert.equal(body.autoDeliver, 'land');

  const source = f.ticket(id);
  assert.equal(source.status, 'done');
  assert.ok(source.land_requested_at > 0, 'the fleet is asked to land it');
  assert.equal(source.landed_ref, null);
  assert.notEqual(source.price_cents, null, 'the bill is closed');
  assert.equal(f.ticket(reviewId).status, 'done');
  assert.equal(
    f.sql.prepare('SELECT count(*) AS n FROM tickets WHERE review_of = ?').get(id)!.n,
    1,
    'one review ticket per run',
  );

  // A repeated report for the closed review run changes nothing.
  const again = await f.verdict(reviewId, reviewRunId, { verdict: 'ship' });
  assert.equal(again.status, 409);
  assert.equal(f.ticket(id).status, 'done');
  assert.ok(f.ticket(id).land_requested_at > 0);
});

test('fix verdict sends the source back to approved inside the attempt cap', async () => {
  const f = await fixture();
  await f.admin('PATCH', '/admin/projects/p2', { autoDeliver: true });
  const { id, reviewId, reviewRunId } = await f.runToReview();

  const res = await f.verdict(reviewId, reviewRunId, { verdict: 'fix' });
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as { autoDeliver: string | null }).autoDeliver, 'retry');

  const source = f.ticket(id);
  assert.equal(source.status, 'approved');
  assert.equal(source.land_requested_at, null);
  assert.equal(f.ticket(reviewId).status, 'done');

  // The retrying bot sees the finished review as fresh input in its brief.
  const again = await claimTicketById(f.env, id, { botId: 'dev', sessionId: 'sess-work-2', executor: 'dsh' });
  assert.equal(again.ok, true, 'the sent-back ticket is claimable again');
  if (!again.ok) throw new Error('unreachable');
  const reviewNote = again.claimed.messages.find((m) => String(m.body).startsWith('Review of run '));
  assert.ok(reviewNote, 'the review verdict reaches the next run as input');
});

test('fix verdict at the attempt cap holds the source in review', async () => {
  const f = await fixture();
  await f.admin('PATCH', '/admin/projects/p2', { autoDeliver: true });
  f.sql.prepare(`INSERT INTO settings (key, value, updated_at) VALUES ('maxAttempts', '1', 1)`).run();
  const { id, reviewId, reviewRunId } = await f.runToReview();

  const res = await f.verdict(reviewId, reviewRunId, { verdict: 'fix' });
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as { autoDeliver: string | null }).autoDeliver, 'hold');

  const source = f.ticket(id);
  assert.equal(source.status, 'review', 'Needs you: no infinite retry loop');
  const hold = f.notes(id).find((m) => String(m.body).includes('attempts'));
  assert.ok(hold, 'an internal note says why it stayed');
});

test('a successful review with no verdict leaves the auto ticket in review', async () => {
  const f = await fixture();
  await f.admin('PATCH', '/admin/projects/p2', { autoDeliver: true });
  const { id, reviewId, reviewRunId } = await f.runToReview();

  const res = await f.verdict(reviewId, reviewRunId, {});
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as { autoDeliver: string | null }).autoDeliver, null);
  assert.equal(f.ticket(id).status, 'review');
  assert.equal(f.ticket(reviewId).status, 'review', 'the review waits on the owner like any other');
});

test('a verdict on a non-auto review changes nothing', async () => {
  const f = await fixture();
  await f.admin('PATCH', '/admin/projects/p2', { autoDeliver: true });
  const res = await f.admin('POST', '/admin/work', { projectId: 'p2', title: 'Manual task', brief: 'Do it', botId: 'dev' });
  const { id } = (await res.json()) as { id: number };
  const claim = await claimTicketById(f.env, id, { botId: 'dev', sessionId: 'sess-work' });
  assert.equal(claim.ok, true);
  if (!claim.ok) throw new Error('unreachable');
  await f.admin('POST', `/admin/tickets/${id}/run-result`, { ok: true, runId: claim.claimed.runId, sessionId: 'sess-work', summary: 'done' });
  const review = f.reviewTicket(id);
  const reviewClaim = await claimTicketById(f.env, review.id, { botId: 'review', sessionId: 'sess-rev' });
  assert.equal(reviewClaim.ok, true);
  if (!reviewClaim.ok) throw new Error('unreachable');

  const verdictRes = await f.verdict(review.id, reviewClaim.claimed.runId, { verdict: 'ship' });
  assert.equal(verdictRes.status, 200);
  assert.equal(((await verdictRes.json()) as { autoDeliver: string | null }).autoDeliver, null);
  assert.equal(f.ticket(id).status, 'review', 'the owner still decides');
  assert.equal(f.ticket(review.id).status, 'review');
});

test('a verdict on a review the owner declined ships nothing', async () => {
  const f = await fixture();
  await f.admin('PATCH', '/admin/projects/p2', { autoDeliver: true });
  const { id, reviewId, reviewRunId } = await f.runToReview();

  // The owner declined the review between its claim and the report.
  f.sql.prepare(`UPDATE tickets SET status = 'declined' WHERE id = ?`).run(reviewId);
  const res = await f.verdict(reviewId, reviewRunId, { verdict: 'ship' });
  assert.equal(res.status, 200);
  const source = f.ticket(id);
  assert.equal(source.status, 'review', 'a declined review lands nothing');
  assert.equal(source.land_requested_at, null);
});

test('a verdict that lands after the source moved on is skipped, not shipped', async () => {
  const f = await fixture();
  await f.admin('PATCH', '/admin/projects/p2', { autoDeliver: true });
  const { id, reviewId, reviewRunId } = await f.runToReview();

  // The owner closed the source before the verdict report arrived.
  f.sql.prepare(`UPDATE tickets SET status = 'done' WHERE id = ?`).run(id);
  const res = await f.verdict(reviewId, reviewRunId, { verdict: 'ship' });
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as { autoDeliver: string | null }).autoDeliver, 'hold');
  const source = f.ticket(id);
  assert.equal(source.status, 'done', "the owner's decision stands");
  assert.equal(source.land_requested_at, null, 'no land was requested');
  assert.ok(f.notes(id).find((m) => String(m.body).includes('moved on')), 'the skipped verdict leaves a note');
  assert.equal(f.ticket(reviewId).status, 'done', 'the review itself still closes');
});

test('a ship verdict holds when the project flag was switched off after the run', async () => {
  const f = await fixture();
  await f.admin('PATCH', '/admin/projects/p2', { autoDeliver: true });
  const { id, reviewId, reviewRunId } = await f.runToReview();
  await f.admin('PATCH', '/admin/projects/p2', { autoDeliver: false });

  const res = await f.verdict(reviewId, reviewRunId, { verdict: 'ship' });
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as { autoDeliver: string | null }).autoDeliver, 'hold');
  assert.equal(f.ticket(id).status, 'review', 'it waits for the owner instead of shipping');
  assert.equal(f.ticket(id).land_requested_at, null);
  assert.equal(f.ticket(reviewId).status, 'done');
});

test('a ship verdict holds when the project became client-owned', async () => {
  const f = await fixture();
  await f.admin('PATCH', '/admin/projects/p2', { autoDeliver: true });
  const { id, reviewId, reviewRunId } = await f.runToReview();
  f.sql.exec(`INSERT INTO user_projects (user_id, project_id) VALUES ('client', 'p2')`);

  const res = await f.verdict(reviewId, reviewRunId, { verdict: 'ship' });
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as { autoDeliver: string | null }).autoDeliver, 'hold');
  assert.equal(f.ticket(id).status, 'review');
  assert.equal(f.ticket(id).land_requested_at, null);
});

test('moving an auto ticket to a project without the flag clears its delivery', async () => {
  const f = await fixture();
  await f.admin('PATCH', '/admin/projects/p2', { autoDeliver: true });
  const { id, reviewId, reviewRunId } = await f.runToReview();

  const res = await f.admin('PATCH', `/admin/tickets/${id}`, { projectId: 'p1' });
  assert.equal(res.status, 200);
  assert.equal(f.ticket(id).project_id, 'p1');
  assert.equal(f.ticket(id).auto_deliver, 0, 'the destination never opted in, so the flag clears');

  const verdictRes = await f.verdict(reviewId, reviewRunId, { verdict: 'ship' });
  assert.equal(verdictRes.status, 200);
  assert.equal(((await verdictRes.json()) as { autoDeliver: string | null }).autoDeliver, null);
  assert.equal(f.ticket(id).status, 'review', 'the moved ticket waits for the owner like any other');
});

test('a ship verdict on a stale review run holds the source', async () => {
  const f = await fixture();
  await f.admin('PATCH', '/admin/projects/p2', { autoDeliver: true });
  const { id, reviewId, reviewRunId } = await f.runToReview();

  // A newer run started before this review's verdict arrived.
  f.sql.prepare(`INSERT INTO ticket_runs (ticket_id, executor, status, started_at) VALUES (?, 'dsh', 'running', unixepoch())`).run(id);

  const res = await f.verdict(reviewId, reviewRunId, { verdict: 'ship' });
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as { autoDeliver: string | null }).autoDeliver, 'hold');
  assert.equal(f.ticket(id).status, 'review', 'a verdict on an old run ships nothing');
  assert.equal(f.ticket(id).land_requested_at, null);
  assert.ok(f.notes(id).find((m) => String(m.body).includes('older run')), 'the hold says why');
});

/* ——————————————————————— verdict validation ——————————————————————— */

test('verdict values are validated and refused on non-review tickets', async () => {
  const f = await fixture();
  await f.admin('PATCH', '/admin/projects/p2', { autoDeliver: true });
  const res = await f.admin('POST', '/admin/work', {
    projectId: 'p2',
    title: 'Auto task',
    brief: 'Do it',
    botId: 'dev',
    autoDeliver: true,
    originSessionId: 'sess-origin',
  });
  const { id } = (await res.json()) as { id: number };
  const claim = await claimTicketById(f.env, id, { botId: 'dev', sessionId: 'sess-work' });
  assert.equal(claim.ok, true);
  if (!claim.ok) throw new Error('unreachable');

  let report = await f.admin('POST', `/admin/tickets/${id}/run-result`, {
    ok: true,
    runId: claim.claimed.runId,
    sessionId: 'sess-work',
    verdict: 'ship',
  });
  assert.equal(report.status, 400);
  assert.equal(((await report.json()) as { error: string }).error, 'verdict_not_review');

  report = await f.admin('POST', `/admin/tickets/${id}/run-result`, {
    ok: true,
    runId: claim.claimed.runId,
    sessionId: 'sess-work',
    verdict: 'maybe',
  });
  assert.equal(report.status, 400);
  assert.equal(((await report.json()) as { error: string }).error, 'bad_verdict');

  report = await f.admin('POST', `/admin/tickets/${id}/run-result`, {
    ok: true,
    runId: claim.claimed.runId,
    sessionId: 'sess-work',
    summary: 'done',
  });
  assert.equal(report.status, 200, 'a plain report still works');
});

/* ——————————————————————— land failure ——————————————————————— */

test('a failed land returns an auto ticket to review; a successful one stays done', async () => {
  const f = await fixture();
  await f.admin('PATCH', '/admin/projects/p2', { autoDeliver: true });

  const { id, reviewId, reviewRunId } = await f.runToReview();
  await f.verdict(reviewId, reviewRunId, { verdict: 'ship' });
  assert.equal(f.ticket(id).status, 'done');
  assert.ok(f.ticket(id).land_requested_at > 0);

  const res = await f.nodeCall('POST', `/node/land/${id}/result`, { ok: false, error: 'push rejected' });
  assert.equal(res.status, 200);
  const failed = f.ticket(id);
  assert.equal(failed.status, 'review', 'the failed land does not stay silently done');
  assert.equal(failed.land_requested_at, null);
  assert.equal(failed.price_cents, null, 'the frozen bill unfreezes like a send-back');
  assert.ok(f.notes(id).find((m) => String(m.body).includes('Could not land')));

  // The request is consumed: a second result — a late or duplicate report —
  // must not move the ticket again.
  const dup = await f.nodeCall('POST', `/node/land/${id}/result`, { ok: false, error: 'late dup' });
  assert.equal(dup.status, 409);
  assert.equal(((await dup.json()) as { error: string }).error, 'no_land_request');
  assert.equal(f.ticket(id).status, 'review');

  const second = await f.runToReview();
  await f.verdict(second.reviewId, second.reviewRunId, { verdict: 'ship' });
  const okRes = await f.nodeCall('POST', `/node/land/${second.id}/result`, { ok: true, ref: 'main', sha: SHA });
  assert.equal(okRes.status, 200);
  const landed = f.ticket(second.id);
  assert.equal(landed.status, 'done');
  assert.equal(landed.landed_ref, 'main');
  assert.equal(landed.landed_sha, SHA);
});

test('a failed land on an ordinary done ticket leaves it done', async () => {
  const f = await fixture();
  f.sql.prepare(
    `INSERT INTO tickets (user_id, project_id, title, status, kind, land_requested_at, created_at, updated_at)
     VALUES ('admin', 'p2', 'Manual', 'done', 'system', unixepoch(), 1, 1)`,
  ).run();
  const id = Number((f.sql.prepare('SELECT last_insert_rowid() AS id').get() as { id: number }).id);
  const res = await f.nodeCall('POST', `/node/land/${id}/result`, { ok: false, error: 'push rejected' });
  assert.equal(res.status, 200);
  assert.equal(f.ticket(id).status, 'done', 'non-auto tickets keep the old behavior');
});

test('a land result with no pending request is rejected and moves nothing', async () => {
  const f = await fixture();
  f.sql.prepare(
    `INSERT INTO tickets (user_id, project_id, title, status, kind, auto_deliver, created_at, updated_at)
     VALUES ('admin', 'p2', 'Auto', 'done', 'system', 1, 1, 1)`,
  ).run();
  const id = Number((f.sql.prepare('SELECT last_insert_rowid() AS id').get() as { id: number }).id);
  const res = await f.nodeCall('POST', `/node/land/${id}/result`, { ok: false, error: 'forged' });
  assert.equal(res.status, 409);
  assert.equal(((await res.json()) as { error: string }).error, 'no_land_request');
  assert.equal(f.ticket(id).status, 'done', 'a report nobody asked for reopens nothing');
  assert.ok(!f.notes(id).some((m) => String(m.body).includes('Could not land')), 'not even the note lands');
});
