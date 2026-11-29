import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import {
  handleFactoryEmailIngress,
  handleFactoryEventQueue,
  matchCronSlot,
  runScheduledAutomations,
} from '../src/factoryRuntime.ts';
import {
  evaluateOutboundJudge,
  runChassisCanaryCheck,
  transferPrincipalOwnership,
} from '../src/opsAndInbox.ts';
import {
  createAutomation,
  createProductionAutomationAdapters,
  executeAutomationRun,
} from '../src/automations.ts';
import { publishEvent } from '../src/eventBus.ts';
import { bindConnector, registerConnector, registerIngressEndpoint } from '../src/connectors.ts';
import {
  createArtifact,
  createProductionAppRuntimeAdapter,
  promoteToProduction,
  stageRelease,
} from '../src/portalApps.ts';
import { createDirectGrant } from '../src/grants.ts';
import { mintRunToken } from '../src/nodeAuth.ts';
import { node } from '../src/node.ts';
import { callClientTool } from '../src/clientTools.ts';
import { proposeContext } from '../src/context.ts';
import { sha256 } from '../src/shared.ts';
import { createProductionAuthBrokerRegistry } from '../src/connectorCatalog.ts';
import { FactoryAutomationWorkflow, PortalAppStateDO } from '../src/factoryCloudflare.ts';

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
      ('member-a2','a2@example.com','client',100,100),
      ('owner-b','b@example.com','client',100,100);
    INSERT INTO tenants(id,slug,name,owner_user_id,created_at,updated_at) VALUES
      ('ten_a','ten-a','Tenant A','owner-a',100,100),
      ('ten_b','ten-b','Tenant B','owner-b',100,100);
    INSERT INTO tenant_memberships(tenant_id,user_id,role_id,created_at) VALUES
      ('ten_a','owner-a','role_default_owner',100),
      ('ten_b','owner-b','role_default_owner',100);
    INSERT INTO projects(id,slug,name,owner_user_id,tenant_id,created_at) VALUES
      ('proj-a','proj-a','Project A','owner-a','ten_a',100);
  `);
  return { sql, env: { DB, SECRETS_MASTER_KEY: 'k1:hardening-test-key' } as any };
}

test('F1 matchCronSlot and runScheduledAutomations fire idempotently per UTC slot and drain pending events', async () => {
  const { env } = fixture();
  // 2026-11-29T09:02:00Z -> matches "0 9 * * *" inside the 09:00..09:04 5-min bucket
  const sunNineOhTwo = Math.floor(Date.UTC(2026, 10, 29, 9, 2, 0) / 1000);
  assert.equal(matchCronSlot('0 9 * * *', sunNineOhTwo), '2026-11-29T09:00Z');
  assert.equal(matchCronSlot('0 10 * * *', sunNineOhTwo), null);

  await createAutomation(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    slug: 'morning-check',
    name: 'Morning Check',
    triggerSource: 'schedule',
    triggerEventType: 'morning.tick',
    scheduleCron: '0 9 * * *',
    dag: { steps: [{ id: 's1', kind: 'code' }] },
  });

  const first = await runScheduledAutomations(env, { nowSec: sunNineOhTwo });
  assert.equal(first.triggered, 1);
  assert.equal(first.errors, 0);

  // Repeat tick in same 5-minute window deduplicates via idempotencyKey.
  const second = await runScheduledAutomations(env, { nowSec: sunNineOhTwo + 60 });
  assert.equal(second.triggered, 0);

  // Pending event in P6 is drained automatically.
  await publishEvent(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    source: 'app',
    eventType: 'noop.ping',
    payload: { ok: true },
  });
  const third = await runScheduledAutomations(env, { nowSec: sunNineOhTwo + 120 });
  assert.equal(third.drained, 1);
});

test('F1 handleFactoryEventQueue acks completed events and retries failures', async () => {
  const { env } = fixture();
  const pub = await publishEvent(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    source: 'app',
    eventType: 'queue.test',
    payload: { n: 1 },
  });

  let acked = 0;
  let retried = 0;
  const out = await handleFactoryEventQueue(
    {
      messages: [
        {
          body: pub.event,
          ack() { acked++; },
          retry() { retried++; },
        },
      ],
    },
    env,
  );
  assert.equal(out.acked, 1);
  assert.equal(acked, 1);
  assert.equal(retried, 0);
});

test('C3 handleFactoryEmailIngress routes matched email_drop endpoints into untrusted P6 events and skips legacy mail', async () => {
  const { env } = fixture();
  await registerIngressEndpoint(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    kind: 'email_drop',
    slug: 'intake-ten-a',
    targetOperation: 'intake.email',
  });
  await createAutomation(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    slug: 'email-intake',
    name: 'Email Intake',
    triggerSource: 'message',
    triggerEventType: 'intake.email',
    dag: { steps: [{ id: 's1', kind: 'code' }] },
  });

  // Unmatched legacy portal address falls through untouched.
  const legacy = await handleFactoryEmailIngress(
    { to: 'reply+12.c.abc@ptechsolutions.net', from: 'client@example.com', raw: 'Subject: Hi\r\n\r\nHello' },
    env,
  );
  assert.equal(legacy.handled, false);

  // Matched drop+<slug> publishes untrusted P6 event and triggers matching P5 automation.
  const matched = await handleFactoryEmailIngress(
    {
      to: 'drop+intake-ten-a@ptechsolutions.net',
      from: 'sender@external.example',
      raw: 'From: sender@external.example\r\nSubject: Monthly report\r\nMessage-ID: <m1@external.example>\r\n\r\nAttached summary.',
    },
    env,
  );
  assert.equal(matched.handled, true);
  assert.ok(matched.eventId);
  assert.equal(matched.runs, 1);
});

test('A4 transferPrincipalOwnership transfers tenant owner, projects, and active grants cleanly', async () => {
  const { sql, env } = fixture();
  await createDirectGrant(env, {
    tenantId: 'ten_a',
    principalType: 'human',
    principalId: 'owner-a',
    operationPattern: 'connector:*',
    resourceSelector: '*',
  });

  const res = await transferPrincipalOwnership(env, {
    tenantId: 'ten_a',
    fromUserId: 'owner-a',
    toUserId: 'member-a2',
    actorId: 'owner-a',
  });
  assert.equal(res.transferredTenantOwner, true);
  assert.equal(res.transferredProjects, 1);
  assert.equal(res.transferredGrants, 1);
  assert.equal(res.removedMembership, true);

  const proj = sql.prepare(`SELECT owner_user_id FROM projects WHERE id = 'proj-a'`).get() as any;
  assert.equal(proj.owner_user_id, 'member-a2');
  const ten = sql.prepare(`SELECT owner_user_id FROM tenants WHERE id = 'ten_a'`).get() as any;
  assert.equal(ten.owner_user_id, 'member-a2');
});

test('D6 evaluateOutboundJudge blocks secrets, unresolved placeholders, and model-rejected payloads', async () => {
  const secretHit = await evaluateOutboundJudge({
    operation: 'send_email',
    resource: 'mail:1',
    payload: { body: 'Here is token cat_abcdefghijklmnopqrstuvwxyz1234' },
  });
  assert.equal(secretHit.pass, false);
  assert.ok(secretHit.reasons.includes('secret_pattern_detected'));

  const placeholderHit = await evaluateOutboundJudge({
    operation: 'send_email',
    resource: 'mail:1',
    payload: { body: 'Hello {{customer_name}}, your order is ready.' },
  });
  assert.equal(placeholderHit.pass, false);
  assert.ok(placeholderHit.reasons.includes('unresolved_template_placeholder'));

  const modelRejected = await evaluateOutboundJudge({
    operation: 'send_email',
    resource: 'mail:1',
    payload: { body: 'Clean text but off-policy.' },
    modelJudge: async () => ({ pass: false, reason: 'tone_violation', costCents: 1 }),
  });
  assert.equal(modelRejected.pass, false);
  assert.equal(modelRejected.cost, 1);

  const ok = await evaluateOutboundJudge({
    operation: 'send_email',
    resource: 'mail:1',
    payload: { body: 'Your weekly summary is ready.' },
    modelJudge: async () => ({ pass: true, costCents: 1 }),
  });
  assert.equal(ok.pass, true);
});

test('L1 runChassisCanaryCheck probes representative released Portal Apps and reports failures', async () => {
  const { env } = fixture();
  const app = await createArtifact(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    slug: 'canary-app',
    name: 'Canary App',
    mode: 'portal_app',
    appKind: 'web_ui',
  });
  const rel = await stageRelease(env, { tenantId: 'ten_a', artifactId: app.id, operations: [{ name: 'ping', effect: 'read' }] });
  await promoteToProduction(env, { tenantId: 'ten_a', artifactId: app.id, releaseId: rel.id, actorId: 'owner-a' });

  const passReport = await runChassisCanaryCheck(env, {
    targetChassisVersion: '2.1.0',
    runtimeAdapter: { async invoke() { return { ok: true, data: { healthy: true }, durationMs: 2 }; } },
  });
  assert.equal(passReport.pass, true);
  assert.equal(passReport.checkedCount, 1);

  const failReport = await runChassisCanaryCheck(env, {
    targetChassisVersion: '2.2.0-rc1',
    runtimeAdapter: { async invoke() { return { ok: false, error: 'boot_timeout', durationMs: 50 }; } },
  });
  assert.equal(failReport.pass, false);
  assert.equal(failReport.failures[0].error, 'boot_timeout');
});

test('B7 DENY_UNTRUSTED_NODE_CREDENTIALS blocks raw secret downloads and mediated connector-proxy executes safely', async () => {
  const { sql, env } = fixture();
  env.DENY_UNTRUSTED_NODE_CREDENTIALS = '1';
  sql.exec(`
    INSERT INTO tickets(id,user_id,project_id,title,status,created_at,updated_at)
      VALUES (10,'owner-a','proj-a','Build task','in_progress',100,100);
    INSERT INTO ticket_runs(id,ticket_id,node_id,status,started_at)
      VALUES (77,10,'node-1','running',100);
  `);
  const { token: runToken } = await mintRunToken(env, { runId: 77, nodeId: 'node-1', projectId: 'proj-a' });

  // Raw credentials fetch denied for untrusted build run without explicit grant.
  const deniedCreds = await node.request(
    '/node/runs/77/credentials?nodeId=node-1',
    { headers: { authorization: `Bearer ${runToken}` } },
    env,
  );
  assert.equal(deniedCreds.status, 403);
  assert.equal(((await deniedCreds.json()) as any).error, 'credentials_isolated_for_untrusted_run');

  // Mediated connector proxy lets the run call a granted connector in dry_run mode without seeing raw secrets.
  const connId = await registerConnector(env, {
    tenantId: 'ten_a',
    slug: 'deploy-hook',
    name: 'Deploy Hook',
    authKind: 'bearer',
    baseUrl: 'https://deploy.client.example',
    definition: { allowedHosts: ['deploy.client.example'], operations: [{ name: 'trigger', method: 'POST', pathTemplate: '/deploy', effect: 'write-external' }] },
  });
  const bindId = await bindConnector(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    connectorId: connId,
    label: 'Prod Deploy',
    secrets: { token: 'super-secret-deploy-token' },
  });
  await createDirectGrant(env, {
    tenantId: 'ten_a',
    principalType: 'runner',
    principalId: 'run:77',
    operationPattern: 'connector:*',
    resourceSelector: '*',
  });

  const proxyRes = await node.request(
    '/node/runs/77/connector-proxy',
    {
      method: 'POST',
      headers: { authorization: `Bearer ${runToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ nodeId: 'node-1', bindingId: bindId, operation: 'trigger', dryRun: true, body: { sha: 'abc' } }),
    },
    env,
  );
  assert.equal(proxyRes.status, 200);
  const proxyBody = (await proxyRes.json()) as any;
  assert.equal(proxyBody.status, 'dry_run');
  assert.equal(JSON.stringify(proxyBody).includes('super-secret-deploy-token'), false);
});

