/*
 * Software Factory Phase 1: house rules, protected areas, work packets, the
 * monthly spend cap with its threshold alerts, and the loop breaker — unit
 * tests over an in-memory SQLite database migrated exactly like production.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import {
  buildDefaultWorkPacket,
  checkMonthlyBudgetAlert,
  cleanHouseRules,
  cleanMonthlyBudget,
  cleanProtectedAreas,
  cleanWorkPacket,
  consecutiveFailedRunsSinceHuman,
  currentMonthKey,
  isCrossFamily,
  LOOP_BREAKER_LIMIT,
  modelFamily,
  monthStartUnix,
  parseHouseRules,
  parseProtectedAreas,
  parseWorkPacket,
  requestChecks,
  projectMonthlySpendCents,
  protectedAreasTouched,
} from '../src/factory.ts';
import { aiCents, billOf } from '../../src/lib/pricing.js';
import { claimForNode } from '../src/queue.ts';
import { finishRun, normalizeReport } from '../src/runs.ts';

/* ——————————————————————— fixture ——————————————————————— */

function fixture() {
  const sql = new DatabaseSync(':memory:');
  for (const file of readdirSync(new URL('../migrations/', import.meta.url)).filter((f) => f.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  }
  const DB = {
    prepare(query: string) {
      // node:sqlite binds strictly positionally; rewrite D1-style ?NNN params.
      const order: number[] = [];
      let maxIdx = 0;
      const rewritten = query.replace(/\?(\d*)/g, (_match, digits: string) => {
        const idx = digits ? parseInt(digits, 10) : maxIdx + 1;
        if (idx > maxIdx) maxIdx = idx;
        order.push(idx - 1);
        return '?';
      });
      let values: unknown[] = [];
      const stmt = {
        bind(...args: unknown[]) {
          values = order.length ? order.map((i) => args[i]) : args;
          return stmt;
        },
        async first() {
          return sql.prepare(rewritten).get(...(values as never[])) ?? null;
        },
        async all() {
          return { results: sql.prepare(rewritten).all(...(values as never[])) };
        },
        async run() {
          const r = sql.prepare(rewritten).run(...(values as never[]));
          return { meta: { changes: Number(r.changes) } };
        },
      };
      return stmt;
    },
    async batch(statements: { run: () => Promise<unknown> }[]) {
      return Promise.all(statements.map((s) => s.run()));
    },
  };
  const env = { DB } as never;
  return { sql, env };
}

const nowSec = () => Math.floor(Date.now() / 1000);

function seedBase(sql: DatabaseSync) {
  sql.exec(`INSERT INTO users (id, email, role, created_at) VALUES ('u1', 'client@example.com', 'client', 1)`);
}

function seedProject(
  sql: DatabaseSync,
  opts: { id?: string; slug?: string; houseRules?: string[]; protectedAreas?: unknown[]; monthlyBudgetCents?: number | null } = {},
) {
  const id = opts.id ?? 'p1';
  sql
    .prepare(
      `INSERT INTO projects (id, slug, name, created_at, house_rules, protected_areas, monthly_budget_cents)
       VALUES (?, ?, ?, 1, ?, ?, ?)`,
    )
    .run(
      id,
      opts.slug ?? 'demo',
      'Demo',
      JSON.stringify(opts.houseRules ?? []),
      JSON.stringify(opts.protectedAreas ?? []),
      opts.monthlyBudgetCents ?? null,
    );
  return id;
}

function seedTicket(
  sql: DatabaseSync,
  opts: { projectId?: string; status?: string; kind?: string; humanSeconds?: number; firstPreview?: number; workPacket?: string | null; updatedAt?: number } = {},
) {
  const t = nowSec();
  const r = sql
    .prepare(
      `INSERT INTO tickets (user_id, project_id, title, status, kind, requires, human_seconds, first_preview, work_packet, created_at, updated_at)
       VALUES ('u1', ?, 'Fix the checkout button', ?, ?, '[]', ?, ?, ?, ?, ?)`,
    )
    .run(
      opts.projectId ?? 'p1',
      opts.status ?? 'approved',
      opts.kind ?? 'client',
      opts.humanSeconds ?? 0,
      opts.firstPreview ?? 0,
      opts.workPacket ?? null,
      t,
      opts.updatedAt ?? t,
    );
  return Number(r.lastInsertRowid);
}

function seedRun(
  sql: DatabaseSync,
  ticketId: number,
  opts: { status?: string; costMicroUsd?: number; startedAt?: number } = {},
) {
  const t = nowSec();
  const started = opts.startedAt ?? t;
  sql
    .prepare(
      `INSERT INTO ticket_runs (ticket_id, executor, status, cost_micro_usd, started_at, finished_at)
       VALUES (?, 'dsh-go', ?, ?, ?, ?)`,
    )
    .run(ticketId, opts.status ?? 'failed', opts.costMicroUsd ?? 0, started, opts.status === 'running' ? null : started + 10);
}

function seedMessage(sql: DatabaseSync, ticketId: number, author: string, createdAt = nowSec()) {
  sql.prepare(`INSERT INTO ticket_messages (ticket_id, author, body, created_at) VALUES (?, ?, 'hello', ?)`).run(ticketId, author, createdAt);
}

function seedNode(sql: DatabaseSync, slugs: string[] = ['demo']) {
  const t = nowSec();
  sql
    .prepare(
      `INSERT INTO nodes (id, hostname, os, capabilities, executors, slugs, slots, last_seen_at, created_at)
       VALUES ('macbook', 'mac', 'macos', '[]', '["dsh-go"]', ?, 1, ?, 1)`,
    )
    .run(JSON.stringify(slugs), t);
}

/* ——————————————————————— cleaners ——————————————————————— */

test('cleanHouseRules: trims, dedupes, bounds, and rejects non-arrays', () => {
  assert.equal(cleanHouseRules('nope'), null);
  assert.equal(cleanHouseRules(null), null);
  assert.equal(cleanHouseRules({}), null);
  assert.deepEqual(cleanHouseRules([]), []);
  assert.deepEqual(cleanHouseRules(['  keep receipts  ', 'KEEP RECEIPTS', '', 42 as never, 'no secrets in code']), [
    'keep receipts',
    'no secrets in code',
  ]);
  assert.deepEqual(cleanHouseRules(['x'.repeat(400)]), ['x'.repeat(280)]);
  assert.equal(cleanHouseRules(Array.from({ length: 40 }, (_, i) => `rule ${i}`))!.length, 30);
});

test('parseHouseRules: safe JSON parse, [] on bad input', () => {
  assert.deepEqual(parseHouseRules('["a","b"]'), ['a', 'b']);
  assert.deepEqual(parseHouseRules([' a ']), ['a']);
  assert.deepEqual(parseHouseRules('not json'), []);
  assert.deepEqual(parseHouseRules('"just a string"'), []);
  assert.deepEqual(parseHouseRules(null), []);
  assert.deepEqual(parseHouseRules('[]'), []);
});

test('cleanProtectedAreas: strings and objects, deduped by lowercase path', () => {
  assert.equal(cleanProtectedAreas('nope'), null);
  assert.deepEqual(cleanProtectedAreas([]), []);
  assert.deepEqual(cleanProtectedAreas(['src/checkout', { path: 'SRC/Checkout', note: 'money lives here' }, '  ']), [
    { path: 'src/checkout' },
  ]);
  assert.deepEqual(cleanProtectedAreas([{ path: 'src/pay.ts', note: 'n'.repeat(300) }]), [
    { path: 'src/pay.ts', note: 'n'.repeat(200) },
  ]);
  assert.deepEqual(cleanProtectedAreas(['x'.repeat(300)]), [{ path: 'x'.repeat(160) }]);
  assert.equal(cleanProtectedAreas(Array.from({ length: 30 }, (_, i) => `area/${i}`))!.length, 24);
  // entries that are neither string nor object are skipped
  assert.deepEqual(cleanProtectedAreas([42 as never, null as never, 'ok']), ['ok'].map((path) => ({ path })));
});

test('parseProtectedAreas: safe JSON parse, [] on bad input', () => {
  assert.deepEqual(parseProtectedAreas('[{"path":"a","note":"b"}]'), [{ path: 'a', note: 'b' }]);
  assert.deepEqual(parseProtectedAreas('["a"]'), [{ path: 'a' }]);
  assert.deepEqual(parseProtectedAreas('broken'), []);
  assert.deepEqual(parseProtectedAreas(undefined), []);
});

test('cleanMonthlyBudget: null clears, valid cents set, everything else rejected', () => {
  assert.equal(cleanMonthlyBudget(null), null);
  assert.equal(cleanMonthlyBudget(''), null);
  assert.equal(cleanMonthlyBudget(undefined), null);
  assert.equal(cleanMonthlyBudget(100), 100);
  assert.equal(cleanMonthlyBudget(100_000_000), 100_000_000);
  assert.equal(cleanMonthlyBudget('5000'), 5000);
  assert.equal(cleanMonthlyBudget(99), false);
  assert.equal(cleanMonthlyBudget(100_000_001), false);
  assert.equal(cleanMonthlyBudget(100.5), false);
  assert.equal(cleanMonthlyBudget('abc'), false);
  assert.equal(cleanMonthlyBudget(true), false);
});

test('requestChecks: absent or blank means no requested checks', () => {
  assert.deepEqual(requestChecks(undefined), []);
  assert.deepEqual(requestChecks(''), []);
  assert.deepEqual(requestChecks('   \n\t\r\n  '), []);
});

test('requestChecks: wrong type, too many checks or an overlong check are rejected', () => {
  assert.equal(requestChecks(null), false);
  assert.equal(requestChecks(false), false);
  assert.equal(requestChecks(['a']), false);
  assert.equal(requestChecks(Array.from({ length: 9 }, (_, i) => `check ${i + 1}`).join('\n')), false);
  assert.equal(requestChecks(`ok\n${'x'.repeat(281)}`), false);
  assert.equal(requestChecks(`ok\n${'x'.repeat(2401)}`), false);
});

test('requestChecks: trims CRLF lines and accepts exactly eight checks', () => {
  assert.deepEqual(requestChecks('  first thing done  \r\n\rsecond thing done\n\n'), ['first thing done', 'second thing done']);
  const eight = Array.from({ length: 8 }, (_, i) => ` check ${i + 1} `).join('\n');
  assert.deepEqual(requestChecks(eight), Array.from({ length: 8 }, (_, i) => `check ${i + 1}`));
});

test('cleanWorkPacket: null clears, shape enforced, false when invalid', () => {
  assert.equal(cleanWorkPacket(null), null);
  assert.equal(cleanWorkPacket('nope'), false);
  assert.equal(cleanWorkPacket({}), false);
  assert.equal(cleanWorkPacket({ why: '', doneChecks: [], protectedAreas: [] }), false);
  assert.equal(cleanWorkPacket({ why: 'w', doneChecks: 'x', protectedAreas: [] }), false);
  assert.equal(cleanWorkPacket({ why: 'w', doneChecks: [1], protectedAreas: [] }), false);
  const packet = cleanWorkPacket({
    why: ' Because the button is broken ',
    doneChecks: ['click works', 'build passes'],
    protectedAreas: ['src/checkout'],
    outcome: ' A working checkout ',
  });
  assert.deepEqual(packet, {
    why: 'Because the button is broken',
    doneChecks: ['click works', 'build passes'],
    protectedAreas: ['src/checkout'],
    outcome: 'A working checkout',
  });
  const long = cleanWorkPacket({
    why: 'w'.repeat(2000),
    doneChecks: Array.from({ length: 12 }, (_, i) => `check ${i}`),
    protectedAreas: Array.from({ length: 20 }, (_, i) => `area/${i}`),
  });
  assert.equal((long as { why: string }).why.length, 1000);
  assert.equal((long as { doneChecks: string[] }).doneChecks.length, 8);
  assert.equal((long as { protectedAreas: string[] }).protectedAreas.length, 16);
});

test('parseWorkPacket: safe JSON parse, null on bad input', () => {
  const good = JSON.stringify({ why: 'w', doneChecks: ['c'], protectedAreas: ['a'] });
  assert.deepEqual(parseWorkPacket(good), { why: 'w', doneChecks: ['c'], protectedAreas: ['a'] });
  assert.equal(parseWorkPacket('broken'), null);
  assert.equal(parseWorkPacket(null), null);
  assert.equal(parseWorkPacket('{"why":""}'), null);
});

test('buildDefaultWorkPacket: why from title+body, two plain checks, area paths', () => {
  const packet = buildDefaultWorkPacket({
    title: 'Fix the checkout button',
    body: 'It does nothing when clicked. ' + 'x'.repeat(500),
    protectedAreas: [{ path: 'src/checkout', note: 'money' }, 'src/payments'],
  });
  assert.ok(packet.why.startsWith('Fix the checkout button — It does nothing when clicked.'));
  assert.ok(packet.why.length <= 340);
  assert.equal(packet.doneChecks.length, 2);
  assert.ok(packet.doneChecks[0].includes('Fix the checkout button'));
  assert.deepEqual(packet.protectedAreas, ['src/checkout', 'src/payments']);
});

test('protectedAreasTouched: nested files match, unrelated files do not', () => {
  const diffStat = [
    ' src/checkout/pay.ts | 12 ++--',
    ' src/home/hero.ts | 3 +-',
    './src/payments/stripe.ts | 30 ++++',
  ].join('\n');
  assert.deepEqual(protectedAreasTouched(diffStat, ['src/checkout']), ['src/checkout']);
  assert.deepEqual(protectedAreasTouched(diffStat, [{ path: 'SRC/CHECKOUT' }, { path: 'payments' }]), ['SRC/CHECKOUT', 'payments']);
  assert.deepEqual(protectedAreasTouched(diffStat, ['src/admin']), []);
  assert.deepEqual(protectedAreasTouched('', ['src/checkout']), []);
  assert.deepEqual(protectedAreasTouched(diffStat, []), []);
  // exact file match
  assert.deepEqual(protectedAreasTouched(' src/pay.ts | 1 +', ['src/pay.ts']), ['src/pay.ts']);
});

/* ——————————————————————— model families ——————————————————————— */

test('modelFamily and isCrossFamily', () => {
  assert.equal(modelFamily('claude-opus-4'), 'claude');
  assert.equal(modelFamily('dsh-claude'), 'claude');
  assert.equal(modelFamily('deepseek-chat'), 'deepseek');
  assert.equal(modelFamily('dsh-go'), 'deepseek');
  assert.equal(modelFamily('dsh'), 'deepseek');
  assert.equal(modelFamily('gpt-6.2-sol'), 'openai');
  assert.equal(modelFamily('codex'), 'openai');
  assert.equal(modelFamily('gemini-4-argon'), 'gemini');
  assert.equal(modelFamily('swe-2-high'), 'devin');
  assert.equal(modelFamily('dsh-devin'), 'devin');
  assert.equal(modelFamily(null), 'other');
  assert.equal(modelFamily('mystery'), 'other');
  assert.equal(isCrossFamily('claude-opus-4', 'deepseek-chat'), true);
  assert.equal(isCrossFamily('deepseek-v4.1-flash', 'deepseek-chat'), false);
  assert.equal(isCrossFamily(null, 'deepseek-chat'), false);
  assert.equal(isCrossFamily('gpt-6.2', 'gemini-4-neon'), true);
});

test('currentMonthKey and monthStartUnix use UTC', () => {
  const midMonth = Date.UTC(2026, 10, 15, 12) / 1000; // 2026-11-15 12:00 UTC
  assert.equal(currentMonthKey(midMonth), '2026-11');
  assert.equal(monthStartUnix(midMonth), Date.UTC(2026, 10, 1) / 1000);
  const newYearsEve = Date.UTC(2026, 0, 1, 0) / 1000;
  assert.equal(currentMonthKey(newYearsEve), '2026-01');
});

/* ——————————————————————— monthly spend + alerts ——————————————————————— */

test('projectMonthlySpendCents: AI at cost this month plus billed human time', async () => {
  const { sql, env } = fixture();
  seedBase(sql);
  seedProject(sql);
  const ticket = seedTicket(sql, { humanSeconds: 3600 }); // $100 of time = 10000 cents
  seedRun(sql, ticket, { status: 'ok', costMicroUsd: 2_000_000 }); // $2 = 200 cents
  seedRun(sql, ticket, { status: 'ok', costMicroUsd: 500_000 }); // $0.50
  // old run + old ticket update must not count
  const lastMonth = monthStartUnix() - 100;
  seedRun(sql, ticket, { status: 'ok', costMicroUsd: 9_000_000, startedAt: lastMonth });
  const oldTicket = seedTicket(sql, { humanSeconds: 7200, updatedAt: lastMonth });

  const expected =
    aiCents(2_500_000) + billOf({ humanSeconds: 3600, aiMicroUsd: 0 }).timeCents;
  assert.equal(await projectMonthlySpendCents(env, 'p1'), expected);
  assert.equal(expected, 250 + 10000);
  void oldTicket;

  // first-preview time is never billed
  const { sql: sql2, env: env2 } = fixture();
  seedBase(sql2);
  seedProject(sql2);
  seedTicket(sql2, { humanSeconds: 3600, firstPreview: 1 });
  assert.equal(await projectMonthlySpendCents(env2, 'p1'), 0);
});

test('checkMonthlyBudgetAlert: 50 then 80 then 100, each once per month', async () => {
  const { sql, env } = fixture();
  seedBase(sql);
  seedProject(sql, { monthlyBudgetCents: 10000 });

  // no spend yet → no alert
  assert.equal(await checkMonthlyBudgetAlert(env, 'p1'), null);

  // 50%: $50 of human time (1800 s) against a $100 cap
  const ticket = seedTicket(sql, { humanSeconds: 1800 });
  const first = await checkMonthlyBudgetAlert(env, 'p1');
  assert.deepEqual(first, { threshold: 50, spentCents: 5000, capCents: 10000, projectName: 'Demo', month: currentMonthKey() });
  // fires once
  assert.equal(await checkMonthlyBudgetAlert(env, 'p1'), null);

  // 80%
  sql.prepare(`UPDATE tickets SET human_seconds = 2900 WHERE id = ?`).run(ticket); // 8056 cents ceil
  const second = await checkMonthlyBudgetAlert(env, 'p1');
  assert.equal(second?.threshold, 80);
  assert.equal(await checkMonthlyBudgetAlert(env, 'p1'), null);

  // 100%
  sql.prepare(`UPDATE tickets SET human_seconds = 4000 WHERE id = ?`).run(ticket); // 11112 cents
  const third = await checkMonthlyBudgetAlert(env, 'p1');
  assert.equal(third?.threshold, 100);
  assert.equal(await checkMonthlyBudgetAlert(env, 'p1'), null);

  // a different month resets the alert memory
  sql.prepare(`UPDATE projects SET monthly_alert_month = '2020-01', monthly_alert_pct = 100 WHERE id = 'p1'`).run();
  const fresh = await checkMonthlyBudgetAlert(env, 'p1');
  assert.equal(fresh?.threshold, 100);

  // no cap → never
  const { sql: sql2, env: env2 } = fixture();
  seedBase(sql2);
  seedProject(sql2);
  seedTicket(sql2, { humanSeconds: 36000 });
  assert.equal(await checkMonthlyBudgetAlert(env2, 'p1'), null);
});

/* ——————————————————————— loop breaker ——————————————————————— */

test('consecutiveFailedRunsSinceHuman: streak since the last human word', async () => {
  const { sql, env } = fixture();
  seedBase(sql);
  seedProject(sql);
  const ticket = seedTicket(sql);
  seedMessage(sql, ticket, 'client');
  seedRun(sql, ticket, { status: 'ok' });
  seedRun(sql, ticket, { status: 'failed' });
  seedRun(sql, ticket, { status: 'failed' });
  assert.equal(await consecutiveFailedRunsSinceHuman(env, ticket), 2);
  // a new human message resets what counts
  seedMessage(sql, ticket, 'ali', nowSec() + 5);
  assert.equal(await consecutiveFailedRunsSinceHuman(env, ticket), 0);
});

/* ——————————————————————— queue integration ——————————————————————— */

test('claimForNode: claim carries houseRules, protectedAreas and workPacket', async () => {
  const { sql, env } = fixture();
  seedBase(sql);
  seedProject(sql, {
    houseRules: ['Never touch migrations by hand'],
    protectedAreas: [{ path: 'src/checkout', note: 'money' }],
  });
  const packet = { why: 'Broken button', doneChecks: ['click works'], protectedAreas: ['src/checkout'] };
  seedTicket(sql, { workPacket: JSON.stringify(packet) });
  seedNode(sql);

  const { claim, reason } = await claimForNode(env, 'macbook');
  assert.ok(claim, reason);
  assert.deepEqual(claim.ticket.houseRules, ['Never touch migrations by hand']);
  assert.deepEqual(claim.ticket.protectedAreas, [{ path: 'src/checkout', note: 'money' }]);
  assert.deepEqual(claim.ticket.workPacket, packet);
});

test('claimForNode: a project\'s solutions bind its tickets, however they were filed', async () => {
  const { sql, env } = fixture();
  seedBase(sql);
  seedProject(sql);
  sql.exec(`UPDATE projects SET solutions = '["mobile-ios"]'`);
  seedTicket(sql); // filed with requires '[]', as feedback intake did
  seedNode(sql);
  const linux = await claimForNode(env, 'macbook');
  assert.equal(linux.claim, null, 'a node without macOS and Xcode does not take an iOS ticket');
  sql.exec(`UPDATE nodes SET capabilities = '["os:macos","xcode"]'`);
  const mac = await claimForNode(env, 'macbook');
  assert.ok(mac.claim, mac.reason);
});

test('claimForNode: monthly spend cap blocks with monthly_budget_reached', async () => {
  const { sql, env } = fixture();
  seedBase(sql);
  seedProject(sql, { monthlyBudgetCents: 100 }); // $1 cap
  seedTicket(sql, { humanSeconds: 3600 }); // $100 of time this month — way past
  seedNode(sql);

  const { claim, reason } = await claimForNode(env, 'macbook');
  assert.equal(claim, null);
  assert.equal(reason, 'monthly_budget_reached');
  // the ticket was not touched
  assert.equal(sql.prepare(`SELECT status FROM tickets`).get()!.status, 'approved');
});

test('claimForNode: loop breaker blocks, moves ticket to review, unblocks after human input', async () => {
  const { sql, env } = fixture();
  seedBase(sql);
  seedProject(sql);
  const ticket = seedTicket(sql);
  seedMessage(sql, ticket, 'client');
  seedRun(sql, ticket, { status: 'failed' });
  seedRun(sql, ticket, { status: 'failed' });
  seedNode(sql);

  const first = await claimForNode(env, 'macbook');
  assert.equal(first.claim, null);
  assert.equal(first.reason, 'loop_broken');
  // auto-moved to review with an internal system line
  assert.equal(sql.prepare(`SELECT status FROM tickets WHERE id = ?`).get(ticket)!.status, 'review');
  const note = sql
    .prepare(`SELECT body, internal FROM ticket_messages WHERE ticket_id = ? AND author = 'system' ORDER BY id DESC LIMIT 1`)
    .get(ticket)!;
  assert.match(note.body, /Loop breaker: 2 consecutive runs failed/);
  assert.equal(note.internal, 1);

  // a human speaks and the ticket is re-approved: it claims again
  seedMessage(sql, ticket, 'ali', nowSec() + 5);
  sql.prepare(`UPDATE tickets SET status = 'approved' WHERE id = ?`).run(ticket);
  const second = await claimForNode(env, 'macbook');
  assert.ok(second.claim, second.reason);
  assert.equal(second.claim!.ticket.id, ticket);
});

test('finishRun: loopBroken turns true on the second consecutive failure', async () => {
  const { sql, env } = fixture();
  seedBase(sql);
  seedProject(sql);
  const ticket = seedTicket(sql, { status: 'in_progress' });
  seedMessage(sql, ticket, 'client');

  const report = normalizeReport({ ok: false, summary: 'it broke', costUsd: 0.01 });
  const first = await finishRun(env, ticket, report);
  assert.ok(first.ok);
  assert.equal(first.loopBroken, false);

  // requeue and fail again
  sql.prepare(`UPDATE tickets SET status = 'in_progress' WHERE id = ?`).run(ticket);
  const second = await finishRun(env, ticket, report);
  assert.ok(second.ok);
  assert.equal(second.loopBroken, true);
  const note = sql
    .prepare(`SELECT body FROM ticket_messages WHERE ticket_id = ? AND author = 'system' AND internal = 1 ORDER BY id DESC LIMIT 1`)
    .get(ticket)!;
  assert.match(note.body, /Loop breaker: 2 consecutive runs failed without new input\. Paused for senior engineer review\./);

  // LOOP_BREAKER_LIMIT is the documented constant the streak is compared to
  assert.equal(LOOP_BREAKER_LIMIT, 2);
});

test('finishRun: a passing run never trips the loop breaker', async () => {
  const { sql, env } = fixture();
  seedBase(sql);
  seedProject(sql);
  const ticket = seedTicket(sql, { status: 'in_progress' });
  const first = await finishRun(env, ticket, normalizeReport({ ok: false, summary: 'broke' }));
  assert.ok(first.ok);
  assert.equal(first.loopBroken, false);
  sql.prepare(`UPDATE tickets SET status = 'in_progress' WHERE id = ?`).run(ticket);
  const second = await finishRun(env, ticket, normalizeReport({ ok: true, summary: 'fixed' }));
  assert.ok(second.ok);
  assert.equal(second.loopBroken, false);
});
