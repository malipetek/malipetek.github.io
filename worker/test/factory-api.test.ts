import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { factoryApi } from '../src/factoryApi.ts';
import { registerIngressEndpoint } from '../src/connectors.ts';
import { CLIENT_TOOLS, OWNER_TOOLS, callClientTool } from '../src/clientTools.ts';
import { sealProjectSecret } from '../src/projectAccess.ts';
import { seal as sealToken } from '../src/cfaccess.ts';
import { encoder, sha256 } from '../src/shared.ts';

async function hmacHex(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(body));
  return 'sha256=' + [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function fixture() {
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
  const future = Math.floor(Date.now() / 1000) + 3600;
  sql.exec(`
    INSERT INTO users(id,email,name,role,created_at,verified_at) VALUES
      ('owner-a','a@example.com','Alice Owner','client',100,100),
      ('owner-b','b@example.com','Bob Owner','client',100,100),
      ('ops-admin','ops@example.com','Ops Admin','admin',100,100);
    INSERT INTO tenants(id,slug,name,owner_user_id,created_at,updated_at) VALUES
      ('ten_a','ten-a','Tenant A','owner-a',100,100),
      ('ten_b','ten-b','Tenant B','owner-b',100,100);
    INSERT INTO tenant_memberships(tenant_id,user_id,role_id,created_at) VALUES
      ('ten_a','owner-a','role_default_owner',100),
      ('ten_b','owner-b','role_default_owner',100);
    INSERT INTO projects(id,slug,name,owner_user_id,tenant_id,created_at) VALUES
      ('proj-a','proj-a','Project A','owner-a','ten_a',100),
      ('proj-b','proj-b','Project B','owner-b','ten_b',100);
  `);
  sql.prepare(`INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES (?,?,?,100)`).run(await sha256('tok-a'), 'owner-a', future);
  sql.prepare(`INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES (?,?,?,100)`).run(await sha256('tok-b'), 'owner-b', future);
  sql.prepare(`INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES (?,?,?,100)`).run(await sha256('tok-admin'), 'ops-admin', future);

  const r2 = new Map<string, Uint8Array>();
  const FILES = {
    async put(key: string, value: string | Uint8Array) {
      r2.set(key, typeof value === 'string' ? new TextEncoder().encode(value) : value);
    },
    async get(key: string) {
      const bytes = r2.get(key);
      return bytes ? { async arrayBuffer() { return bytes.slice().buffer; } } : null;
    },
    async delete(key: string) { r2.delete(key); },
  };
  const state = new Map<string, unknown>();
  const stateStub = {
    async exportState() {
      return new TextEncoder().encode(JSON.stringify({ version: 1, rows: [...state.entries()].map(([key, value]) => ({ key, value })) }));
    },
    async importState() {},
    async setStateValue(key: string, value: unknown) { state.set(key, value); return { ok: true }; },
    async getStateValue(key: string) { return state.get(key) ?? null; },
    async deleteStateValue(key: string) { return { deleted: state.delete(key) }; },
  };
  const APP_STATE = { idFromName: (name: string) => name, get: () => stateStub };
  const TENANT_WORKERS = {
    get(_id: string, getCode: () => unknown) {
      getCode();
      return {
        getEntrypoint: () => ({
          async fetch(request: Request) {
            const payload = (await request.json().catch(() => ({}))) as { operation?: string; input?: unknown };
            return Response.json({ ok: true, data: { operation: payload.operation ?? 'run', input: payload.input ?? null } });
          },
        }),
      };
    },
  };
  const env = { DB, FILES, APP_STATE, TENANT_WORKERS, SECRETS_MASTER_KEY: 'k1:phase2-factory-api-test-key' } as any;
  const req = (method: string, path: string, token?: string, body?: unknown) =>
    factoryApi.request(
      path,
      {
        method,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      },
      env,
    );
  return { sql, env, req };
}

test('factoryApi enforces session auth and cross-tenant zero-ambient-authority grants', async () => {
  const { req } = await fixture();
  assert.equal((await req('GET', '/factory/tenants/ten_a/artifacts')).status, 401);
  // Tenant B owner has zero grants on Tenant A -> 403!
  assert.equal((await req('GET', '/factory/tenants/ten_a/artifacts', 'tok-b')).status, 403);
  assert.equal((await req('GET', '/factory/tenants/ten_a/artifacts', 'tok-a')).status, 200);
});

test('factoryApi /factory/ops/apps is a super-admin cross-client app directory', async () => {
  const { sql, req } = await fixture();
  const nowSec = Math.floor(Date.now() / 1000);
  sql.exec(`
    INSERT INTO products(id,slug,name,is_default,factory_enabled,owner_tenant_id,main_project_id,created_by,created_at,updated_at) VALUES
      ('prod-a','prod-a',NULL,1,0,'ten_a','proj-a','owner-a',100,100),
      ('prod-b','prod-b','Beta Product',0,1,'ten_b','proj-b','owner-b',100,100),
      ('prod-d','prod-d','Alpha Helper',0,1,'ten_b',NULL,'owner-b',100,100);
    UPDATE projects SET product_id = 'prod-a' WHERE id = 'proj-a';
    UPDATE projects SET product_id = 'prod-b' WHERE id = 'proj-b';
    INSERT INTO projects(id,slug,name,owner_user_id,tenant_id,created_at) VALUES
      ('proj-c','proj-c','Project C','owner-b','ten_b',100);
    INSERT INTO projects(id,slug,name,owner_user_id,tenant_id,product_id,created_at) VALUES
      ('proj-d','proj-d','Project D','owner-b',NULL,'prod-d',100),
      ('proj-e','proj-e','Project E','owner-b',NULL,'prod-b',100);
    UPDATE products SET main_project_id = 'proj-d' WHERE id = 'prod-d';
    INSERT INTO artifacts(id,tenant_id,project_id,slug,name,mode,app_kind,manifest_json,preview_release_id,production_release_id,chassis_version,status,created_at,updated_at) VALUES
      ('art-crm','ten_a','proj-a','crmapp','CRM row name','external_target',NULL,'{"name":"CRM","token":"secret-value"}',NULL,NULL,'none','active',100,200),
      ('art-notes','ten_a','proj-a','notes','Notes row name','portal_app','web_ui','{}','rel-preview','rel-prod','v1','active',100,150),
      ('art-c','ten_b','proj-c','helper-c','Helper C','portal_app','web_ui','{}',NULL,NULL,'v1','active',100,140),
      ('art-e','ten_b','proj-e','helper-e','Helper E','portal_app','web_ui','{}',NULL,'rel-e-prod','v1','active',100,130);
    INSERT INTO automations(id,tenant_id,project_id,slug,name,trigger_source,trigger_event_type,enabled,created_at,updated_at) VALUES
      ('auto-1','ten_a','proj-a','auto-1','Auto 1','schedule','digest.due',1,100,100),
      ('auto-2','ten_a','proj-a','auto-2','Auto 2','schedule','digest.due',0,100,100);
    INSERT INTO connectors(id,tenant_id,slug,name,auth_kind,created_at,updated_at) VALUES
      ('conn-a','ten_a','conn-a','Connector A','none',100,100);
    INSERT INTO connector_bindings(id,tenant_id,project_id,connector_id,label,created_at,updated_at) VALUES
      ('bind-a','ten_a','proj-a','conn-a','Binding A',100,100);
    INSERT INTO queued_writes(id,tenant_id,project_id,binding_id,operation,resource,principal_type,principal_id,created_at) VALUES
      ('qw-1','ten_a','proj-a','bind-a','create','customer','human','owner-a',100),
      ('qw-2','ten_a','proj-a','bind-a','update','customer','human','owner-a',100);
    UPDATE queued_writes SET status = 'executed' WHERE id = 'qw-2';
    INSERT INTO tickets(id,user_id,project_id,title,status,proposed,created_at,updated_at) VALUES
      (91,'owner-a','proj-a','Proposed app change','new',1,100,100);
    INSERT INTO automation_runs(id,automation_id,tenant_id,project_id,status,started_at) VALUES
      ('run-wait','auto-1','ten_a','proj-a','waiting_approval',100);
    INSERT INTO context_items(id,tenant_id,project_id,kind,title,body,status,created_at,updated_at) VALUES
      ('ctx-wait','ten_a','proj-a','rule','Waiting rule','Ask before external writes.','proposed',100,100);
    INSERT INTO templates(id,author_tenant_id,slug,name,created_at,updated_at) VALUES
      ('tpl-a','ten_a','tpl-a','Template A',100,100);
    INSERT INTO template_instances(id,template_id,tenant_id,project_id,installed_version,created_at,updated_at) VALUES
      ('tpl-inst-a','tpl-a','ten_a','proj-a',1,100,100);
    INSERT INTO template_updates(id,instance_id,tenant_id,from_version,to_version,created_at) VALUES
      ('tpl-upd-a','tpl-inst-a','ten_a',1,2,100);
    UPDATE projects SET deploy_target = '{broken' WHERE id = 'proj-b';
  `);
  const target = {
    provider: 'everyapp',
    kind: 'app',
    gatewayDomain: 'apps.client.example',
    appId: 'crmapp',
    productionBranch: 'main',
    connectionId: 42,
    accountId: 'a'.repeat(32),
    access: 'on',
    adopted: true,
    builds: 'fleet',
  };
  sql.prepare('UPDATE projects SET deploy_target = ? WHERE id = ?').run(JSON.stringify(target), 'proj-a');
  const report = {
    probedAt: nowSec,
    source: 'status',
    gatewayUrl: 'https://apps.client.example',
    gatewayOwner: 'claimed',
    release: 'ok',
    access: true,
    tls: 'ready',
    health: true,
    apps: [{ id: 'crmapp', status: 'live', publicRoutes: [], setup: { ready: true, unmet: [], settings: [], features: [] } }],
    fixes: [],
    next: [],
  };
  sql.prepare('INSERT INTO project_integration_checks(project_id,integration,ok,detail,checked_at) VALUES (?,?,?,?,?)')
    .run('proj-a', 'everyapp', 1, JSON.stringify(report), nowSec);

  assert.equal((await req('GET', '/factory/ops/apps')).status, 401);
  assert.equal((await req('GET', '/factory/ops/apps', 'tok-a')).status, 403);
  const res = await req('GET', '/factory/ops/apps', 'tok-admin');
  assert.equal(res.status, 200);
  const body = (await res.json()) as any;
  assert.equal(typeof body.checkedAt, 'number');
  assert.deepEqual(body.totals, { clients: 2, products: 4, projects: 5, apps: 4, live: 3, pendingApprovals: 5 });

  const tenantA = body.clients.find((client: any) => client.tenantId === 'ten_a');
  assert.equal(tenantA.name, 'Tenant A');
  assert.equal(tenantA.ownerUserId, 'owner-a');
  assert.equal(tenantA.projects.length, 1);
  const projectA = tenantA.projects[0];
  assert.equal(projectA.projectId, 'proj-a');
  assert.equal(projectA.projectName, 'Project A');
  assert.equal(projectA.factoryEnabled, false);
  assert.equal(projectA.runtime, 'everyapp');
  assert.equal(projectA.everyapp.gatewayDomain, 'apps.client.example');
  assert.equal(projectA.everyapp.appId, 'crmapp');
  assert.equal(projectA.everyapp.verdict, 'ok');
  assert.equal(projectA.everyapp.stale, false);
  assert.deepEqual(projectA.everyapp.reasons, []);
  assert.deepEqual(projectA.automations, { total: 2, enabled: 1 });
  assert.equal(projectA.pendingApprovals, 5);
  assert.equal(projectA.apps.length, 2);
  assert.deepEqual(projectA.apps[0], {
    id: 'art-crm',
    slug: 'crmapp',
    name: 'CRM row name',
    mode: 'external_target',
    runtime: 'everyapp',
    releaseStage: 'live',
    live: true,
    appKind: null,
    status: 'active',
    previewReleaseId: null,
    productionReleaseId: null,
    chassisVersion: 'none',
    updatedAt: 200,
  });
  assert.equal(projectA.apps[1].name, 'Notes row name');
  assert.equal(projectA.apps[1].runtime, 'portal');
  assert.equal(projectA.apps[1].releaseStage, 'production');
  assert.equal(projectA.apps[1].live, true);

  assert.equal(tenantA.products.length, 1);
  const productA = tenantA.products[0];
  assert.equal(productA.productId, 'prod-a');
  assert.equal(productA.name, 'Project A');
  assert.equal(productA.isDefault, true);
  assert.equal(productA.factoryEnabled, false);
  assert.equal(productA.mainProjectId, 'proj-a');
  assert.deepEqual(productA.projects.map((project: any) => project.projectId), ['proj-a']);
  assert.equal(productA.projects[0].isMain, true);
  assert.deepEqual(productA.totals, { apps: 2, live: 2, pendingApprovals: 5 });
  assert.equal(productA.apps.length, 2);
  assert.equal(productA.apps[0].projectId, 'proj-a');
  assert.equal(productA.apps[0].projectName, 'Project A');
  assert.equal(productA.apps[1].projectId, 'proj-a');

  const tenantB = body.clients.find((client: any) => client.tenantId === 'ten_b');
  assert.deepEqual(tenantB.projects.map((project: any) => project.projectId), ['proj-b', 'proj-c', 'proj-d', 'proj-e']);
  assert.equal(tenantB.projects[0].factoryEnabled, true);
  assert.equal(tenantB.projects[0].runtime, null);
  assert.equal(tenantB.projects[0].everyapp, null);
  assert.deepEqual(tenantB.projects[0].apps, []);
  assert.equal(tenantB.projects[1].factoryEnabled, false);
  assert.equal(tenantB.projects[1].apps.length, 1);
  assert.equal(tenantB.projects[2].factoryEnabled, true);
  assert.deepEqual(tenantB.projects[2].apps, []);
  assert.equal(tenantB.projects[3].factoryEnabled, true);
  assert.equal(tenantB.projects[3].apps.length, 1);

  assert.deepEqual(tenantB.products.map((product: any) => product.productId), ['prod-d', 'prod-b', null]);
  const [alphaHelper, betaProduct, syntheticProduct] = tenantB.products;
  assert.equal(alphaHelper.name, 'Alpha Helper');
  assert.equal(alphaHelper.isDefault, false);
  assert.equal(alphaHelper.factoryEnabled, true);
  assert.equal(alphaHelper.mainProjectId, 'proj-d');
  assert.deepEqual(alphaHelper.projects.map((project: any) => project.projectId), ['proj-d']);
  assert.equal(alphaHelper.projects[0].isMain, true);
  assert.deepEqual(alphaHelper.totals, { apps: 0, live: 0, pendingApprovals: 0 });
  assert.equal(betaProduct.name, 'Beta Product');
  assert.equal(betaProduct.mainProjectId, 'proj-b');
  assert.deepEqual(betaProduct.projects.map((project: any) => project.projectId), ['proj-b', 'proj-e']);
  assert.deepEqual(betaProduct.projects.map((project: any) => project.isMain), [true, false]);
  assert.deepEqual(betaProduct.totals, { apps: 1, live: 1, pendingApprovals: 0 });
  assert.equal(betaProduct.apps.length, 1);
  assert.equal(betaProduct.apps[0].id, 'art-e');
  assert.equal(betaProduct.apps[0].projectId, 'proj-e');
  assert.equal(betaProduct.apps[0].projectName, 'Project E');
  assert.equal(syntheticProduct.productId, null);
  assert.equal(syntheticProduct.name, 'Project C');
  assert.equal(syntheticProduct.isDefault, true);
  assert.equal(syntheticProduct.factoryEnabled, false);
  assert.equal(syntheticProduct.mainProjectId, 'proj-c');
  assert.deepEqual(syntheticProduct.projects.map((project: any) => project.projectId), ['proj-c']);
  assert.equal(syntheticProduct.projects[0].isMain, true);
  assert.deepEqual(syntheticProduct.totals, { apps: 1, live: 0, pendingApprovals: 0 });
  assert.equal(syntheticProduct.apps[0].id, 'art-c');
  assert.equal(syntheticProduct.apps[0].projectId, 'proj-c');
  assert.equal(syntheticProduct.apps[0].projectName, 'Project C');

  const serialized = JSON.stringify(body);
  assert.ok(!serialized.includes('secret-value'));
  assert.ok(!serialized.includes('accountId'));
  assert.ok(!serialized.includes('connectionId'));
});

test('factoryApi end-to-end: artifact release/preview/promote, connector + vault binding, context lifecycle & journal', async () => {
  const { req } = await fixture();

  const created = await req('POST', '/factory/tenants/ten_a/artifacts', 'tok-a', {
    projectId: 'proj-a',
    slug: 'ops-dashboard',
    name: 'Ops Dashboard',
    mode: 'portal_app',
    appKind: 'web_ui',
  });
  assert.equal(created.status, 201);
  const { artifact } = (await created.json()) as any;

  const staged = await req('POST', `/factory/tenants/ten_a/artifacts/${artifact.id}/releases`, 'tok-a', {
    schemaMigrations: ['CREATE TABLE widgets (id TEXT PRIMARY KEY)'],
    operations: [{ name: 'list', effect: 'read' }],
  });
  assert.equal(staged.status, 201);
  const { release } = (await staged.json()) as any;

  assert.equal((await req('POST', `/factory/tenants/ten_a/artifacts/${artifact.id}/preview`, 'tok-a', { releaseId: release.id })).status, 200);
  assert.equal((await req('POST', `/factory/tenants/ten_a/artifacts/${artifact.id}/promote`, 'tok-a', { releaseId: release.id })).status, 200);

  const journalRes = await req('GET', `/factory/tenants/ten_a/journal/artifact/${artifact.id}`, 'tok-a');
  assert.equal(journalRes.status, 200);
  assert.ok(((await journalRes.json()) as any).entries.length >= 3);

  // Connector + sealed binding
  const connRes = await req('POST', '/factory/tenants/ten_a/connectors', 'tok-a', {
    slug: 'ledger-api',
    name: 'Ledger API',
    authKind: 'bearer',
    baseUrl: 'https://api.ledger.example',
    definition: { allowedHosts: ['api.ledger.example'], operations: [{ name: 'list', method: 'GET', pathTemplate: '/v1/items', effect: 'read' }] },
  });
  assert.equal(connRes.status, 201);
  const { connector } = (await connRes.json()) as any;

  const bindRes = await req('POST', '/factory/tenants/ten_a/bindings', 'tok-a', {
    projectId: 'proj-a',
    connectorId: connector.id,
    label: 'Primary Ledger',
    secrets: { token: 'super-secret-value' },
  });
  assert.equal(bindRes.status, 201);

  // Context lifecycle over HTTP
  const ctxRes = await req('POST', '/factory/tenants/ten_a/context', 'tok-a', {
    projectId: 'proj-a',
    kind: 'rule',
    title: 'API rule',
    body: 'Always paginate list responses.',
  });
  assert.equal(ctxRes.status, 201);
  const { item } = (await ctxRes.json()) as any;
  assert.equal((await req('POST', `/factory/tenants/ten_a/context/${item.id}/check`, 'tok-a')).status, 200);
  assert.equal((await req('POST', `/factory/tenants/ten_a/context/${item.id}/promote`, 'tok-a')).status, 200);
  const activeRes = await req('GET', '/factory/tenants/ten_a/context?projectId=proj-a', 'tok-a');
  assert.equal(((await activeRes.json()) as any).items.length, 1);
});

test('factoryApi signed webhook ingress verifies vault-sealed HMAC secret', async () => {
  const { env } = await fixture();
  await registerIngressEndpoint(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    kind: 'webhook',
    slug: 'hook-ten-a',
    secret: 'whsec_test_123',
    targetOperation: 'ingest_event',
  });
  const payload = JSON.stringify({ event: 'created', id: 42 });
  const bad = await factoryApi.request(
    '/factory/ingress/webhook/hook-ten-a',
    { method: 'POST', headers: { 'x-signature-256': 'sha256=deadbeef' }, body: payload },
    env,
  );
  assert.equal(bad.status, 401);

  const sig = await hmacHex('whsec_test_123', payload);
  const ok = await factoryApi.request(
    '/factory/ingress/webhook/hook-ten-a',
    { method: 'POST', headers: { 'x-signature-256': sig, 'x-delivery-id': 'deliv-1' }, body: payload },
    env,
  );
  assert.equal(ok.status, 200);
  const body = (await ok.json()) as any;
  assert.equal(body.tenantId, 'ten_a');
  assert.equal(body.trustTier, 'untrusted');
  assert.ok(body.eventId);
  assert.equal(body.duplicate, false);

  // Replaying the same delivery ID deduplicates cleanly.
  const dup = await factoryApi.request(
    '/factory/ingress/webhook/hook-ten-a',
    { method: 'POST', headers: { 'x-signature-256': sig, 'x-delivery-id': 'deliv-1' }, body: payload },
    env,
  );
  assert.equal(((await dup.json()) as any).duplicate, true);
});