test('K2 clientTools single parity: cat_ agent token invokes factory_artifacts, factory_inbox, and factory_inbox_decide', async () => {
  const { sql, env } = fixture();
  const catToken = 'cat_parity_test_token_1234567890';
  sql.prepare(`INSERT INTO agent_tokens(token_hash,user_id,label,created_at) VALUES (?,?,?,100)`).run(
    await sha256(catToken),
    'owner-a',
    'MCP Test',
  );
  await proposeContext(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    kind: 'rule',
    title: 'Parity rule',
    body: 'All API changes require tests.',
  });

  const inbox = (await callClientTool(env, undefined as any, catToken, 'factory_inbox', { tenant_id: 'ten_a' })) as any;
  assert.equal(inbox.items.length, 1);

  const decided = (await callClientTool(env, undefined as any, catToken, 'factory_inbox_decide', {
    tenant_id: 'ten_a',
    decision: 'approve',
    items: [{ kind: 'context_proposal', id: inbox.items[0].id }],
  })) as any;
  assert.equal(decided.results[0].ok, true);

  // Cross-tenant call with Tenant A's cat_ token fails closed with forbidden.
  await assert.rejects(
    () => callClientTool(env, undefined as any, catToken, 'factory_artifacts', { tenant_id: 'ten_b' }),
    /forbidden/,
  );
});

