/*
 * clientTools.ts portal_board / portal_request: a request whose latest run
 * failed while the ticket sits in `review` reads as recovery — in progress,
 * `recovering: true`, no stale "in review"/preview-ready system lines, replies
 * kept — exactly what the client portal shows (review.js failedReview).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { callClientTool } from '../src/clientTools.ts';
import { portal } from '../src/portal.ts';
import { sha256 } from '../src/shared.ts';

async function fixture() {
  const sql = new DatabaseSync(':memory:');
  for (const file of readdirSync(new URL('../migrations/', import.meta.url)).filter((f) => f.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  }
  const DB = {
    prepare(query: string) {
      let values: any[] = [];
      const stmt = {
        bind(...args: any[]) {
          values = args;
          return stmt;
        },
        async first() {
          return sql.prepare(query).get(...values) ?? null;
        },
        async all() {
          return { results: sql.prepare(query).all(...values) };
        },
        async run() {
          const r = sql.prepare(query).run(...values);
          return { meta: { changes: Number(r.changes) } };
        },
      };
      return stmt;
    },
    async batch(statements: any[]) {
      return Promise.all(statements.map((s) => s.run()));
    },
  };
  const env = { DB, RATE_LIMIT: { async get() { return null; }, async put() {} }, SESSION_SECRET: 'test-client-tools-secret' } as any;
  const ctx = { waitUntil() {}, passThroughOnException() {} } as any;
  sql.exec(`INSERT INTO users(id,email,role,created_at,verified_at) VALUES ('client','client@example.com','client',1,1);
  INSERT INTO projects(id,slug,name,kind,brief,created_by,created_at) VALUES
    ('a','proj-a','Project A','existing','{"what":"A thing","goal":"Done"}','client',1);
  UPDATE projects SET owner_user_id='client' WHERE id='a';
  INSERT INTO user_projects(user_id,project_id) VALUES ('client','a');`);
  const token = `client-tools-${Math.random()}`;
  sql.prepare('INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)').run(
    await sha256(token),
    'client',
    Math.floor(Date.now() / 1000) + 3600,
    1,
  );
  // Ticket 1: review with a failed latest run — the recovery case.
  // Ticket 2: review with an ok latest run — a real review, untouched.
  // Ticket 3: review with no runs — a manual review, untouched.
  sql.exec(`INSERT INTO tickets(id,user_id,project_id,title,status,kind,created_at,updated_at) VALUES
    (1,'client','a','Failed run','review','client',1,2),
    (2,'client','a','Good run','review','client',1,2),
    (3,'client','a','Manual review','review','client',1,2);
  INSERT INTO ticket_runs(ticket_id,executor,model,status,started_at,finished_at) VALUES
    (1,'agent','test','ok',1,10),
    (1,'agent','test','failed',11,20),
    (2,'agent','test','failed',1,10),
    (2,'agent','test','ok',11,20);`);
  const message = sql.prepare(
    `INSERT INTO ticket_messages(ticket_id,author,body,internal,created_at) VALUES (?,?,?,?,?)`,
  );
  const thread = [
    [1, 'client', 'Please fix the layout.', 0],
    [1, 'system', 'Status changed to “In progress”.', 0],
    [1, 'system', 'Status changed to “In review”.', 0],
    [1, 'system', 'The preview has this change: https://preview.example.com/. Nothing is live until it is published.', 0],
    [1, 'system', 'First preview ready: https://first.example.com/.', 0],
    [1, 'runner', 'run note the client should not see anyway', 0],
    [1, 'ali', 'Looking at it now.', 0],
    [2, 'system', 'Status changed to “In review”.', 0],
    [2, 'client', 'Looks good?', 0],
    [3, 'system', 'Status changed to “In review”.', 0],
  ] as const;
  for (const [ticketId, author, body, internal] of thread) message.run(ticketId, author, body, internal, 30);
  return { env, ctx, token, portal };
}

test('portal_requests agrees with the board and request detail during recovery', async () => {
  const { env, ctx, token } = await fixture();
  const list = (await callClientTool(env, ctx, token, 'portal_requests', {})) as any;
  const failed = list.tickets.find((ticket: any) => ticket.id === 1);
  assert.equal(failed.status, 'in_progress');
  assert.equal(failed.recovering, true);
  assert.equal(list.tickets.filter((ticket: any) => ticket.status === 'review').length, 2);
});

test('portal_request reports a failed review as recovering, keeps replies, drops stale lines', async () => {
  const { env, ctx, token } = await fixture();
  const out = (await callClientTool(env, ctx, token, 'portal_request', { request_id: 1 })) as any;
  assert.equal(out.ticket.status, 'in_progress');
  assert.equal(out.ticket.recovering, true);
  const bodies = out.messages.map((m: any) => `${m.author}: ${m.body}`);
  assert.deepEqual(bodies, [
    'client: Please fix the layout.',
    'system: Status changed to “In progress”.',
    'ali: Looking at it now.',
  ]);
});

test('portal_request leaves a real review and a manual review alone', async () => {
  const { env, ctx, token } = await fixture();
  for (const id of [2, 3]) {
    const out = (await callClientTool(env, ctx, token, 'portal_request', { request_id: id })) as any;
    assert.equal(out.ticket.status, 'review');
    assert.equal(out.ticket.recovering, undefined);
    assert.ok(out.messages.some((m: any) => m.body === 'Status changed to “In review”.'));
  }
});

test('portal_board marks the failed review in progress + recovering, others stay review', async () => {
  const { env, ctx, token } = await fixture();
  const board = (await callClientTool(env, ctx, token, 'portal_board', {})) as any;
  const byId = new Map(board.requests.map((r: any) => [r.id, r]));
  assert.equal(byId.get(1).status, 'in_progress');
  assert.equal(byId.get(1).recovering, true);
  assert.equal(byId.get(2).status, 'review');
  assert.equal(byId.get(2).recovering, false);
  assert.equal(byId.get(3).status, 'review');
  assert.equal(byId.get(3).recovering, false);
});