test('factoryApi Phase 3: template instantiation, event dispatch, approval pause/resume & model pin', async () => {
  const { req } = await fixture();

  const tpl = await req('POST', '/factory/tenants/ten_a/automations/from-template', 'tok-a', {
    projectId: 'proj-a',
    templateSlug: 'periodic-digest',
  });
  assert.equal(tpl.status, 201);

  const pub = await req('POST', '/factory/tenants/ten_a/events', 'tok-a', {
    projectId: 'proj-a',
    source: 'schedule',
    eventType: 'digest.due',
    dispatch: true,
    payload: { week: '2026-W48' },
  });
  assert.equal(pub.status, 201);
  const pubBody = (await pub.json()) as any;
  assert.equal(pubBody.runs.length, 1);
  assert.equal(pubBody.runs[0].status, 'waiting_approval');

  const resumed = await req('POST', `/factory/tenants/ten_a/automation-runs/${pubBody.runs[0].runId}/resume`, 'tok-a', {
    approved: true,
    note: 'Looks good',
  });
  assert.equal(resumed.status, 200);
  const resumedBody = (await resumed.json()) as any;
  assert.equal(resumedBody.status, 'failed');
  assert.match(resumedBody.error ?? '', /connector_binding_required/);

  const pin = await req('POST', '/factory/tenants/ten_a/model-pins', 'tok-a', {
    scopeType: 'tenant',
    scopeId: 'ten_a',
    stepType: 'extract',
    provider: 'openrouter',
    model: 'anthropic/claude-sonnet-4.5',
  });
  assert.equal(pin.status, 201);
});

