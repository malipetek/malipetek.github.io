import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { factoryApi } from '../src/factoryApi.ts';
import { approveAndExecuteQueuedWrite, bindConnector, invokeConnectorOperation, registerConnector } from '../src/connectors.ts';
import { defineClassification } from '../src/governance.ts';
import { handleFactoryEmailIngress } from '../src/factoryRuntime.ts';
import { callClientTool } from '../src/clientTools.ts';
import { sha256 } from '../src/shared.ts';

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
  const r2 = new Map<string, Uint8Array>();
  const FILES = {
    async put(k: string, v: string | Uint8Array) {
      r2.set(k, typeof v === 'string' ? new TextEncoder().encode(v) : v);
    },
    async get(k: string) {
      const b = r2.get(k);
      return b ? { async arrayBuffer() { return b.slice().buffer; } } : null;
    },
    async delete(k: string) { r2.delete(k); },
  };
  const future = Math.floor(Date.now() / 1000) + 3600;
  sql.exec(`
    INSERT INTO users(id,email,role,created_at,verified_at) VALUES
      ('owner-a','a@example.com','client',100,100),
      ('owner-a2','a2@example.com','client',100,100),
      ('owner-b','b@example.com','client',100,100),
      ('ops-admin','ops@example.com','admin',100,100);
    INSERT INTO tenants(id,slug,name,owner_user_id,created_at,updated_at) VALUES
      ('ten_a','ten-a','Tenant A','owner-a',100,100),
      ('ten_b','ten-b','Tenant B','owner-b',100,100);
    INSERT INTO tenant_memberships(tenant_id,user_id,role_id,created_at) VALUES
      ('ten_a','owner-a','role_default_owner',100),
      ('ten_b','owner-b','role_default_owner',100);
    INSERT INTO projects(id,slug,name,owner_user_id,tenant_id,repo,created_at) VALUES
      ('proj-a','proj-a','Project A','owner-a','ten_a','client-a/web',100),
      ('proj-b','proj-b','Project B','owner-b','ten_b','client-b/web',100);
  `);
  sql.prepare(`INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES (?,?,?,100)`).run(await sha256('tok-a'), 'owner-a', future);
  sql.prepare(`INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES (?,?,?,100)`).run(await sha256('tok-b'), 'owner-b', future);
  sql.prepare(`INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES (?,?,?,100)`).run(await sha256('tok-admin'), 'ops-admin', future);
  const catB = 'cat_tenant_b_agent_token_1234567890';
  sql.prepare(`INSERT INTO agent_tokens(token_hash,user_id,label,created_at) VALUES (?,?,?,100)`).run(await sha256(catB), 'owner-b', 'B Agent');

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
  const env = { DB, FILES, APP_STATE, TENANT_WORKERS, SECRETS_MASTER_KEY: 'k1:e2e-master-vault-secret' } as any;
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
  return { sql, r2, env, req, catB };
}

