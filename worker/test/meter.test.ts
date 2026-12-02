import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  costClassFor,
  recordMeterEvent,
  summarizeSpendCents,
  upsertBudgetPolicy,
  evaluateBudget,
  getBreakerState,
  resetBreaker,
  evaluateBreakers,
} from '../src/meter.ts';
import type { Env } from '../src/shared.ts';

const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));
const T0 = Math.floor(Date.UTC(2026, 5, 15, 12, 0, 0) / 1000); // mid-June 2026
const CENT_MICRO = 10000;

/* Minimal D1 facade over node:sqlite so meter.ts runs unmodified. */
function asD1(db: DatabaseSync): Env['DB'] {
  return {
    prepare(sql: string) {
      const stmt = db.prepare(sql);
      let params: unknown[] = [];
      const query = {
        bind(...args: unknown[]) {
          params = args.map((a) => (a === undefined ? null : a));
          return query;
        },
        async all() {
          return { results: stmt.all(...(params as never[])), success: true };
        },
        async first() {
          return stmt.get(...(params as never[])) ?? null;
        },
        async run() {
          const r = stmt.run(...(params as never[]));
          return { success: true, meta: { changes: r.changes, last_row_id: r.lastInsertRowid } };
        },
      };
      return query;
    },
  } as unknown as Env['DB'];
}

function makeEnv(): { env: Env; db: DatabaseSync } {
  const db = new DatabaseSync(':memory:');
  for (const file of readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
  }
  return { env: { DB: asD1(db) } as unknown as Env, db };
}

/** meter_events has FKs to tenants/projects; seed the parents it references. */
function seedScope(db: DatabaseSync, projectIds: string[] = ['p1'], tenantId = 't1'): void {
  insertRow(db, 'tenants', { id: tenantId });
  for (const id of projectIds) insertRow(db, 'projects', { id, tenant_id: tenantId });
}

let fillerSeq = 0;
/** Insert a row giving the columns we care about; other NOT NULL columns get filler. */
function insertRow(db: DatabaseSync, table: string, values: Record<string, unknown>): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as {
    name: string;
    type: string;
    notnull: number;
    dflt_value: unknown;
    pk: number;
  }[];
  const row: Record<string, unknown> = {};
  for (const col of cols) {
    if (col.name in values) row[col.name] = values[col.name];
    else if (col.notnull === 1 && col.dflt_value == null && col.pk === 0) {
      row[col.name] = /int|real|num|floa|doub|deci/i.test(col.type) ? 0 : `x_${col.name}_${(fillerSeq += 1)}`;
    }
  }
  const names = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(
    ...(names.map((n) => row[n]) as never[]),
  );
}

test('costClassFor splits serving from variable (I2)', () => {
  assert.equal(costClassFor('serving_compute'), 'serving');
  assert.equal(costClassFor('model_tokens'), 'variable');
  assert.equal(costClassFor('connector_call'), 'variable');
  assert.equal(costClassFor('human_review'), 'variable');
  assert.equal(costClassFor('build_compute'), 'variable');
});

test('I4: platform-fault events are audited but never billable', async () => {
  const { env, db } = makeEnv();
  seedScope(db);
  await recordMeterEvent(env, {
    tenantId: 't1',
    projectId: 'p1',
    category: 'model_tokens',
    units: 500,
    costMicroUsd: 50 * CENT_MICRO,
    createdAt: T0,
  });
  await recordMeterEvent(env, {
    tenantId: 't1',
    projectId: 'p1',
    category: 'model_tokens',
    units: 900,
    costMicroUsd: 90 * CENT_MICRO,
    platformFault: true,
    createdAt: T0,
  });

  const rows = db.prepare(`SELECT billable, platform_fault FROM meter_events ORDER BY id`).all() as {
    billable: number;
    platform_fault: number;
  }[];
  assert.deepEqual(
    rows.map((r) => [r.billable, r.platform_fault]),
    [
      [1, 0],
      [0, 1],
    ],
  );

  assert.equal(
    await summarizeSpendCents(env, { scopeType: 'project', scopeId: 'p1', costClass: 'variable' }),
    50,
  );
  assert.equal(
    await summarizeSpendCents(env, { scopeType: 'tenant', scopeId: 't1', costClass: 'all' }),
    50,
  );
});

