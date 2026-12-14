import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { recordSignal, readSignals } from '../src/readinessSignals.ts';
import { PLACEHOLDER_DEPLOY } from '../src/sites.ts';
import { responsibilityDb } from './lib/responsibility-db.ts';

const T0 = Math.floor(Date.UTC(2026, 5, 15, 12, 0, 0) / 1000);
const HOUR = 3600;
const DAY = 24 * HOUR;

function seedProject(db: DatabaseSync, projectId = 'p1', tenantId = 't1'): void {
  db.prepare('INSERT INTO tenants (id, slug, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(tenantId, tenantId, tenantId, T0, T0);
  db.prepare('INSERT INTO projects (id, slug, name, created_at, tenant_id) VALUES (?, ?, ?, ?, ?)')
    .run(projectId, projectId, projectId, T0, tenantId);
}

function seedSite(
  db: DatabaseSync,
  opts: {
    id?: string;
    projectId?: string;
    isPrimary?: number;
    state?: string;
    host?: string;
    productionDeploy?: string | null;
    cloudflareProduction?: string | null;
  } = {},
): void {
  const id = opts.id ?? 's1';
  db.prepare(`INSERT INTO sites
    (id, project_id, slug, is_primary, state, host, production_deploy, cloudflare_production_deploy, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(
      id,
      opts.projectId ?? 'p1',
      `slug-${id}`,
      opts.isPrimary ?? 1,
      opts.state ?? 'ready',
      opts.host ?? 'ours',
      opts.productionDeploy === undefined ? 'd1' : opts.productionDeploy,
      opts.cloudflareProduction ?? null,
      T0,
      T0,
    );
}

function seedDeploy(
  db: DatabaseSync,
  opts: { id?: string; projectId?: string; siteId?: string; createdAt?: number } = {},
): void {
  db.prepare('INSERT INTO site_deploys (id, project_id, site_id, files, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(opts.id ?? 'd1', opts.projectId ?? 'p1', opts.siteId ?? 's1', 1, 1, opts.createdAt ?? T0);
}

function countSignals(db: DatabaseSync): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM readiness_signals').get() as { n: number }).n;
}

test('records availability, alert and restore for the exact primary release', async () => {
  const { env, db } = responsibilityDb();
  seedProject(db);
  seedSite(db);
  seedDeploy(db);

  assert.equal(await recordSignal(env, 'p1', 's1', 'd1', 'availability', true, 'u1'), true);
  assert.equal(await recordSignal(env, 'p1', 's1', 'd1', 'alert', true, 'u1'), true);
  assert.equal(await recordSignal(env, 'p1', 's1', 'd1', 'restore', true, 'u1'), true);
  assert.equal(countSignals(db), 3);

  const read = await readSignals(env, 'p1', 's1', 'd1', Math.floor(Date.now() / 1000));
  assert.equal(read.monitoring.state, 'recorded');
  assert.equal(read.monitoring.reason, 'availability_and_alert_current');
  assert.equal(typeof read.monitoring.observedAt, 'number');
  assert.equal(read.recovery.state, 'recorded');
  assert.equal(read.recovery.reason, 'restore_current');
});

test('rejects a receipt that is not the site primary production release', async () => {
  const { env, db } = responsibilityDb();
  seedProject(db);
  seedSite(db);
  seedDeploy(db);
  seedDeploy(db, { id: 'd2' });
  seedProject(db, 'p2', 't2');
  seedSite(db, { id: 's2', projectId: 'p2', productionDeploy: 'd3' });
  seedDeploy(db, { id: 'd3', projectId: 'p2', siteId: 's2' });
  seedSite(db, { id: 's4', isPrimary: 0, productionDeploy: 'd4' });
  seedDeploy(db, { id: 'd4', siteId: 's4' });

  assert.equal(await recordSignal(env, 'p1', 's1', 'd2', 'availability', true, 'u1'), false);
  assert.equal(await recordSignal(env, 'p1', 's1', 'd3', 'availability', true, 'u1'), false);
  assert.equal(await recordSignal(env, 'p2', 's2', 'd1', 'availability', true, 'u1'), false);
  assert.equal(await recordSignal(env, 'p1', 's4', 'd4', 'availability', true, 'u1'), false);
  assert.equal(await recordSignal(env, 'p1', 's1', 'missing', 'availability', true, 'u1'), false);
  assert.equal(countSignals(db), 0);
});

test('a Cloudflare site needs its mirrored production pointer', async () => {
  const { env, db } = responsibilityDb();
  seedProject(db);
  seedSite(db, { host: 'cloudflare', productionDeploy: 'd1', cloudflareProduction: 'other' });
  seedDeploy(db);

  assert.equal(await recordSignal(env, 'p1', 's1', 'd1', 'availability', true, 'u1'), false);
  assert.equal(countSignals(db), 0);

  db.prepare('UPDATE sites SET cloudflare_production_deploy = ? WHERE id = ?').run('d1', 's1');
  assert.equal(await recordSignal(env, 'p1', 's1', 'd1', 'availability', true, 'u1'), true);
});

test('placeholder, not-ready, future and unsigned receipts are rejected atomically', async () => {
  const { env, db } = responsibilityDb();
  seedProject(db);
  seedSite(db, { productionDeploy: PLACEHOLDER_DEPLOY });
  assert.equal(await recordSignal(env, 'p1', 's1', PLACEHOLDER_DEPLOY, 'availability', true, 'u1'), false);

  db.prepare('UPDATE sites SET production_deploy = ?, state = ? WHERE id = ?').run('d1', 'allocating', 's1');
  seedDeploy(db);
  assert.equal(await recordSignal(env, 'p1', 's1', 'd1', 'availability', true, 'u1'), false);

  db.prepare('UPDATE sites SET state = ? WHERE id = ?').run('ready', 's1');
  assert.equal(await recordSignal(env, 'p1', 's1', 'd1', 'availability', true, ''), false);
  assert.equal(countSignals(db), 0);

  seedDeploy(db, { id: 'future', createdAt: Math.floor(Date.now() / 1000) + 3600 });
  db.prepare('UPDATE sites SET production_deploy = ? WHERE id = ?').run('future', 's1');
  assert.equal(await recordSignal(env, 'p1', 's1', 'future', 'availability', true, 'u1'), false);
  assert.equal(countSignals(db), 0);
});

test('missing signals are unknown', async () => {
  const { env, db } = responsibilityDb();
  seedProject(db);
  seedSite(db);
  seedDeploy(db);

  const read = await readSignals(env, 'p1', 's1', 'd1', Math.floor(Date.now() / 1000));
  assert.deepEqual(read.monitoring, { state: 'unknown', reason: 'availability_missing', observedAt: null });
  assert.deepEqual(read.recovery, { state: 'unknown', reason: 'restore_missing', observedAt: null });
});

test('a failed latest signal fails its group; a later ok signal wins', async () => {
  const { env, db } = responsibilityDb();
  seedProject(db);
  seedSite(db);
  seedDeploy(db);

  await recordSignal(env, 'p1', 's1', 'd1', 'availability', true, 'u1');
  await recordSignal(env, 'p1', 's1', 'd1', 'alert', false, 'u1');
  await recordSignal(env, 'p1', 's1', 'd1', 'restore', false, 'u1');

  const at = Math.floor(Date.now() / 1000);
  const failed = await readSignals(env, 'p1', 's1', 'd1', at);
  assert.equal(failed.monitoring.state, 'failed');
  assert.equal(failed.monitoring.reason, 'alert_failed');
  assert.equal(failed.recovery.state, 'failed');
  assert.equal(failed.recovery.reason, 'restore_failed');

  await recordSignal(env, 'p1', 's1', 'd1', 'alert', true, 'u1');
  await recordSignal(env, 'p1', 's1', 'd1', 'restore', true, 'u1');
  const recovered = await readSignals(env, 'p1', 's1', 'd1', at + 1);
  assert.equal(recovered.monitoring.state, 'recorded');
  assert.equal(recovered.recovery.state, 'recorded');
});

test('monitoring goes stale after 24h, recovery after 30 days', async () => {
  const { env, db } = responsibilityDb();
  seedProject(db);
  seedSite(db);
  seedDeploy(db);
  await recordSignal(env, 'p1', 's1', 'd1', 'availability', true, 'u1');
  await recordSignal(env, 'p1', 's1', 'd1', 'alert', true, 'u1');
  await recordSignal(env, 'p1', 's1', 'd1', 'restore', true, 'u1');

  const base = Math.floor(Date.now() / 1000);
  const dayOld = await readSignals(env, 'p1', 's1', 'd1', base + DAY + 60);
  assert.equal(dayOld.monitoring.state, 'stale');
  assert.equal(dayOld.monitoring.reason, 'availability_stale');
  assert.equal(dayOld.recovery.state, 'recorded');

  const monthOld = await readSignals(env, 'p1', 's1', 'd1', base + 30 * DAY + 60);
  assert.equal(monthOld.recovery.state, 'stale');
  assert.equal(monthOld.recovery.reason, 'restore_stale');
});

test('a receipt observed after the read time is not trusted', async () => {
  const { env, db } = responsibilityDb();
  seedProject(db);
  seedSite(db);
  seedDeploy(db);
  await recordSignal(env, 'p1', 's1', 'd1', 'availability', true, 'u1');
  await recordSignal(env, 'p1', 's1', 'd1', 'alert', true, 'u1');
  await recordSignal(env, 'p1', 's1', 'd1', 'restore', true, 'u1');

  const read = await readSignals(env, 'p1', 's1', 'd1', Math.floor(Date.now() / 1000) - 60);
  assert.equal(read.monitoring.state, 'unknown');
  assert.equal(read.monitoring.reason, 'availability_future');
  assert.equal(read.recovery.state, 'unknown');
  assert.equal(read.recovery.reason, 'restore_future');
});

test('signals belong to their release: another deploy reads as missing', async () => {
  const { env, db } = responsibilityDb();
  seedProject(db);
  seedSite(db);
  seedDeploy(db);
  await recordSignal(env, 'p1', 's1', 'd1', 'availability', true, 'u1');
  await recordSignal(env, 'p1', 's1', 'd1', 'alert', true, 'u1');
  await recordSignal(env, 'p1', 's1', 'd1', 'restore', true, 'u1');

  const read = await readSignals(env, 'p1', 's1', 'd2', Math.floor(Date.now() / 1000));
  assert.equal(read.monitoring.state, 'unknown');
  assert.equal(read.recovery.state, 'unknown');
});