test('D3 + D6 automatic boundary enforcement inside invokeConnectorOperation', async () => {
  const { env } = await fixture();
  await defineClassification(env, { tenantId: 'ten_a', label: 'restricted_record', blockExternalWrite: true, requireApprovalOnEgress: true });
  await defineClassification(env, { tenantId: 'ten_a', label: 'client_notice', blockExternalWrite: false, requireApprovalOnEgress: true });

  const connId = await registerConnector(env, {
    tenantId: 'ten_a',
    slug: 'mail-out',
    name: 'Mail Out',
    authKind: 'bearer',
    baseUrl: 'https://mail.client.example',
    definition: {
      allowedHosts: ['mail.client.example'],
      operations: [
        { name: 'send_notice', method: 'POST', pathTemplate: '/send', effect: 'write-external', classifications: ['client_notice'] },
      ],
    },
  });
  const bindId = await bindConnector(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    connectorId: connId,
    label: 'Primary Mail',
    secrets: { token: 'secret-mail-key' },
  });
  const allowAll = [{ operationPattern: '*', resourceSelector: '*', effect: 'allow' as const, constraints: {} }];

  // 1) D6 outbound judge blocks leaked secret BEFORE queuing or sending.
  const secretLeak = await invokeConnectorOperation(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    bindingId: bindId,
    operation: 'send_notice',
    resource: 'notice:1',
    body: { text: 'Token: cat_leaked_token_1234567890abcdef' },
    principalType: 'human',
    principalId: 'owner-a',
    callerGrants: allowAll,
    preApproved: true,
  });
  assert.equal(secretLeak.status, 'blocked');
  assert.match(secretLeak.reason ?? '', /outbound_judge:secret_pattern_detected/);

  // 2) D6 outbound judge blocks unresolved template placeholders.
  const placeholder = await invokeConnectorOperation(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    bindingId: bindId,
    operation: 'send_notice',
    resource: 'notice:2',
    body: { text: 'Hi {{recipient_name}}' },
    principalType: 'human',
    principalId: 'owner-a',
    callerGrants: allowAll,
  });
  assert.equal(placeholder.status, 'blocked');
  assert.match(placeholder.reason ?? '', /unresolved_template_placeholder/);

  // 3) D3 blockExternalWrite blocks egress when restricted label is observed, even if preApproved.
  const blockedCls = await invokeConnectorOperation(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    bindingId: bindId,
    operation: 'send_notice',
    resource: 'notice:3',
    body: { text: 'Clean message' },
    observedClassifications: ['restricted_record'],
    principalType: 'human',
    principalId: 'owner-a',
    callerGrants: allowAll,
    preApproved: true,
  });
  assert.equal(blockedCls.status, 'blocked');
  assert.equal(blockedCls.reason, 'classification_blocked:restricted_record');

  // 4) D3 requireApprovalOnEgress downgrades preApproved into queued_writes, then human approval executes it.
  const forcedQueue = await invokeConnectorOperation(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    bindingId: bindId,
    operation: 'send_notice',
    resource: 'notice:4',
    body: { text: 'Quarterly update is live.' },
    principalType: 'human',
    principalId: 'owner-a',
    callerGrants: allowAll,
    preApproved: true,
  });
  assert.equal(forcedQueue.status, 'queued');
  assert.ok(forcedQueue.queuedWriteId);

  let sentCount = 0;
  const approved = await approveAndExecuteQueuedWrite(env, {
    tenantId: 'ten_a',
    queuedWriteId: forcedQueue.queuedWriteId!,
    actorId: 'owner-a',
    fetchImpl: async () => { sentCount++; return { status: 200, text: async () => '{"ok":true}' }; },
  });
  assert.equal(approved.status, 'executed');
  assert.equal(sentCount, 1);
});