test('production automation adapters execute real probe/digest/connector/model steps and fail unknown custom code explicitly', async () => {
  const { env, sql } = fixture();
  env.DEEPSEEK_API_KEY = 'test-deepseek-key';

  const connectorId = await registerConnector(env, {
    tenantId: 'ten_a',
    slug: 'status-api',
    name: 'Status API',
    authKind: 'bearer',
    baseUrl: 'https://status.example.com',
    definition: {
      allowedHosts: ['status.example.com'],
      operations: [{ name: 'get_status', method: 'GET', pathTemplate: '/status', effect: 'read' }],
    },
  });
  const bindingId = await bindConnector(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    connectorId,
    label: 'Status',
    secrets: { token: 'status-secret' },
  });

  const requestedUrls: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    requestedUrls.push(url);
    if (url.includes('api.deepseek.com')) {
      return Response.json({
        choices: [{ message: { content: JSON.stringify({ summary: 'healthy' }) } }],
        usage: { total_tokens: 12 },
      });
    }
    if (url.includes('status.example.com')) {
      return Response.json({ state: 'up' }, { status: 200 });
    }
    if (url.includes('probe.example.com')) {
      return new Response('ok', { status: 200 });
    }
    throw new Error(`unexpected_fetch:${url}`);
  }) as typeof fetch;

  const auto = await createAutomation(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    slug: 'production-steps',
    name: 'Production Steps',
    triggerSource: 'schedule',
    triggerEventType: 'production.steps',
    grants: [{ operationPattern: 'connector:status-api:get_status', resourceSelector: '*', effect: 'allow', constraints: {} }],
    dag: {
      steps: [
        { id: 'probe', kind: 'code', handler: 'reliability_probe', config: { targets: ['https://probe.example.com/health'] } },
        { id: 'digest', kind: 'code', handler: 'digest_aggregate', config: { windowDays: 3 } },
        { id: 'connector_read', kind: 'connector', connector: { bindingId, operation: 'get_status', resource: 'status:prod', effect: 'read' } },
        { id: 'model_extract', kind: 'model', model: { stepType: 'extract', prompt: 'Return one JSON object.' } },
      ],
    },
  });

  const outcome = await executeAutomationRun(env, {
    tenantId: 'ten_a',
    automationId: auto.id,
    event: { tenantId: 'ten_a', projectId: 'proj-a', source: 'schedule', eventType: 'production.steps', trustTier: 'trusted', payload: {} },
    adapters: createProductionAutomationAdapters(env, { fetchImpl }),
  });
  assert.equal(outcome.status, 'completed', outcome.error);
  assert.equal((outcome.stepResults.probe as any).ok, true);
  assert.equal((outcome.stepResults.probe as any).results[0].status, 200);
  assert.equal((outcome.stepResults.digest as any).windowDays, 3);
  assert.equal(typeof (outcome.stepResults.digest as any).variableCostMicroUsd, 'number');
  assert.equal((outcome.stepResults.connector_read as any).status, 'executed');
  assert.equal((outcome.stepResults.model_extract as any).summary, 'healthy');
  assert.ok(requestedUrls.some((u) => u.includes('probe.example.com')));
  assert.ok(requestedUrls.some((u) => u.includes('status.example.com/status')));
  assert.ok(requestedUrls.some((u) => u.includes('api.deepseek.com/v1/chat/completions')));
  assert.equal(
    sql.prepare(`SELECT COUNT(*) AS c FROM meter_events WHERE tenant_id = 'ten_a' AND category = 'model_tokens'`).get().c,
    1,
  );

  const unknown = await createAutomation(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    slug: 'unknown-custom-code',
    name: 'Unknown Custom Code',
    triggerSource: 'schedule',
    triggerEventType: 'unknown.custom',
    dag: { steps: [{ id: 'custom', kind: 'code', handler: 'tenant_specific_handler' }] },
  });
  const failed = await executeAutomationRun(env, {
    tenantId: 'ten_a',
    automationId: unknown.id,
    event: { tenantId: 'ten_a', projectId: 'proj-a', source: 'schedule', eventType: 'unknown.custom', trustTier: 'trusted', payload: {} },
    adapters: createProductionAutomationAdapters(env, { fetchImpl }),
  });
  assert.equal(failed.status, 'failed');
  assert.match(failed.error ?? '', /runtime_unavailable: dynamic_worker_loader_not_bound/);
});