test('factoryApi Phase 5: templates publish/instantiate, unified inbox batch, export/offboard & super-admin ops health', async () => {
  const { req } = await fixture();

  // Publish shared template from Tenant A to Tenant B
  const pubRes = await req('POST', '/factory/tenants/ten_a/templates', 'tok-a', {
    slug: 'starter-kit',
    name: 'Starter Kit',
    visibility: 'shared',
    sharedTenantIds: ['ten_b'],
    snapshot: {
      artifacts: [{ slug: 'status-board', name: 'Status Board', mode: 'portal_app', appKind: 'web_ui' }],
      automations: [],
      requiredConnectorSlugs: ['alerts-hook'],
      contextSlots: [{ key: 'policy', kind: 'rule', title: 'Alert Policy', required: true }],
    },
  });
  assert.equal(pubRes.status, 201);
  const { template } = (await pubRes.json()) as any;

  // Tenant B sees the shared template and instantiates it into proj-b
  const listB = await req('GET', '/factory/tenants/ten_b/templates', 'tok-b');
  assert.equal(listB.status, 200);
  assert.equal(((await listB.json()) as any).templates.length, 1);

  const instRes = await req('POST', `/factory/tenants/ten_b/templates/${template.id}/instantiate`, 'tok-b', {
    projectId: 'proj-b',
    connectorBindingsMap: { 'alerts-hook': 'bind_b_alerts' },
    contextSlotValues: { policy: 'Escalate after two consecutive failures.' },
  });
  assert.equal(instRes.status, 201);
  const inst = (await instRes.json()) as any;
  assert.equal(inst.artifactIds.length, 1);
  assert.equal(inst.contextIds.length, 1);

  // Unified inbox for Tenant B contains the context proposal created by template instantiation
  const inboxRes = await req('GET', '/factory/tenants/ten_b/inbox', 'tok-b');
  assert.equal(inboxRes.status, 200);
  const inboxItems = ((await inboxRes.json()) as any).items;
  assert.equal(inboxItems.length, 1);
  assert.equal(inboxItems[0].kind, 'context_proposal');

  // Batch approve via inbox endpoint
  const batchRes = await req('POST', '/factory/tenants/ten_b/inbox/batch', 'tok-b', {
    decision: 'approve',
    items: [{ kind: 'context_proposal', id: inboxItems[0].id }],
  });
  assert.equal(batchRes.status, 200);
  assert.equal(((await batchRes.json()) as any).results[0].ok, true);
  assert.equal((((await (await req('GET', '/factory/tenants/ten_b/inbox', 'tok-b')).json()) as any).items).length, 0);

  // Tenant B data export (A5)
  const expRes = await req('GET', '/factory/tenants/ten_b/export', 'tok-b');
  assert.equal(expRes.status, 200);
  const expData = (await expRes.json()) as any;
  assert.equal(expData.formatVersion, 'sf-v3-export-1');
  assert.equal(expData.artifacts.length, 1);

  // Super-admin ops health endpoint (L2): 401 unauth, 403 non-admin, 200 super-admin
  assert.equal((await req('GET', '/factory/ops/health')).status, 401);
  assert.equal((await req('GET', '/factory/ops/health', 'tok-a')).status, 403);
  const opsRes = await req('GET', '/factory/ops/health', 'tok-admin');
  assert.equal(opsRes.status, 200);
  assert.equal(typeof ((await opsRes.json()) as any).reviewQueue.ticketsInReview, 'number');

  // Tenant B offboarding requires exact confirmTenantId match
  assert.equal((await req('DELETE', '/factory/tenants/ten_b', 'tok-b', { confirmTenantId: 'wrong' })).status, 400);
  const delRes = await req('DELETE', '/factory/tenants/ten_b', 'tok-b', { confirmTenantId: 'ten_b' });
  assert.equal(delRes.status, 200);
  assert.equal(((await delRes.json()) as any).deleted, true);
});

