import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import {
  batchDecideInbox,
  exportTenantData,
  getCrossTenantAppsView,
  getCrossTenantOpsView,
  listApprovalInbox,
  offboardTenant,
} from '../src/opsAndInbox.ts';
import { proposeContext } from '../src/context.ts';
import { bindConnector, invokeConnectorOperation, registerConnector } from '../src/connectors.ts';
import { executeAutomationRun, instantiateAutomationTemplate } from '../src/automations.ts';
import { createArtifact, promoteToProduction, stageRelease } from '../src/portalApps.ts';
import { recordConnectorHealthCheck } from '../src/connectorCatalog.ts';
import { evaluateBreakers, recordMeterEvent, upsertBudgetPolicy } from '../src/meter.ts';
import { mintNodeToken, revokeNodeToken } from '../src/nodeAuth.ts';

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
  const r2 = new Map<string, Uint8Array>();
  const FILES = {
    async put(k: string, v: string | Uint8Array) {
      r2.set(k, typeof v === 'string' ? new TextEncoder().encode(v) : v);
    },
    async get(k: string) {
      const b = r2.get(k);
      return b ? { async arrayBuffer() { return b.slice().buffer; } } : null;
    },
    async delete(k: string) {
      r2.delete(k);
    },
  };
  sql.exec(`
    INSERT INTO users(id,email,role,created_at,verified_at) VALUES ('owner-a','a@example.com','client',100,100);
    INSERT INTO tenants(id,slug,name,owner_user_id,created_at,updated_at) VALUES ('ten_a','ten-a','Tenant A','owner-a',100,100);
    INSERT INTO projects(id,slug,name,owner_user_id,tenant_id,repo,created_at) VALUES ('proj-a','proj-a','Project A','owner-a','ten_a','org/repo-a',100);
    INSERT INTO tickets(id,user_id,project_id,title,status,proposed,proposal_source,created_at,updated_at)
      VALUES (1,'owner-a','proj-a','Proposed fix','new',1,'automation',100,100);
  `);
  return { sql, r2, env: { DB, FILES, SECRETS_MASTER_KEY: 'k1:phase5-ops-key' } as any };
}

test('K3 unified approval inbox aggregates across all primitives and processes batch decisions', async () => {
  const { env } = fixture();

  // 1) proposed_ticket already seeded (#1)
  // 2) context_proposal
  const ctx = await proposeContext(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    kind: 'rule',
    title: 'Inbox rule',
    body: 'Keep PR diffs small and focused.',
  });

  // 3) queued_write
  const connId = await registerConnector(env, {
    tenantId: 'ten_a',
    slug: 'notify-api',
    name: 'Notify API',
    authKind: 'bearer',
    baseUrl: 'https://api.notify.example',
    definition: { allowedHosts: ['api.notify.example'], operations: [{ name: 'send', method: 'POST', pathTemplate: '/send', effect: 'write-external' }] },
  });
  const bindId = await bindConnector(env, { tenantId: 'ten_a', projectId: 'proj-a', connectorId: connId, label: 'Main', secrets: { token: 't1' } });
  const queued = await invokeConnectorOperation(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    bindingId: bindId,
    operation: 'send',
    resource: 'notify:1',
    principalType: 'human',
    principalId: 'owner-a',
    callerGrants: [{ operationPattern: '*', resourceSelector: '*', effect: 'allow', constraints: {} }],
  });
  assert.equal(queued.status, 'queued');

  // 4) automation_approval
  const auto = await instantiateAutomationTemplate(env, { tenantId: 'ten_a', projectId: 'proj-a', templateSlug: 'periodic-digest' });
  const paused = await executeAutomationRun(env, {
    tenantId: 'ten_a',
    automationId: auto.id,
    event: { tenantId: 'ten_a', projectId: 'proj-a', source: 'schedule', eventType: 'digest.due', trustTier: 'trusted', payload: {} },
  });
  assert.equal(paused.status, 'waiting_approval');

  const inbox = await listApprovalInbox(env, 'ten_a');
  assert.equal(inbox.length, 4);
  assert.deepEqual(new Set(inbox.map((i) => i.kind)), new Set(['proposed_ticket', 'context_proposal', 'queued_write', 'automation_approval']));

  const mockFetch = (async () => new Response(JSON.stringify({ sent: true }), { status: 200 })) as unknown as typeof fetch;
  const batch = await batchDecideInbox(env, {
    tenantId: 'ten_a',
    actorId: 'owner-a',
    decision: 'approve',
    items: inbox.map((i) => ({ kind: i.kind, id: i.id })),
    fetchImpl: mockFetch,
  });
  assert.ok(batch.every((r) => r.ok));
  assert.equal((await listApprovalInbox(env, 'ten_a')).length, 0);
});

