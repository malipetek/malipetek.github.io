/*
 * Phase 3 Track 3A tests — Normalized Event Bus (P6, F1) and the
 * Model-Agnostic Gateway (H1, H2).
 *
 * Runs the real migrations (0001..0054) into an in-memory node:sqlite
 * DatabaseSync wrapped in a minimal D1-compatible shim, so `events`,
 * `model_pins`, `budget_policies` and `meter_events` all behave like they do
 * on D1. SQL in the code under test uses only anonymous `?` placeholders,
 * which node:sqlite requires.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  defaultTrustTier,
  publishEvent,
  listPendingEvents,
  markEventDispatched,
  markEventCompleted,
  recordEventFailure,
  pinModel,
  unpinModel,
  resolveModelRoute,
  runTypedModelStep,
} from '../src/eventBus.ts';
import { recordMeterEvent } from '../src/meter.ts';
import type { Env } from '../src/shared.ts';
import { HOUSE_WRITING_RULE } from '../../shared/house-writing-rule.ts';

/* ------------------------------ test harness ------------------------------ */

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

type SqlParam = string | number | bigint | null;

/** Minimal D1Database surface used by the code under test. */
class D1Shim {
  private db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
  }
  prepare(sql: string) {
    const stmt = this.db.prepare(sql);
    const bound = (params: unknown[]) => {
      const args = params.map((p) => (p === undefined ? null : p)) as SqlParam[];
      return {
        first: async () => (stmt.get(...args) as Record<string, unknown> | undefined) ?? null,
        all: async () => ({ results: stmt.all(...args) as Record<string, unknown>[] }),
        run: async () => stmt.run(...args),
      };
    };
    return { bind: (...params: unknown[]) => bound(params), ...bound([]) };
  }
}

function makeEnv(overrides: Partial<Env> = {}): { env: Env; db: DatabaseSync } {
  const db = new DatabaseSync(':memory:');
  for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join(migrationsDir, file), 'utf8'));
  }
  db.exec(
    `INSERT INTO tenants (id, slug, name, created_at, updated_at) VALUES
       ('t1', 't1', 'Tenant One', 0, 0),
       ('t2', 't2', 'Tenant Two', 0, 0)`,
  );
  db.exec(`INSERT INTO projects (id, slug, name, created_at, tenant_id) VALUES ('p1', 'p1', 'Project One', 0, 't1')`);
  const env = { DB: new D1Shim(db), ...overrides } as unknown as Env;
  return { env, db };
}

function query(db: DatabaseSync, sql: string, ...params: SqlParam[]): Record<string, unknown>[] {
  return db.prepare(sql).all(...params) as Record<string, unknown>[];
}