test('factoryApi complete surface: tenant discovery, roles/grants/operator grants, app invoke, OpenAPI gen, replay, policies & budgets', async () => {
  const { req } = await fixture();

  // P1 tenant discovery
  const tenantsRes = await req('GET', '/factory/tenants', 'tok-a');
  assert.equal(tenantsRes.status, 200);
  const tenantsBody = (await tenantsRes.json()) as any;
  assert.equal(tenantsBody.tenants[0].id, 'ten_a');
  assert.equal(tenantsBody.tenants[0].ownerName, 'Alice Owner');

  // P2 custom role, direct grant + revoke, time-boxed operator grant + revoke
  const roleRes = await req('POST', '/factory/tenants/ten_a/roles', 'tok-a', {
    name: 'viewer',
    grants: [{ operationPattern: '*:read', resourceSelector: '*', effect: 'allow', constraints: {} }],
  });
  assert.equal(roleRes.status, 201);
  assert.ok(((await (await req('GET', '/factory/tenants/ten_a/roles', 'tok-a')).json()) as any).roles.length >= 4);

  const grRes = await req('POST', '/factory/tenants/ten_a/grants', 'tok-a', {
    principalType: 'agent',
    principalId: 'agent-1',
    operationPattern: 'connector:read',
    resourceSelector: '*',
  });
  assert.equal(grRes.status, 201);
  const { grant } = (await grRes.json()) as any;
  assert.equal((await req('DELETE', `/factory/tenants/ten_a/grants/${grant.id}`, 'tok-a')).status, 200);

  const opRes = await req('POST', '/factory/tenants/ten_a/operator-grants', 'tok-a', {
    operatorUserId: 'ops-admin',
    scope: 'read',
    reason: 'Debug connector failure',
    ttlSeconds: 3600,
  });
  assert.equal(opRes.status, 201);
  const { grant: opGrant } = (await opRes.json()) as any;
  assert.equal((await req('DELETE', `/factory/tenants/ten_a/operator-grants/${opGrant.id}`, 'tok-a')).status, 200);

  // P3 Portal App invoke over unified RPC endpoint
  const app = ((await (await req('POST', '/factory/tenants/ten_a/artifacts', 'tok-a', {
    projectId: 'proj-a',
    slug: 'rpc-app',
    name: 'RPC App',
    mode: 'portal_app',
    appKind: 'api',
  })).json()) as any).artifact;
  const rel = ((await (await req('POST', `/factory/tenants/ten_a/artifacts/${app.id}/releases`, 'tok-a', {
    bundleCode: 'export default { async echo(input) { return input; } };',
    operations: [{ name: 'echo', effect: 'read' }],
  })).json()) as any).release;
  await req('POST', `/factory/tenants/ten_a/artifacts/${app.id}/promote`, 'tok-a', { releaseId: rel.id });
  const invRes = await req('POST', `/factory/tenants/ten_a/artifacts/${app.id}/invoke`, 'tok-a', {
    operation: 'echo',
    input: { msg: 'hello' },
  });
  assert.equal(invRes.status, 200);
  assert.equal(((await invRes.json()) as any).ok, true);

  // P4 OpenAPI generator + register + list + ingress
  const genRes = await req('POST', '/factory/tenants/ten_a/connectors/generate/openapi', 'tok-a', {
    slug: 'ext-crm',
    name: 'Ext CRM',
    register: true,
    spec: {
      servers: [{ url: 'https://api.crm.example' }],
      paths: { '/v1/records': { get: { operationId: 'listRecords' } } },
    },
  });
  assert.equal(genRes.status, 201);
  assert.ok(((await genRes.json()) as any).connectorId);
  assert.equal(((await (await req('GET', '/factory/tenants/ten_a/connectors', 'tok-a')).json()) as any).connectors.length, 1);

  assert.equal(
    (await req('POST', '/factory/tenants/ten_a/ingress', 'tok-a', {
      projectId: 'proj-a',
      kind: 'email_drop',
      slug: 'inbox-a',
      targetOperation: 'mail.drop',
    })).status,
    201,
  );

  // P5 Automation dry-run replay over HTTP
  const auto = ((await (await req('POST', '/factory/tenants/ten_a/automations', 'tok-a', {
    projectId: 'proj-a',
    slug: 'replay-test',
    name: 'Replay Test',
    triggerSource: 'schedule',
    triggerEventType: 'tick',
    dag: { steps: [{ id: 's1', kind: 'code', handler: 'reliability_probe' }, { id: 'a1', kind: 'approval', sourceStepId: 's1' }] },
  })).json()) as any).automation;
  const replayRes = await req('POST', `/factory/tenants/ten_a/automations/${auto.id}/replay`, 'tok-a', {
    mockApprovals: { a1: true },
  });
  assert.equal(replayRes.status, 200);
  assert.equal(((await replayRes.json()) as any).status, 'completed');

  // P8 review policies + P10 meter summary, budgets (with cross-tenant guard) & breakers
  assert.equal(
    (await req('POST', '/factory/tenants/ten_a/review-policies', 'tok-a', {
      priority: 10,
      name: 'Fast path docs',
      conditions: { onlyLowRisk: true },
      route: 'owner_approval',
    })).status,
    201,
  );
  assert.ok(((await (await req('GET', '/factory/tenants/ten_a/review-policies', 'tok-a')).json()) as any).policies.length >= 2);

  assert.equal((await req('GET', '/factory/tenants/ten_a/meter/summary', 'tok-a')).status, 200);
  assert.equal(
    (await req('POST', '/factory/tenants/ten_a/budgets', 'tok-a', {
      scopeType: 'tenant',
      scopeId: 'ten_b',
      costClass: 'variable',
      period: 'monthly',
      limitCents: 1000,
      onLimit: 'pause',
    })).status,
    403,
  );
  assert.equal(
    (await req('POST', '/factory/tenants/ten_a/budgets', 'tok-a', {
      scopeType: 'tenant',
      scopeId: 'ten_a',
      costClass: 'variable',
      period: 'monthly',
      limitCents: 5000,
      onLimit: 'pause',
    })).status,
    201,
  );
  assert.equal((await req('GET', '/factory/tenants/ten_a/breakers', 'tok-a')).status, 200);
});

