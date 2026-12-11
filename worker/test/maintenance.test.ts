/*
 * Maintenance: a failing check names its fix; fixes that touch a machine are
 * commands its node takes on the next heartbeat; failed runs say why.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { applyFix, finishNodeCommand, nodeCommandFix, queueNodeCommand, runFailureCause, takeNodeCommands } from '../src/maintenance.ts';
import { healthMail, nodeUpkeep } from '../src/health.ts';

function fixture() {
  const sql = new DatabaseSync(':memory:');
  for (const file of readdirSync(new URL('../migrations/', import.meta.url)).filter((f) => f.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  }
  const prep = (query: string, values: any[]) => sql.prepare(query);
  const DB = {
    prepare(query: string) {
      let values: any[] = [];
      const stmt = {
        bind(...args: any[]) { values = args; return stmt; },
        async first() { return prep(query, values).get(...values) ?? null; },
        async all() { return { results: prep(query, values).all(...values) }; },
        async run() { const r = prep(query, values).run(...values); return { meta: { changes: Number(r.changes) } }; },
      };
      return stmt;
    },
    async batch(stmts: { run(): Promise<unknown> }[]) { for (const s of stmts) await s.run(); return []; },
  };
  return { sql, env: { DB } as any };
}

const noDeps = { pullFeedback: async () => ({ error: null, filed: 0 }) };

test('a failed run reads as its cause, named for the machine', () => {
  assert.deepEqual(runFailureCause('dsh: session/prompt: Authentication required', 'g500'), { id: 'signed-out', text: 'the agent on g500 is signed out' });
  assert.equal(runFailureCause("Node macbook error: ENOTEMPTY: directory not empty, rmdir '/x/DerivedData'", 'macbook').id, 'folder');
  assert.equal(runFailureCause('Claude usage limit reached', 'macbook').id, 'quota');
  assert.equal(runFailureCause('Stopped: timed out after 30 min.', 'macbook').id, 'timeout');
  assert.equal(runFailureCause('Run 97 on macbook stopped reporting (lease expired, attempt 3).', 'macbook').text, 'macbook stopped reporting mid-run (restarted, asleep or offline)');
  assert.equal(runFailureCause('something odd', null).text, 'the node: something odd');
});

test('a node command waits once, is handed to its node, and is closed by the answer', async () => {
  const { env } = fixture();
  assert.equal((await queueNodeCommand(env, 'g500', 'update', 'maintenance')).queued, true);
  assert.equal((await queueNodeCommand(env, 'g500', 'update', 'admin')).queued, false, 'the same command is not queued twice');
  assert.deepEqual(await takeNodeCommands(env, 'macbook'), [], 'another machine gets nothing');
  const taken = await takeNodeCommands(env, 'g500');
  assert.deepEqual(taken.map((c) => c.command), ['update']);
  assert.deepEqual(await takeNodeCommands(env, 'g500'), [], 'a taken command is not handed out again at once');
  assert.equal(await finishNodeCommand(env, 'g500', taken[0].id, true, 'updated to abc'), true);
  assert.equal(await finishNodeCommand(env, 'g500', taken[0].id, true, 'again'), false);
});

test('the node-command fix queues the command', async () => {
  const { sql, env } = fixture();
  const result = await applyFix(env, nodeCommandFix('auto', 'g500', 'clean'), 'maintenance', noDeps);
  assert.equal(result.ok, true);
  assert.match(result.note, /asked g500 to clean up/);
  assert.equal((sql.prepare('SELECT command FROM node_commands').get() as any).command, 'clean');
});

test('retrying failed tickets puts them back with a note, so the loop breaker sees new input', async () => {
  const { sql, env } = fixture();
  sql.exec(`INSERT INTO users(id,email,role,created_at,verified_at) VALUES ('u','u@example.com','client',1,1);
    INSERT INTO tickets(id,user_id,title,status,created_at,updated_at) VALUES (7,'u','x','review',1,1),(8,'u','y','done',1,1);`);
  const result = await applyFix(env, { kind: 'action', label: 'Retry', action: 'retry-tickets', args: { tickets: [7, 8], reason: 'g500 signed in' } }, 'admin', noDeps);
  assert.equal(result.note, '1 ticket back in the queue');
  assert.deepEqual(sql.prepare('SELECT id, status FROM tickets ORDER BY id').all().map((r: any) => [r.id, r.status]), [[7, 'approved'], [8, 'done']]);
  const note = sql.prepare("SELECT author, internal, body FROM ticket_messages WHERE ticket_id = 7 AND author = 'ali'").get() as any;
  assert.deepEqual([note.internal, note.body], [1, 'Retried by maintenance: g500 signed in']);
});

test('a manual fix is never applied by the system', async () => {
  const { env } = fixture();
  const result = await applyFix(env, { kind: 'manual', label: 'Sign Claude in on g500', command: 'claude /login' }, 'admin', noDeps);
  assert.equal(result.ok, false);
});

test('a node reports who is signed out and the disk left; the alert mail says how to fix', () => {
  assert.deepEqual(nodeUpkeep({ maintenance: { signedOut: ['claude', 'dsh-claude'] }, system: { disk: { freeGb: 3.2 } } }), { signedOut: ['claude', 'dsh-claude'], diskFreeGb: 3.2, stuck: null });
  assert.deepEqual(nodeUpkeep(null), { signedOut: [], diskFreeGb: null, stuck: null });
  assert.deepEqual(nodeUpkeep({ maintenance: { stuck: { phase: 'heartbeat: health report', at: 5 } } }).stuck, { phase: 'heartbeat: health report', at: 5 });
  const row = { name: 'node:g500', label: 'Node g500', status: 'fail' as const, detail: 'signed out, not offered: claude', latencyMs: 1, checkedAt: 1, failingSince: 1, alertedAt: null, resolvedAt: null, fixedAt: null, fixNote: null,
    fix: { kind: 'manual' as const, label: 'Sign Claude in on g500', command: 'claude /login', node: 'g500' } };
  assert.match(healthMail({ fresh: [row], recovered: [], failing: 1 }, 'https://x')!.text, /To do: Sign Claude in on g500 \(`claude \/login`\)\./);
});