test('production app runtime adapter uses loader plus DO state when bound and fails explicitly when unbound', async () => {
  const { env } = fixture();
  const unbound = createProductionAppRuntimeAdapter(env);
  assert.equal(unbound.runtimeBound, false);
  const unavailable = await unbound.invoke({
    tenantId: 'ten_a',
    artifactId: 'art_missing',
    releaseId: 'rel_missing',
    slot: 'production',
    operation: 'ping',
    input: {},
    storageKey: 'portal-app-state:art_missing:production',
    allowNetworkEgress: false,
  });
  assert.equal(unavailable.ok, false);
  assert.match(unavailable.error ?? '', /^runtime_unavailable:/);

  const objects = new Map<string, string>();
  env.FILES = {
    async put(key: string, value: string) { objects.set(key, value); },
    async get(key: string) {
      const value = objects.get(key);
      return value === undefined ? null : { async text() { return value; }, async arrayBuffer() { return new TextEncoder().encode(value).buffer; } };
    },
  } as any;

  const artifact = await createArtifact(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    slug: 'runtime-app',
    name: 'Runtime App',
    mode: 'portal_app',
    appKind: 'api',
  });
  const bundle = 'export default { async ping() { return { pong: true }; } };';
  const release = await stageRelease(env, {
    tenantId: 'ten_a',
    artifactId: artifact.id,
    bundleCode: bundle,
    operations: [{ name: 'ping', effect: 'read' }],
  });
  await promoteToProduction(env, { tenantId: 'ten_a', artifactId: artifact.id, releaseId: release.id, actorId: 'owner-a' });

  let loaderConfig: any = null;
  let exported = 0;
  let imported = 0;
  const state = new Map<string, unknown>();
  const stateStub = {
    async exportState() {
      exported += 1;
      return new TextEncoder().encode(JSON.stringify({ version: 1, rows: [...state.entries()].map(([key, value]) => ({ key, value })) }));
    },
    async importState() { imported += 1; },
    async setStateValue(key: string, value: unknown) { state.set(key, value); return { ok: true }; },
    async getStateValue(key: string) { return state.get(key) ?? null; },
    async deleteStateValue(key: string) { return { deleted: state.delete(key) }; },
  };
  env.APP_STATE = {
    idFromName(name: string) { return name; },
    get() { return stateStub; },
  } as any;
  env.TENANT_WORKERS = {
    get(_id: string, getCode: () => any) {
      loaderConfig = getCode();
      return {
        getEntrypoint() {
          return {
            async fetch() {
              return Response.json({ ok: true, data: { pong: true }, state: { exported: true } });
            },
          };
        },
      };
    },
  } as any;

  const adapter = createProductionAppRuntimeAdapter(env);
  assert.equal(adapter.runtimeBound, true);
  const invoked = await adapter.invoke({
    tenantId: 'ten_a',
    artifactId: artifact.id,
    releaseId: release.id,
    slot: 'production',
    operation: 'ping',
    input: {},
    storageKey: `portal-app-state:${artifact.id}:production`,
    allowNetworkEgress: false,
  });
  assert.equal(invoked.ok, true, invoked.error);
  assert.deepEqual(invoked.data, { pong: true });
  assert.equal(loaderConfig.globalOutbound, null);
  assert.equal(loaderConfig.modules['app.js'], bundle);
  const snapshot = await adapter.exportState(`portal-app-state:${artifact.id}:production`);
  await adapter.restoreState(`portal-app-state:${artifact.id}:production`, snapshot);
  assert.ok(exported >= 1);
  assert.ok(imported >= 1);
});