test('factoryApi super-admin node token ops mint once, list without hashes, and revoke', async () => {
  const { req } = await fixture();
  const expiresAt = Math.floor(Date.now() / 1000) + 7200;

  assert.equal((await req('POST', '/factory/ops/nodes/mac-a/tokens', undefined, {})).status, 401);
  assert.equal((await req('POST', '/factory/ops/nodes/mac-a/tokens', 'tok-a', {})).status, 403);

  const mintedRes = await req('POST', '/factory/ops/nodes/Mac-A/tokens', 'tok-admin', {
    tenantId: 'ten_a',
    projectIds: ['proj-a'],
    label: 'Primary runner',
    expiresAt,
  });
  assert.equal(mintedRes.status, 201);
  const minted = (await mintedRes.json()) as any;
  assert.ok(minted.token.startsWith('ntk_'));
  assert.equal(minted.record.nodeId, 'mac-a');
  assert.equal(minted.record.tenantId, 'ten_a');
  assert.deepEqual(minted.record.projectIds, ['proj-a']);
  assert.equal(minted.record.label, 'Primary runner');
  assert.equal(minted.record.expiresAt, expiresAt);
  assert.equal(minted.record.tokenHash, undefined);

  const listedRes = await req('GET', '/factory/ops/nodes/mac-a/tokens', 'tok-admin');
  assert.equal(listedRes.status, 200);
  const listed = (await listedRes.json()) as any;
  assert.equal(listed.tokens.length, 1);
  assert.equal(listed.tokens[0].id, minted.record.id);
  assert.equal(JSON.stringify(listed).includes(minted.token), false);
  assert.equal(JSON.stringify(listed).includes('tokenHash'), false);
  assert.equal(JSON.stringify(listed).includes('token_hash'), false);

  const revokedRes = await req('DELETE', `/factory/ops/nodes/mac-a/tokens/${minted.record.id}`, 'tok-admin');
  assert.equal(revokedRes.status, 200);
  assert.equal(((await revokedRes.json()) as any).revoked, true);
  const after = (await (await req('GET', '/factory/ops/nodes/mac-a/tokens', 'tok-admin')).json()) as any;
  assert.ok(after.tokens[0].revokedAt > 0);
});