test('A5 tenant export includes code/snapshot pointers (zero secrets) and offboardTenant wipes tenant + R2 artifacts', async () => {
  const { sql, r2, env } = fixture();
  const app = await createArtifact(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    slug: 'export-app',
    name: 'Export App',
    mode: 'portal_app',
    appKind: 'web_ui',
  });
  const rel = await stageRelease(env, {
    tenantId: 'ten_a',
    artifactId: app.id,
    bundleCode: 'export default {}',
    operations: [{ name: 'ping', effect: 'read' }],
  });
  await promoteToProduction(env, {
    tenantId: 'ten_a',
    artifactId: app.id,
    releaseId: rel.id,
    actorId: 'owner-a',
    preMigrationSnapshot: new TextEncoder().encode('SQLITE-SNAP'),
  });
  assert.equal(r2.size, 2);

  const exported = await exportTenantData(env, 'ten_a');
  assert.equal(exported.artifacts.length, 1);
  assert.equal(exported.releases.length, 1);
  assert.equal((exported.projects[0] as any).repo, 'org/repo-a');
  assert.equal(JSON.stringify(exported).includes('phase5-ops-key'), false);

  await assert.rejects(
    () => offboardTenant(env, { tenantId: 'ten_a', actorId: 'owner-a', confirmTenantId: 'wrong' }),
    /confirmation_mismatch/,
  );

  const off = await offboardTenant(env, { tenantId: 'ten_a', actorId: 'owner-a', confirmTenantId: 'ten_a' });
  assert.equal(off.deleted, true);
  assert.equal(off.deletedR2Keys.length, 2);
  assert.equal(r2.size, 0);
  assert.equal((sql.prepare(`SELECT COUNT(*) AS n FROM tenants WHERE id = 'ten_a'`).get() as any).n, 0);
  assert.equal((sql.prepare(`SELECT COUNT(*) AS n FROM artifacts WHERE tenant_id = 'ten_a'`).get() as any).n, 0);
});

test('L2 cross-tenant ops health view aggregates unhealthy connectors, open breakers, and review queue', async () => {
  const { env } = fixture();
  const connId = await registerConnector(env, {
    tenantId: 'ten_a',
    slug: 'ops-conn',
    name: 'Ops Conn',
    authKind: 'bearer',
    baseUrl: 'https://api.ops.example',
    definition: { allowedHosts: ['api.ops.example'], operations: [{ name: 'ping', method: 'GET', pathTemplate: '/ping', effect: 'read' }] },
  });
  const bindId = await bindConnector(env, { tenantId: 'ten_a', projectId: 'proj-a', connectorId: connId, label: 'Main', secrets: { token: 't' } });
  await recordConnectorHealthCheck(env, { tenantId: 'ten_a', projectId: 'proj-a', bindingId: bindId, ok: false, authExpired: true, error: 'expired' });
  await evaluateBreakers(env, { scopeType: 'project', scopeId: 'proj-a', cycleCount: 10, maxCycles: 5 });

  const ops = await getCrossTenantOpsView(env);
  assert.equal(ops.unhealthyConnectors.length, 1);
  assert.equal(ops.openBreakers.length, 1);
  assert.equal(typeof ops.reviewQueue.ticketsInReview, 'number');
  assert.equal(ops.runnerHealth.registeredNodes, 0);
  assert.deepEqual(ops.budgetHits, []);
});

test('L2 ops health summarizes registered nodes, active ntk tokens, and current budget hits', async () => {
  const { sql, env } = fixture();
  const t = Math.floor(Date.now() / 1000);
  sql.prepare(
    `INSERT INTO nodes (id, hostname, os, capabilities, executors, slugs, slots, version, draining, last_seen_at, created_at)
     VALUES ('mac-a', 'mac-a', 'macos', '[]', '["dsh"]', '["proj-a"]', 1, 'test', 0, ?, ?)`,
  ).run(t, t - 100);

  const active = await mintNodeToken(env, { nodeId: 'mac-a', tenantId: 'ten_a', projectIds: ['proj-a'], label: 'active' });
  assert.ok(active.token.startsWith('ntk_'));
  const revoked = await mintNodeToken(env, { nodeId: 'mac-a', tenantId: 'ten_a', label: 'revoked' });
  await revokeNodeToken(env, revoked.id);
  await mintNodeToken(env, { nodeId: 'mac-a', tenantId: 'ten_a', label: 'expired', expiresAt: t - 10 });

  await upsertBudgetPolicy(env, {
    id: 'bp-hit',
    scopeType: 'tenant',
    scopeId: 'ten_a',
    costClass: 'variable',
    period: 'total',
    limitCents: 5,
    onLimit: 'pause',
  });
  await upsertBudgetPolicy(env, {
    id: 'bp-miss',
    scopeType: 'tenant',
    scopeId: 'ten_a',
    costClass: 'serving',
    period: 'total',
    limitCents: 500,
    onLimit: 'notify',
  });
  await recordMeterEvent(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    category: 'connector_call',
    units: 1,
    costMicroUsd: 50_000,
  });

  const ops = await getCrossTenantOpsView(env);
  assert.equal(ops.runnerHealth.registeredNodes, 1);
  assert.equal(ops.runnerHealth.nodes.active, 1);
  assert.equal(ops.runnerHealth.tokens.total, 3);
  assert.equal(ops.runnerHealth.tokens.active, 1);
  assert.equal(ops.runnerHealth.tokens.expired, 1);
  assert.equal(ops.runnerHealth.tokens.revoked, 1);
  assert.equal(ops.runnerHealth.activeNodeTokens, 1);

  assert.equal(ops.budgetHits.length, 1);
  assert.equal(ops.budgetHits[0].id, 'bp-hit');
  assert.equal(ops.budgetHits[0].spentCents, 5);
  assert.equal(ops.budgetHits[0].limitCents, 5);
  assert.equal(ops.budgetHits[0].onLimit, 'pause');
});