function fakeQueue(): { queue: { send(msg: unknown): Promise<void> }; sent: unknown[] } {
  const sent: unknown[] = [];
  return { queue: { send: async (msg: unknown) => void sent.push(msg) }, sent };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function chatResponse(content: string, totalTokens?: number): Response {
  return jsonResponse({
    choices: [{ message: { role: 'assistant', content } }],
    usage:
      totalTokens === undefined
        ? undefined
        : { prompt_tokens: totalTokens - 5, completion_tokens: 5, total_tokens: totalTokens },
  });
}

/* --------------------------------- P6/F1 ---------------------------------- */

test('defaultTrustTier trusts first-party sources only', () => {
  for (const source of ['schedule', 'app', 'telemetry'] as const) {
    assert.equal(defaultTrustTier(source), 'trusted', source);
  }
  for (const source of ['webhook', 'connector', 'feedback', 'message', 'file'] as const) {
    assert.equal(defaultTrustTier(source), 'untrusted', source);
  }
});

test('publishEvent normalizes envelopes, defaults trust tier, and dispatches the queue', async () => {
  const { env, db } = makeEnv();
  const { queue, sent } = fakeQueue();

  const scheduled = await publishEvent(env, {
    tenantId: 't1',
    projectId: 'p1',
    source: 'schedule',
    eventType: 'tick.five_minute',
    payload: { seq: 1 },
    queue,
  });
  assert.equal(scheduled.duplicate, false);
  assert.equal(scheduled.event.trustTier, 'trusted');
  assert.equal(scheduled.event.status, 'pending');
  assert.equal(scheduled.event.attempts, 0);
  assert.deepEqual(scheduled.event.payload, { seq: 1 });
  assert.equal(scheduled.event.projectId, 'p1');
  assert.equal(sent.length, 1);
  assert.equal((sent[0] as { id: string }).id, scheduled.event.id);

  for (const [source, tier] of [
    ['webhook', 'untrusted'],
    ['file', 'untrusted'],
    ['feedback', 'untrusted'],
  ] as const) {
    const res = await publishEvent(env, { tenantId: 't1', source, eventType: `${source}.in` });
    assert.equal(res.event.trustTier, tier);
  }

  // Explicit tier overrides the default.
  const overridden = await publishEvent(env, {
    tenantId: 't1',
    source: 'app',
    eventType: 'app.ping',
    trustTier: 'untrusted',
  });
  assert.equal(overridden.event.trustTier, 'untrusted');

  assert.equal(query(db, `SELECT COUNT(*) AS n FROM events WHERE tenant_id = 't1'`)[0].n, 5);
});

test('publishEvent rejects unknown sources and empty event types', async () => {
  const { env } = makeEnv();
  await assert.rejects(
    publishEvent(env, { tenantId: 't1', source: 'carrier-pigeon' as never, eventType: 'x' }),
    /unknown event source/,
  );
  await assert.rejects(
    publishEvent(env, { tenantId: 't1', source: 'app', eventType: '  ' }),
    /eventType/,
  );
});

test('idempotency keys dedupe per tenant and never re-enqueue', async () => {
  const { env, db } = makeEnv();
  const { queue, sent } = fakeQueue();

  const first = await publishEvent(env, {
    tenantId: 't1',
    source: 'webhook',
    eventType: 'hook.fired',
    idempotencyKey: 'delivery-1',
    queue,
  });
  const second = await publishEvent(env, {
    tenantId: 't1',
    source: 'webhook',
    eventType: 'hook.fired',
    idempotencyKey: 'delivery-1',
    queue,
  });
  assert.equal(second.duplicate, true);
  assert.equal(second.event.id, first.event.id);
  assert.equal(sent.length, 1, 'queue must not be re-dispatched for a duplicate');
  assert.equal(query(db, `SELECT COUNT(*) AS n FROM events`)[0].n, 1);

  // The same key under another tenant is a different event entirely.
  const other = await publishEvent(env, {
    tenantId: 't2',
    source: 'webhook',
    eventType: 'hook.fired',
    idempotencyKey: 'delivery-1',
  });
  assert.equal(other.duplicate, false);
  assert.notEqual(other.event.id, first.event.id);
  assert.equal(query(db, `SELECT COUNT(*) AS n FROM events`)[0].n, 2);

  // No key means no dedupe.
  const a = await publishEvent(env, { tenantId: 't1', source: 'app', eventType: 'ping' });
  const b = await publishEvent(env, { tenantId: 't1', source: 'app', eventType: 'ping' });
  assert.equal(b.duplicate, false);
  assert.notEqual(a.event.id, b.event.id);
});

test('listPendingEvents returns pending envelopes oldest-first with tenant filter and limit', async () => {
  const { env, db } = makeEnv();
  const stamp = (id: string, createdAt: number) =>
    db.prepare(`UPDATE events SET created_at = ? WHERE id = ?`).run(createdAt, id);
  const e1 = await publishEvent(env, { tenantId: 't1', source: 'app', eventType: 'a.first' });
  stamp(e1.event.id, 100);
  // Deterministic ordering: explicit created_at per event.
  const e2 = await publishEvent(env, { tenantId: 't1', source: 'app', eventType: 'b.second' });
  stamp(e2.event.id, 300);
  const other = await publishEvent(env, { tenantId: 't2', source: 'app', eventType: 'c.other' });
  stamp(other.event.id, 200);
  const done = await publishEvent(env, { tenantId: 't1', source: 'app', eventType: 'd.done' });
  await markEventCompleted(env, done.event.id);

  const all = await listPendingEvents(env, {});
  assert.deepEqual(
    all.map((e) => e.id),
    [e1.event.id, other.event.id, e2.event.id],
  );
  const t1 = await listPendingEvents(env, { tenantId: 't1' });
  assert.deepEqual(
    t1.map((e) => e.id),
    [e1.event.id, e2.event.id],
  );
  const t2 = await listPendingEvents(env, { tenantId: 't2' });
  assert.equal(t2.length, 1);
  const limited = await listPendingEvents(env, { limit: 1 });
  assert.equal(limited.length, 1);
  assert.equal(limited[0].id, e1.event.id);
});

test('event lifecycle: dispatched then completed stamps processed_at', async () => {
  const { env } = makeEnv();
  const { event } = await publishEvent(env, { tenantId: 't1', source: 'connector', eventType: 'pull.done' });

  const dispatched = await markEventDispatched(env, event.id);
  assert.equal(dispatched?.status, 'dispatched');
  assert.ok(dispatched && dispatched.processedAt !== null);

  const completed = await markEventCompleted(env, event.id);
  assert.equal(completed?.status, 'completed');
  assert.ok(completed && completed.processedAt !== null);
});

test('recordEventFailure retries below maxAttempts then dead-letters', async () => {
  const { env, db } = makeEnv();
  const { event } = await publishEvent(env, { tenantId: 't1', source: 'message', eventType: 'msg.in' });

  const after1 = await recordEventFailure(env, event.id, 'boom-1', 3);
  assert.equal(after1?.status, 'pending');
  assert.equal(after1?.attempts, 1);
  assert.equal(after1?.lastError, 'boom-1');
  assert.equal(after1?.processedAt, null);

  const after2 = await recordEventFailure(env, event.id, 'boom-2', 3);
  assert.equal(after2?.status, 'pending');
  assert.equal(after2?.attempts, 2);

  const after3 = await recordEventFailure(env, event.id, 'boom-3', 3);
  assert.equal(after3?.status, 'dead_letter');
  assert.equal(after3?.attempts, 3);
  assert.equal(after3?.lastError, 'boom-3');
  assert.ok(after3 && after3.processedAt !== null);

  // Dead-lettered events leave the pending queue.
  const rows = query(db, `SELECT status FROM events WHERE id = ?`, event.id);
  assert.equal(rows[0].status, 'dead_letter');
  assert.equal((await listPendingEvents(env, { tenantId: 't1' })).length, 0);
});

/* --------------------------------- H1/H2 ---------------------------------- */

test('resolveModelRoute falls back to the first configured provider (H1)', async () => {
  // Nothing configured at all.
  {
    const { env } = makeEnv();
    assert.equal(await resolveModelRoute(env, { tenantId: 't1', stepType: 'extract' }), null);
  }
  // Only the dedicated review credentials.
  {
    const { env } = makeEnv({ REVIEW_API_KEY: 'k-review', REVIEW_API_BASE: 'http://models.test/review' });
    const route = await resolveModelRoute(env, { tenantId: 't1', stepType: 'judge' });
    assert.equal(route?.provider, 'review');
    assert.equal(route?.pinned, false);
    assert.equal(route?.base, 'http://models.test/review');
  }
  // OpenRouter is never an unpinned default; review is used instead, deepseek beats it.
  {
    const { env } = makeEnv({ OPENROUTER_API_KEY: 'k-or', REVIEW_API_KEY: 'k-review' });
    const route = await resolveModelRoute(env, { tenantId: 't1', stepType: 'classify' });
    assert.equal(route?.provider, 'review');
  }
  {
    const { env } = makeEnv({
      DEEPSEEK_API_KEY: 'k-ds',
      DEEPSEEK_API_BASE: 'http://models.test/ds',
      DEEPSEEK_MODEL: 'ds-x',
      OPENROUTER_API_KEY: 'k-or',
    });
    const route = await resolveModelRoute(env, { tenantId: 't1', stepType: 'generate' });
    assert.deepEqual(route, {
      provider: 'deepseek',
      model: 'ds-x',
      base: 'http://models.test/ds',
      apiKey: 'k-ds',
      pinned: false,
    });
  }
});

test('pin precedence is strict narrowest-to-broadest: step > artifact > project > tenant', async () => {
  const { env } = makeEnv({
    DEEPSEEK_API_KEY: 'k-ds',
    DEEPSEEK_API_BASE: 'http://models.test/ds',
    OPENROUTER_API_KEY: 'k-or',
    REVIEW_API_KEY: 'k-rev',
    REVIEW_API_BASE: 'http://models.test/rev',
  });

  await pinModel(env, { scopeType: 'tenant', scopeId: 't1', provider: 'openrouter', model: 'or-tenant' });
  let route = await resolveModelRoute(env, { tenantId: 't1', stepType: 'extract' });
  assert.deepEqual([route?.provider, route?.model, route?.pinned], ['openrouter', 'or-tenant', true]);

  await pinModel(env, {
    scopeType: 'project',
    scopeId: 'p1',
    stepType: 'generate',
    provider: 'deepseek',
    model: 'ds-gen',
  });
  // Exact step_type beats tenant; other step types still fall to the tenant pin.
  route = await resolveModelRoute(env, { tenantId: 't1', projectId: 'p1', stepType: 'generate' });
  assert.deepEqual([route?.provider, route?.model], ['deepseek', 'ds-gen']);
  route = await resolveModelRoute(env, { tenantId: 't1', projectId: 'p1', stepType: 'extract' });
  assert.equal(route?.model, 'or-tenant');

  await pinModel(env, { scopeType: 'artifact', scopeId: 'a1', provider: 'review', model: 'rev-art' });
  route = await resolveModelRoute(env, {
    tenantId: 't1',
    projectId: 'p1',
    artifactId: 'a1',
    stepType: 'generate',
  });
  assert.deepEqual([route?.provider, route?.model], ['review', 'rev-art']);

  await pinModel(env, {
    scopeType: 'step',
    scopeId: 's1',
    stepType: 'extract',
    provider: 'openrouter',
    model: 'or-step',
  });
  route = await resolveModelRoute(env, {
    tenantId: 't1',
    projectId: 'p1',
    artifactId: 'a1',
    stepId: 's1',
    stepType: 'extract',
  });
  assert.deepEqual([route?.provider, route?.model], ['openrouter', 'or-step']);
  // A step pin for 'extract' does not claim other step types -> artifact pin wins.
  route = await resolveModelRoute(env, {
    tenantId: 't1',
    projectId: 'p1',
    artifactId: 'a1',
    stepId: 's1',
    stepType: 'generate',
  });
  assert.equal(route?.model, 'rev-art');

  // Unpinning restores the next-broadest winner.
  await unpinModel(env, { scopeType: 'step', scopeId: 's1', stepType: 'extract' });
  route = await resolveModelRoute(env, {
    tenantId: 't1',
    projectId: 'p1',
    artifactId: 'a1',
    stepId: 's1',
    stepType: 'extract',
  });
  assert.equal(route?.model, 'rev-art');
});

test('pinModel upserts on (scope_type, scope_id, step_type) and a pin to an unconfigured provider resolves null', async () => {
  const { env, db } = makeEnv({ DEEPSEEK_API_KEY: 'k-ds' });

  await pinModel(env, { scopeType: 'tenant', scopeId: 't1', provider: 'deepseek', model: 'm-old' });
  await pinModel(env, { scopeType: 'tenant', scopeId: 't1', provider: 'deepseek', model: 'm-new' });
  assert.equal(query(db, `SELECT COUNT(*) AS n FROM model_pins`)[0].n, 1);
  let route = await resolveModelRoute(env, { tenantId: 't1', stepType: 'extract' });
  assert.equal(route?.model, 'm-new');

  // Pinned to openrouter, but no OPENROUTER_API_KEY is configured -> null, not a silent fallback.
  await pinModel(env, {
    scopeType: 'project',
    scopeId: 'p1',
    provider: 'openrouter',
    model: 'or-x',
  });
  route = await resolveModelRoute(env, { tenantId: 't1', projectId: 'p1', stepType: 'extract' });
  assert.equal(route, null);
  // Broaden past it and the tenant pin still applies.
  route = await resolveModelRoute(env, { tenantId: 't1', stepType: 'extract' });
  assert.equal(route?.model, 'm-new');
});

/* ------------------------- runTypedModelStep ------------------------------ */

test('runTypedModelStep routes unpinned, parses fenced JSON, and meters model_tokens', async () => {
  const { env, db } = makeEnv({
    DEEPSEEK_API_KEY: 'k-ds',
    DEEPSEEK_API_BASE: 'http://models.test/ds',
  });
  const seen: { url: string; auth: string | null; body: Record<string, unknown> }[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({
      url: String(url),
      auth: new Headers(init?.headers).get('authorization'),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    return chatResponse('```json\n{"answer": 7}\n```', 42);
  }) as typeof fetch;

  const result = await runTypedModelStep(env, {
    tenantId: 't1',
    projectId: 'p1',
    stepType: 'extract',
    systemPrompt: 'Return JSON only.',
    input: { text: 'hello' },
    fetchImpl,
  });

  assert.equal(result.ok, true);
  if (result.ok) {
    assert.deepEqual(result.output, { answer: 7 });
    assert.equal(result.provider, 'deepseek');
    assert.equal(result.model, 'deepseek-chat');
    assert.equal(result.pinned, false);
    assert.equal(result.costMicroUsd, 84);
  }
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'http://models.test/ds/chat/completions');
  assert.equal(seen[0].auth, 'Bearer k-ds');
  assert.equal(seen[0].body.model, 'deepseek-chat');
  assert.equal(seen[0].body.temperature, 0);
  assert.deepEqual(seen[0].body.response_format, { type: 'json_object' });

  const metered = query(db, `SELECT * FROM meter_events WHERE category = 'model_tokens'`);
  assert.equal(metered.length, 1);
  assert.equal(metered[0].tenant_id, 't1');
  assert.equal(metered[0].project_id, 'p1');
  assert.equal(metered[0].units, 42);
  assert.equal(metered[0].cost_micro_usd, 84);
  assert.equal(metered[0].billable, 1);
});

test('runTypedModelStep adds the house writing rule to generate steps only, once', async () => {
  const { env } = makeEnv({
    DEEPSEEK_API_KEY: 'k-ds',
    DEEPSEEK_API_BASE: 'http://models.test/ds',
  });
  const systemPrompts: string[] = [];
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as {
      messages: { role: string; content: string }[];
      response_format: unknown;
    };
    assert.equal(body.messages[0].role, 'system');
    systemPrompts.push(body.messages[0].content);
    assert.deepEqual(body.response_format, { type: 'json_object' });
    return chatResponse('{"text":"ok"}');
  }) as typeof fetch;
  const base = 'Write a short answer.';

  for (const stepType of ['generate', 'extract', 'classify'] as const) {
    const result = await runTypedModelStep(env, {
      tenantId: 't1',
      stepType,
      systemPrompt: base,
      input: 'go',
      fetchImpl,
    });
    assert.equal(result.ok, true, stepType);
  }
  assert.equal(systemPrompts[0], `${base}\n\n${HOUSE_WRITING_RULE}`);
  assert.equal(systemPrompts[1], base);
  assert.equal(systemPrompts[2], base);

  const existing = `${base}\n\n${HOUSE_WRITING_RULE}`;
  await runTypedModelStep(env, {
    tenantId: 't1',
    stepType: 'generate',
    systemPrompt: existing,
    input: 'go',
    fetchImpl,
  });
  assert.equal(systemPrompts[3], existing);
});