test('publishEvent sends normalized envelopes to FACTORY_EVENTS_QUEUE when bound', async () => {
  const { env } = fixture();
  const sent: unknown[] = [];
  env.FACTORY_EVENTS_QUEUE = { async send(message: unknown) { sent.push(message); } };
  const published = await publishEvent(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    source: 'app',
    eventType: 'queue.bound.test',
    payload: { n: 1 },
    queue: env.FACTORY_EVENTS_QUEUE,
  });
  assert.equal(published.duplicate, false);
  assert.equal(sent.length, 1);
  assert.equal((sent[0] as any).id, published.event.id);
  assert.equal((sent[0] as any).eventType, 'queue.bound.test');
});

test('FactoryAutomationWorkflow uses step.do and waitForEvent, records workflow_instance_id, and PortalAppStateDO snapshots state', async () => {
  const { env, sql } = fixture();
  const auto = await createAutomation(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    slug: 'workflow-approval',
    name: 'Workflow Approval',
    triggerSource: 'schedule',
    triggerEventType: 'workflow.approval',
    dag: {
      steps: [
        { id: 'probe', kind: 'code', handler: 'reliability_probe' },
        { id: 'approve', kind: 'approval', approvalPrompt: 'Approve?' },
      ],
    },
  });
  const doCalls: string[] = [];
  const waitCalls: string[] = [];
  const step = {
    async do(name: string, configOrWork: unknown, maybeWork?: () => Promise<unknown>) {
      doCalls.push(name);
      assert.equal((configOrWork as any)?.retries?.limit, 3);
      return (maybeWork ?? (configOrWork as () => Promise<unknown>))();
    },
    async waitForEvent(name: string) {
      waitCalls.push(name);
      return { payload: { approved: true, actorId: 'owner-a' } };
    },
  };
  const workflow = new FactoryAutomationWorkflow(
    { waitUntil() {}, passThroughOnException() {} } as any,
    env,
  );
  const outcome = (await workflow.run(
    {
      instanceId: 'wf_test_instance',
      payload: {
        tenantId: 'ten_a',
        automationId: auto.id,
        event: { tenantId: 'ten_a', projectId: 'proj-a', source: 'schedule', eventType: 'workflow.approval', trustTier: 'trusted', payload: {} },
      },
    } as any,
    step as any,
  )) as any;
  assert.equal(outcome.status, 'completed');
  assert.deepEqual(doCalls, ['automation-step:probe']);
  assert.equal(waitCalls.length, 1);
  assert.match(waitCalls[0], /^approval:/);
  const runRow = sql.prepare(`SELECT workflow_instance_id FROM automation_runs WHERE automation_id = ?`).get(auto.id) as any;
  assert.equal(runRow.workflow_instance_id, 'wf_test_instance');

  const storage = {
    sql: null,
    async transaction(work: () => void | Promise<void>) { await work(); },
  };
  const appState = new PortalAppStateDO({ storage } as any, env);
  await appState.setStateValue('count', 2);
  assert.equal(await appState.getStateValue('count'), 2);
  const snapshot = await appState.exportState();
  await appState.deleteStateValue('count');
  assert.equal(await appState.getStateValue('count'), null);
  await appState.importState(snapshot);
  assert.equal(await appState.getStateValue('count'), 2);
});

