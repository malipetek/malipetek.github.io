/*
 * Software Factory Phase 3: Watchmen (config validation, capped and
 * deduplicated proposals, never auto-approved) and the Friday Executive
 * Digest — unit tests over an in-memory SQLite database migrated exactly
 * like production.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import {
  buildWeeklyDigest,
  cleanWatchmenConfig,
  DEFAULT_WATCHMEN_CONFIG,
  isoWeekKey,
  parseWatchmenConfig,
  runProjectWatchmen,
  sendWeeklyDigests,
  utcDayKey,
} from '../src/watchmen.ts';
import { parseWorkPacket } from '../src/factory.ts';
import { aiCents, billOf } from '../../src/lib/pricing.js';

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
  const sent: { to: string; subject: string; text: string }[] = [];
  const env = {
    DB,
    MAILER: {
      async send(mail: { to: string; subject: string; text: string }) {
        sent.push(mail);
      },
    },
  } as never;
  return { sql, env, sent };
}

const nowSec = () => Math.floor(Date.now() / 1000);
const FRIDAY = Date.UTC(2026, 10, 27, 14, 0, 0) / 1000; // 2026-11-27 14:00 UTC, a Friday
const MONDAY = Date.UTC(2026, 10, 23, 14, 0, 0) / 1000; // 2026-11-23, a Monday

function seedUser(sql: DatabaseSync, id = 'u1', email = 'client@example.com') {
  sql.prepare(`INSERT INTO users (id, email, role, created_at) VALUES (?, ?, 'client', 1)`).run(id, email);
}

function seedProject(
  sql: DatabaseSync,
  opts: { id?: string; watchmenConfig?: unknown; digestEnabled?: number; ownerUserId?: string | null; houseRules?: string[] } = {},
) {
  const id = opts.id ?? 'p1';
  sql
    .prepare(
      `INSERT INTO projects (id, slug, name, created_at, house_rules, watchmen_config, digest_enabled, owner_user_id)
       VALUES (?, ?, ?, 1, ?, ?, ?, ?)`,
    )
    .run(
      id,
      `demo-${id}`,
      'Demo',
      JSON.stringify(opts.houseRules ?? []),
      typeof opts.watchmenConfig === 'string' ? opts.watchmenConfig : JSON.stringify(opts.watchmenConfig ?? {}),
      opts.digestEnabled ?? 0,
      opts.ownerUserId === undefined ? 'u1' : opts.ownerUserId,
    );
  return id;
}

function seedSite(
  sql: DatabaseSync,
  projectId: string,
  opts: { state?: string; productionUrl?: string | null; rebuildError?: string | null; previewDeploy?: string | null; productionDeploy?: string | null; updatedAt?: number } = {},
) {
  const t = nowSec();
  sql
    .prepare(
      `INSERT INTO sites (id, project_id, slug, is_primary, state, host, spa, cloudflare_production_url, preview_deploy, production_deploy, rebuild_error, created_at, updated_at)
       VALUES (?, ?, ?, 1, ?, 'cloudflare', 0, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      `site-${projectId}`,
      projectId,
      `demo-${projectId}`,
      opts.state ?? 'ready',
      opts.productionUrl ?? 'https://demo.example.com',
      opts.previewDeploy ?? null,
      opts.productionDeploy ?? null,
      opts.rebuildError ?? null,
      t,
      opts.updatedAt ?? t,
    );
}

function seedTicket(
  sql: DatabaseSync,
  opts: {
    projectId?: string;
    status?: string;
    proposed?: number;
    proposalSource?: string | null;
    reporterName?: string | null;
    humanSeconds?: number;
    firstPreview?: number;
    createdAt?: number;
    updatedAt?: number;
    title?: string;
  } = {},
) {
  const t = nowSec();
  const created = opts.createdAt ?? t;
  const r = sql
    .prepare(
      `INSERT INTO tickets (user_id, project_id, title, status, attention, kind, requires, human_seconds, first_preview, proposed, proposal_source, reporter_name, created_at, updated_at)
       VALUES ('u1', ?, ?, ?, 'checked', 'client', '[]', ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      opts.projectId ?? 'p1',
      opts.title ?? 'Fix the checkout button',
      opts.status ?? 'approved',
      opts.humanSeconds ?? 0,
      opts.firstPreview ?? 0,
      opts.proposed ?? 0,
      opts.proposalSource ?? null,
      opts.reporterName ?? null,
      created,
      opts.updatedAt ?? created,
    );
  return Number(r.lastInsertRowid);
}

function seedRun(sql: DatabaseSync, ticketId: number, opts: { status?: string; costMicroUsd?: number; startedAt?: number } = {}) {
  const started = opts.startedAt ?? nowSec();
  sql
    .prepare(
      `INSERT INTO ticket_runs (ticket_id, executor, status, cost_micro_usd, started_at, finished_at)
       VALUES (?, 'dsh-go', ?, ?, ?, ?)`,
    )
    .run(ticketId, opts.status ?? 'failed', opts.costMicroUsd ?? 0, started, started + 10);
}

const enabledConfig = { enabled: true, conversion: true, reliability: true, operations: true, dailyProposalCap: 3 };

function mockFetch(status: number, body = '<html><head><title>Demo</title><meta name="description" content="d"><meta name="viewport" content="width=device-width"></head><body>hi</body></html>') {
  return (async () => ({
    ok: status < 400,
    status,
    text: async () => body,
  })) as never;
}

/* ——————————————————————— config ——————————————————————— */