test('Full SFP v3 lifecycle E2E across all primitives P1-P11, MCP parity, ops canary & tenant offboarding', async () => {
  const { env, req, catB } = await fixture();

  // P1 + P3: Tenant A creates both an external_target (client-owned account) and an internal portal_app.
  const extRes = await req('POST', '/factory/tenants/ten_a/artifacts', 'tok-a', {
    projectId: 'proj-a',
    slug: 'client-site',
    name: 'Client Cloudflare Site',
    mode: 'external_target',
    manifest: { provider: 'cloudflare', ownerAccount: 'client-acct-1' },
  });
  assert.equal(extRes.status, 201);

  const appRes = await req('POST', '/factory/tenants/ten_a/artifacts', 'tok-a', {
    projectId: 'proj-a',
    slug: 'ops-console',
    name: 'Ops Console',
    mode: 'portal_app',
    appKind: 'web_ui',
  });
  assert.equal(appRes.status, 201);
  const { artifact: app } = (await appRes.json()) as any;

  const relRes = await req('POST', `/factory/tenants/ten_a/artifacts/${app.id}/releases`, 'tok-a', {
    bundleCode: 'export default {}',
    schemaMigrations: ['CREATE TABLE items (id TEXT PRIMARY KEY)'],
    operations: [{ name: 'list_items', effect: 'read' }],
  });
  assert.equal(relRes.status, 201);
  const { release } = (await relRes.json()) as any;
  assert.equal((await req('POST', `/factory/tenants/ten_a/artifacts/${app.id}/preview`, 'tok-a', { releaseId: release.id })).status, 200);
  assert.equal((await req('POST', `/factory/tenants/ten_a/artifacts/${app.id}/promote`, 'tok-a', { releaseId: release.id })).status, 200);

  // B4 unified RPC + B9 per-app MCP
  assert.equal((await req('POST', `/factory/tenants/ten_a/artifacts/${app.id}/invoke`, 'tok-a', { operation: 'list_items' })).status, 200);
  const mcpRes = await req('POST', `/factory/tenants/ten_a/apps/${app.id}/mcp`, 'tok-a', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(mcpRes.status, 200);
  assert.equal(((await mcpRes.json()) as any).result.tools.length, 1);

  // P4 + P5 + P6: Register email_drop ingress + automation; inbound mail triggers automation & pauses for approval.
  assert.equal(
    (await req('POST', '/factory/tenants/ten_a/ingress', 'tok-a', {
      projectId: 'proj-a',
      kind: 'email_drop',
      slug: 'ops-intake',
      targetOperation: 'intake.mail',
    })).status,
    201,
  );
  assert.equal(
    (await req('POST', '/factory/tenants/ten_a/automations', 'tok-a', {
      projectId: 'proj-a',
      slug: 'mail-triage',
      name: 'Mail Triage',
      triggerSource: 'message',
      triggerEventType: 'intake.mail',
      dag: { steps: [{ id: 's1', kind: 'code' }, { id: 'a1', kind: 'approval', sourceStepId: 's1' }] },
    })).status,
    201,
  );
  const dropped = await handleFactoryEmailIngress(
    { to: 'drop+ops-intake@ptechsolutions.net', from: 'ext@partner.example', raw: 'Subject: Urgent\r\n\r\nPlease review.' },
    env,
  );
  assert.equal(dropped.handled, true);
  assert.equal(dropped.runs, 1);

  // K3: Paused automation appears in Tenant A's unified approval inbox and resolves via batch approve.
  const inboxA = ((await (await req('GET', '/factory/tenants/ten_a/inbox', 'tok-a')).json()) as any).items;
  assert.equal(inboxA.length, 1);
  assert.equal(inboxA[0].kind, 'automation_approval');
  const batchA = await req('POST', '/factory/tenants/ten_a/inbox/batch', 'tok-a', {
    decision: 'approve',
    items: [{ kind: 'automation_approval', id: inboxA[0].id }],
  });
  assert.equal(((await batchA.json()) as any).results[0].ok, true);

  // P11: Tenant A publishes sanitized shared template -> Tenant B instantiates -> approves via K2 MCP cat_ token!
  const tplRes = await req('POST', '/factory/tenants/ten_a/templates', 'tok-a', {
    slug: 'ops-blueprint',
    name: 'Ops Blueprint',
    visibility: 'shared',
    sharedTenantIds: ['ten_b'],
    snapshot: {
      artifacts: [{ slug: 'client-portal-app', name: 'Client Portal App', mode: 'portal_app', appKind: 'web_ui' }],
      automations: [],
      requiredConnectorSlugs: ['mail-out'],
      contextSlots: [{ key: 'sla', kind: 'rule', title: 'SLA Rule', required: true }],
    },
  });
  assert.equal(tplRes.status, 201);
  const { template } = (await tplRes.json()) as any;

  const instB = await req('POST', `/factory/tenants/ten_b/templates/${template.id}/instantiate`, 'tok-b', {
    projectId: 'proj-b',
    connectorBindingsMap: { 'mail-out': 'bind_b_mail' },
    contextSlotValues: { sla: 'Respond within one business day.' },
  });
  assert.equal(instB.status, 201);

  // K2: Tenant B's external MCP agent uses cat_ token through clientTools.ts with exact same grant gate.
  const mcpInboxB = (await callClientTool(env, undefined as any, catB, 'factory_inbox', { tenant_id: 'ten_b' })) as any;
  assert.equal(mcpInboxB.items.length, 1);
  const mcpApproveB = (await callClientTool(env, undefined as any, catB, 'factory_inbox_decide', {
    tenant_id: 'ten_b',
    decision: 'approve',
    items: [{ kind: 'context_proposal', id: mcpInboxB.items[0].id }],
  })) as any;
  assert.equal(mcpApproveB.results[0].ok, true);

  // L1 + L2: Super-admin ops health & chassis canary across tenants.
  assert.equal((await req('GET', '/factory/ops/health', 'tok-admin')).status, 200);
  const canaryRes = await req('POST', '/factory/ops/chassis-canary', 'tok-admin', { targetChassisVersion: '3.0.0' });
  assert.equal(canaryRes.status, 200);
  const canaryBody = (await canaryRes.json()) as any;
  assert.equal(canaryBody.pass, true);
  assert.equal(canaryBody.checkedCount, 1);

  // A4: Tenant A transfers ownership to owner-a2 cleanly.
  const xferRes = await req('POST', '/factory/tenants/ten_a/transfer-ownership', 'tok-a', {
    fromUserId: 'owner-a',
    toUserId: 'owner-a2',
  });
  assert.equal(xferRes.status, 200);
  assert.equal(((await xferRes.json()) as any).transferredTenantOwner, true);

  // A5: Tenant B exports (zero secrets) and completely offboards.
  const expB = await req('GET', '/factory/tenants/ten_b/export', 'tok-b');
  assert.equal(expB.status, 200);
  const expText = await expB.text();
  assert.equal(expText.includes('e2e-master-vault-secret'), false);
  const offB = await req('DELETE', '/factory/tenants/ten_b', 'tok-b', { confirmTenantId: 'ten_b' });
  assert.equal(offB.status, 200);
  assert.equal(((await offB.json()) as any).deleted, true);
});