test('runTypedModelStep honors pins (H2) and falls back to deterministic cost without usage', async () => {
  const { env, db } = makeEnv({
    DEEPSEEK_API_KEY: 'k-ds',
    DEEPSEEK_API_BASE: 'http://models.test/ds',
    OPENROUTER_API_KEY: 'k-or',
  });
  await pinModel(env, { scopeType: 'tenant', scopeId: 't1', provider: 'openrouter', model: 'or-pinned' });

  const seen: string[] = [];
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    seen.push(String((JSON.parse(String(init?.body)) as { model: string }).model));
    return chatResponse('{"flag": true}'); // no usage -> deterministic fallback cost
  }) as typeof fetch;

  const result = await runTypedModelStep(env, {
    tenantId: 't1',
    stepType: 'judge',
    systemPrompt: 'Judge.',
    input: 'case',
    fetchImpl,
  });

  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.provider, 'openrouter');
    assert.equal(result.model, 'or-pinned');
    assert.equal(result.pinned, true);
    assert.equal(result.costMicroUsd, 500);
    assert.deepEqual(result.output, { flag: true });
  }
  assert.deepEqual(seen, ['or-pinned']);
  assert.equal(query(db, `SELECT units FROM meter_events`)[0].units, 1);
});

test('runTypedModelStep halts when the P10 variable budget is exhausted', async () => {
  const { env, db } = makeEnv({
    DEEPSEEK_API_KEY: 'k-ds',
    DEEPSEEK_API_BASE: 'http://models.test/ds',
  });
  // Tenant-level monthly variable budget of 1 cent, then 5 cents of prior spend.
  db.prepare(
    `INSERT INTO budget_policies
       (id, scope_type, scope_id, cost_class, period, limit_cents, on_limit, enabled, created_at, updated_at)
     VALUES ('bp1', 'tenant', 't1', 'variable', 'monthly', 1, 'pause', 1, 0, 0)`,
  ).run();
  await recordMeterEvent(env, {
    tenantId: 't1',
    category: 'model_tokens',
    units: 1000,
    costMicroUsd: 50_000,
  });

  let called = false;
  const fetchImpl = (async () => {
    called = true;
    return chatResponse('{}');
  }) as typeof fetch;

  const result = await runTypedModelStep(env, {
    tenantId: 't1',
    stepType: 'generate',
    systemPrompt: 'Write.',
    input: 'go',
    fetchImpl,
  });

  assert.deepEqual(result, { ok: false, error: 'budget:pause' });
  assert.equal(called, false, 'no model call may fire once the budget tripped');
  assert.equal(
    query(db, `SELECT COUNT(*) AS n FROM meter_events WHERE category = 'model_tokens'`)[0].n,
    1,
    'a halted step must not record new spend',
  );
});

test('runTypedModelStep reports no_model_configured and model_http errors', async () => {
  {
    const { env } = makeEnv();
    const result = await runTypedModelStep(env, {
      tenantId: 't1',
      stepType: 'classify',
      systemPrompt: 'x',
      input: 'y',
    });
    assert.deepEqual(result, { ok: false, error: 'no_model_configured' });
  }
  {
    const { env } = makeEnv({ DEEPSEEK_API_KEY: 'k', DEEPSEEK_API_BASE: 'http://models.test/ds' });
    const fetchImpl = (async () => jsonResponse({ error: 'nope' }, 500)) as typeof fetch;
    const result = await runTypedModelStep(env, {
      tenantId: 't1',
      stepType: 'extract',
      systemPrompt: 'x',
      input: 'y',
      fetchImpl,
    });
    assert.deepEqual(result, { ok: false, error: 'model_http_500' });
  }
});