test('cleanWatchmenConfig: validates booleans and caps dailyProposalCap at 1..10', () => {
  assert.equal(cleanWatchmenConfig(null), false);
  assert.equal(cleanWatchmenConfig('nope'), false);
  assert.equal(cleanWatchmenConfig([]), false);
  assert.equal(cleanWatchmenConfig({ enabled: 'yes' }), false);
  assert.equal(cleanWatchmenConfig({ dailyProposalCap: 0 }), false);
  assert.equal(cleanWatchmenConfig({ dailyProposalCap: 11 }), false);
  assert.equal(cleanWatchmenConfig({ dailyProposalCap: 2.5 }), false);
  assert.deepEqual(cleanWatchmenConfig({}), { ...DEFAULT_WATCHMEN_CONFIG });
  assert.deepEqual(cleanWatchmenConfig({ enabled: true, conversion: true, dailyProposalCap: 5 }), {
    enabled: true,
    conversion: true,
    reliability: true,
    operations: false,
    dailyProposalCap: 5,
  });
});

test('parseWatchmenConfig: safe JSON parse, defaults on bad input', () => {
  assert.deepEqual(parseWatchmenConfig('{"enabled":true}'), { ...DEFAULT_WATCHMEN_CONFIG, enabled: true });
  assert.deepEqual(parseWatchmenConfig('broken'), { ...DEFAULT_WATCHMEN_CONFIG });
  assert.deepEqual(parseWatchmenConfig('{}'), { ...DEFAULT_WATCHMEN_CONFIG });
  assert.deepEqual(parseWatchmenConfig(null), { ...DEFAULT_WATCHMEN_CONFIG });
  // invalid values fall back to defaults rather than throwing
  assert.deepEqual(parseWatchmenConfig('{"dailyProposalCap":99}'), { ...DEFAULT_WATCHMEN_CONFIG });
});

test('utcDayKey and isoWeekKey use UTC', () => {
  assert.equal(utcDayKey(FRIDAY), '2026-11-27');
  assert.equal(utcDayKey(Date.UTC(2026, 0, 1, 0) / 1000), '2026-01-01');
  assert.equal(isoWeekKey(FRIDAY), '2026-W48');
  assert.equal(isoWeekKey(MONDAY), '2026-W48');
  // 2026-01-01 is a Thursday: ISO week 1 of 2026
  assert.equal(isoWeekKey(Date.UTC(2026, 0, 1) / 1000), '2026-W01');
  // 2025-12-29 is a Monday of ISO 2026-W01
  assert.equal(isoWeekKey(Date.UTC(2025, 11, 29) / 1000), '2026-W01');
});

/* ——————————————————————— runProjectWatchmen ——————————————————————— */

test('runProjectWatchmen: a disabled project runs nothing', async () => {
  const { sql, env } = fixture();
  seedUser(sql);
  seedProject(sql, { watchmenConfig: { ...enabledConfig, enabled: false } });
  seedSite(sql, 'p1');
  const all = await runProjectWatchmen(env, { fetchImpl: mockFetch(500) });
  assert.equal(all.length, 0);
  const manual = await runProjectWatchmen(env, { projectId: 'p1', fetchImpl: mockFetch(500) });
  assert.deepEqual(manual, [{ projectId: 'p1', created: 0, skippedCap: false, checksRun: 0, findings: [] }]);
  assert.equal(sql.prepare(`SELECT COUNT(*) AS n FROM tickets`).get()!.n, 0);
});

