/*
 * First-preview completion: a failed run never tells the client their preview
 * is ready. Real SQLite from the migrations; the mailer is a recording stub.
 *
 * Run: node --experimental-strip-types --no-warnings --test test/first-preview.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { completeFirstPreview, STOPPED_LINE, sweepFirstPreviews } from '../src/firstPreview.ts';
import type { Env } from '../src/shared.ts';

function fixture({ status, runs }: { status: string; runs: string[] }) {
  const sql = new DatabaseSync(':memory:');
  for (const file of readdirSync(new URL('../migrations/', import.meta.url)).filter((f) => f.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  }
  const DB = {
    prepare(query: string) {
      let values: unknown[] = [];
      const stmt = {
        bind(...args: unknown[]) {
          values = args.map((v) => (v === undefined ? null : v));
          return stmt;
        },
        async first() {
          return sql.prepare(query).get(...(values as never[])) ?? null;
        },
        async all() {
          return { results: sql.prepare(query).all(...(values as never[])) };
        },
        async run() {
          const r = sql.prepare(query).run(...(values as never[]));
          return { meta: { changes: Number(r.changes) } };
        },
      };
      return stmt;
    },
    async batch(statements: { run: () => Promise<unknown> }[]) {
      return Promise.all(statements.map((s) => s.run()));
    },
  };
  sql.exec(`
    INSERT INTO users (id, email, locale, created_at, verified_at) VALUES ('u1', 'client@example.com', 'en-US', 1, 1);
    INSERT INTO projects (id, slug, name, kind, owner_user_id, created_at) VALUES ('p1', 'shop', 'Shop', 'new', 'u1', 1);
    INSERT INTO sites (id, project_id, slug, is_primary, state, preview_deploy, created_at, updated_at)
      VALUES ('s1', 'p1', 'shop', 1, 'ready', 'dep-123', 1, 1);
    INSERT INTO tickets (id, user_id, project_id, title, status, kind, first_preview, budget_cents, created_at, updated_at)
      VALUES (1, 'u1', 'p1', 'A shop', '${status}', 'client', 1, 200, 1, 1);
  `);
  runs.forEach((runStatus, i) =>
    sql.exec(`INSERT INTO ticket_runs (id, ticket_id, status, started_at) VALUES (${i + 1}, 1, '${runStatus}', ${i + 1})`),
  );
  const sent: Array<{ to: string; subject: string }> = [];
  const env = {
    DB,
    MAILER: { async send(mail: { to: string; subject: string }) { sent.push(mail); } },
    SESSION_SECRET: 'test-secret',
  } as unknown as Env;
  const messages = () =>
    (sql.prepare(`SELECT body FROM ticket_messages WHERE ticket_id = 1 AND internal = 0`).all() as Array<{ body: string }>).map((m) => m.body);
  const doneAt = () => (sql.prepare(`SELECT first_preview_done_at AS d FROM tickets WHERE id = 1`).get() as { d: number | null }).d;
  const setStatus = (s: string) => sql.exec(`UPDATE tickets SET status = '${s}' WHERE id = 1`);
  const addRun = (s: string) => sql.exec(`INSERT INTO ticket_runs (ticket_id, status, started_at) VALUES (1, '${s}', 99)`);
  return { env, sent, messages, doneAt, setStatus, addRun };
}

test('a successful report announces the ready preview once', async () => {
  const f = fixture({ status: 'review', runs: ['ok'] });
  assert.equal(await completeFirstPreview(f.env, 1), true);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].to, 'client@example.com');
  assert.ok(f.messages().some((m) => m.startsWith('First preview ready:')));
  assert.equal(await completeFirstPreview(f.env, 1), false);
  assert.equal(f.sent.length, 1);
});

test('a failed report in review sends nothing and leaves the announcement open', async () => {
  const f = fixture({ status: 'review', runs: ['failed'] });
  assert.equal(await completeFirstPreview(f.env, 1), false);
  assert.equal(f.sent.length, 0);
  assert.deepEqual(f.messages(), []);
  assert.equal(f.doneAt(), null);
  // The cron sweep skips it too, so it cannot hold a sweep slot.
  assert.equal(await sweepFirstPreviews(f.env), 0);
  assert.equal(f.sent.length, 0);
});

test('an older ok run finishing after a newer failed run does not count as success', async () => {
  const f = fixture({ status: 'review', runs: ['ok', 'failed'] });
  assert.equal(await completeFirstPreview(f.env, 1), false);
  assert.equal(f.sent.length, 0);
});

test('a requeued run that succeeds after a failure announces the preview', async () => {
  const f = fixture({ status: 'review', runs: ['failed'] });
  await completeFirstPreview(f.env, 1);
  f.addRun('ok');
  assert.equal(await completeFirstPreview(f.env, 1), true);
  assert.equal(f.sent.length, 1);
  assert.ok(f.messages().some((m) => m.startsWith('First preview ready:')));
});

test('a spent budget after a failed run says it stopped, without mail', async () => {
  const f = fixture({ status: 'approved', runs: ['failed'] });
  assert.equal(await completeFirstPreview(f.env, 1), true);
  assert.equal(f.sent.length, 0);
  assert.deepEqual(f.messages(), [STOPPED_LINE]);
});

test('Ali marking a failed run done accepts the preview and announces it', async () => {
  const f = fixture({ status: 'review', runs: ['failed'] });
  f.setStatus('done');
  assert.equal(await sweepFirstPreviews(f.env), 1);
  assert.equal(f.sent.length, 1);
});
