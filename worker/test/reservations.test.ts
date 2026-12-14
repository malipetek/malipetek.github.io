import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { reserveBudget, settleBudget } from '../src/reservations.ts';
import { responsibilityDb } from './lib/responsibility-db.ts';

const CENT = 10000;
const T0 = Math.floor(Date.UTC(2026, 5, 15, 12, 0, 0) / 1000);
let seq = 0;

function tenant(db: DatabaseSync, id = 't1'): void {
  db.prepare('INSERT INTO tenants (id, slug, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, id, id, T0, T0);
}

function project(db: DatabaseSync, id: string, tenantId: string | null = 't1'): void {
  db.prepare('INSERT INTO projects (id, slug, name, created_at, tenant_id) VALUES (?, ?, ?, ?, ?)')
    .run(id, id, id, T0, tenantId);
}

function seed(db: DatabaseSync, projectIds: string[], tenantId = 't1'): void {
  tenant(db, tenantId);
  for (const id of projectIds) project(db, id, tenantId);
}

function policy(
  db: DatabaseSync,
  projectId: string,
  limitCents: number,
  costClass = 'variable',
  onLimit = 'pause',
  enabled = 1,
  period = 'total',
): void {
  db.prepare(`INSERT INTO budget_policies
    (id, scope_type, scope_id, cost_class, period, limit_cents, on_limit, enabled, created_at, updated_at)
    VALUES (?, 'project', ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(`bp_${++seq}`, projectId, costClass, period, limitCents, onLimit, enabled, T0, T0);
}

function meter(
  db: DatabaseSync,
  projectId: string,
  category: string,
  costMicroUsd: number,
  opts: { billable?: number; platformFault?: number } = {},
): void {
  db.prepare(`INSERT INTO meter_events
    (tenant_id, project_id, category, units, cost_micro_usd, billable, platform_fault, created_at)
    VALUES ('t1', ?, ?, 0, ?, ?, ?, ?)`)
    .run(projectId, category, costMicroUsd, opts.billable ?? 1, opts.platformFault ?? 0, T0);
}

function scalar(db: DatabaseSync, sql: string, ...params: unknown[]): number {
  const row = db.prepare(sql).get(...(params as never[])) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

const openHolds = (db: DatabaseSync, projectId: string): number =>
  scalar(db, `SELECT COALESCE(SUM(reserved_micro_usd), 0) AS n FROM budget_reservations
               WHERE project_id = ? AND status = 'open'`, projectId);

test('reserve fails closed without an enabled total hard policy', async () => {
  const { env, db } = responsibilityDb();
  seed(db, ['p1']);
  assert.equal(await reserveBudget(env, 'p1', 'k', 10 * CENT), false);

  policy(db, 'p1', 100, 'variable', 'notify');
  policy(db, 'p1', 100, 'variable', 'pause', 0);
  policy(db, 'p1', 100, 'variable', 'pause', 1, 'monthly');
  assert.equal(await reserveBudget(env, 'p1', 'k', 10 * CENT), false);
  assert.equal(scalar(db, `SELECT COUNT(*) AS n FROM budget_reservations`), 0);
});

test('contention: two holds cannot jointly exceed the tightest policy', async () => {
  const { env, db } = responsibilityDb();
  seed(db, ['p1']);
  policy(db, 'p1', 100);

  const [a, b] = await Promise.all([
    reserveBudget(env, 'p1', 'a', 60 * CENT),
    reserveBudget(env, 'p1', 'b', 60 * CENT),
  ]);
  assert.equal([a, b].filter(Boolean).length, 1);
  assert.equal(openHolds(db, 'p1'), 60 * CENT);

  assert.equal(await reserveBudget(env, 'p1', 'c', 40 * CENT), true);
  assert.equal(await reserveBudget(env, 'p1', 'd', 1), false);
  assert.equal(openHolds(db, 'p1'), 100 * CENT);
});

test('retries are idempotent only for the exact key and amount', async () => {
  const { env, db } = responsibilityDb();
  seed(db, ['p1']);
  policy(db, 'p1', 100);

  assert.equal(await reserveBudget(env, 'p1', 'k', 50 * CENT), true);
  assert.equal(await reserveBudget(env, 'p1', 'k', 50 * CENT), true);
  assert.equal(await reserveBudget(env, 'p1', 'k', 51 * CENT), false);
  assert.equal(openHolds(db, 'p1'), 50 * CENT);

  await settleBudget(env, 'p1', 'k', 20 * CENT);
  await settleBudget(env, 'p1', 'k', 20 * CENT);
  assert.equal(scalar(db, `SELECT COUNT(*) AS n FROM meter_events WHERE category = 'build_compute'`), 1);
  assert.equal(scalar(db, `SELECT SUM(cost_micro_usd) AS n FROM meter_events`), 20 * CENT);
  assert.equal(await reserveBudget(env, 'p1', 'k', 50 * CENT), false);
  assert.equal(openHolds(db, 'p1'), 0);
});

test('concurrent retries never hit the unique constraint', async () => {
  const { env, db } = responsibilityDb();
  seed(db, ['p1']);
  policy(db, 'p1', 100);

  const [a, b] = await Promise.all([
    reserveBudget(env, 'p1', 'same', 40 * CENT),
    reserveBudget(env, 'p1', 'same', 40 * CENT),
  ]);
  assert.deepEqual([a, b], [true, true]);

  const [c, d] = await Promise.all([
    reserveBudget(env, 'p1', 'other', 30 * CENT),
    reserveBudget(env, 'p1', 'other', 40 * CENT),
  ]);
  assert.equal([c, d].filter(Boolean).length, 1);
  assert.equal(scalar(db, `SELECT COUNT(*) AS n FROM budget_reservations WHERE reservation_key = 'other'`), 1);
});

test('reconciliation: settle meters once, cancel releases, oversized settlement stays open', async () => {
  const { env, db } = responsibilityDb();
  seed(db, ['p1']);
  policy(db, 'p1', 100);

  assert.equal(await reserveBudget(env, 'p1', 'k1', 80 * CENT), true);
  await settleBudget(env, 'p1', 'k1', 30 * CENT);

  const event = db.prepare(`SELECT tenant_id, project_id, category, cost_micro_usd, billable, platform_fault
                              FROM meter_events`).get() as Record<string, unknown>;
  assert.deepEqual({ ...event }, {
    tenant_id: 't1', project_id: 'p1', category: 'build_compute',
    cost_micro_usd: 30 * CENT, billable: 1, platform_fault: 0,
  });
  assert.equal(openHolds(db, 'p1'), 0);

  assert.equal(await reserveBudget(env, 'p1', 'k2', 70 * CENT), true);
  assert.equal(await reserveBudget(env, 'p1', 'k3', 1), false);
  await settleBudget(env, 'p1', 'k2', null);
  assert.equal(openHolds(db, 'p1'), 0);
  assert.equal(scalar(db, `SELECT COUNT(*) AS n FROM meter_events`), 1);

  assert.equal(await reserveBudget(env, 'p1', 'k4', 70 * CENT), true);
  await assert.rejects(settleBudget(env, 'p1', 'k4', 71 * CENT), /invalid_settlement/);
  assert.equal(openHolds(db, 'p1'), 70 * CENT, 'an invalid settlement never clamps or closes the hold');
  await settleBudget(env, 'p1', 'k4', 70 * CENT);
  assert.equal(scalar(db, `SELECT SUM(cost_micro_usd) AS n FROM meter_events`), 100 * CENT);
});

test('isolation: projects are separate and only an all policy counts serving', async () => {
  const { env, db } = responsibilityDb();
  seed(db, ['p1', 'p2']);
  policy(db, 'p1', 100, 'variable');
  policy(db, 'p2', 100, 'all');

  meter(db, 'p1', 'serving_compute', 90 * CENT);
  meter(db, 'p1', 'model_tokens', 10 * CENT);
  meter(db, 'p1', 'model_tokens', 500 * CENT, { platformFault: 1 });
  meter(db, 'p1', 'model_tokens', 500 * CENT, { billable: 0 });
  meter(db, 'p2', 'serving_compute', 95 * CENT);

  assert.equal(await reserveBudget(env, 'p1', 'a', 90 * CENT), true);
  assert.equal(await reserveBudget(env, 'p1', 'b', 1), false);
  assert.equal(await reserveBudget(env, 'p2', 'a', 5 * CENT), true);
  assert.equal(await reserveBudget(env, 'p2', 'b', 1), false);
});

test('exactly once: concurrent settles fire the trigger a single time', async () => {
  const { env, db } = responsibilityDb();
  seed(db, ['p1']);
  policy(db, 'p1', 100);
  assert.equal(await reserveBudget(env, 'p1', 'k', 50 * CENT), true);

  await Promise.all([
    settleBudget(env, 'p1', 'k', 25 * CENT),
    settleBudget(env, 'p1', 'k', 25 * CENT),
  ]);
  assert.equal(scalar(db, `SELECT COUNT(*) AS n FROM meter_events WHERE category = 'build_compute'`), 1);
  assert.equal(scalar(db, `SELECT SUM(cost_micro_usd) AS n FROM meter_events`), 25 * CENT);
  assert.equal(scalar(db, `SELECT COUNT(*) AS n FROM budget_reservations WHERE status = 'settled'`), 1);
});

test('invalid money, keys and tenantless projects are rejected without writing', async () => {
  const { env, db } = responsibilityDb();
  seed(db, ['p1']);
  policy(db, 'p1', 100);

  for (const bad of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(reserveBudget(env, 'p1', `bad-${bad}`, bad), /invalid_reservation_amount/);
  }
  await assert.rejects(reserveBudget(env, 'p1', '', 1), /invalid_reservation_key/);
  await assert.rejects(reserveBudget(env, 'p1', 'x'.repeat(121), 1), /invalid_reservation_key/);

  project(db, 'orphan', null);
  policy(db, 'orphan', 100);
  assert.equal(await reserveBudget(env, 'orphan', 'k', 1), false);

  assert.equal(await reserveBudget(env, 'p1', 'k', 10), true);
  await assert.rejects(settleBudget(env, 'p1', 'k', 1.5), /invalid_settlement/);
  await assert.rejects(settleBudget(env, 'p1', 'k', -1), /invalid_settlement/);
  assert.equal(openHolds(db, 'p1'), 10);
  assert.equal(scalar(db, `SELECT COUNT(*) AS n FROM budget_reservations WHERE project_id = 'orphan'`), 0);
});