test('runProjectWatchmen: HTTP 500 files a proposed watchman ticket, never approved, valid work packet', async () => {
  const { sql, env } = fixture();
  seedUser(sql);
  seedProject(sql, { watchmenConfig: enabledConfig });
  seedSite(sql, 'p1');

  const [summary] = await runProjectWatchmen(env, { projectId: 'p1', fetchImpl: mockFetch(500) });
  assert.ok(summary.created >= 1);
  const ticket = sql
    .prepare(`SELECT id, title, status, proposed, proposal_source, reporter_name, work_packet FROM tickets WHERE proposal_source = 'watchman'`)
    .get()!;
  assert.equal(ticket.status, 'new');
  assert.equal(ticket.proposed, 1);
  assert.equal(ticket.reporter_name, 'Watchman (reliability)');
  assert.equal(ticket.title, 'Live site returned HTTP 500');
  const packet = parseWorkPacket(ticket.work_packet as string);
  assert.ok(packet);
  assert.ok(packet!.why.includes('Live site returned HTTP 500'));
  assert.ok(packet!.doneChecks.length >= 2);
  assert.ok(Array.isArray(packet!.protectedAreas));
  // an initial plain-English message explains what was observed
  const message = sql.prepare(`SELECT author, body, internal FROM ticket_messages WHERE ticket_id = ?`).get(ticket.id)!;
  assert.equal(message.author, 'system');
  assert.match(message.body as string, /HTTP 500/);
  // a watchman_runs row per enabled area
  const runs = sql.prepare(`SELECT area, status, proposals_created FROM watchman_runs WHERE project_id = 'p1' ORDER BY area`).all();
  assert.equal(runs.length, 3);
  assert.equal(runs.find((r) => r.area === 'reliability')!.status, 'attention');
});

test('runProjectWatchmen: failed build and unreachable site produce findings; fetch errors never throw', async () => {
  const { sql, env } = fixture();
  seedUser(sql);
  seedProject(sql, { watchmenConfig: enabledConfig });
  seedSite(sql, 'p1', { state: 'failed', rebuildError: 'vite exited 1' });
  const [summary] = await runProjectWatchmen(env, { projectId: 'p1', fetchImpl: mockFetch(200) });
  assert.ok(summary.findings.some((f) => f.title === 'Site build needs attention'));

  const throwing = (async () => {
    throw new Error('network down');
  }) as never;
  const { sql: sql2, env: env2 } = fixture();
  seedUser(sql2);
  seedProject(sql2, { watchmenConfig: enabledConfig });
  seedSite(sql2, 'p1');
  const [summary2] = await runProjectWatchmen(env2, { projectId: 'p1', fetchImpl: throwing });
  assert.ok(summary2.findings.some((f) => f.title === 'Live site could not be reached'));
});

test('runProjectWatchmen: strictly stops at dailyProposalCap', async () => {
  const { sql, env } = fixture();
  seedUser(sql);
  // cap 1, but HTTP 500 + waiting ticket + missing house rules would all fire
  seedProject(sql, { watchmenConfig: { ...enabledConfig, dailyProposalCap: 1 } });
  seedSite(sql, 'p1');
  seedTicket(sql, { status: 'new', updatedAt: nowSec() - 80 * 3600 });
  seedTicket(sql, { status: 'approved' });
  seedTicket(sql, { status: 'approved' });

  const [summary] = await runProjectWatchmen(env, { projectId: 'p1', fetchImpl: mockFetch(500) });
  assert.equal(summary.created, 1);
  assert.equal(summary.skippedCap, true);
  const count = sql.prepare(`SELECT COUNT(*) AS n FROM tickets WHERE proposal_source = 'watchman'`).get()!.n;
  assert.equal(count, 1);
  assert.ok(summary.findings.some((f) => f.reason === 'daily_cap'));
});

