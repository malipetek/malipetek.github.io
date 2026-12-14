/*
 * Acceptance regressions on PATCH /admin/tickets/:id (worker/src/portal.ts):
 * Done freezes the bill at the meter as it reads then; reopening unfreezes it;
 * a second Done freezes the meter again as it reads at that moment. A PATCH
 * that repeats the current status is a billing no-op — no re-frozen price, no
 * second "Status changed" thread line, no second client email.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { portal } from '../src/portal.ts';
import { sha256 } from '../src/shared.ts';
import { billOf, money } from '../../src/lib/pricing.js';

const ADMIN = 'admin-session-token';
const CLIENT = 'client-session-token';

type Mail = { from: unknown; to: string; subject: string; text: string; html?: string };

async function fixture(opts: { mailFails?: boolean } = {}) {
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
  const sent: Mail[] = [];
  const attempted: Mail[] = [];
  const env = {
    DB,
    RATE_LIMIT: { async get() { return null; }, async put() {} },
    SESSION_SECRET: 'test-project-secret-encryption-key',
    MAILER: {
      async send(mail: Mail) {
        attempted.push(mail);
        if (opts.mailFails) throw new Error('mailer_down');
        sent.push(mail);
        return true;
      },
    },
  } as any;
  sql.exec(`INSERT INTO users(id,email,role,created_at,verified_at) VALUES
    ('client','client@example.com','client',1,1),
    ('ali','ali@example.com','admin',1,1);
  INSERT INTO projects(id,slug,name,kind,brief,created_by,created_at) VALUES
    ('a','shop','The Shop','existing','{"what":"A shop","goal":"Sell"}','client',1);
  UPDATE projects SET owner_user_id='client' WHERE id='a';
  INSERT INTO user_projects(user_id,project_id) VALUES ('client','a');`);
  const expires = Math.floor(Date.now() / 1000) + 3600;
  const session = sql.prepare('INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)');
  session.run(await sha256(ADMIN), 'ali', expires, 1);
  session.run(await sha256(CLIENT), 'client', expires, 1);

  // Notify promises are handed to waitUntil; drain them so a mailed count is
  // settled before the next assertion.
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil(p: Promise<unknown>) { pending.push(p); }, passThroughOnException() {} } as any;
  const request = async (token: string, method: string, path: string, body?: unknown) => {
    const res = await portal.request(
      path,
      { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) },
      env,
      ctx,
    );
    const settled = await Promise.allSettled(pending.splice(0));
    for (const r of settled) if (r.status === 'rejected') throw r.reason;
    return res;
  };
  const admin = (path: string, body?: unknown) => request(ADMIN, 'PATCH', path, body);
  const adminRequest = (method: string, path: string, body?: unknown) => request(ADMIN, method, path, body);

  const ticket = () => sql.prepare('SELECT id, status, price_cents, human_seconds, ai_micro_usd FROM tickets WHERE id = 1').get() as any;
  const statusNotes = () => (sql.prepare(`SELECT body FROM ticket_messages WHERE ticket_id = 1 AND author = 'system' ORDER BY id`).all() as any[]).map((r) => r.body as string);
  const usage = async () => {
    const res = await request(CLIENT, 'GET', '/portal/me');
    assert.equal(res.status, 200);
    const { billedCents, openCents } = ((await res.json()) as any).usage;
    return { billedCents, openCents };
  };
  return { sql, admin, adminRequest, ticket, statusNotes, sent, attempted, usage };
}

/** The bill a meter of `humanSeconds` + `aiMicroUsd` reads, in cents. */
const total = (humanSeconds: number, aiMicroUsd: number) => billOf({ humanSeconds, aiMicroUsd }).totalCents;

