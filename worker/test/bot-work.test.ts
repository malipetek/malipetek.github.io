/*
 * M1a bot work: assignment and claim ownership, run-result safety, lease renewal,
 * fleet exclusion, the review handoff and quiet bot completion.
 *
 * Runs the real portal routes over SQLite built from every migration.
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { portal } from '../src/portal.ts';
import { claimForNode, queueView, reapExpired, takeNewStalls } from '../src/queue.ts';
import { claimTicketById } from '../src/runs.ts';
import { retryTickets } from '../src/maintenance.ts';
import { mergeTickets } from '../src/merge.ts';
import { buildWeeklyDigest } from '../src/watchmen.ts';
import { sha256 } from '../src/shared.ts';

const ADMIN = 'bot-work-admin-token';
const DEV_USER = 'bot-work-dev-token';
const CLIENT = 'bot-work-client-token';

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
    RATE_LIMIT: { async get() { return null; }, async put() {} },
    SESSION_SECRET: 'bot-work-test-secret-that-is-long-enough',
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
    INSERT INTO projects (id, slug, name, kind, brief, created_by, created_at)
      VALUES ('p1', 'shop', 'The Shop', 'existing', '{"what":"A shop"}', 'client', 1);
    UPDATE projects SET owner_user_id = 'client' WHERE id = 'p1';
    INSERT INTO user_projects (user_id, project_id) VALUES ('client', 'p1');
    INSERT INTO project_memberships (project_id, user_id, member_type, granted_by, created_at)
      VALUES ('p1', 'devuser', 'trusted_developer', 'admin', 1);
    INSERT INTO nodes (id, hostname, os, capabilities, executors, slugs, slots, version, health, last_seen_at, created_at)
      VALUES ('n1', 'n1', 'darwin', '[]', '["dsh"]', '["shop"]', 1, '1', '{}', unixepoch(), 1);
  `);

  const expires = Math.floor(Date.now() / 1000) + 3600;
  const session = sql.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)');
  for (const [token, userId] of [[ADMIN, 'admin'], [DEV_USER, 'devuser'], [CLIENT, 'client']]) {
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
  const addTicket = (values: Record<string, unknown> = {}) => {
    const row: Record<string, unknown> = {
      user_id: 'client',
      project_id: 'p1',
      title: 'Do the work',
      status: 'new',
      kind: 'system',
      source: 'dsh',
      priority: 0,
      requires: '[]',
      attention: 'auto',
      created_at: 1,
      updated_at: 1,
      ...values,
    };
    const columns = Object.keys(row);
    const found = sql.prepare(
      `INSERT INTO tickets (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')}) RETURNING id`,
    ).get(...(Object.values(row) as never[])) as { id: number };
    return found.id;
  };
  const ticket = (id: number) => sql.prepare('SELECT * FROM tickets WHERE id = ?').get(id) as any;
  const run = (id: number) => sql.prepare('SELECT * FROM ticket_runs WHERE id = ?').get(id) as any;
  const runCount = (ticketId: number) =>
    Number((sql.prepare('SELECT count(*) AS n FROM ticket_runs WHERE ticket_id = ?').get(ticketId) as { n: number }).n);

  return { sql, env, request, admin, client: (method: string, path: string, body?: unknown) => request(CLIENT, method, path, body), addTicket, ticket, run, runCount, mail };
}

test('super-admin assigns and clears botId only for eligible system tickets', async () => {
  const f = await fixture();
  const id = f.addTicket();
  let res = await f.admin('PATCH', `/admin/tickets/${id}`, { botId: 'dev' });
  assert.equal(res.status, 200);
  assert.equal(f.ticket(id).bot_id, 'dev');

  const detail = (await (await f.admin('GET', `/admin/tickets/${id}`)).json()) as any;
  assert.equal(detail.ticket.bot_id, 'dev');
  assert.equal(detail.ticket.review_of, null);
  assert.equal(detail.ticket.review_run_id, null);

  res = await f.admin('PATCH', `/admin/tickets/${id}`, { botId: null });
  assert.equal(res.status, 200);
  assert.equal(f.ticket(id).bot_id, null);
  res = await f.admin('PATCH', `/admin/tickets/${id}`, { botId: 'pm' });
  assert.equal(res.status, 200, 'a two-letter bot id is valid');
  assert.equal(f.ticket(id).bot_id, 'pm');
  res = await f.admin('PATCH', `/admin/tickets/${id}`, { botId: 'Bad Bot!' });
  assert.equal(res.status, 400);
  assert.equal(f.ticket(id).bot_id, 'pm');

  const approved = f.addTicket();
  res = await f.admin('PATCH', `/admin/tickets/${approved}`, { status: 'approved', botId: 'dev' });
  assert.equal(res.status, 200);
  assert.equal(f.ticket(approved).status, 'approved');
  assert.equal(f.ticket(approved).bot_id, 'dev');

  const clientTicket = f.addTicket({ kind: 'client' });
  res = await f.admin('PATCH', `/admin/tickets/${clientTicket}`, { botId: 'dev' });
  assert.equal(res.status, 400);
  assert.equal(f.ticket(clientTicket).bot_id, null);

  const started = f.addTicket({ status: 'in_progress' });
  res = await f.admin('PATCH', `/admin/tickets/${started}`, { botId: 'dev' });
  assert.equal(res.status, 409);
  assert.equal(f.ticket(started).bot_id, null);

  const trustedTicket = f.addTicket();
  assert.equal((await f.request(DEV_USER, 'GET', `/admin/tickets/${trustedTicket}`)).status, 200);
  res = await f.request(DEV_USER, 'PATCH', `/admin/tickets/${trustedTicket}`, { botId: 'dev' });
  assert.equal(res.status, 403);
  assert.equal(f.ticket(trustedTicket).bot_id, null);
});

test('POST /admin/work accepts botId only from a super-admin', async () => {
  const f = await fixture();
  const body = { projectId: 'p1', title: 'Bot task', brief: 'Do bot work' };

  let res = await f.request(DEV_USER, 'POST', '/admin/work', { ...body, botId: 'dev' });
  assert.equal(res.status, 403);
  assert.equal(Number((f.sql.prepare('SELECT count(*) AS n FROM tickets').get() as { n: number }).n), 0);

  res = await f.request(DEV_USER, 'POST', '/admin/work', body);
  assert.equal(res.status, 201, 'a trusted developer can still file work without a bot');

  res = await f.admin('POST', '/admin/work', { ...body, title: 'Assigned bot task', botId: 'dev' });
  assert.equal(res.status, 201);
  const { id } = (await res.json()) as { id: number };
  const row = f.ticket(id);
  assert.equal(row.bot_id, 'dev');
  assert.equal(row.kind, 'system');
  assert.equal(row.status, 'approved');

  res = await f.admin('POST', '/admin/work', { ...body, title: 'Bad bot', botId: 'not a bot id' });
  assert.equal(res.status, 400);
});

test('simultaneous bot claims create one run; a bot ticket refuses ordinary and wrong-bot claims', async () => {
  const f = await fixture();
  const id = f.addTicket({ status: 'approved', bot_id: 'dev' });
  const [a, b] = await Promise.all([
    claimTicketById(f.env, id, { botId: 'dev', sessionId: 'session-a', executor: 'dev', model: 'deepseek' }),
    claimTicketById(f.env, id, { botId: 'dev', sessionId: 'session-b', executor: 'dev', model: 'deepseek' }),
  ]);
  assert.equal(Number(a.ok) + Number(b.ok), 1, 'exactly one claim wins');
  assert.equal(f.runCount(id), 1);
  assert.equal(f.ticket(id).status, 'in_progress');
  const winner = f.sql.prepare('SELECT id, session_id, lease_expires_at, started_at FROM ticket_runs WHERE ticket_id = ?').get(id) as any;
  assert.ok(['session-a', 'session-b'].includes(winner.session_id));
  assert.equal(winner.lease_expires_at - winner.started_at, 3600, 'a bot lease lasts one hour');

  const ordinary = f.addTicket({ status: 'approved', bot_id: 'dev' });
  assert.equal((await claimTicketById(f.env, ordinary, { executor: 'runner' })).ok, false);
  assert.equal((await claimTicketById(f.env, ordinary, { botId: 'other', sessionId: 's', executor: 'other' })).ok, false);
  const noSession = await claimTicketById(f.env, ordinary, { botId: 'dev', executor: 'dev' });
  assert.equal(noSession.ok, false);
  assert.equal(noSession.ok ? '' : noSession.error, 'session_required');
  assert.equal(f.ticket(ordinary).status, 'approved');
  assert.equal(f.runCount(ordinary), 0);

  const httpTicket = f.addTicket({ status: 'approved', bot_id: 'dev' });
  const res = await f.admin('POST', `/admin/tickets/${httpTicket}/claim`, {
    botId: 'dev',
    sessionId: 'session-http',
    executor: 'dev',
    model: 'deepseek',
  });
  assert.equal(res.status, 200);
  const claimed = (await res.json()) as any;
  assert.equal(claimed.leaseSeconds, 3600);
  assert.equal(claimed.ticket.bot_id, 'dev');
  assert.equal(f.run(claimed.runId).session_id, 'session-http');

  const human = f.addTicket({ status: 'approved' });
  const usual = await claimTicketById(f.env, human, { executor: 'runner' });
  assert.equal(usual.ok, true);
  assert.equal(usual.ok ? usual.claimed.leaseSeconds : 0, 4 * 3600);
  assert.equal(f.run(usual.ok ? usual.claimed.runId : 0).session_id, null);
});

test('fleet claims and queueView exclude bot tickets', async () => {
  const f = await fixture();
  const bot = f.addTicket({ status: 'approved', bot_id: 'dev' });
  assert.deepEqual(await queueView(f.env), []);
  const node = await claimForNode(f.env, 'n1');
  assert.equal(node.claim, null);
  assert.equal(f.ticket(bot).status, 'approved');
  assert.equal(f.runCount(bot), 0);

  const ordinary = f.addTicket({ status: 'approved' });
  const got = await claimForNode(f.env, 'n1');
  assert.equal(got.claim?.ticket.id, ordinary);
});

test('a bot run-result requires the claimed runId and sessionId and never falls back to the newest run', async () => {
  const f = await fixture();
  const id = f.addTicket({ status: 'approved', bot_id: 'dev' });
  const claimedRes = await f.admin('POST', `/admin/tickets/${id}/claim`, {
    botId: 'dev',
    sessionId: 'session-good',
    executor: 'dev',
    model: 'deepseek',
  });
  assert.equal(claimedRes.status, 200);
  const { runId } = (await claimedRes.json()) as { runId: number };
  const report = { ok: true, summary: 'Finished the change', costUsd: 0.01, executor: 'dev', model: 'deepseek' };
  const result = (body: unknown) => f.admin('POST', `/admin/tickets/${id}/run-result`, body);

  assert.equal((await result({ ...report, sessionId: 'session-good' })).status, 400, 'runId is required');
  assert.equal((await result({ ...report, runId, sessionId: 'wrong' })).status, 409, 'wrong session is refused');
  assert.equal((await result({ ...report, runId: runId + 999, sessionId: 'session-good' })).status, 409, 'wrong run is refused');
  assert.equal(f.ticket(id).status, 'in_progress');
  assert.equal(f.run(runId).status, 'running');
  assert.equal((f.sql.prepare('SELECT count(*) AS n FROM tickets WHERE review_of = ?').get(id) as { n: number }).n, 0);
});

test('a successful bot run hands off one Review ticket, returns review fields, and emits no finish alert or email', async () => {
  const f = await fixture();
  const id = f.addTicket({ status: 'approved', bot_id: 'dev' });
  const claimedRes = await f.admin('POST', `/admin/tickets/${id}/claim`, {
    botId: 'dev',
    sessionId: 'session-review',
    executor: 'dev',
    model: 'deepseek',
  });
  const { runId } = (await claimedRes.json()) as { runId: number };
  const res = await f.admin('POST', `/admin/tickets/${id}/run-result`, {
    runId,
    sessionId: 'session-review',
    ok: true,
    summary: 'Finished the change',
    costUsd: 0.01,
    executor: 'dev',
    model: 'deepseek',
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as any;
  assert.equal(typeof body.reviewTicketId, 'number');
  assert.equal(f.ticket(id).status, 'review');
  assert.equal(f.run(runId).status, 'ok');

  const review = f.ticket(body.reviewTicketId);
  assert.equal(review.bot_id, 'review');
  assert.equal(review.user_id, 'admin', 'the review ticket belongs to the admin, not the client');
  assert.equal(review.review_of, id);
  assert.equal(review.review_run_id, runId);
  assert.equal(review.status, 'approved');
  assert.match(review.title, /^Review: /);

  const detail = (await (await f.admin('GET', `/admin/tickets/${review.id}`)).json()) as any;
  assert.equal(detail.ticket.bot_id, 'review');
  assert.equal(detail.ticket.review_of, id);
  assert.equal(detail.ticket.review_run_id, runId);

  assert.equal((f.sql.prepare('SELECT count(*) AS n FROM tickets WHERE review_of = ?').get(id) as { n: number }).n, 1);
  assert.throws(
    () => f.sql.prepare(
      `INSERT INTO tickets (user_id, project_id, title, status, kind, created_at, updated_at, review_of, review_run_id)
       VALUES ('client', 'p1', 'Duplicate review', 'approved', 'system', 1, 1, ?, ?)`,
    ).run(id, runId),
    /UNIQUE constraint failed/,
  );
  assert.equal(f.mail.length, 0, 'bot completion sends no finish email');
  assert.equal(
    (f.sql.prepare('SELECT count(*) AS n FROM agent_events WHERE ticket_id = ?').get(id) as { n: number }).n,
    0,
    'bot completion does not wake the attention queue',
  );

  const afterClose = await f.admin('POST', `/admin/tickets/${id}/run-result`, {
    runId,
    sessionId: 'session-review',
    ok: true,
    summary: 'Again',
  });
  assert.equal(afterClose.status, 409);
});

test('renewal extends the owning session lease; expiry makes the next renewal stop', async () => {
  const f = await fixture();
  const id = f.addTicket({ status: 'approved', bot_id: 'dev' });
  const claimed = await claimTicketById(f.env, id, {
    botId: 'dev',
    sessionId: 'session-renew',
    executor: 'dev',
    model: 'deepseek',
  });
  assert.equal(claimed.ok, true);
  const runId = claimed.ok ? claimed.claimed.runId : 0;
  assert.equal(f.run(runId).lease_expires_at - f.run(runId).started_at, 3600);

  assert.equal((await f.request(DEV_USER, 'POST', `/admin/runs/${runId}/renew`, { sessionId: 'session-renew' })).status, 403);
  let res = await f.admin('POST', `/admin/runs/${runId}/renew`, { sessionId: 'wrong' });
  assert.equal(res.status, 403);
  assert.equal(f.run(runId).lease_expires_at, f.run(runId).started_at + 3600);

  const before = Math.floor(Date.now() / 1000);
  res = await f.admin('POST', `/admin/runs/${runId}/renew`, { sessionId: 'session-renew' });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, stop: false });
  const extended = f.run(runId).lease_expires_at as number;
  assert.ok(extended >= before + 3600 && extended <= Math.floor(Date.now() / 1000) + 3600 + 2);

  f.sql.prepare('UPDATE ticket_runs SET lease_expires_at = 1 WHERE id = ?').run(runId);
  res = await f.admin('POST', `/admin/runs/${runId}/renew`, { sessionId: 'session-renew' });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, stop: true }, 'an expired lease stops the session before the reaper runs');
  assert.equal(f.run(runId).lease_expires_at, 1, 'an expired lease is not extended');

  assert.equal(await reapExpired(f.env), 1);
  assert.equal(f.run(runId).status, 'failed');
  assert.equal(f.ticket(id).status, 'approved');
  res = await f.admin('POST', `/admin/runs/${runId}/renew`, { sessionId: 'session-renew' });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, stop: true });
});

test('renew stop is set for a cancelled or superseded attempt', async () => {
  const f = await fixture();
  const firstTicket = f.addTicket({ status: 'approved', bot_id: 'dev' });
  const first = await claimTicketById(f.env, firstTicket, { botId: 'dev', sessionId: 'session-cancel', executor: 'dev' });
  assert.ok(first.ok);
  const firstRun = first.ok ? first.claimed.runId : 0;
  assert.equal((await f.admin('POST', `/admin/runs/${firstRun}/cancel`, {})).status, 200);
  let res = await f.admin('POST', `/admin/runs/${firstRun}/renew`, { sessionId: 'session-cancel' });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, stop: true });

  const secondTicket = f.addTicket({ status: 'approved', bot_id: 'dev' });
  const second = await claimTicketById(f.env, secondTicket, { botId: 'dev', sessionId: 'session-old', executor: 'dev' });
  assert.ok(second.ok);
  const oldRun = second.ok ? second.claimed.runId : 0;
  f.sql.prepare(
    `INSERT INTO ticket_runs (ticket_id, executor, status, started_at, lease_expires_at, attempt) VALUES (?, 'dev', 'running', 9999999999, 9999999999, 2)`,
  ).run(secondTicket);
  res = await f.admin('POST', `/admin/runs/${oldRun}/renew`, { sessionId: 'session-old' });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, stop: true });
});

test('a review handoff never reaches the client portal, even for a client-owned source ticket', async () => {
  const f = await fixture();
  // The fixture's system tickets are owned by 'client': without the internal
  // owner the handoff would copy that user_id and show up in their portal.
  const id = f.addTicket({ status: 'approved', bot_id: 'dev' });
  const claimedRes = await f.admin('POST', `/admin/tickets/${id}/claim`, {
    botId: 'dev',
    sessionId: 'session-portal',
    executor: 'dev',
    model: 'deepseek',
  });
  const { runId } = (await claimedRes.json()) as { runId: number };
  const res = await f.admin('POST', `/admin/tickets/${id}/run-result`, {
    runId,
    sessionId: 'session-portal',
    ok: true,
    summary: 'Finished the change',
    executor: 'dev',
    model: 'deepseek',
  });
  const { reviewTicketId } = (await res.json()) as { reviewTicketId: number };
  assert.equal(f.ticket(reviewTicketId).user_id, 'admin');

  const list = (await (await f.client('GET', '/portal/tickets')).json()) as { tickets: { id: number }[] };
  assert.ok(!list.tickets.some((t) => t.id === reviewTicketId), 'the review ticket is not in the client list');
  assert.equal((await f.client('GET', `/portal/tickets/${reviewTicketId}`)).status, 404);
  assert.equal((await f.client('GET', `/portal/tickets/${reviewTicketId}/context`)).status, 404);

  // A row written before the owner fix (client user_id, review_of set) is
  // still hidden: the visibility predicate excludes review handoffs outright.
  const legacy = f.addTicket({ user_id: 'client', kind: 'system', status: 'approved', review_of: id, review_run_id: null });
  const after = (await (await f.client('GET', '/portal/tickets')).json()) as { tickets: { id: number }[] };
  assert.ok(!after.tickets.some((t) => t.id === legacy), 'a legacy review row stays hidden');
  assert.equal((await f.client('GET', `/portal/tickets/${legacy}`)).status, 404);
});

test('a failed handoff insert rolls back the whole run finish, and the retry completes it', async () => {
  const f = await fixture();
  const id = f.addTicket({ status: 'approved', bot_id: 'dev' });
  const claimedRes = await f.admin('POST', `/admin/tickets/${id}/claim`, {
    botId: 'dev',
    sessionId: 'session-atomic',
    executor: 'dev',
    model: 'deepseek',
  });
  const { runId } = (await claimedRes.json()) as { runId: number };
  const report = {
    runId,
    sessionId: 'session-atomic',
    ok: true,
    summary: 'Finished the change',
    executor: 'dev',
    model: 'deepseek',
  };

  f.sql.exec(`CREATE TRIGGER block_review_handoff BEFORE INSERT ON tickets
    WHEN NEW.review_of IS NOT NULL BEGIN SELECT RAISE(ABORT, 'handoff blocked'); END`);
  const failed = await f.admin('POST', `/admin/tickets/${id}/run-result`, report);
  assert.equal(failed.status, 500);
  assert.equal(f.run(runId).status, 'running', 'the run close rolled back with the handoff');
  assert.equal(f.ticket(id).status, 'in_progress', 'the ticket move rolled back too');
  assert.equal((f.sql.prepare('SELECT count(*) AS n FROM tickets WHERE review_of = ?').get(id) as { n: number }).n, 0);

  f.sql.exec('DROP TRIGGER block_review_handoff');
  const retried = await f.admin('POST', `/admin/tickets/${id}/run-result`, report);
  assert.equal(retried.status, 200, 'the same report retries cleanly once the fault is gone');
  const body = (await retried.json()) as { reviewTicketId: number | null };
  assert.equal(typeof body.reviewTicketId, 'number');
  assert.equal(f.run(runId).status, 'ok');
  assert.equal(f.ticket(id).status, 'review');
});

test('bot tickets stay off the attention lane on approval and maintenance retry', async () => {
  const f = await fixture();
  const botTicket = f.addTicket({ status: 'new', bot_id: 'dev' });
  assert.equal((await f.admin('PATCH', `/admin/tickets/${botTicket}`, { status: 'approved' })).status, 200);
  assert.equal(
    (f.sql.prepare("SELECT count(*) AS n FROM agent_events WHERE ticket_id = ?").get(botTicket) as { n: number }).n,
    0,
    'approving a bot ticket enqueues no attention event',
  );

  // The same PATCH can assign the bot: the gate must read the post-write
  // bot_id, not the stale row, or the approval leaks onto the attention lane.
  const assigned = f.addTicket({ status: 'new' });
  assert.equal((await f.admin('PATCH', `/admin/tickets/${assigned}`, { status: 'approved', botId: 'dev' })).status, 200);
  assert.equal(f.ticket(assigned).bot_id, 'dev');
  assert.equal(f.ticket(assigned).status, 'approved');
  assert.equal(
    (f.sql.prepare("SELECT count(*) AS n FROM agent_events WHERE ticket_id = ?").get(assigned) as { n: number }).n,
    0,
    'approving while assigning a bot enqueues no attention event',
  );

  // Clearing the bot in the same PATCH makes it an ordinary ticket again:
  // the approval is a person's decision and does report.
  const cleared = f.addTicket({ status: 'new', bot_id: 'dev' });
  assert.equal((await f.admin('PATCH', `/admin/tickets/${cleared}`, { status: 'approved', botId: null })).status, 200);
  assert.equal(f.ticket(cleared).bot_id, null);
  assert.equal(f.ticket(cleared).status, 'approved');
  assert.equal(
    (f.sql.prepare("SELECT count(*) AS n FROM agent_events WHERE ticket_id = ?").get(cleared) as { n: number }).n,
    1,
    'approving after clearing the bot enqueues the attention event',
  );

  const plainTicket = f.addTicket({ status: 'review' });
  const botReview = f.addTicket({ status: 'review', bot_id: 'dev' });
  const note = await retryTickets(f.env, [botReview, plainTicket], 'test retry');
  assert.match(note, /2 tickets/);
  assert.equal(f.ticket(botReview).status, 'approved');
  assert.equal(f.ticket(plainTicket).status, 'approved');
  assert.equal(
    (f.sql.prepare("SELECT count(*) AS n FROM agent_events WHERE ticket_id = ?").get(botReview) as { n: number }).n,
    0,
    'a retried bot ticket stays quiet',
  );
  assert.equal(
    (f.sql.prepare("SELECT count(*) AS n FROM agent_events WHERE ticket_id = ?").get(plainTicket) as { n: number }).n,
    1,
    'an ordinary retried ticket still reports',
  );
});

test('a merge that approves a bot target and a client reply on bot work stay off the attention lane', async () => {
  const f = await fixture();
  const events = (id: number) =>
    (f.sql.prepare('SELECT count(*) AS n FROM agent_events WHERE ticket_id = ?').get(id) as { n: number }).n;

  const botTarget = f.addTicket({ status: 'new', bot_id: 'dev' });
  const botSource = f.addTicket({ status: 'new', kind: 'client' });
  const merged = await mergeTickets(f.env, botTarget, [botSource], { run: true });
  assert.equal(merged.ok, true);
  assert.equal(f.ticket(botTarget).status, 'approved');
  assert.equal(events(botTarget), 0, 'a merge approval of a bot ticket is quiet');

  const plainTarget = f.addTicket({ status: 'new' });
  const plainSource = f.addTicket({ status: 'new', kind: 'client' });
  assert.equal((await mergeTickets(f.env, plainTarget, [plainSource], { run: true })).ok, true);
  assert.equal(events(plainTarget), 1, 'a merge approval of an ordinary ticket still reports');

  // The fixture's tickets are owned by 'client': a reply on bot work is
  // recorded but does not wake the attention lane.
  const botOwned = f.addTicket({ status: 'approved', bot_id: 'dev' });
  const reply = await f.client('POST', `/portal/tickets/${botOwned}/messages`, { body: 'One more thing' });
  assert.equal(reply.status, 201);
  assert.equal(events(botOwned), 0, 'a client reply on a bot ticket is quiet');

  const ordinary = f.addTicket({ status: 'approved', kind: 'client' });
  const ordinaryReply = await f.client('POST', `/portal/tickets/${ordinary}/messages`, { body: 'Hello' });
  assert.equal(ordinaryReply.status, 201);
  assert.equal(events(ordinary), 1, 'a client reply on an ordinary ticket still reports');
});

test('review tickets stay out of client-facing aggregates', async () => {
  const f = await fixture();
  const recent = Math.floor(Date.now() / 1000);
  f.addTicket({ title: 'Client shipped work', status: 'done', kind: 'client', updated_at: recent, created_at: recent });
  f.addTicket({ title: 'Review: internal check', status: 'done', kind: 'system', review_of: 1, bot_id: 'review', updated_at: recent, created_at: recent });

  const digest = await buildWeeklyDigest(f.env, 'p1');
  assert.ok(digest);
  assert.deepEqual(digest.shippedTitles, ['Client shipped work']);
  assert.equal(digest.shippedCount, 1);
});

test('a stalled bot ticket makes no queue entry and no stall alert', async () => {
  const f = await fixture();
  f.addTicket({ status: 'approved', bot_id: 'dev', requires: '["no-node-has-this"]', updated_at: 1 });
  assert.deepEqual(await queueView(f.env), []);
  assert.deepEqual(await takeNewStalls(f.env), []);
  assert.equal(
    (f.sql.prepare("SELECT count(*) AS n FROM agent_events WHERE kind = 'request.stalled'").get() as { n: number }).n,
    0,
  );
});

async function devWorkInReview(f: Awaited<ReturnType<typeof fixture>>) {
  const id = f.addTicket({ status: 'approved', bot_id: 'dev' });
  const finish = async (ticketId: number, botId: string, report: Record<string, unknown>) => {
    const sessionId = `session-${botId}-${ticketId}`;
    const claimed = await f.admin('POST', `/admin/tickets/${ticketId}/claim`, { botId, sessionId, executor: 'dsh', model: 'deepseek' });
    assert.equal(claimed.status, 200);
    const { runId } = (await claimed.json()) as { runId: number };
    const res = await f.admin('POST', `/admin/tickets/${ticketId}/run-result`, { runId, sessionId, executor: 'dsh', ...report });
    assert.equal(res.status, 200);
    return { runId, reviewTicketId: ((await res.json()) as { reviewTicketId: number | null }).reviewTicketId };
  };
  const { runId, reviewTicketId } = await finish(id, 'dev', { ok: true, summary: 'Changed it', commit: 'c'.repeat(40) });
  return { id, runId, reviewId: reviewTicketId as number, finish };
}

test('the review verdict lands on the reviewed ticket, and sending it back gives the next run that verdict', async () => {
  const f = await fixture();
  const { id, runId, reviewId, finish } = await devWorkInReview(f);
  assert.equal((await f.admin('PATCH', `/admin/tickets/${id}`, { status: 'approved' })).status, 409, 'nothing new before the verdict');

  const reviewed = await finish(reviewId, 'review', { ok: true, summary: 'FIX FIRST: the total is wrong.' });
  assert.equal(reviewed.reviewTicketId, null, 'a review is not itself reviewed');
  const note = f.sql.prepare("SELECT author, body, internal FROM ticket_messages WHERE ticket_id = ? AND body LIKE 'Review #%'").get(id) as any;
  assert.equal(note.internal, 1);
  assert.equal(note.author, 'runner', 'a model verdict is not stored as the owner speaking');
  assert.equal(note.body, `Review #${reviewId} of run ${runId}:\n\nFIX FIRST: the total is wrong.`);

  f.sql.prepare('UPDATE ticket_runs SET started_at = started_at - 10 WHERE ticket_id = ?').run(id);
  assert.equal((await f.admin('PATCH', `/admin/tickets/${id}`, { status: 'approved' })).status, 200);
  assert.equal(f.ticket(reviewId).status, 'done', 'the finished review is settled');
  const again = await f.admin('POST', `/admin/tickets/${id}/claim`, { botId: 'dev', sessionId: 'session-round-2', executor: 'dsh' });
  const brief = (await again.json()) as { messages: { author: string; body: string }[]; previousRuns: { id: number; commit_sha: string }[] };
  assert.ok(brief.messages.some((message) => message.author === 'review' && message.body.includes('the total is wrong')));
  assert.deepEqual(brief.previousRuns.map((run) => [run.id, run.commit_sha]), [[runId, 'c'.repeat(40)]], 'the next round can build on this one');
});

test('a review that failed leaves a note but is not new input for another run', async () => {
  const f = await fixture();
  const { id, reviewId, finish } = await devWorkInReview(f);
  f.sql.prepare('UPDATE ticket_runs SET started_at = started_at - 10 WHERE ticket_id = ?').run(id);
  await finish(reviewId, 'review', { ok: false, summary: 'No quota.' });
  const note = f.sql.prepare("SELECT author, body FROM ticket_messages WHERE ticket_id = ? AND body LIKE 'Review #%'").get(id) as any;
  assert.match(note.body, /did not finish/);
  assert.equal((await f.admin('PATCH', `/admin/tickets/${id}`, { status: 'approved' })).status, 409);
});

test('accepting the work closes its review; a review still running is stopped and leaves no verdict', async () => {
  const f = await fixture();
  const first = await devWorkInReview(f);
  await first.finish(first.reviewId, 'review', { ok: true, summary: 'SHIP' });
  assert.equal((await f.admin('PATCH', `/admin/tickets/${first.id}`, { status: 'done' })).status, 200);
  assert.equal(f.ticket(first.reviewId).status, 'done');

  const second = await devWorkInReview(f);
  const claimed = await f.admin('POST', `/admin/tickets/${second.reviewId}/claim`, { botId: 'review', sessionId: 'session-slow', executor: 'dsh' });
  const { runId } = (await claimed.json()) as { runId: number };
  assert.equal((await f.admin('PATCH', `/admin/tickets/${second.id}`, { status: 'done' })).status, 200);
  assert.equal(f.ticket(second.reviewId).status, 'declined');
  assert.equal(f.run(runId).cancel_requested, 1);
  const renewed = (await (await f.admin('POST', `/admin/runs/${runId}/renew`, { sessionId: 'session-slow' })).json()) as { stop: boolean };
  assert.equal(renewed.stop, true);
  const late = await f.admin('POST', `/admin/tickets/${second.reviewId}/run-result`, { runId, sessionId: 'session-slow', ok: true, summary: 'Late verdict' });
  assert.equal(late.status, 200);
  assert.equal((f.sql.prepare("SELECT count(*) AS n FROM ticket_messages WHERE ticket_id = ? AND body LIKE 'Review #%'").get(second.id) as { n: number }).n, 0);
});

test('a decision made while the report is being stored stands: no reopening, no verdict, no handoff', async () => {
  const f = await fixture();
  const { id, reviewId } = await devWorkInReview(f);
  const other = f.addTicket({ status: 'approved', bot_id: 'dev' });
  for (const [ticketId, botId, move] of [
    [reviewId, 'review', () => f.sql.prepare("UPDATE tickets SET status = 'declined' WHERE id = ?").run(reviewId)],
    [other, 'dev', () => f.sql.prepare("UPDATE tickets SET status = 'done' WHERE id = ?").run(other)],
  ] as const) {
    const sessionId = `session-race-${ticketId}`;
    const { runId } = (await (await f.admin('POST', `/admin/tickets/${ticketId}/claim`, { botId, sessionId, executor: 'dsh' })).json()) as { runId: number };
    const batch = f.env.DB.batch;
    f.env.DB.batch = async (list: unknown[]) => { f.env.DB.batch = batch; move(); return batch(list); };
    const res = await f.admin('POST', `/admin/tickets/${ticketId}/run-result`, { runId, sessionId, executor: 'dsh', ok: true, summary: 'Raced', costUsd: 0.5 });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { costMicroUsd: number }).costMicroUsd, 0, 'nothing billed is reported as billed');
    assert.equal(f.run(runId).status, 'ok', 'the run itself is still recorded');
  }
  assert.equal(f.ticket(reviewId).status, 'declined');
  assert.equal(f.ticket(other).status, 'done');
  assert.equal(f.ticket(other).ai_micro_usd, 0, 'a closed bill does not grow');
  const count = (query: string, value: number) => (f.sql.prepare(query).get(value) as { n: number }).n;
  assert.equal(count("SELECT count(*) AS n FROM ticket_messages WHERE ticket_id = ? AND body LIKE 'Review #%'", id), 0);
  assert.equal(count('SELECT count(*) AS n FROM tickets WHERE review_of = ?', other), 0);
});

test('repeating a decision whose cleanup failed still closes the review', async () => {
  const f = await fixture();
  const { id, reviewId } = await devWorkInReview(f);
  const batch = f.env.DB.batch;
  f.env.DB.batch = async () => { f.env.DB.batch = batch; throw new Error('D1 down'); };
  assert.equal((await f.admin('PATCH', `/admin/tickets/${id}`, { status: 'done' })).status, 500);
  assert.equal(f.ticket(reviewId).status, 'approved');
  assert.equal((await f.admin('PATCH', `/admin/tickets/${id}`, { status: 'done' })).status, 200);
  assert.equal(f.ticket(reviewId).status, 'declined');
});

test('merge and maintenance retry close the open review of work they send back', async () => {
  const f = await fixture();
  const merged = await devWorkInReview(f);
  const extra = f.addTicket({ status: 'new' });
  assert.equal((await mergeTickets(f.env, merged.id, [extra], { run: true })).ok, true);
  assert.equal(f.ticket(merged.id).status, 'approved');
  assert.equal(f.ticket(merged.reviewId).status, 'declined');
  const retried = await devWorkInReview(f);
  await retryTickets(f.env, [retried.id], 'node was down');
  assert.equal(f.ticket(retried.reviewId).status, 'declined');
});