test('factoryApi super-admin vault rewrap endpoint reseals legacy project and Cloudflare ciphertexts', async () => {
  const { sql, env, req } = await fixture();
  const legacyEnv = { SESSION_SECRET: 'legacy-session' } as any;
  const projectCipher = await sealProjectSecret(legacyEnv, 'proj-a', 'LEGACY_KEY', 'project-secret-value');
  const accessCipher = await sealToken(legacyEnv, 'cloudflare-access-value');
  env.SESSION_SECRET = 'legacy-session';

  sql.prepare(`INSERT INTO project_secrets(project_id,name,value_enc,updated_at) VALUES (?,?,?,100)`).run(
    'proj-a',
    'LEGACY_KEY',
    projectCipher,
  );
  sql.prepare(
    `INSERT INTO cloudflare_connections(user_id,accounts,scopes,access_enc,refresh_enc,created_at,updated_at)
     VALUES (?,?,?,?,NULL,100,100)`,
  ).run('owner-a', '[]', '', accessCipher);

  assert.equal((await req('POST', '/factory/ops/vault/rewrap', 'tok-a', {})).status, 403);
  const res = await req('POST', '/factory/ops/vault/rewrap', 'tok-admin', {});
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { scanned: 2, rewrapped: 2, alreadyCurrent: 0, failed: 0 });

  const projectRow = sql.prepare(`SELECT value_enc FROM project_secrets WHERE project_id = 'proj-a' AND name = 'LEGACY_KEY'`).get() as any;
  const connectionRow = sql.prepare(`SELECT access_enc FROM cloudflare_connections WHERE user_id = 'owner-a'`).get() as any;
  assert.match(projectRow.value_enc, /^v2\.k1\./);
  assert.match(connectionRow.access_enc, /^v2\.k1\./);
});

