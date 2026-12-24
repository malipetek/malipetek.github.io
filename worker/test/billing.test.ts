/*
 * Prepaid balance: credits minus charges, the −$5 floor and the admin
 * credit / zero-charges routes. Runs all migrations in memory; no network.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { portal } from '../src/portal.ts';
import { balanceCents, balanceDue } from '../src/billing.ts';
import { sha256 } from '../src/shared.ts';

const ADMIN = 'billing-admin-token';
const CLIENT = 'billing-client-token';

function fixture() {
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
  const env = {
    DB,
    RATE_LIMIT: { async get() { return null; }, async put() {} },
    SESSION_SECRET: 'test-billing-session-secret',
    PORTAL_URL: 'https://ptechsolutions.net',
    PORTAL_FROM_EMAIL: 'portal@ptechsolutions.net',
    MAILER: { async send() { return true; } },
  } as any;

  sql.exec(`
    INSERT INTO users(id,email,role,created_at,verified_at) VALUES
      ('client','client@example.com','client',1,1),
      ('ali','ali@example.com','admin',1,1);
    INSERT INTO projects(id,slug,name,kind,brief,created_by,created_at) VALUES
      ('a','shop','The Shop','existing','{"what":"A shop"}','client',1);
    UPDATE projects SET owner_user_id='client' WHERE id='a';
    INSERT INTO user_projects(user_id,project_id) VALUES ('client','a');
    -- $100 of finished work: 1h of time, no AI cost.
    INSERT INTO tickets(id,user_id,project_id,title,status,kind,attention,human_seconds,ai_micro_usd,created_at,updated_at)
      VALUES (1,'client','a','The big fix','done','client','checked',3600,0,1,1);
  `);

  const expires = Math.floor(Date.now() / 1000) + 3600;
  const session = sql.prepare('INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)');
  const sessionToken = async (token: string, userId: string) => session.run(await sha256(token), userId, expires, 1);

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
    await Promise.allSettled(pending.splice(0));
    return res;
  };
  return { sql, env, sessionToken, request };
}

test('balanceCents subtracts charges; balanceDue only fires when billing is on and at or past −$5', () => {
  assert.equal(balanceCents(0, 0), 0);
  assert.equal(balanceCents(500, 1000), -500);
  assert.equal(balanceDue(-500, true), true);
  assert.equal(balanceDue(-499, true), false);
  assert.equal(balanceDue(-500, false), false);
  assert.equal(balanceDue(0, true), false);
});

test('/portal/me exposes the balance; the gate stays open until billing is on', async () => {
  const { sessionToken, request } = fixture();
  await sessionToken(CLIENT, 'client');
  const me = (await (await request(CLIENT, 'GET', '/portal/me')).json()) as any;
  assert.equal(me.balance.cents, -10000);
  assert.equal(me.balance.chargesCents, 10000);
  assert.equal(me.balance.creditsCents, 0);
  assert.equal(me.balance.floorCents, 500);
  assert.equal(me.balance.active, false);
  assert.equal(me.balance.due, false);
  assert.equal(me.balance.depositUrl, null);

  // Billing off: charges are tracked, nothing blocks a request.
  const filed = await request(CLIENT, 'POST', '/portal/tickets', { title: 'Another', body: 'please', projectId: 'a' });
  assert.equal(filed.status, 201);
});

test('with billing on, a balance at −$5 blocks new requests until a credit is added', async () => {
  const { sessionToken, request } = fixture();
  await sessionToken(CLIENT, 'client');
  await sessionToken(ADMIN, 'ali');

  const patched = await request(ADMIN, 'PATCH', '/admin/settings', { billingActive: true });
  assert.equal(patched.status, 200);
  const me = (await (await request(CLIENT, 'GET', '/portal/me')).json()) as any;
  assert.equal(me.balance.active, true);
  assert.equal(me.balance.due, true);

  const blocked = await request(CLIENT, 'POST', '/portal/tickets', { title: 'Another', body: 'please', projectId: 'a' });
  assert.equal(blocked.status, 402);
  const blockedBody = (await blocked.json()) as any;
  assert.equal(blockedBody.error, 'balance_due');
  assert.equal(blockedBody.balance.cents, -10000);

  // A $100 deposit brings the balance to 0: the request goes through again.
  const credit = await request(ADMIN, 'POST', '/admin/clients/client/credits', { dollars: 100, note: 'cash' });
  assert.equal(credit.status, 201);
  const after = (await (await request(CLIENT, 'GET', '/portal/me')).json()) as any;
  assert.equal(after.balance.cents, 0);
  assert.equal(after.balance.due, false);
  const filed = await request(CLIENT, 'POST', '/portal/tickets', { title: 'Another', body: 'please', projectId: 'a' });
  assert.equal(filed.status, 201);
});

test('zeroing charges credits every account to zero, is idempotent, and can turn billing on', async () => {
  const { sessionToken, request } = fixture();
  await sessionToken(CLIENT, 'client');
  await sessionToken(ADMIN, 'ali');

  const first = (await (await request(ADMIN, 'POST', '/admin/billing/zero', { activate: true })).json()) as any;
  assert.equal(first.ok, true);
  assert.equal(first.users, 1);
  assert.equal(first.totalCents, 10000);
  assert.equal(first.billingActive, true);

  const me = (await (await request(CLIENT, 'GET', '/portal/me')).json()) as any;
  assert.equal(me.balance.cents, 0);
  assert.equal(me.balance.active, true);
  assert.equal(me.balance.due, false);

  // A second zero finds nothing left to credit.
  const second = (await (await request(ADMIN, 'POST', '/admin/billing/zero', {})).json()) as any;
  assert.equal(second.users, 0);
  assert.equal(second.totalCents, 0);

  const filed = await request(CLIENT, 'POST', '/portal/tickets', { title: 'Another', body: 'please', projectId: 'a' });
  assert.equal(filed.status, 201);
});

test('/admin/clients carries each client balance and the deposit link setting', async () => {
  const { sessionToken, request } = fixture();
  await sessionToken(ADMIN, 'ali');
  await request(ADMIN, 'PATCH', '/admin/settings', { depositUrl: 'https://buy.stripe.com/test_link' });
  const clients = (await (await request(ADMIN, 'GET', '/admin/clients')).json()) as any;
  const client = clients.clients.find((c: any) => c.id === 'client');
  assert.equal(client.balance.cents, -10000);
  assert.equal(client.balance.creditsCents, 0);
  const me = (await (await request(ADMIN, 'GET', '/admin/settings')).json()) as any;
  assert.equal(me.settings.depositUrl, 'https://buy.stripe.com/test_link');

  // A bad deposit link is rejected; an empty one is allowed.
  const bad = await request(ADMIN, 'PATCH', '/admin/settings', { depositUrl: 'javascript:alert(1)' });
  assert.equal(bad.status, 400);
  const cleared = await request(ADMIN, 'PATCH', '/admin/settings', { depositUrl: '' });
  assert.equal(cleared.status, 200);
});
