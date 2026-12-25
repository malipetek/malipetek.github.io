/*
 * Who may change a project, what waits for Ali, and what AI may cost.
 * The real portal routes over SQLite built from the migrations.
 *
 * Run: node --experimental-strip-types --no-warnings --test test/portal-guards.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { maybeAutoApprove } from '../src/approve.ts';
import { maybeFirstPreview } from '../src/firstPreview.ts';
import { github } from '../src/github.ts';
import { moveSite, moveTicket } from '../src/move.ts';
import { batchDecideInbox } from '../src/opsAndInbox.ts';
import { portal } from '../src/portal.ts';
import { claimForNode, queueView } from '../src/queue.ts';
import { sha256, type Env } from '../src/shared.ts';

async function fixture() {
  const sql = new DatabaseSync(':memory:');
  for (const file of readdirSync(new URL('../migrations/', import.meta.url)).filter((f) => f.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  }
  const queries: string[] = [];
  const DB = {
    prepare(query: string) {
      let values: unknown[] = [];
      const stmt = {
        bind(...args: unknown[]) {
          values = args.map((v) => (v === undefined ? null : typeof v === 'boolean' ? Number(v) : v));
          return stmt;
        },
        async first() {
          return (await stmt.all()).results[0] ?? null;
        },
        async all() {
          queries.push(query);
          return { results: sql.prepare(query).all(...(values as never[])) };
        },
        async run() {
          const r = sql.prepare(query).run(...(values as never[]));
          return { meta: { changes: Number(r.changes) }, results: [] };
        },
      };
      return stmt;
    },
    async batch(statements: { all: () => Promise<unknown> }[]) {
      const out = [];
      for (const s of statements) out.push(await s.all());
      return out;
    },
  };
  sql.exec(`
    INSERT INTO users (id, email, locale, role, created_at, verified_at) VALUES
      ('owner', 'owner@example.com', 'en-US', 'client', 1, 1),
      ('approver', 'approver@example.com', 'en-US', 'client', 1, 1),
      ('reporter', 'reporter@example.com', 'en-US', 'client', 1, 1),
      ('stranger', 'stranger@example.com', 'en-US', 'client', 1, 1);
    INSERT INTO projects (id, slug, name, kind, owner_user_id, created_at, solutions) VALUES
      ('p1', 'shop', 'Shop', 'new', 'owner', 1, '[]'),
      ('mine', 'mine', 'Mine', 'new', 'reporter', 1, '[]'),
      ('other', 'other', 'Other', 'new', 'stranger', 1, '[]');
    INSERT INTO user_projects (user_id, project_id, project_role) VALUES
      ('owner', 'p1', 'approver'), ('approver', 'p1', 'approver'), ('reporter', 'p1', 'reporter'),
      ('reporter', 'mine', 'approver'), ('stranger', 'other', 'approver');
    INSERT INTO sites (id, project_id, slug, is_primary, state, preview_deploy, created_at, updated_at) VALUES
      ('s1', 'p1', 'shop', 1, 'ready', 'dep-1', 1, 1), ('s2', 'mine', 'mine', 1, 'ready', 'dep-2', 1, 1),
      ('s3', 'other', 'other', 1, 'ready', 'dep-3', 1, 1);
    INSERT INTO nodes (id, hostname, os, capabilities, executors, slugs, slots, version, health, last_seen_at, created_at)
      VALUES ('n1', 'n1', 'darwin', '[]', '["dsh"]', '["shop"]', 1, '1', '{}', unixepoch(), 1);
  `);
  for (const id of ['owner', 'approver', 'reporter', 'stranger']) {
    sql.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, 9999999999, 1)').run(await sha256(id), id);
  }
  const env = { DB, SESSION_SECRET: 'test-secret-test-secret', RATE_LIMIT: { get: async () => null, put: async () => {} } } as unknown as Env;
  const ctx = { waitUntil: (p: Promise<unknown>) => void p.catch(() => {}), passThroughOnException() {} };
  const call = (who: string, method: string, path: string, body?: unknown, app: { request: Function } = portal) =>
    app.request(path, {
      method,
      headers: { authorization: `Bearer ${who}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }, env, ctx) as Promise<Response>;
  const ticket = (id: number, extra: Record<string, unknown> = {}) => {
    const row: Record<string, unknown> = { id, user_id: 'owner', project_id: 'p1', title: `T${id}`, status: 'new', kind: 'client', created_at: id, updated_at: id, ...extra };
    sql.prepare(`INSERT INTO tickets (${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map(() => '?').join(',')})`).run(...(Object.values(row) as never[]));
  };
  const status = (id: number) => (sql.prepare('SELECT status FROM tickets WHERE id = ?').get(id) as { status: string }).status;
  const set = (key: string, value: unknown) => sql.prepare('INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, 1)').run(key, JSON.stringify(value));
  const spend = (ticketId: number, usd: number) =>
    sql.prepare(`INSERT INTO ticket_runs (ticket_id, status, cost_micro_usd, started_at) VALUES (?, 'ok', ?, unixepoch())`).run(ticketId, usd * 1e6);
  return { sql, env, call, ticket, status, set, spend, queries };
}

const WRITES: [string, string, unknown?][] = [
  ['POST', '/portal/projects/p1/site', { name: 'x' }],
  ['DELETE', '/portal/projects/p1/site', { siteId: 's1' }],
  ['POST', '/portal/projects/p1/site/host', { host: 'ours' }],
  ['POST', '/portal/projects/p1/site/publish', {}],
  ['POST', '/portal/projects/p1/site/rollback', { deployId: 'dep-1' }],
  ['PUT', '/portal/projects/p1/solutions', { solutions: [] }],
  ['PUT', '/portal/projects/p1/integrations/github', { fields: { A: 'b' } }],
  ['POST', '/portal/projects/p1/integrations/github/verify', {}],
  ['POST', '/portal/projects/p1/pipelines/xcode-cloud/workflow', {}],
  ['POST', '/portal/projects/p1/onboarding/chat', { message: 'hi' }],
  ['PATCH', '/portal/projects/p1/onboarding', { resetChat: true }],
];
const GITHUB_WRITES: [string, string, unknown?][] = [
  ['POST', '/portal/projects/p1/repo', { create: 'ours' }],
  ['POST', '/portal/projects/p1/github', { repo: 'https://github.com/a/b', installationId: 1 }],
];

test('a reporter changes nothing on the project, whatever the route', async () => {
  const f = await fixture();
  for (const [method, path, body] of WRITES) assert.equal((await f.call('reporter', method, path, body)).status, 403, `${method} ${path}`);
  for (const [method, path, body] of GITHUB_WRITES) assert.equal((await f.call('reporter', method, path, body, github)).status, 403, `${method} ${path}`);
  assert.equal((f.sql.prepare(`SELECT count(*) n FROM sites WHERE project_id = 'p1'`).get() as { n: number }).n, 1);
});

test('a stranger still gets the uniform 404, and a reporter can still read', async () => {
  const f = await fixture();
  assert.equal((await f.call('stranger', 'POST', '/portal/projects/p1/site/publish', {})).status, 404);
  assert.equal((await f.call('reporter', 'GET', '/portal/projects/p1/sites')).status, 200);
  assert.equal((await f.call('reporter', 'GET', '/portal/me')).status, 200);
});

test('owners and approvers are not blocked by the role check', async () => {
  for (const who of ['owner', 'approver']) {
    const f = await fixture();
    assert.equal((await f.call(who, 'PUT', '/portal/projects/p1/solutions', { solutions: [] })).status, 200);
    assert.equal((await f.call(who, 'POST', '/portal/projects/p1/site/host', { host: 'ours' })).status, 200);
    assert.equal((await f.call(who, 'POST', '/portal/projects/p1/repo', { create: 'ours' }, github)).status, 200);
    for (const [method, path, body] of [WRITES[0], WRITES[3], WRITES[4]]) assert.notEqual((await f.call(who, method, path, body)).status, 403, `${who} ${path}`);
  }
});

test('a reporter cannot move a site or real work across projects', async () => {
  const f = await fixture();
  assert.deepEqual(await moveSite(f.env, 'reporter', 's1', 'mine'), { error: 'not_found' });
  assert.deepEqual(await moveSite(f.env, 'reporter', 's2', 'p1'), { error: 'bad_project' });
  f.ticket(1, { user_id: 'reporter', project_id: 'mine' });
  assert.deepEqual(await moveTicket(f.env, 'reporter', 1, 'p1'), { error: 'bad_project' });
});

test('a client request waits for Ali, and the response does not say so', async () => {
  const f = await fixture();
  const res = await f.call('owner', 'POST', '/portal/tickets', { projectId: 'p1', title: 'Change the hours', body: 'Close at two on Saturday please.' });
  assert.equal(res.status, 201);
  const out = (await res.json()) as { id: number };
  assert.equal(f.status(out.id), 'new');
  assert.equal((await claimForNode(f.env, 'n1')).claim, null);
  f.set('reviewBeforeStart', false);
  assert.equal(await maybeAutoApprove(f.env, out.id), true);
  assert.equal(f.status(out.id), 'approved');
});

test('a held first preview keeps its free cap and starts once released', async () => {
  const f = await fixture();
  f.ticket(1);
  assert.equal(await maybeFirstPreview(f.env, 1), 200);
  assert.equal(f.status(1), 'new');
  const line = (f.sql.prepare('SELECT body FROM ticket_messages WHERE ticket_id = 1').get() as { body: string }).body;
  assert.match(line, /^First preview queued/);
  f.sql.exec(`UPDATE tickets SET status = 'approved' WHERE id = 1`);
  const { claim } = await claimForNode(f.env, 'n1');
  assert.equal(claim?.ticket.first_preview, 1);
  assert.equal(claim?.maxBudgetUsd, 2);
});

test('a client approving in the inbox does not release work; an admin does', async () => {
  const f = await fixture();
  f.sql.exec(`INSERT INTO tenants (id, slug, name, created_at, updated_at) VALUES ('t1', 't1', 'T', 1, 1); UPDATE projects SET tenant_id = 't1' WHERE id = 'p1';`);
  f.ticket(1, { proposed: 1 });
  f.ticket(2, { proposed: 1 });
  const decide = (id: string, asAdmin: boolean) => batchDecideInbox(f.env, { tenantId: 't1', actorId: 'owner', decision: 'approve', asAdmin, items: [{ kind: 'proposed_ticket', id }] });
  assert.equal((await decide('1', false))[0].ok, true);
  assert.equal(f.status(1), 'new');
  await decide('2', true);
  assert.equal(f.status(2), 'approved');
});

test('the default cap stops a request with no budget; a budget lets it go on', async () => {
  const f = await fixture();
  f.ticket(1, { status: 'approved', ai_micro_usd: 5e6 });
  assert.equal((await claimForNode(f.env, 'n1')).claim, null);
  assert.match((await queueView(f.env))[0].reason ?? '', /Default AI cap reached \(\$5/);
  f.sql.exec('UPDATE tickets SET budget_cents = 2000 WHERE id = 1');
  assert.ok((await claimForNode(f.env, 'n1')).claim);
});

test('the default cap tells a repeat run what is left, and leaves system work alone', async () => {
  const f = await fixture();
  f.ticket(1, { status: 'approved', ai_micro_usd: 3e6 });
  assert.equal((await claimForNode(f.env, 'n1')).claim?.maxBudgetUsd, 2);
  const g = await fixture();
  g.ticket(1, { status: 'approved', kind: 'system', ai_micro_usd: 9e6 });
  assert.ok((await claimForNode(g.env, 'n1')).claim);
});

test('the daily cap holds client work, not system work, and 0 turns it off', async () => {
  const f = await fixture();
  f.ticket(1, { status: 'done' });
  f.spend(1, 50);
  f.ticket(2, { status: 'approved' });
  assert.deepEqual(await claimForNode(f.env, 'n1'), { claim: null, reason: 'daily_ai_cap_reached' });
  assert.match((await queueView(f.env))[0].reason ?? '', /Daily AI cap/);
  f.set('dailyAiCapUsd', 0);
  assert.equal((await claimForNode(f.env, 'n1')).claim?.ticket.id, 2);
  const g = await fixture();
  g.ticket(1, { status: 'done' });
  g.spend(1, 50);
  g.ticket(3, { status: 'approved', kind: 'system' });
  assert.equal((await claimForNode(g.env, 'n1')).claim?.ticket.id, 3);
});

test('/portal/me reads only the caller’s sites', async () => {
  const f = await fixture();
  const me = (await (await f.call('reporter', 'GET', '/portal/me')).json()) as { projects: { id: string; site: { slug: string } | null }[] };
  assert.deepEqual(me.projects.map((p) => [p.id, p.site?.slug]).sort(), [['mine', 'mine'], ['p1', 'shop']]);
  assert.ok(!f.queries.some((q) => /FROM sites s WHERE 1=1/.test(q)), 'no query over every client’s sites');
});

test('/portal/tickets hides money only on projects the caller reports on', async () => {
  const f = await fixture();
  f.ticket(1, { user_id: 'reporter', project_id: 'p1', ai_micro_usd: 7, proposed: 1 });
  f.ticket(2, { user_id: 'reporter', project_id: 'mine', ai_micro_usd: 7 });
  const { tickets } = (await (await f.call('reporter', 'GET', '/portal/tickets')).json()) as { tickets: { id: number; ai_micro_usd: number }[] };
  assert.deepEqual(tickets.map((t) => [t.id, t.ai_micro_usd]).sort(), [[1, 0], [2, 7]]);
});