test('K2 MCP factory tenant, meter, breaker, template, and export tools are typed and call the same routes', async () => {
  const { sql, env } = await fixture();
  for (const name of ['factory_tenants', 'factory_meter', 'factory_breakers', 'factory_templates', 'factory_export']) {
    const tool = CLIENT_TOOLS.find((candidate) => candidate.name === name);
    assert.ok(tool, `${name} is registered`);
    assert.equal(tool.readOnly, true);
    assert.equal(tool.inputSchema.type, 'object');
  }

  const catToken = 'cat_wave2a_mcp_parity_token';
  sql.prepare(`INSERT INTO agent_tokens(token_hash,user_id,label,created_at) VALUES (?,?,?,100)`).run(
    await sha256(catToken),
    'owner-a',
    'Wave 2A MCP Test',
  );

  const tenants = (await callClientTool(env, undefined as any, catToken, 'factory_tenants', {})) as any;
  assert.equal(tenants.tenants[0].id, 'ten_a');

  const meter = (await callClientTool(env, undefined as any, catToken, 'factory_meter', { tenant_id: 'ten_a' })) as any;
  assert.equal(meter.tenantId, 'ten_a');
  assert.equal(meter.totalCents, 0);

  const breakers = (await callClientTool(env, undefined as any, catToken, 'factory_breakers', { tenant_id: 'ten_a' })) as any;
  assert.deepEqual(breakers.breakers, []);

  const templates = (await callClientTool(env, undefined as any, catToken, 'factory_templates', { tenant_id: 'ten_a' })) as any;
  assert.ok(Array.isArray(templates.templates));

  const exported = (await callClientTool(env, undefined as any, catToken, 'factory_export', { tenant_id: 'ten_a' })) as any;
  assert.equal(exported.formatVersion, 'sf-v3-export-1');
  assert.equal(exported.tenant.id, 'ten_a');
});