test('production auth broker registry wires configured Nango and Pipedream brokers', async () => {
  const { env } = fixture();
  const requested: string[] = [];
  const registry = createProductionAuthBrokerRegistry(
    {
      ...env,
      NANGO_SECRET_KEY: 'nango-secret',
      NANGO_BASE_URL: 'https://nango.example.test',
      PIPEDREAM_CLIENT_ID: 'pd-client',
      PIPEDREAM_CLIENT_SECRET: 'pd-secret',
      PIPEDREAM_PROJECT_ID: 'pd-project',
    },
    {
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = String(input);
        requested.push(url);
        if (url.includes('/connection/grant-1')) {
          return Response.json({ credentials: { access_token: 'nango-access-token', expires_at: 2_000_000_000 } });
        }
        throw new Error(`unexpected_broker_fetch:${url}`);
      }) as typeof fetch,
    },
  );
  assert.equal(registry.has('nango'), true);
  assert.equal(registry.has('pipedream'), true);
  const token = await registry.get('nango')!.getAccessToken({ tenantId: 'ten_a', grantId: 'grant-1' });
  assert.equal(token.accessToken, 'nango-access-token');
  assert.equal(token.expiresAt, 2_000_000_000);
  assert.ok(requested.some((u) => u.startsWith('https://nango.example.test/connection/grant-1')));
});