test('runProjectWatchmen: deduplicates repeat findings and cron runs once per UTC day', async () => {
  const { sql, env } = fixture();
  seedUser(sql);
  seedProject(sql, { watchmenConfig: enabledConfig });
  seedSite(sql, 'p1');

  const first = await runProjectWatchmen(env, { projectId: 'p1', fetchImpl: mockFetch(500) });
  assert.equal(first[0].created, 1);
  // manual rerun same day: the open proposal with the same title blocks a duplicate
  const second = await runProjectWatchmen(env, { projectId: 'p1', fetchImpl: mockFetch(500) });
  assert.equal(second[0].created, 0);
  const count = sql.prepare(`SELECT COUNT(*) AS n FROM tickets WHERE proposal_source = 'watchman'`).get()!.n;
  assert.equal(count, 1);

  // cron-style run (no projectId) skips projects that already ran today
  const cron = await runProjectWatchmen(env, { fetchImpl: mockFetch(500) });
  assert.equal(cron.length, 0);
});

test('runProjectWatchmen: missing conversion basics and stale preview are flagged', async () => {
  const { sql, env } = fixture();
  seedUser(sql);
  seedProject(sql, { watchmenConfig: enabledConfig });
  seedSite(sql, 'p1', { previewDeploy: 'a', productionDeploy: 'b', updatedAt: nowSec() - 8 * 86400 });
  const bareHtml = '<html><head></head><body>hi</body></html>';
  const [summary] = await runProjectWatchmen(env, { projectId: 'p1', fetchImpl: mockFetch(200, bareHtml) });
  assert.ok(summary.findings.some((f) => f.area === 'conversion' && f.title.includes('missing basics')));
  assert.ok(summary.findings.some((f) => f.area === 'conversion' && f.title.includes('waiting more than 7 days')));
});

test('runProjectWatchmen: operations flags old waiting requests and missing house rules', async () => {
  const { sql, env } = fixture();
  seedUser(sql);
  seedProject(sql, { watchmenConfig: enabledConfig });
  seedTicket(sql, { status: 'new', updatedAt: nowSec() - 100 * 3600 });
  seedTicket(sql, { status: 'approved' });
  seedTicket(sql, { status: 'approved' });
  const [summary] = await runProjectWatchmen(env, { projectId: 'p1', fetchImpl: mockFetch(200) });
  assert.ok(summary.findings.some((f) => f.area === 'operations' && f.title.includes('72 hours')));
  assert.ok(summary.findings.some((f) => f.area === 'operations' && f.title === 'Project has no house rules yet'));
});

/* ——————————————————————— buildWeeklyDigest ——————————————————————— */

test('buildWeeklyDigest: accurate counts and honest 7-day spend', async () => {
  const { sql, env } = fixture();
  seedUser(sql);
  seedProject(sql, { houseRules: ['never touch migrations'], digestEnabled: 1 });
  const t = nowSec();
  const shipped = seedTicket(sql, { status: 'done', humanSeconds: 1800, updatedAt: t - 3600 });
  seedTicket(sql, { status: 'done', updatedAt: t - 7200, title: 'Second shipped change' });
  seedRun(sql, shipped, { status: 'ok', costMicroUsd: 1_000_000, startedAt: t - 3600 }); // $1 = 100 cents
  // a reporter helped this week
  seedTicket(sql, { status: 'new', reporterName: 'Watchman (reliability)', proposalSource: 'watchman', proposed: 1, createdAt: t - 3600 });
  seedTicket(sql, { status: 'new', reporterName: 'Sam', createdAt: t - 3600 });
  // old rows must not count
  seedTicket(sql, { status: 'done', humanSeconds: 7200, updatedAt: t - 9 * 86400 });
  seedRun(sql, shipped, { status: 'ok', costMicroUsd: 9_000_000, startedAt: t - 9 * 86400 });

  const digest = await buildWeeklyDigest(env, 'p1', t);
  assert.ok(digest);
  assert.equal(digest!.projectName, 'Demo');
  assert.equal(digest!.shippedCount, 2);
  assert.equal(digest!.shippedTitles.length, 2);
  assert.equal(digest!.reportersHelped, 2);
  assert.equal(digest!.watchmanProposedCount, 1);
  assert.equal(digest!.openProposedCount, 1);
  assert.equal(digest!.houseRulesCount, 1);
  const expected = aiCents(1_000_000) + billOf({ humanSeconds: 1800, aiMicroUsd: 0 }).timeCents + billOf({ humanSeconds: 0, aiMicroUsd: 0 }).timeCents;
  assert.equal(digest!.spendCents, expected);
  assert.match(digest!.summaryText, /Shipped this week: 2 changes/);
  assert.match(digest!.summaryText, /Spend this week/);
  assert.equal(digest!.summaryText.includes('—'), false);

  assert.equal(await buildWeeklyDigest(env, 'missing', t), null);
});