test('factory_apps is an admin-only owner tool over the same cross-client directory', async () => {
  const { sql, env } = await fixture();
  const tool = OWNER_TOOLS.find((candidate) => candidate.name === 'factory_apps');
  assert.ok(tool, 'factory_apps is registered');
  assert.equal(tool.readOnly, true);
  assert.equal(tool.inputSchema.type, 'object');
  assert.equal(
    tool.description,
    'List every client app the Factory builds and runs, grouped by client and project, with where it runs (PTech or the client\'s EveryApp gateway), release stage and what waits for approval.',
  );
  assert.equal(CLIENT_TOOLS.some((candidate) => candidate.name === 'factory_apps'), false);

  const view = (await callClientTool(env, undefined as any, 'tok-admin', 'factory_apps', {})) as any;
  assert.equal(typeof view.checkedAt, 'number');
  assert.deepEqual(view.totals, { clients: 0, products: 0, projects: 0, apps: 0, live: 0, pendingApprovals: 0 });
  assert.deepEqual(view.clients, []);

  await assert.rejects(() => callClientTool(env, undefined as any, 'tok-a', 'factory_apps', {}), /forbidden/);
  const catToken = 'cat_factory_apps_admin_token';
  sql.prepare(`INSERT INTO agent_tokens(token_hash,user_id,label,created_at) VALUES (?,?,?,100)`).run(
    await sha256(catToken),
    'ops-admin',
    'factory_apps must not accept agent tokens',
  );
  await assert.rejects(() => callClientTool(env, undefined as any, catToken, 'factory_apps', {}), /unauthorized/);
});