test('L2 runner health tolerates minimal databases without fleet tables', async () => {
  const { sql, env } = fixture();
  sql.exec(`DROP TABLE node_tokens; DROP TABLE nodes;`);
  const ops = await getCrossTenantOpsView(env);
  assert.equal(ops.runnerHealth.nodesAvailable, false);
  assert.equal(ops.runnerHealth.tokensAvailable, false);
  assert.equal(ops.runnerHealth.registeredNodes, 0);
  assert.equal(ops.runnerHealth.activeNodeTokens, 0);
  assert.equal(ops.runnerHealth.nodes.registered, 0);
  assert.equal(ops.runnerHealth.tokens.total, 0);
});

test('cross-client apps read external target release provenance as the release stage', async () => {
  const { sql, env } = fixture();
  const artifact = await createArtifact(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    slug: 'client-crm',
    name: 'Client CRM',
    mode: 'external_target',
  });
  const release = await stageRelease(env, { tenantId: 'ten_a', artifactId: artifact.id, operations: [] });
  await promoteToProduction(env, { tenantId: 'ten_a', artifactId: artifact.id, releaseId: release.id });
  const paused = await createArtifact(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    slug: 'paused-crm',
    name: 'Paused CRM',
    mode: 'external_target',
  });
  const pausedRelease = await stageRelease(env, { tenantId: 'ten_a', artifactId: paused.id, operations: [] });
  await promoteToProduction(env, { tenantId: 'ten_a', artifactId: paused.id, releaseId: pausedRelease.id });
  sql.prepare(`UPDATE artifacts SET status = 'paused' WHERE id = ?`).run(paused.id);

  const view = await getCrossTenantAppsView(env);
  const project = view.clients.find((client) => client.tenantId === 'ten_a')?.projects.find((row) => row.projectId === 'proj-a');
  const app = project?.apps.find((row) => row.id === artifact.id);
  assert.equal(app?.runtime, 'external');
  assert.equal(app?.releaseStage, 'production');
  assert.equal(app?.live, true);
  const pausedApp = project?.apps.find((row) => row.id === paused.id);
  assert.equal(pausedApp?.releaseStage, 'production');
  assert.equal(pausedApp?.live, false);
  assert.equal(view.totals.live, 1);
});

test('cross-client apps never guesses one of several tenants owned by the same person', async () => {
  const { sql, env } = fixture();
  sql.exec(`
    INSERT INTO tenants(id,slug,name,owner_user_id,created_at,updated_at) VALUES
      ('ten_x','ten-x','Tenant X','owner-a',100,100);
    INSERT INTO products(id,slug,name,is_default,factory_enabled,owner_tenant_id,created_by,created_at,updated_at) VALUES
      ('prod-x','prod-x','Product X',0,1,NULL,'owner-a',100,100);
    INSERT INTO projects(id,slug,name,owner_user_id,tenant_id,product_id,created_at) VALUES
      ('proj-x','proj-x','Project X','owner-a',NULL,'prod-x',100);
  `);

  const view = await getCrossTenantAppsView(env);
  const tenantA = view.clients.find((client) => client.tenantId === 'ten_a');
  const tenantX = view.clients.find((client) => client.tenantId === 'ten_x');
  assert.ok(!tenantA?.projects.some((project) => project.projectId === 'proj-x'));
  assert.ok(!tenantX?.projects.some((project) => project.projectId === 'proj-x'));
  const ownerClient = view.clients.find((client) => client.projects.some((project) => project.projectId === 'proj-x'));
  assert.equal(ownerClient?.tenantId, null);
  assert.equal(ownerClient?.ownerUserId, 'owner-a');
});