/* ——————————————————————— sendWeeklyDigests ——————————————————————— */

test('sendWeeklyDigests: Fridays only, once per ISO week, owner email required', async () => {
  const { sql, env, sent } = fixture();
  seedUser(sql);
  seedProject(sql, { digestEnabled: 1 });

  // not Friday → skipped without force
  const monday = await sendWeeklyDigests(env, { nowSec: MONDAY });
  assert.deepEqual(monday, [{ projectId: 'p1', sent: false, skipped: 'not_friday' }]);
  assert.equal(sent.length, 0);

  // Friday afternoon UTC → sends
  const friday = await sendWeeklyDigests(env, { nowSec: FRIDAY });
  assert.equal(friday[0].sent, true);
  assert.ok(friday[0].digest);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'client@example.com');
  assert.match(sent[0].subject, /2026-W48/);
  assert.equal(sql.prepare(`SELECT last_digest_week FROM projects WHERE id = 'p1'`).get()!.last_digest_week, '2026-W48');

  // a second run the same ISO week is strictly idempotent
  const again = await sendWeeklyDigests(env, { nowSec: FRIDAY + 3600 });
  assert.deepEqual(again, [{ projectId: 'p1', sent: false, skipped: 'already_sent' }]);
  assert.equal(sent.length, 1);

  // no owner → no_owner
  const { sql: sql2, env: env2 } = fixture();
  seedProject(sql2, { digestEnabled: 1, ownerUserId: null });
  const noOwner = await sendWeeklyDigests(env2, { nowSec: FRIDAY });
  assert.deepEqual(noOwner, [{ projectId: 'p1', sent: false, skipped: 'no_owner' }]);
});

test('sendWeeklyDigests: force overrides Friday but never marks an undelivered week', async () => {
  const { sql, env, sent } = fixture();
  seedUser(sql);
  seedProject(sql, { digestEnabled: 1 });
  const forced = await sendWeeklyDigests(env, { nowSec: MONDAY, force: true });
  assert.equal(forced[0].sent, true);
  assert.equal(sent.length, 1);

  // without a working mailer nothing is sent and last_digest_week stays null
  const { sql: sql2, env: env2 } = fixture();
  seedUser(sql2);
  seedProject(sql2, { digestEnabled: 1 });
  (env2 as { MAILER?: unknown }).MAILER = undefined;
  const failed = await sendWeeklyDigests(env2, { nowSec: FRIDAY });
  assert.equal(failed[0].sent, false);
  assert.equal(failed[0].skipped, 'mail_failed');
  assert.equal(sql2.prepare(`SELECT last_digest_week FROM projects WHERE id = 'p1'`).get()!.last_digest_week, null);
});

test('cleanWatchmenConfig accepts dailyCap alias + runWhen, and runProjectWatchmen respects runWhen filter', async () => {
  const cfg = cleanWatchmenConfig({ enabled: true, reliability: true, operations: true, dailyCap: 5, runWhen: '  only checkout outages  ' });
  assert.ok(cfg);
  assert.equal(cfg.dailyProposalCap, 5);
  assert.equal(cfg.runWhen, 'only checkout outages');

  const { sql, env } = fixture();
  seedUser(sql);
  seedProject(sql, {
    watchmenConfig: { enabled: true, reliability: true, conversion: false, operations: true, dailyProposalCap: 5, runWhen: 'only checkout outages' },
  });
  // Seed 3 tickets so operations would normally complain "no house rules", which does not match "checkout outages".
  sql.exec(`INSERT INTO tickets (user_id, project_id, title, status, created_at, updated_at) VALUES
    ('u1','p1','t1','done',1,1), ('u1','p1','t2','done',1,1), ('u1','p1','t3','done',1,1)`);
  const runs = await runProjectWatchmen(env, { projectId: 'p1', nowSec: MONDAY });
  assert.equal(runs[0].created, 0);
  assert.equal(runs[0].findings[0]?.reason, 'run_when_mismatch');
});
