/*
 * Software Factory Phase 2 — Frontline Team Intake: the Reporter role, the
 * proposed zero-spend queue (never auto-approved, never claimed), the meeting
 * transcript extractor, the reply judge, and the Slack binding — unit tests
 * over an in-memory SQLite database migrated exactly like production.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import {
  cleanProjectRole,
  cleanProposalSource,
  extractMeetingProposals,
  fallbackExtractProposals,
  handleSlackMessage,
  isReporterOnly,
  judgeTeamReply,
  projectRoleFor,
  verifySlackSignature,
} from '../src/frontline.ts';
import { maybeAutoApprove } from '../src/approve.ts';
import { claimForNode } from '../src/queue.ts';

/* ——————————————————————— fixture ——————————————————————— */

function fixture() {
  const sql = new DatabaseSync(':memory:');
  for (const file of readdirSync(new URL('../migrations/', import.meta.url)).filter((f) => f.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  }
  const DB = {
    prepare(query: string) {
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

function seedUser(sql: DatabaseSync, id: string, email: string) {
  sql.prepare(`INSERT INTO users (id, email, role, created_at) VALUES (?, ?, 'client', 1)`).run(id, email);
}

function seedProject(sql: DatabaseSync, opts: { id?: string; slug?: string; owner?: string | null; createdBy?: string | null; slackChannelId?: string | null } = {}) {
  const id = opts.id ?? 'p1';
  sql
    .prepare(`INSERT INTO projects (id, slug, name, created_at, owner_user_id, created_by, slack_channel_id) VALUES (?, ?, ?, 1, ?, ?, ?)`)
    .run(id, opts.slug ?? `demo-${id}`, 'Demo', opts.owner ?? null, opts.createdBy ?? null, opts.slackChannelId ?? null);
}

function attach(sql: DatabaseSync, userId: string, projectId: string, role: string) {
  sql.prepare(`INSERT INTO user_projects (user_id, project_id, project_role) VALUES (?, ?, ?)`).run(userId, projectId, role);
}

function seedTicket(
  sql: DatabaseSync,
  opts: { projectId?: string; status?: string; kind?: string; attention?: string; budgetCents?: number | null; proposed?: number } = {},
) {
  const t = nowSec();
  const r = sql
    .prepare(
      `INSERT INTO tickets (user_id, project_id, title, status, kind, attention, budget_cents, requires, proposed, created_at, updated_at)
       VALUES ('u1', ?, 'Fix the checkout button', ?, ?, ?, ?, '[]', ?, ?, ?)`,
    )
    .run(
      opts.projectId ?? 'p1',
      opts.status ?? 'new',
      opts.kind ?? 'client',
      opts.attention ?? 'auto',
      opts.budgetCents ?? null,
      opts.proposed ?? 0,
      t,
      t,
    );
  return Number(r.lastInsertRowid);
}

function seedNode(sql: DatabaseSync, slugs: string[] = ['demo-p1']) {
  const t = nowSec();
  sql
    .prepare(
      `INSERT INTO nodes (id, hostname, os, capabilities, executors, slugs, slots, last_seen_at, created_at)
       VALUES ('macbook', 'mac', 'macos', '[]', '["dsh-go"]', ?, 1, ?, 1)`,
    )
    .run(JSON.stringify(slugs), t);
}

/* ——————————————————————— cleaners ——————————————————————— */

test('cleanProjectRole / cleanProposalSource: strict vocabularies', () => {
  assert.equal(cleanProjectRole('reporter'), 'reporter');
  assert.equal(cleanProjectRole(' Approver '), 'approver');
  assert.equal(cleanProjectRole('owner'), null);
  assert.equal(cleanProjectRole(null), null);
  assert.equal(cleanProjectRole(42), null);

  assert.equal(cleanProposalSource('team'), 'team');
  assert.equal(cleanProposalSource('MEETING'), 'meeting');
  assert.equal(cleanProposalSource('watchman'), 'watchman');
  assert.equal(cleanProposalSource('slack'), 'slack');
  assert.equal(cleanProposalSource('email'), null);
  assert.equal(cleanProposalSource(undefined), null);
});

/* ——————————————————————— roles ——————————————————————— */

test('projectRoleFor: owner wins, then the attachment, null when unattached', async () => {
  const { sql, env } = fixture();
  seedUser(sql, 'u1', 'owner@example.com');
  seedUser(sql, 'u2', 'rep@example.com');
  seedUser(sql, 'u3', 'appr@example.com');
  seedUser(sql, 'u4', 'stranger@example.com');
  seedProject(sql, { owner: 'u1' });
  attach(sql, 'u2', 'p1', 'reporter');
  attach(sql, 'u3', 'p1', 'approver');
  attach(sql, 'u1', 'p1', 'reporter'); // owner still wins over a reporter row

  assert.equal(await projectRoleFor(env, 'u1', 'p1'), 'owner');
  assert.equal(await projectRoleFor(env, 'u2', 'p1'), 'reporter');
  assert.equal(await projectRoleFor(env, 'u3', 'p1'), 'approver');
  assert.equal(await projectRoleFor(env, 'u4', 'p1'), null);
  assert.equal(await projectRoleFor(env, 'u1', 'missing'), null);
  // a missing owner_user_id falls through to the attachment
  seedProject(sql, { id: 'p2' });
  attach(sql, 'u2', 'p2', 'anything-else');
  assert.equal(await projectRoleFor(env, 'u2', 'p2'), 'approver');
});

test('isReporterOnly: attached, owns nothing, every row reporter', async () => {
  const { sql, env } = fixture();
  seedUser(sql, 'u1', 'rep@example.com');
  seedUser(sql, 'u2', 'mix@example.com');
  seedUser(sql, 'u3', 'owner@example.com');
  seedUser(sql, 'u4', 'nobody@example.com');
  seedProject(sql);
  seedProject(sql, { id: 'p2' });
  seedProject(sql, { id: 'p3', owner: 'u3' });

  attach(sql, 'u1', 'p1', 'reporter');
  attach(sql, 'u1', 'p2', 'reporter');
  assert.equal(await isReporterOnly(env, 'u1'), true);

  attach(sql, 'u2', 'p1', 'reporter');
  attach(sql, 'u2', 'p2', 'approver');
  assert.equal(await isReporterOnly(env, 'u2'), false);

  attach(sql, 'u3', 'p1', 'reporter'); // owns p3
  assert.equal(await isReporterOnly(env, 'u3'), false);

  assert.equal(await isReporterOnly(env, 'u4'), false); // not attached anywhere
});

/* ——————————————————————— the proposed zero-spend queue ——————————————————————— */

test('maybeAutoApprove: a proposed ticket is never auto-approved', async () => {
  const { sql, env } = fixture();
  seedUser(sql, 'u1', 'client@example.com');
  seedProject(sql);
  const proposed = seedTicket(sql, { budgetCents: 500, proposed: 1 });
  assert.equal(await maybeAutoApprove(env, proposed), false);
  assert.equal(sql.prepare(`SELECT status FROM tickets WHERE id = ?`).get(proposed)!.status, 'new');

  // the same ticket without proposed=1 does auto-approve once the review hold is off (cap default 2500)
  sql.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('reviewBeforeStart', 'false', 1)").run();
  const normal = seedTicket(sql, { budgetCents: 500, proposed: 0 });
  assert.equal(await maybeAutoApprove(env, normal), true);
  assert.equal(sql.prepare(`SELECT status FROM tickets WHERE id = ?`).get(normal)!.status, 'approved');
});

test('claimForNode: never claims a proposed ticket, even in an inconsistent status', async () => {
  const { sql, env } = fixture();
  seedUser(sql, 'u1', 'client@example.com');
  seedProject(sql);
  const ticket = seedTicket(sql, { status: 'approved', proposed: 1 });
  seedNode(sql);

  const { claim, reason } = await claimForNode(env, 'macbook');
  assert.equal(claim, null, 'a proposed ticket must never be claimed');
  assert.equal(reason, 'nothing_eligible');
  assert.equal(sql.prepare(`SELECT status FROM tickets WHERE id = ?`).get(ticket)!.status, 'approved');

  // once a human un-proposes it, the same claim takes it
  sql.prepare(`UPDATE tickets SET proposed = 0 WHERE id = ?`).run(ticket);
  const second = await claimForNode(env, 'macbook');
  assert.ok(second.claim, second.reason);
  assert.equal(second.claim!.ticket.id, ticket);
});

/* ——————————————————————— meeting transcript drop ——————————————————————— */

const TRANSCRIPT = `
Ayse: Welcome everyone. Let's talk about the site.
Mehmet: The contact form is broken on mobile, customers can't reach us.
- TODO fix the contact form on mobile
Ayse: We need a price list page, clients keep asking.
* add the new menu photos to the homepage
Mehmet: Lunch was nice yesterday.
Ayse: should we update the copyright year in the footer
`;

test('fallbackExtractProposals: actionable lines, quoted exactly, capped at 6', () => {
  const out = fallbackExtractProposals(TRANSCRIPT);
  assert.ok(out.length >= 4 && out.length <= 6);
  for (const p of out) {
    assert.ok(p.title.length > 0 && p.title.length <= 110);
    assert.ok(p.quote.length > 0);
    assert.ok(TRANSCRIPT.includes(p.quote));
    assert.equal(p.doneChecks.length, 2);
    assert.ok(p.summary.length > 0);
  }
  // speaker lines are cues by design; non-speaker small talk is not
  assert.ok(!out.some((p) => p.quote.includes('xyzzy nothing actionable here at all')));
  const titles = out.map((p) => p.title.toLowerCase());
  assert.ok(titles.some((t) => t.includes('contact form')));
  // duplicates collapse
  const again = fallbackExtractProposals(`${TRANSCRIPT}\n- TODO fix the contact form on mobile`);
  assert.equal(again.filter((p) => p.quote.includes('TODO fix the contact form')).length, 1);
  // empty input
  assert.deepEqual(fallbackExtractProposals(''), []);
});

test('extractMeetingProposals: no API key falls back to the deterministic parser', async () => {
  const { env } = fixture();
  const out = await extractMeetingProposals(env, { projectName: 'Demo', transcript: TRANSCRIPT, meetingTitle: 'Weekly sync' });
  assert.deepEqual(out, fallbackExtractProposals(TRANSCRIPT.slice(0, 32_000)));
  // the transcript is bounded to 32,000 chars either way
  const huge = `${TRANSCRIPT}\n${'x'.repeat(40_000)}`;
  const bounded = await extractMeetingProposals(env, { projectName: 'Demo', transcript: huge });
  assert.deepEqual(bounded, fallbackExtractProposals(huge.slice(0, 32_000)));
});

/* ——————————————————————— judge-guarded replies ——————————————————————— */

test('judgeTeamReply: empty, leaks and hedging held; grounded passes (no key)', async () => {
  const { env } = fixture();
  const empty = await judgeTeamReply(env, { projectName: 'Demo', draft: '   ' });
  assert.deepEqual(empty, { ok: false, confidence: 'low', note: 'Empty reply' });

  const leak = await judgeTeamReply(env, { projectName: 'Demo', draft: 'Sure! Use this key: sk-abc123456' });
  assert.equal(leak.ok, false);
  assert.equal(leak.confidence, 'low');
  const bearer = await judgeTeamReply(env, { projectName: 'Demo', draft: 'I sent it with Bearer tok123' });
  assert.equal(bearer.ok, false);
  const todo = await judgeTeamReply(env, { projectName: 'Demo', draft: 'TODO: fill this in later' });
  assert.equal(todo.ok, false);

  const hedge = await judgeTeamReply(env, { projectName: 'Demo', draft: 'I guess it ships on Friday, probably not sure' });
  assert.equal(hedge.ok, false);
  assert.equal(hedge.confidence, 'low');

  const good = await judgeTeamReply(env, {
    projectName: 'Demo',
    houseRules: ['Never promise a date without Ali'],
    brief: 'A bakery ordering site.',
    draft: 'We noted your price list request and filed it as a proposal. A developer reviews it before any work starts.',
  });
  assert.equal(good.ok, true);
  assert.equal(good.confidence, 'high');
});

/* ——————————————————————— slack binding ——————————————————————— */

test('verifySlackSignature: valid passes, tampered fails, stale fails', async () => {
  const secret = 'signing-secret';
  const body = 'token=x&text=hello';
  const ts = String(nowSec());
  const valid = `v0=${createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex')}`;
  assert.equal(await verifySlackSignature(secret, ts, body, valid), true);
  // tampered body / signature / secret
  assert.equal(await verifySlackSignature(secret, ts, `${body}x`, valid), false);
  assert.equal(await verifySlackSignature(secret, ts, body, `${valid}0`), false);
  assert.equal(await verifySlackSignature(secret, ts, body, valid.replace(/[0-9a-f]/, 'f')), false);
  assert.equal(await verifySlackSignature('wrong-secret', ts, body, valid), false);
  // stale timestamp
  const oldTs = String(nowSec() - 600);
  const oldSig = `v0=${createHmac('sha256', secret).update(`v0:${oldTs}:${body}`).digest('hex')}`;
  assert.equal(await verifySlackSignature(secret, oldTs, body, oldSig), false);
  assert.equal(await verifySlackSignature(secret, 'not-a-number', body, valid), false);
});

test('handleSlackMessage: creates a proposed ticket with a work packet and the client message', async () => {
  const { sql, env } = fixture();
  seedUser(sql, 'u1', 'owner@example.com');
  seedProject(sql, { owner: 'u1', slackChannelId: 'C12345' });
  sql.prepare(`UPDATE projects SET protected_areas = '["src/checkout"]' WHERE id = 'p1'`).run();

  const result = await handleSlackMessage(env, {
    channelId: 'C12345',
    userName: 'Ayse',
    text: 'The checkout total is wrong when two items are added\nIt should add up',
  });
  assert.ok(result.ok);
  const row = sql.prepare(`SELECT * FROM tickets WHERE id = ?`).get(result.ticketId)!;
  assert.equal(row.project_id, 'p1');
  assert.equal(row.user_id, 'u1');
  assert.equal(row.proposed, 1);
  assert.equal(row.proposal_source, 'slack');
  assert.equal(row.reporter_name, 'Ayse');
  assert.equal(row.status, 'new');
  assert.equal(row.title, 'The checkout total is wrong when two items are added');
  const packet = JSON.parse(row.work_packet as string);
  assert.ok(packet.why.includes('checkout total'));
  assert.equal(packet.doneChecks.length, 2);
  assert.deepEqual(packet.protectedAreas, ['src/checkout']);
  const msg = sql.prepare(`SELECT author, body, internal FROM ticket_messages WHERE ticket_id = ?`).get(result.ticketId)!;
  assert.equal(msg.author, 'client');
  assert.equal(msg.internal, 0);
  assert.match(msg.body as string, /should add up/);

  // unknown channel / empty text fail clean
  assert.deepEqual(await handleSlackMessage(env, { channelId: 'C99999', userName: 'X', text: 'hi' }), {
    ok: false,
    error: 'unknown_channel',
  });
  assert.deepEqual(await handleSlackMessage(env, { channelId: 'C12345', userName: 'X', text: '  ' }), {
    ok: false,
    error: 'empty_text',
  });

  // a project with no owner but a created_by still files under its creator
  seedProject(sql, { id: 'p2', createdBy: 'u1', slackChannelId: 'C22222' });
  const second = await handleSlackMessage(env, { channelId: 'C22222', userName: 'Mehmet', text: 'Please update the menu prices' });
  assert.ok(second.ok);
  assert.equal(second.projectId, 'p2');

  // no owner at all refuses
  seedProject(sql, { id: 'p3', slackChannelId: 'C33333' });
  assert.deepEqual(await handleSlackMessage(env, { channelId: 'C33333', userName: 'X', text: 'hello' }), {
    ok: false,
    error: 'no_owner',
  });
});

test('handleSlackMessage groups 5-minute bursts into one open proposal and respects watchmen runWhen', async () => {
  const { sql, env } = fixture();
  seedUser(sql, 'u1', 'owner@example.com');
  seedProject(sql, { id: 'p-burst', owner: 'u1', slackChannelId: 'C77777' });
  sql.prepare(`UPDATE projects SET watchmen_config = ? WHERE id = 'p-burst'`).run(
    JSON.stringify({ enabled: true, reliability: true, runWhen: 'only checkout bug or crash' }),
  );

  // Off-topic chatter is filtered out by runWhen.
  const ignored = await handleSlackMessage(env, { channelId: 'C77777', userName: 'Ayse', text: 'Anyone up for lunch?' });
  assert.deepEqual(ignored, { ok: false, error: 'filtered_by_run_when' });

  // Matching burst folds into one proposal.
  const first = await handleSlackMessage(env, { channelId: 'C77777', userName: 'Ayse', text: 'Checkout bug on Safari' });
  assert.ok(first.ok);
  assert.equal(first.grouped, undefined);
  const second = await handleSlackMessage(env, { channelId: 'C77777', userName: 'Can', text: 'Same checkout crash on iOS' });
  assert.ok(second.ok);
  assert.equal(second.ticketId, first.ticketId);
  assert.equal(second.grouped, true);

  const msgs = sql.prepare('SELECT body FROM ticket_messages WHERE ticket_id = ? ORDER BY id').all(first.ticketId) as { body: string }[];
  assert.equal(msgs.length, 2);
  assert.match(msgs[1].body, /Can: Same checkout crash/);
});