test('summarizeSpendCents: scope, class filter, window and rounding', async () => {
  const { env, db } = makeEnv();
  seedScope(db, ['p1', 'p2']);
  await recordMeterEvent(env, { tenantId: 't1', projectId: 'p1', category: 'serving_compute', costMicroUsd: 10 * CENT_MICRO, createdAt: T0 });
  await recordMeterEvent(env, { tenantId: 't1', projectId: 'p1', category: 'model_tokens', costMicroUsd: 20 * CENT_MICRO, createdAt: T0 });
  await recordMeterEvent(env, { tenantId: 't1', projectId: 'p2', category: 'connector_call', costMicroUsd: 30 * CENT_MICRO, createdAt: T0 });
  await recordMeterEvent(env, { tenantId: 't1', projectId: 'p1', category: 'model_tokens', costMicroUsd: 1, createdAt: T0 - 7200 });

  assert.equal(await summarizeSpendCents(env, { scopeType: 'project', scopeId: 'p1', costClass: 'serving' }), 10);
  assert.equal(await summarizeSpendCents(env, { scopeType: 'project', scopeId: 'p1', costClass: 'variable' }), 21); // 20c + 1 micro rounds up
  assert.equal(await summarizeSpendCents(env, { scopeType: 'project', scopeId: 'p1', costClass: 'all' }), 31);
  assert.equal(
    await summarizeSpendCents(env, { scopeType: 'project', scopeId: 'p1', costClass: 'variable', sinceUnix: T0 - 3600 }),
    20,
  );
  assert.equal(await summarizeSpendCents(env, { scopeType: 'tenant', scopeId: 't1', costClass: 'variable' }), 51);
  assert.equal(await summarizeSpendCents(env, { scopeType: 'change', scopeId: 'c-none', costClass: 'all' }), 0);
});

test('I2: an exhausted variable budget gates tokens/connectors but never serving', async () => {
  const { env, db } = makeEnv();
  seedScope(db);
  await upsertBudgetPolicy(env, {
    scopeType: 'project',
    scopeId: 'p1',
    costClass: 'variable',
    period: 'monthly',
    limitCents: 100,
    onLimit: 'pause',
  });
  await recordMeterEvent(env, {
    tenantId: 't1',
    projectId: 'p1',
    category: 'model_tokens',
    costMicroUsd: 150 * CENT_MICRO,
    createdAt: T0,
  });

  const tokens = await evaluateBudget(env, { tenantId: 't1', projectId: 'p1', category: 'model_tokens', nowSec: T0 });
  assert.equal(tokens.allowed, false);
  assert.equal(tokens.action, 'pause');
  assert.equal(tokens.breached?.limitCents, 100);

  const connector = await evaluateBudget(env, { tenantId: 't1', projectId: 'p1', category: 'connector_call', nowSec: T0 });
  assert.equal(connector.allowed, false);
  assert.equal(connector.action, 'pause');

  // The released app keeps serving deterministic traffic on a dead variable budget.
  const serving = await evaluateBudget(env, { tenantId: 't1', projectId: 'p1', category: 'serving_compute', nowSec: T0 });
  assert.equal(serving.allowed, true);
  assert.equal(serving.action, 'allow');
  assert.equal(serving.breached, undefined);
});