test('done freezes the bill, reopen unfreezes it, and the second done freezes the meter as it then reads', async () => {
  const { sql, admin, ticket, statusNotes, sent, usage } = await fixture();
  sql.exec(`INSERT INTO tickets(id,user_id,project_id,title,status,kind,human_seconds,ai_micro_usd,created_at,updated_at)
    VALUES (1,'client','a','Fix layout','in_progress','client',2160,420000,1,1)`);

  // Done: the bill freezes at the current meter ($60.42), the thread and the
  // client's inbox each say it once.
  assert.equal((await admin('/admin/tickets/1', { status: 'done' })).status, 200);
  assert.deepEqual({ status: ticket().status, price: ticket().price_cents }, { status: 'done', price: total(2160, 420000) });
  assert.deepEqual(await usage(), { billedCents: 6042, openCents: 0 });
  assert.deepEqual(statusNotes(), [`Status changed to “Done”. Total: $60.42 — 36m 00s of my time ($60.00) + AI at cost ($0.42).`]);
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /\[#1\] Done: Fix layout/);
  assert.match(sent[0].text, /\$60\.42/);

  // Reopen: the frozen price is released and the ticket bills by the meter again.
  assert.equal((await admin('/admin/tickets/1', { status: 'in_progress' })).status, 200);
  assert.deepEqual({ status: ticket().status, price: ticket().price_cents }, { status: 'in_progress', price: null });
  assert.deepEqual(await usage(), { billedCents: 0, openCents: 6042 });
  assert.deepEqual(statusNotes().at(-1), 'Status changed to “In progress”.');
  assert.equal(sent.length, 2); // the reopen is mailed too, with no total
  assert.doesNotMatch(sent[1].text, /Total|total:/);

  // The meter keeps running while reopened.
  assert.equal((await admin('/admin/tickets/1', { humanSeconds: 3600 })).status, 200);
  assert.equal(ticket().price_cents, null);
  assert.deepEqual(await usage(), { billedCents: 0, openCents: total(3600, 420000) });

  // Second Done: frozen again, at the meter as it now reads — not at the old bill.
  assert.equal((await admin('/admin/tickets/1', { status: 'done' })).status, 200);
  assert.deepEqual({ status: ticket().status, price: ticket().price_cents }, { status: 'done', price: total(3600, 420000) });
  assert.deepEqual(await usage(), { billedCents: 10042, openCents: 0 });
  assert.deepEqual(statusNotes(), [
    'Status changed to “Done”. Total: $60.42 — 36m 00s of my time ($60.00) + AI at cost ($0.42).',
    'Status changed to “In progress”.',
    'Status changed to “Done”. Total: $100.42 — 1h 00m of my time ($100.00) + AI at cost ($0.42).',
  ]);
  assert.equal(sent.length, 3);
  assert.match(sent[2].subject, /\[#1\] Done: Fix layout/);
  assert.match(sent[2].text, /\$100\.42/);
});

test('PATCHing done twice changes nothing: the frozen bill, the thread and the inbox stay as the first done left them', async () => {
  const { sql, admin, ticket, statusNotes, sent, usage } = await fixture();
  sql.exec(`INSERT INTO tickets(id,user_id,project_id,title,status,kind,human_seconds,ai_micro_usd,created_at,updated_at)
    VALUES (1,'client','a','Fix layout','in_progress','client',2160,420000,1,1)`);
  assert.equal((await admin('/admin/tickets/1', { status: 'done' })).status, 200);
  const frozen = ticket().price_cents;
  assert.equal(frozen, 6042);

  // An identical PATCH is a no-op: 200, same price, no second note, no second email.
  const again = await admin('/admin/tickets/1', { status: 'done' });
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), { ok: true });
  assert.equal(ticket().price_cents, frozen);
  assert.equal(statusNotes().length, 1);
  assert.equal(sent.length, 1);
  assert.deepEqual(await usage(), { billedCents: 6042, openCents: 0 });

  // A third identical PATCH still nothing — idempotent by repetition, not by count.
  assert.equal((await admin('/admin/tickets/1', { status: 'done' })).status, 200);
  assert.equal(ticket().price_cents, frozen);
  assert.equal(statusNotes().length, 1);
  assert.equal(sent.length, 1);
});

/*
 * Explored, not fixed: a meter correction on an already-done ticket. The
 * handler takes humanSeconds on any PATCH, but the frozen price only moves on
 * a real status change — so after Done, the meter and the bill can disagree.
 * The e2e suite leans on this (`after Done: must not change the bill`): a
 * correction never re-bills the client. This test pins the current contract;
 * billing policy itself is out of scope.
 */
test('a same-status PATCH with humanSeconds rewrites the meter but leaves the frozen bill alone', async () => {
  const { sql, admin, ticket, statusNotes, sent, usage } = await fixture();
  sql.exec(`INSERT INTO tickets(id,user_id,project_id,title,status,kind,human_seconds,ai_micro_usd,created_at,updated_at)
    VALUES (1,'client','a','Fix layout','in_progress','client',2160,420000,1,1)`);
  await admin('/admin/tickets/1', { status: 'done' });
  assert.equal(ticket().price_cents, 6042);

  // Correcting the meter after Done: the seconds move, the client's bill does not.
  assert.equal((await admin('/admin/tickets/1', { humanSeconds: 9999 })).status, 200);
  assert.equal(ticket().human_seconds, 9999);
  assert.equal(ticket().price_cents, 6042);
  assert.deepEqual(await usage(), { billedCents: 6042, openCents: 0 });
  assert.equal(statusNotes().length, 1);
  assert.equal(sent.length, 1);

  // Even naming the same status alongside a meter edit: statusChanged is
  // false, so no refreeze — the meter now reads $277.78, the bill stays $60.42.
  assert.equal((await admin('/admin/tickets/1', { status: 'done', humanSeconds: 10000 })).status, 200);
  assert.equal(ticket().human_seconds, 10000);
  assert.equal(ticket().price_cents, 6042);
  assert.equal(statusNotes().length, 1);
  assert.equal(sent.length, 1);
});

test('PATCHing done with a meter edit in the same request bills the edited meter', async () => {
  const { sql, admin, ticket, statusNotes } = await fixture();
  sql.exec(`INSERT INTO tickets(id,user_id,project_id,title,status,kind,human_seconds,ai_micro_usd,created_at,updated_at)
    VALUES (1,'client','a','Fix layout','in_progress','client',2160,420000,1,1)`);
  assert.equal((await admin('/admin/tickets/1', { status: 'done', humanSeconds: 5000 })).status, 200);
  assert.equal(ticket().human_seconds, 5000);
  assert.equal(ticket().price_cents, total(5000, 420000)); // $138.89 + $0.42
  assert.match(statusNotes()[0], /Total: \$139\.31/);
});

/*
 * Mail is once-attempt: the status is committed before notifyClientOfStatus
 * runs, and a dead mailer is caught and logged (mail_client_failed), never
 * queued or retried — not even by repeating the PATCH.
 */
test('a mailer failure still freezes the bill and writes the note; the lost email is never retried', async () => {
  const { sql, admin, ticket, statusNotes, sent, attempted, usage } = await fixture({ mailFails: true });
  sql.exec(`INSERT INTO tickets(id,user_id,project_id,title,status,kind,human_seconds,ai_micro_usd,created_at,updated_at)
    VALUES (1,'client','a','Fix layout','in_progress','client',2160,420000,1,1)`);

  // The PATCH succeeds and the bill freezes even though every send throws.
  assert.equal((await admin('/admin/tickets/1', { status: 'done' })).status, 200);
  assert.deepEqual({ status: ticket().status, price: ticket().price_cents }, { status: 'done', price: 6042 });
  assert.deepEqual(await usage(), { billedCents: 6042, openCents: 0 });
  assert.deepEqual(statusNotes(), ['Status changed to “Done”. Total: $60.42 — 36m 00s of my time ($60.00) + AI at cost ($0.42).']);
  assert.equal(attempted.length, 1);
  assert.equal(sent.length, 0); // attempted but never delivered

  // Repeating the PATCH does not retry the lost email: statusChanged is false.
  assert.equal((await admin('/admin/tickets/1', { status: 'done' })).status, 200);
  assert.equal(attempted.length, 1);

  // Reopening tries exactly once more — and still commits with the mailer down.
  assert.equal((await admin('/admin/tickets/1', { status: 'in_progress' })).status, 200);
  assert.equal(ticket().price_cents, null);
  assert.equal(attempted.length, 2);
  assert.equal(sent.length, 0);
});

test('concurrent done PATCHes transition once: one frozen bill, one status note, one client email', async () => {
  const { sql, admin, ticket, statusNotes, sent } = await fixture();
  sql.exec(`INSERT INTO tickets(id,user_id,project_id,title,status,kind,human_seconds,ai_micro_usd,created_at,updated_at)
    VALUES (1,'client','a','Fix layout','review','client',2160,420000,1,1)`);

  const [first, second] = await Promise.all([
    admin('/admin/tickets/1', { status: 'done' }),
    admin('/admin/tickets/1', { status: 'done' }),
  ]);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(ticket().status, 'done');
  assert.equal(ticket().price_cents, 6042);
  assert.equal(statusNotes().length, 1);
  assert.equal(sent.length, 1);
});

test('POST /admin/tickets/:id/land requires done status and at least one run, and surfaces land errors on GET', async () => {
  const { sql, adminRequest } = await fixture();
  sql.exec(`INSERT INTO tickets(id,user_id,project_id,title,status,kind,created_at,updated_at)
    VALUES (1,'client','a','Fix layout','review','client',1,1)`);

  // Review ticket cannot land.
  const notDone = await adminRequest('POST', '/admin/tickets/1/land');
  assert.equal(notDone.status, 409);
  assert.deepEqual(await notDone.json(), { error: 'not_done' });

  // Done ticket with zero runs cannot land.
  sql.exec(`UPDATE tickets SET status='done' WHERE id=1`);
  const noRuns = await adminRequest('POST', '/admin/tickets/1/land');
  assert.equal(noRuns.status, 409);
  assert.deepEqual(await noRuns.json(), { error: 'no_runs' });

  // Done ticket with a run can land.
  sql.exec(`INSERT INTO ticket_runs(id,ticket_id,executor,status,commit_sha,started_at,finished_at)
    VALUES (10,1,'dsh-go','ok','1111111111111111111111111111111111111111',10,20)`);
  const ok = await adminRequest('POST', '/admin/tickets/1/land');
  assert.equal(ok.status, 200);

  // Record a failed land note (as /node/land/:id/result writes on failure) and clear land_requested_at.
  sql.exec(`UPDATE tickets SET land_requested_at=NULL, landed_ref=NULL, landed_sha=NULL WHERE id=1`);
  sql.exec(`INSERT INTO ticket_messages(ticket_id,author,body,internal,created_at)
    VALUES (1,'system','Could not land: non-fast-forward on origin/main',1,30)`);
  const detail = await (await adminRequest('GET', '/admin/tickets/1')).json() as any;
  assert.equal(detail.land.requestedAt, null);
  assert.equal(detail.land.sha, null);
  assert.equal(detail.land.error, 'non-fast-forward on origin/main');
  assert.equal(detail.land.failedAt, 30);

  // Retrying land clears the error while in flight.
  assert.equal((await adminRequest('POST', '/admin/tickets/1/land')).status, 200);
  const retrying = await (await adminRequest('GET', '/admin/tickets/1')).json() as any;
  assert.ok(retrying.land.requestedAt > 0);
  assert.equal(retrying.land.error, null);
  assert.equal(retrying.land.failedAt, null);
});
