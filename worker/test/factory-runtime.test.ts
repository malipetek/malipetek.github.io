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
import { createAutomation } from '../src/automations.ts';
import { publishEvent } from '../src/eventBus.ts';
import { bindConnector, registerConnector, registerIngressEndpoint } from '../src/connectors.ts';
import { createArtifact, promoteToProduction, stageRelease } from '../src/portalApps.ts';
import { createDirectGrant } from '../src/grants.ts';
import { mintRunToken } from '../src/nodeAuth.ts';
import { node } from '../src/node.ts';
import { callClientTool } from '../src/clientTools.ts';
import { proposeContext } from '../src/context.ts';
import { sha256 } from '../src/shared.ts';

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
