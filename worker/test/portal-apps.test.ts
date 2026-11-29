import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import {
  createArtifact,
  deployToPreview,
  getArtifact,
  invokePortalAppOperation,
  listArtifacts,
  promoteToProduction,
  restoreAppState,
  rollbackProduction,
  stageRelease,
  validateAdditiveMigrations,
  type AppRuntimeAdapter,
} from '../src/portalApps.ts';
import { recordMeterEvent, upsertBudgetPolicy } from '../src/meter.ts';
import { listJournal } from '../src/changePolicy.ts';
import type { GrantRule } from '../src/grants.ts';

function mockR2() {
  const store = new Map<string, Uint8Array>();
  return {
    store,
    async put(key: string, value: string | ArrayBuffer | Uint8Array) {
      const bytes =
        typeof value === 'string'
          ? new TextEncoder().encode(value)
          : value instanceof Uint8Array
            ? value
            : new Uint8Array(value);
      store.set(key, bytes);
    },
    async get(key: string) {
      const bytes = store.get(key);
      if (!bytes) return null;
      return {
        async arrayBuffer() {
          return bytes.slice().buffer;
        },
      };
    },
    async head(key: string) {
      return store.has(key) ? { size: store.get(key)!.byteLength } : null;
    },
  };
}

function fixture() {
  const sql = new DatabaseSync(':memory:');
  for (const file of readdirSync(new URL('../migrations/', import.meta.url)).filter((f) => f.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  }
  const DB = {
    prepare(query: string) {
      let values: any[] = [];
      const stmt = {
        bind(...args: any[]) { values = args; return stmt; },
        async first() { return sql.prepare(query).get(...values) ?? null; },
        async all() { return { results: sql.prepare(query).all(...values) }; },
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
  sql.exec(`
    INSERT INTO users(id,email,role,created_at,verified_at) VALUES
      ('owner-a','a@example.com','client',100,100),
      ('owner-b','b@example.com','client',100,100);
    INSERT INTO tenants(id,slug,name,owner_user_id,created_at,updated_at) VALUES
      ('ten_a','ten-a','Tenant A','owner-a',100,100),
      ('ten_b','ten-b','Tenant B','owner-b',100,100);
    INSERT INTO projects(id,slug,name,owner_user_id,tenant_id,created_at) VALUES
      ('proj-a','proj-a','Project A','owner-a','ten_a',100),
      ('proj-b','proj-b','Project B','owner-b','ten_b',100);
  `);
  const FILES = mockR2();
  return { sql, FILES, env: { DB, FILES } as any };
}

/** In-memory per-slot SQLite/KV runtime adapter proving slot isolation and allowNetworkEgress: false. */
function slotIsolatedAdapter() {
  const slotStores = new Map<string, Record<string, unknown>[]>();
  const calls: Array<{ storageKey: string; slot: string; operation: string; allowNetworkEgress: boolean }> = [];
  const adapter: AppRuntimeAdapter = {
    async invoke(req) {
      assert.equal(req.allowNetworkEgress, false, 'Portal apps must never receive direct network egress');
      calls.push({
        storageKey: req.storageKey,
        slot: req.slot,
        operation: req.operation,
        allowNetworkEgress: req.allowNetworkEgress,
      });
      const rows = slotStores.get(req.storageKey) ?? [];
      if (req.operation === 'create_item') {
        const next = [...rows, req.input as Record<string, unknown>];
        slotStores.set(req.storageKey, next);
        return { ok: true, data: { count: next.length, slot: req.slot }, durationMs: 3 };
      }
      if (req.operation === 'list_items') {
        return { ok: true, data: { items: rows, releaseId: req.releaseId }, durationMs: 2 };
      }
      if (req.operation === 'summarize') {
        return { ok: true, data: { total: rows.length, input: req.input }, durationMs: 4 };
      }
      return { ok: true, data: { echoed: req.input }, durationMs: 1 };
    },
  };
  return { adapter, slotStores, calls };
}

const FULL_ALLOW: GrantRule[] = [
  { operationPattern: '*', resourceSelector: '*', effect: 'allow', constraints: {} },
];

test('validateAdditiveMigrations allows expand-and-contract and rejects destructive SQL (B5)', () => {
  const ok = validateAdditiveMigrations([
    'CREATE TABLE items (id TEXT PRIMARY KEY, name TEXT NOT NULL)',
    'CREATE INDEX items_name ON items(name)',
    'ALTER TABLE items ADD COLUMN status TEXT DEFAULT "open"',
  ]);
  assert.equal(ok.ok, true);
  assert.equal(ok.errors.length, 0);

  const bad = validateAdditiveMigrations([
    'DROP TABLE items',
    'ALTER TABLE items DROP COLUMN status',
    'ALTER TABLE items RENAME TO old_items',
    'DELETE FROM items',
  ]);
  assert.equal(bad.ok, false);
  assert.equal(bad.errors.length, 4);
});

test('B1/B2: supports External/Adopted Targets without chassis and enforces internal-only Portal Apps', async () => {
  const { env } = fixture();
  const ext = await createArtifact(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    slug: 'client-hosted-site',
    name: 'Client Hosted Site',
    mode: 'external_target',
    manifest: { provider: 'client-cloud', productionBranch: 'main' },
  });
  assert.equal(ext.mode, 'external_target');
  assert.equal(ext.appKind, null);

  await assert.rejects(
    () =>
      createArtifact(env, {
        tenantId: 'ten_a',
        projectId: 'proj-a',
        slug: 'public-portal',
        name: 'Public Portal',
        mode: 'portal_app',
        appKind: 'web_ui',
        visibility: 'public',
      }),
    /unsupported_visibility/,
  );

  // External target cannot be invoked as a Portal App.
  const { adapter } = slotIsolatedAdapter();
  const res = await invokePortalAppOperation(env, {
    tenantId: 'ten_a',
    artifactId: ext.id,
    slot: 'production',
    operation: 'ping',
    resource: 'app:client-hosted-site',
    input: {},
    principalType: 'human',
    principalId: 'owner-a',
    callerGrants: FULL_ALLOW,
    runtimeAdapter: adapter,
  });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'not_portal_app');
});

test('Rule of Three #1 (web_ui CRUD tracker): isolated preview/prod slots, R2 snapshot, additive v2 & rollback', async () => {
  const { sql, env } = fixture();
  const { adapter, slotStores } = slotIsolatedAdapter();

  const tracker = await createArtifact(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    slug: 'internal-tracker',
    name: 'Internal Work Tracker',
    mode: 'portal_app',
    appKind: 'web_ui',
  });

  // Destructive migration rejected at stage time.
  await assert.rejects(
    () =>
      stageRelease(env, {
        tenantId: 'ten_a',
        artifactId: tracker.id,
        schemaMigrations: ['DROP TABLE records'],
      }),
    /destructive_migration/,
  );

  const rel1 = await stageRelease(env, {
    tenantId: 'ten_a',
    artifactId: tracker.id,
    sourceSha: 'sha111',
    bundleCode: 'export default { fetch() {} };',
    schemaMigrations: ['CREATE TABLE records (id TEXT PRIMARY KEY, label TEXT)'],
    operations: [
      { name: 'create_item', effect: 'write-internal' },
      { name: 'list_items', effect: 'read' },
    ],
    createdBy: 'owner-a',
  });
  assert.equal(rel1.version, 1);
  assert.ok(rel1.bundleR2Key?.includes('/v1.js'));

  await deployToPreview(env, { tenantId: 'ten_a', artifactId: tracker.id, releaseId: rel1.id, actorId: 'owner-a' });
  await promoteToProduction(env, { tenantId: 'ten_a', artifactId: tracker.id, releaseId: rel1.id, actorId: 'owner-a' });

  // Preview writes MUST NOT touch production slot storage.
  await invokePortalAppOperation(env, {
    tenantId: 'ten_a',
    artifactId: tracker.id,
    slot: 'preview',
    operation: 'create_item',
    resource: 'tracker/items',
    input: { title: 'Preview-only draft' },
    principalType: 'human',
    principalId: 'owner-a',
    callerGrants: FULL_ALLOW,
    runtimeAdapter: adapter,
  });

  const prodList = await invokePortalAppOperation(env, {
    tenantId: 'ten_a',
    artifactId: tracker.id,
    slot: 'production',
    operation: 'list_items',
    resource: 'tracker/items',
    input: {},
    principalType: 'human',
    principalId: 'owner-a',
    callerGrants: FULL_ALLOW,
    runtimeAdapter: adapter,
  });
  assert.equal(prodList.ok, true);
  assert.deepEqual((prodList.data as any).items, []);
  assert.equal(slotStores.get(`ten_a:${tracker.id}:preview`)?.length, 1);

  // Stage v2 additive migration and promote with pre-migration SQLite snapshot to R2.
  const rel2 = await stageRelease(env, {
    tenantId: 'ten_a',
    artifactId: tracker.id,
    sourceSha: 'sha222',
    schemaMigrations: ['ALTER TABLE records ADD COLUMN priority INTEGER DEFAULT 0'],
    operations: [
      { name: 'create_item', effect: 'write-internal' },
      { name: 'list_items', effect: 'read' },
    ],
    createdBy: 'owner-a',
  });
  assert.equal(rel2.version, 2);

  const preSnap = new TextEncoder().encode('SQLITE-PRE-V2-DUMP');
  const promoted = await promoteToProduction(env, {
    tenantId: 'ten_a',
    artifactId: tracker.id,
    releaseId: rel2.id,
    actorId: 'owner-a',
    preMigrationSnapshot: preSnap,
  });
  assert.equal(promoted.previousReleaseId, rel1.id);
  assert.ok(promoted.snapshotKey);

  // One-step rollback returns to rel1 and yields the snapshot key; cross-tenant restore fails.
  const rolled = await rollbackProduction(env, { tenantId: 'ten_a', artifactId: tracker.id, actorId: 'owner-a' });
  assert.equal(rolled.fromReleaseId, rel2.id);
  assert.equal(rolled.toReleaseId, rel1.id);
  assert.equal(rolled.snapshotKey, promoted.snapshotKey);

  const restored = await restoreAppState(env, { tenantId: 'ten_a', artifactId: tracker.id, snapshotKey: rolled.snapshotKey! });
  assert.equal(new TextDecoder().decode(restored!), 'SQLITE-PRE-V2-DUMP');
  assert.equal(
    await restoreAppState(env, { tenantId: 'ten_b', artifactId: tracker.id, snapshotKey: rolled.snapshotKey! }),
    null,
  );

  // Audit logs + journal + meter events recorded.
  const opsCount = (sql.prepare(`SELECT COUNT(*) AS n FROM operation_logs WHERE target_kind = 'portal_app'`).get() as any).n;
  assert.equal(opsCount, 2);
  const journal = await listJournal(env, 'artifact', tracker.id);
  assert.ok(journal.length >= 5);
});

test('Rule of Three #2 (api app) & #3 (bot app): B4 grant intersection, A1 tenant isolation, and I2 serving budget split', async () => {
  const { env } = fixture();
  const { adapter } = slotIsolatedAdapter();

  const metricsApi = await createArtifact(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    slug: 'metrics-api',
    name: 'Internal Metrics API',
    mode: 'portal_app',
    appKind: 'api',
  });
  const opsBot = await createArtifact(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    slug: 'ops-intake-bot',
    name: 'Internal Ops Bot',
    mode: 'portal_app',
    appKind: 'bot',
  });
  assert.equal((await listArtifacts(env, 'ten_a', 'proj-a')).length, 2);
  assert.equal(await getArtifact(env, 'ten_b', metricsApi.id), null);

  const apiRel = await stageRelease(env, {
    tenantId: 'ten_a',
    artifactId: metricsApi.id,
    operations: [
      { name: 'summarize', effect: 'read' },
      { name: 'create_item', effect: 'write-internal' },
    ],
  });
  await promoteToProduction(env, { tenantId: 'ten_a', artifactId: metricsApi.id, releaseId: apiRel.id, actorId: 'owner-a' });

  const botRel = await stageRelease(env, {
    tenantId: 'ten_a',
    artifactId: opsBot.id,
    operations: [{ name: 'handle_signal', effect: 'write-internal' }],
  });
  await promoteToProduction(env, { tenantId: 'ten_a', artifactId: opsBot.id, releaseId: botRel.id, actorId: 'owner-a' });

  // B4: toolGrants ∩ callerGrants — app only allows app:summarize, so even a '*' caller cannot invoke app:create_item through this shared tool grant.
  const narrowToolGrants: GrantRule[] = [
    { operationPattern: 'app:summarize', resourceSelector: 'metrics/*', effect: 'allow', constraints: {} },
  ];
  const deniedWrite = await invokePortalAppOperation(env, {
    tenantId: 'ten_a',
    artifactId: metricsApi.id,
    slot: 'production',
    operation: 'create_item',
    resource: 'metrics/daily',
    input: {},
    principalType: 'app',
    principalId: opsBot.id,
    callerGrants: FULL_ALLOW,
    appDeclaredGrants: narrowToolGrants,
    runtimeAdapter: adapter,
  });
  assert.equal(deniedWrite.ok, false);
  assert.match(deniedWrite.error ?? '', /^forbidden:/);

  // I2: Exhaust the project's VARIABLE budget to 100% — deterministic serving Portal Apps MUST STILL SERVE!
  await upsertBudgetPolicy(env, {
    scopeType: 'project',
    scopeId: 'proj-a',
    costClass: 'variable',
    period: 'monthly',
    limitCents: 100,
    onLimit: 'pause',
  });
  await recordMeterEvent(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    category: 'model_tokens',
    units: 1000,
    costMicroUsd: 2_000_000, // $2.00 > $1.00 variable cap
  });

  const allowedRead = await invokePortalAppOperation(env, {
    tenantId: 'ten_a',
    artifactId: metricsApi.id,
    slot: 'production',
    operation: 'summarize',
    resource: 'metrics/daily',
    input: { range: '7d' },
    principalType: 'app',
    principalId: opsBot.id,
    callerGrants: FULL_ALLOW,
    appDeclaredGrants: narrowToolGrants,
    runtimeAdapter: adapter,
  });
  assert.equal(allowedRead.ok, true);

  // Cross-tenant invocation on opsBot fails closed.
  const crossTenant = await invokePortalAppOperation(env, {
    tenantId: 'ten_b',
    artifactId: opsBot.id,
    slot: 'production',
    operation: 'handle_signal',
    resource: 'bot/inbox',
    input: { msg: 'hi' },
    principalType: 'human',
    principalId: 'owner-b',
    callerGrants: FULL_ALLOW,
    runtimeAdapter: adapter,
  });
  assert.equal(crossTenant.ok, false);
  assert.equal(crossTenant.error, 'not_found:artifact');
});