test('serving budget gates compute independently; an all-class budget gates both', async () => {
  const { env, db } = makeEnv();
  seedScope(db);
  await upsertBudgetPolicy(env, {
    scopeType: 'tenant',
    scopeId: 't1',
    costClass: 'serving',
    period: 'monthly',
    limitCents: 100,
    onLimit: 'pause',
  });
  await recordMeterEvent(env, { tenantId: 't1', projectId: 'p1', category: 'serving_compute', costMicroUsd: 200 * CENT_MICRO, createdAt: T0 });

  const serving = await evaluateBudget(env, { tenantId: 't1', projectId: 'p1', category: 'serving_compute', nowSec: T0 });
  assert.equal(serving.allowed, false);
  assert.equal(serving.action, 'pause');
  assert.equal(serving.breached?.costClass, 'serving');

  // Serving spend does not touch variable operations.
  const tokens = await evaluateBudget(env, { tenantId: 't1', projectId: 'p1', category: 'model_tokens', nowSec: T0 });
  assert.equal(tokens.allowed, true);

  // An 'all' budget spans both classes and does pause serving once breached.
  const { env: env2, db: db2 } = makeEnv();
  seedScope(db2, []);
  await upsertBudgetPolicy(env2, {
    scopeType: 'tenant',
    scopeId: 't1',
    costClass: 'all',
    period: 'monthly',
    limitCents: 100,
    onLimit: 'pause',
  });
  await recordMeterEvent(env2, { tenantId: 't1', category: 'model_tokens', costMicroUsd: 120 * CENT_MICRO, createdAt: T0 });
  const serving2 = await evaluateBudget(env2, { tenantId: 't1', category: 'serving_compute', nowSec: T0 });
  assert.equal(serving2.allowed, false);
  assert.equal(serving2.breached?.costClass, 'all');
});

test('notify flags the breach but allows; require_approval blocks with its action', async () => {
  const { env, db } = makeEnv();
  seedScope(db);
  await upsertBudgetPolicy(env, {
    scopeType: 'project',
    scopeId: 'p1',
    costClass: 'variable',
    period: 'daily',
    limitCents: 50,
    onLimit: 'notify',
  });
  await upsertBudgetPolicy(env, {
    scopeType: 'change',
    scopeId: 'c1',
    costClass: 'all',
    period: 'total',
    limitCents: 10,
    onLimit: 'require_approval',
  });
  await recordMeterEvent(env, { tenantId: 't1', projectId: 'p1', changeId: 'c1', category: 'connector_call', costMicroUsd: 60 * CENT_MICRO, createdAt: T0 });

  // require_approval outranks notify when both nodes are breached.
  const decision = await evaluateBudget(env, { tenantId: 't1', projectId: 'p1', changeId: 'c1', category: 'model_tokens', nowSec: T0 });
  assert.equal(decision.allowed, false);
  assert.equal(decision.action, 'require_approval');
  assert.equal(decision.breached?.onLimit, 'require_approval');
  assert.equal(decision.breached?.scopeType, 'change');

  // With only the notify policy in scope, the op proceeds but the breach is flagged.
  const notifyOnly = await evaluateBudget(env, { tenantId: 't1', projectId: 'p1', category: 'model_tokens', nowSec: T0 });
  assert.equal(notifyOnly.allowed, true);
  assert.equal(notifyOnly.action, 'notify');
  assert.equal(notifyOnly.breached?.onLimit, 'notify');
});

test('legacy projects.monthly_budget_cents bridges to a variable pause (v1)', async () => {
  const { env, db } = makeEnv();
  insertRow(db, 'tenants', { id: 't1' });
  insertRow(db, 'projects', { id: 'p1', tenant_id: 't1', monthly_budget_cents: 100 });
  await recordMeterEvent(env, { tenantId: 't1', projectId: 'p1', category: 'connector_call', costMicroUsd: 120 * CENT_MICRO, createdAt: T0 });

  const tokens = await evaluateBudget(env, { tenantId: 't1', projectId: 'p1', category: 'model_tokens', nowSec: T0 });
  assert.equal(tokens.allowed, false);
  assert.equal(tokens.action, 'pause');
  assert.equal(tokens.breached?.limitCents, 100);
  assert.equal(tokens.breached?.costClass, 'variable');

  // The implicit policy is variable-class: serving traffic is untouched.
  const serving = await evaluateBudget(env, { tenantId: 't1', projectId: 'p1', category: 'serving_compute', nowSec: T0 });
  assert.equal(serving.allowed, true);

  // An explicit monthly variable policy on the project overrides the legacy column.
  await upsertBudgetPolicy(env, {
    scopeType: 'project',
    scopeId: 'p1',
    costClass: 'variable',
    period: 'monthly',
    limitCents: 1000,
    onLimit: 'pause',
  });
  const after = await evaluateBudget(env, { tenantId: 't1', projectId: 'p1', category: 'model_tokens', nowSec: T0 });
  assert.equal(after.allowed, true);
});

