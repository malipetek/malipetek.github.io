import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { extractMeetingProposals, judgeTeamReply } from '../src/frontline.ts';
import { pinModel } from '../src/eventBus.ts';
import { migrateAllProjectsV1ToAutomations, migrateProjectV1ToAutomations } from '../src/v1Migration.ts';
import { portal, publishFeedbackSubmittedEvent, publishNotesDroppedEvent } from '../src/portal.ts';
import { createSession } from '../src/sessions.ts';

function fixture() {
  const sql = new DatabaseSync(':memory:');
  for (const file of readdirSync(new URL('../migrations/', import.meta.url)).filter((f) => f.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  }
  const DB = {
    prepare(query: string) {
      let values: unknown[] = [];
      const stmt = {
        bind(...args: unknown[]) {
          values = args.map((value) => (value === undefined ? null : value));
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
  const env = { DB } as never;
  return { sql, env };
}

function seedBase(sql: DatabaseSync) {
  sql.exec(`
    INSERT INTO users(id,email,role,created_at,verified_at) VALUES
      ('owner-a','owner@example.com','client',100,100);
    INSERT INTO tenants(id,slug,name,owner_user_id,created_at,updated_at) VALUES
      ('ten_a','ten-a','Tenant A','owner-a',100,100);
    INSERT INTO projects(id,slug,name,owner_user_id,tenant_id,created_at) VALUES
      ('proj-a','proj-a','Project A','owner-a','ten_a',100),
      ('proj-b','proj-b','Project B','owner-a','ten_a',100),
      ('proj-c','proj-c','Project C','owner-a',NULL,100);
    UPDATE projects
       SET watchmen_config = '{"enabled":true,"reliability":true,"conversion":false,"operations":true,"dailyProposalCap":5}',
           digest_enabled = 1
     WHERE id = 'proj-a';
    UPDATE projects
       SET watchmen_config = '{"enabled":true,"reliability":true,"dailyProposalCap":2}',
           digest_enabled = 1
     WHERE id = 'proj-c';
  `);
}

test('all migrations 0001 through 0057 replay cleanly into fresh in-memory SQLite', () => {
  const sql = new DatabaseSync(':memory:');
  const files = readdirSync(new URL('../migrations/', import.meta.url)).filter((f) => f.endsWith('.sql')).sort();
  assert.equal(files[0], '0001_portal.sql');
  assert.ok(files.includes('0057_sf_hardening_indexes.sql'));
  for (const file of files) {
    sql.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  }
  const indexes = sql
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('connectors_shared_slug', 'events_status_created') ORDER BY name`)
    .all() as Array<{ name: string }>;
  assert.deepEqual(indexes.map((row) => row.name), ['connectors_shared_slug', 'events_status_created']);
});

function chatJson(payload: unknown, totalTokens: number): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { role: 'assistant', content: JSON.stringify(payload) } }],
      usage: { prompt_tokens: totalTokens - 2, completion_tokens: 2, total_tokens: totalTokens },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

test('frontline extract and judge use H1 gateway pins and record P10 meter events', async () => {
  const { sql, env } = fixture() as { sql: DatabaseSync; env: any };
  seedBase(sql);
  env.DEEPSEEK_API_KEY = 'deepseek-key';
  env.DEEPSEEK_API_BASE = 'http://deepseek.test';
  env.REVIEW_API_KEY = 'review-key';
  env.REVIEW_API_BASE = 'http://review.test';
  await pinModel(env, { scopeType: 'tenant', scopeId: 'ten_a', stepType: 'extract', provider: 'review', model: 'extract-pinned' });
  await pinModel(env, { scopeType: 'tenant', scopeId: 'ten_a', stepType: 'judge', provider: 'review', model: 'judge-pinned' });

  const calls: { url: string; authorization: string | null; model: string }[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { model: string };
    calls.push({ url: String(url), authorization: new Headers(init?.headers).get('authorization'), model: body.model });
    if (body.model === 'extract-pinned') {
      return chatJson(
        {
          proposals: [
            {
              title: 'Add the price list page',
              quote: 'We need a price list page',
              summary: 'Create a price list page because clients keep asking for it.',
              doneChecks: ['The price list page exists', 'The project builds'],
            },
          ],
        },
        21,
      );
    }
    return chatJson({ ok: true, confidence: 'high', note: 'Grounded in the project context.' }, 11);
  }) as typeof fetch;

  const proposals = await extractMeetingProposals(env, {
    projectName: 'Project A',
    transcript: 'Ayse: We need a price list page, clients keep asking.',
    tenantId: 'ten_a',
    projectId: 'proj-a',
    fetchImpl,
  });
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0].title, 'Add the price list page');

  const verdict = await judgeTeamReply(env, {
    projectName: 'Project A',
    draft: 'We filed the price list request as a proposal for review.',
    tenantId: 'ten_a',
    projectId: 'proj-a',
    fetchImpl,
  });
  assert.deepEqual(verdict, { ok: true, confidence: 'high', note: 'Grounded in the project context.' });

  assert.deepEqual(
    calls.map((call) => call.model),
    ['extract-pinned', 'judge-pinned'],
  );
  assert.ok(calls.every((call) => call.url === 'http://review.test/chat/completions'));
  assert.ok(calls.every((call) => call.authorization === 'Bearer review-key'));

  const metered = sql.prepare(`SELECT tenant_id, project_id, category, units, cost_micro_usd FROM meter_events ORDER BY id`).all() as any[];
  assert.equal(metered.length, 2);
  assert.deepEqual(
    metered.map((row) => [row.tenant_id, row.project_id, row.category, row.units, row.cost_micro_usd]),
    [
      ['ten_a', 'proj-a', 'model_tokens', 21, 42],
      ['ten_a', 'proj-a', 'model_tokens', 11, 22],
    ],
  );
});

test('migrateProjectV1ToAutomations migrates watchmen and digest with deterministic ids and preserves cap/dedupe config', async () => {
  const { sql, env } = fixture() as { sql: DatabaseSync; env: any };
  seedBase(sql);

  const result = await migrateProjectV1ToAutomations(env, 'proj-a');
  assert.equal(result.tenantId, 'ten_a');
  assert.equal(result.skippedNoTenant, false);
  assert.deepEqual(result.created.sort(), [`auto_v1_digest_proj-a`, `auto_v1_watchmen_proj-a`].sort());
  assert.deepEqual(result.updated, []);

  const rows = sql.prepare(`SELECT * FROM automations ORDER BY id`).all() as any[];
  assert.equal(rows.length, 2);
  const watchmen = rows.find((row) => row.id === 'auto_v1_watchmen_proj-a');
  const digest = rows.find((row) => row.id === 'auto_v1_digest_proj-a');
  assert.ok(watchmen);
  assert.ok(digest);
  assert.equal(watchmen.tenant_id, 'ten_a');
  assert.equal(watchmen.project_id, 'proj-a');
  assert.equal(watchmen.template_slug, 'reliability-monitor');
  assert.equal(watchmen.trigger_event_type, 'monitor.due');
  assert.equal(digest.template_slug, 'periodic-digest');
  assert.equal(digest.trigger_event_type, 'digest.due');

  const dag = JSON.parse(watchmen.dag_json);
  const check = dag.steps.find((step: any) => step.id === 'check_target');
  assert.deepEqual(check.config.targets, ['reliability', 'operations']);
  assert.equal(check.config.dailyProposalCap, 5);
  assert.equal(check.config.dedupeOpenProposals, true);
  assert.equal(check.config.runOncePerUtcDay, true);

  const second = await migrateProjectV1ToAutomations(env, 'proj-a');
  assert.deepEqual(second.created, []);
  assert.deepEqual(second.updated, []);
  assert.deepEqual(second.alreadyPresent.sort(), [`auto_v1_digest_proj-a`, `auto_v1_watchmen_proj-a`].sort());
  assert.equal((sql.prepare(`SELECT COUNT(*) AS n FROM automations`).get() as any).n, 2, 'rerun must create zero duplicates');
});

test('migration skips projects without tenant and migrateAll is idempotent', async () => {
  const { sql, env } = fixture() as { sql: DatabaseSync; env: any };
  seedBase(sql);

  const skipped = await migrateProjectV1ToAutomations(env, 'proj-c');
  assert.equal(skipped.skippedNoTenant, true);
  assert.deepEqual(skipped.created, []);
  assert.equal((sql.prepare(`SELECT COUNT(*) AS n FROM automations`).get() as any).n, 0);

  const first = await migrateAllProjectsV1ToAutomations(env);
  assert.equal(first.created, 2, 'only proj-a has legacy v1 features enabled');
  assert.equal(first.skippedNoTenant, 1);
  assert.equal((sql.prepare(`SELECT COUNT(*) AS n FROM automations`).get() as any).n, 2);

  const second = await migrateAllProjectsV1ToAutomations(env);
  assert.equal(second.created, 0);
  assert.equal(second.updated, 0);
  assert.equal(second.alreadyPresent, 2);
  assert.equal((sql.prepare(`SELECT COUNT(*) AS n FROM automations`).get() as any).n, 2);
});

test('portal P6 helpers create feedback and notes events with idempotency and queue dispatch', async () => {
  const { sql, env } = fixture() as { sql: DatabaseSync; env: any };
  seedBase(sql);
  const sent: unknown[] = [];
  env.FACTORY_EVENTS_QUEUE = { send: async (message: unknown) => void sent.push(message) };

  assert.equal(
    await publishFeedbackSubmittedEvent(env, {
      tenantId: 'ten_a',
      projectId: 'proj-a',
      ticketId: 12,
      messageId: 34,
      userId: 'owner-a',
      vote: -1,
      messageBody: 'This answer was too vague.',
    }),
    true,
  );
  assert.equal(
    await publishFeedbackSubmittedEvent(env, {
      tenantId: 'ten_a',
      projectId: 'proj-a',
      ticketId: 12,
      messageId: 34,
      userId: 'owner-a',
      vote: -1,
      messageBody: 'This answer was too vague.',
    }),
    true,
  );

  assert.equal(
    await publishNotesDroppedEvent(env, {
      tenantId: 'ten_a',
      projectId: 'proj-a',
      title: 'Weekly sync',
      transcript: 'Ayse: We need faster search.',
      createdTicketIds: [44],
    }),
    true,
  );
  assert.equal(
    await publishNotesDroppedEvent(env, {
      tenantId: 'ten_a',
      projectId: 'proj-a',
      title: 'Weekly sync',
      transcript: 'Ayse: We need faster search.',
      createdTicketIds: [44],
    }),
    true,
  );

  const events = sql.prepare(`SELECT * FROM events ORDER BY created_at, id`).all() as any[];
  assert.equal(events.length, 2, 'duplicate helper calls must not duplicate events');
  assert.equal(sent.length, 2, 'duplicates must not be re-enqueued');

  const feedback = events.find((row) => row.event_type === 'feedback.submitted');
  const notes = events.find((row) => row.event_type === 'notes.dropped');
  assert.ok(feedback);
  assert.ok(notes);
  assert.equal(feedback.source, 'feedback');
  assert.equal(feedback.trust_tier, 'untrusted');
  assert.equal(feedback.project_id, 'proj-a');
  assert.equal(JSON.parse(feedback.payload_json).vote, -1);
  assert.equal(JSON.parse(feedback.payload_json).note, 'This answer was too vague.');

  assert.equal(notes.source, 'file');
  assert.equal(notes.trust_tier, 'trusted');
  assert.equal(notes.project_id, 'proj-a');
  assert.equal(JSON.parse(notes.payload_json).text, 'Ayse: We need faster search.');
  assert.deepEqual(JSON.parse(notes.payload_json).createdTicketIds, [44]);
  assert.match(notes.idempotency_key, /^notes:proj-a:[0-9a-f]{64}$/);
});


test('portal feedback and transcript endpoints organically emit P6 events', async () => {
  const { sql, env } = fixture() as { sql: DatabaseSync; env: any };
  seedBase(sql);
  env.FACTORY_EVENTS_QUEUE = { send: async () => undefined };
  sql.prepare(
    `INSERT INTO tickets (id, user_id, project_id, title, status, created_at, updated_at)
     VALUES (12, 'owner-a', 'proj-a', 'Question', 'new', 100, 100)`,
  ).run();
  sql.prepare(
    `INSERT INTO ticket_messages (id, ticket_id, author, body, internal, created_at)
     VALUES (34, 12, 'ali', 'The answer is ready.', 0, 100)`,
  ).run();
  const session = await createSession(env, { id: 'owner-a' });
  const executionCtx = { waitUntil: (promise: Promise<unknown>) => void promise, passThroughOnException: () => undefined } as ExecutionContext;
  const auth = { authorization: `Bearer ${session}`, 'content-type': 'application/json' };

  const feedbackResponse = await portal.fetch(
    new Request('http://portal.test/portal/tickets/12/messages/34/feedback', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ vote: 1 }),
    }),
    env,
    executionCtx,
  );
  assert.equal(feedbackResponse.status, 200);

  const notesResponse = await portal.fetch(
    new Request('http://portal.test/portal/projects/proj-a/transcript', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        title: 'Weekly sync',
        transcript: 'Ayse: We need faster search, customers cannot find products.',
      }),
    }),
    env,
    executionCtx,
  );
  assert.equal(notesResponse.status, 201);

  const events = sql.prepare(`SELECT event_type, source, trust_tier, project_id FROM events ORDER BY event_type`).all() as any[];
  assert.deepEqual(
    events.map((row) => [row.event_type, row.source, row.trust_tier, row.project_id]),
    [
      ['feedback.submitted', 'feedback', 'untrusted', 'proj-a'],
      ['notes.dropped', 'file', 'trusted', 'proj-a'],
    ],
  );
});