test('I3: cycle-count breaker trips, persists and resets', async () => {
  const { env } = makeEnv();
  const first = await evaluateBreakers(env, {
    scopeType: 'automation',
    scopeId: 'a1',
    cycleCount: 12,
    maxCycles: 10,
    nowSec: T0,
  });
  assert.equal(first.tripped, true);
  assert.equal(first.tripKind, 'cycle_count');

  const state = await getBreakerState(env, 'automation', 'a1');
  assert.equal(state?.tripKind, 'cycle_count');
  assert.equal(state?.trippedAt, T0);

  // An active trip is returned as-is; counters are not re-checked.
  const again = await evaluateBreakers(env, { scopeType: 'automation', scopeId: 'a1' });
  assert.equal(again.tripped, true);
  assert.equal(again.tripKind, 'cycle_count');

  await resetBreaker(env, 'automation', 'a1', 'user-1');
  assert.equal(await getBreakerState(env, 'automation', 'a1'), null);
  const clear = await evaluateBreakers(env, { scopeType: 'automation', scopeId: 'a1', cycleCount: 0, maxCycles: 10 });
  assert.equal(clear.tripped, false);
});

test('I3: repeated-failure breaker trips on consecutive failures', async () => {
  const { env } = makeEnv();
  const miss = await evaluateBreakers(env, {
    scopeType: 'change',
    scopeId: 'c1',
    consecutiveFailures: 2,
    maxConsecutiveFailures: 3,
    nowSec: T0,
  });
  assert.equal(miss.tripped, false);

  const hit = await evaluateBreakers(env, {
    scopeType: 'change',
    scopeId: 'c1',
    consecutiveFailures: 3,
    maxConsecutiveFailures: 3,
    nowSec: T0,
  });
  assert.equal(hit.tripped, true);
  assert.equal(hit.tripKind, 'repeated_failure');
});

test('I3: spend-velocity breaker catches a runaway successful loop', async () => {
  const { env, db } = makeEnv();
  seedScope(db, []);
  // Successful (billable, non-fault) variable spend inside the trailing hour.
  await recordMeterEvent(env, { tenantId: 't1', changeId: 'c9', category: 'model_tokens', costMicroUsd: 80 * CENT_MICRO, createdAt: T0 - 60 });
  await recordMeterEvent(env, { tenantId: 't1', changeId: 'c9', category: 'connector_call', costMicroUsd: 40 * CENT_MICRO, createdAt: T0 - 30 });
  // Outside the window and non-variable: neither counts toward velocity.
  await recordMeterEvent(env, { tenantId: 't1', changeId: 'c9', category: 'model_tokens', costMicroUsd: 500 * CENT_MICRO, createdAt: T0 - 7200 });
  await recordMeterEvent(env, { tenantId: 't1', changeId: 'c9', category: 'serving_compute', costMicroUsd: 500 * CENT_MICRO, createdAt: T0 - 10 });
  await recordMeterEvent(env, { tenantId: 't1', changeId: 'c9', category: 'model_tokens', costMicroUsd: 500 * CENT_MICRO, platformFault: true, createdAt: T0 - 10 });

  const hit = await evaluateBreakers(env, {
    scopeType: 'change',
    scopeId: 'c9',
    maxVelocityCentsPerHour: 100,
    nowSec: T0,
  });
  assert.equal(hit.tripped, true);
  assert.equal(hit.tripKind, 'spend_velocity');

  const { env: env2, db: db2 } = makeEnv();
  seedScope(db2, []);
  await recordMeterEvent(env2, { tenantId: 't1', changeId: 'c9', category: 'model_tokens', costMicroUsd: 90 * CENT_MICRO, createdAt: T0 - 60 });
  const under = await evaluateBreakers(env2, {
    scopeType: 'change',
    scopeId: 'c9',
    maxVelocityCentsPerHour: 100,
    nowSec: T0,
  });
  assert.equal(under.tripped, false);
});
