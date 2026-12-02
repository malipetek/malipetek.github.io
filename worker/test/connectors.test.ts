/*
 * Track 2B tests — connectors.ts: declarative connector definitions (C1),
 * vault-bound credentials, the pluggable AuthBroker boundary (C4), safe
 * external writes through queued_writes (C5), operation audit + metering
 * (C6) and generic ingress (C3). Everything runs against the real schema —
 * migrations 0001..0053 replayed into in-memory node:sqlite behind the same
 * D1 shim the other suites use — with a mocked fetchImpl and a test
 * SECRETS_MASTER_KEY ring.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import {
  validateOutboundUrl,
  scrubSecrets,
  timingSafeEqual,
  registerConnector,
  bindConnector,
  invokeConnectorOperation,
  approveAndExecuteQueuedWrite,
  rejectQueuedWrite,
  registerIngressEndpoint,
  verifyWebhookIngress,
  normalizeEmailDrop,
  type AuthBroker,
  type BrokerRegistry,
  type ConnectorFetchImpl,
  type ConnectorDefinition,
} from '../src/connectors.ts';
import { encoder, type Env } from '../src/shared.ts';
import type { GrantRule } from '../src/grants.ts';

/* ——————————————————————— fixture ——————————————————————— */

const MASTER_KEY = 'k1:test-master-key-value';
const SECRET = 'sk-live-9f8e7d6c5b4a';
const TENANT = 'ten_a';
const HOST = 'api.service.example';

const DEF: ConnectorDefinition = {
  allowedHosts: [HOST],
  operations: [
    {
      name: 'getRecord',
      method: 'GET',
      pathTemplate: '/v1/records/{id}',
      effect: 'read',
    },
    {
      name: 'createRecord',
      method: 'POST',
      pathTemplate: '/v1/records',
      effect: 'write-external',
      classifications: ['restricted'],
    },
    {
      name: 'updateRecord',
      method: 'PATCH',
      pathTemplate: '/v1/records/{id}',
      effect: 'write-internal',
      trustTier: 'untrusted',
    },
  ],
};

const ALLOW_ALL: GrantRule[] = [
  { operationPattern: 'connector:records-api:*', resourceSelector: '*', effect: 'allow' },
];

function fixture() {
  const sql = new DatabaseSync(':memory:');
  for (const file of readdirSync(new URL('../migrations/', import.meta.url)).filter((f) => f.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  }
  const DB = {
    prepare(query: string) {
      // node:sqlite binds strictly positionally; rewrite D1-style ?NNN params.
      const order: number[] = [];
      let maxIdx = 0;
      const rewritten = query.replace(/\?(\d*)/g, (_match, digits: string) => {
        const idx = digits ? parseInt(digits, 10) : maxIdx + 1;
        if (idx > maxIdx) maxIdx = idx;
        order.push(idx - 1);
        return '?';
      });
      let values: unknown[] = [];
      const stmt = {
        bind(...args: unknown[]) {
          values = order.length ? order.map((i) => args[i]) : args;
          return stmt;
        },
        async first() {
          return sql.prepare(rewritten).get(...(values as never[])) ?? null;
        },
        async all() {
          return { results: sql.prepare(rewritten).all(...(values as never[])) };
        },
        async run() {
          const r = sql.prepare(rewritten).run(...(values as never[]));
          return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
        },
      };
      return stmt;
    },
    async batch(statements: { run: () => Promise<unknown> }[]) {
      return Promise.all(statements.map((s) => s.run()));
    },
  };
  const env = { DB, SECRETS_MASTER_KEY: MASTER_KEY } as unknown as Env;
  return { sql, env };
}

function seedTenant(sql: DatabaseSync, id: string) {
  sql.prepare(`INSERT INTO tenants (id, slug, name, owner_user_id, created_at, updated_at) VALUES (?, ?, ?, NULL, 1, 1)`)
    .run(id, id, `Tenant ${id}`);
}

interface CapturedCall {
  url: string;
  init: { method: string; headers: Record<string, string>; body?: string };
}

function mockFetch(
  handler: (call: CapturedCall) => { status: number; body?: string } | never,
): { calls: CapturedCall[]; impl: ConnectorFetchImpl } {
  const calls: CapturedCall[] = [];
  const impl: ConnectorFetchImpl = async (url, init) => {
    const call = { url, init };
    calls.push(call);
    const out = handler(call);
    return { status: out.status, text: async () => out.body ?? '{}' };
  };
  return { calls, impl };
}

const okJson = () => ({ status: 200, body: '{"ok":true,"id":"rec_1"}' });

async function setupBound(env: Env, authKind: 'bearer' | 'api_key' | 'basic' | 'oauth_broker' = 'bearer') {
  const connectorId = await registerConnector(env, {
    tenantId: TENANT,
    slug: 'records-api',
    name: 'Records API',
    authKind,
    baseUrl: `https://${HOST}`,
    definition: DEF,
    createdBy: 'tester',
  });
  const bindingId = await bindConnector(env, {
    tenantId: TENANT,
    connectorId,
    label: 'main',
    secrets: { access_token: SECRET, api_key: SECRET },
  });
  return { connectorId, bindingId };
}

function invoke(env: Env, extra: Record<string, unknown> = {}) {
  return invokeConnectorOperation(env, {
    tenantId: TENANT,
    bindingId: extra.bindingId as string,
    operation: 'getRecord',
    resource: 'records/rec_1',
    params: { id: 'rec_1' },
    principalType: 'agent',
    principalId: 'agent_1',
    callerGrants: ALLOW_ALL,
    ...extra,
  });
}

/* ————————————————————— SSRF guard & scrubbing ————————————————————— */

test('validateOutboundUrl enforces https, rejects local/link-local/IP literals and unapproved hosts', () => {
  assert.equal(validateOutboundUrl(`https://${HOST}/v1/x`, [HOST]).hostname, HOST);
  assert.equal(validateOutboundUrl(`https://${HOST.toUpperCase()}/v1/x`, [HOST]).hostname, HOST);
  for (const bad of [
    `http://${HOST}/x`, // non-https
    'https://localhost/x',
    'https://127.0.0.1/x',
    'https://10.1.2.3/x',
    'https://172.20.4.5/x',
    'https://192.168.1.9/x',
    'https://169.254.169.254/latest/meta-data',
    'https://[::1]/x',
    'https://8.8.8.8/x', // raw IP literal, public or not
    'https://unapproved.example.com/x',
  ]) {
    assert.throws(() => validateOutboundUrl(bad, [HOST]), undefined, bad);
  }
});

test('scrubSecrets removes every occurrence and timingSafeEqual compares', () => {
  const text = `err ${SECRET} again ${SECRET} tail`;
  const out = scrubSecrets(text, [SECRET, 'short']);
  assert.ok(!out.includes(SECRET));
  assert.ok(out.includes('[redacted]'));
  assert.equal(scrubSecrets('nothing', ['']), 'nothing');
  assert.ok(timingSafeEqual('abc', 'abc'));
  assert.ok(!timingSafeEqual('abc', 'abd'));
  assert.ok(!timingSafeEqual('abc', 'abcd'));
});

/* ————————————————— registration & binding ————————————————— */

test('registerConnector validates slug and requires allow-listed hosts for HTTP connectors', async () => {
  const { sql, env } = fixture();
  seedTenant(sql, TENANT);
  await assert.rejects(() =>
    registerConnector(env, { tenantId: TENANT, slug: 'Bad Slug!', name: 'x', authKind: 'none', definition: DEF }),
  );
  await assert.rejects(() =>
    registerConnector(env, {
      tenantId: TENANT,
      slug: 'no-hosts',
      name: 'x',
      authKind: 'none',
      baseUrl: `https://${HOST}`,
      definition: { allowedHosts: [], operations: DEF.operations },
    }),
  );
  await assert.rejects(() =>
    registerConnector(env, {
      tenantId: TENANT,
      slug: 'plain-http',
      name: 'x',
      authKind: 'none',
      baseUrl: `http://${HOST}`,
      definition: DEF,
    }),
  );
  const id = await registerConnector(env, {
    tenantId: TENANT,
    slug: 'records-api',
    name: 'Records API',
    authKind: 'none',
    baseUrl: `https://${HOST}`,
    definition: DEF,
  });
  const row = sql.prepare(`SELECT slug, status FROM connectors WHERE id = ?`).get(id) as { slug: string; status: string };
  assert.equal(row.slug, 'records-api');
  assert.equal(row.status, 'active');
});

test('registerConnector rejects invalid authKind values with a clear validation error', async () => {
  const { sql, env } = fixture();
  seedTenant(sql, TENANT);
  await assert.rejects(
    registerConnector(env, {
      tenantId: TENANT,
      slug: 'bad-auth',
      name: 'Bad Auth',
      authKind: 'webhook_hmac' as never,
      definition: DEF,
    }),
    /Invalid connector authKind: webhook_hmac\. Expected one of: none, api_key, bearer, basic, oauth_native, oauth_broker, hmac_webhook, email_drop/,
  );
});

test('shared catalog connector slugs are unique even though tenant_id is NULL', async () => {
  const { sql, env } = fixture();
  await registerConnector(env, {
    slug: 'shared-records',
    name: 'Shared Records',
    authKind: 'none',
    definition: DEF,
  });
  await assert.rejects(
    registerConnector(env, {
      slug: 'shared-records',
      name: 'Shared Records Again',
      authKind: 'none',
      definition: DEF,
    }),
    /Shared catalog connector slug already exists/,
  );
  assert.throws(
    () =>
      sql
        .prepare(
          `INSERT INTO connectors (id, tenant_id, slug, name, auth_kind, definition_json, status, created_at, updated_at)
           VALUES ('direct-shared-dupe', NULL, 'shared-records', 'Direct', 'none', '{}', 'active', 1, 1)`,
        )
        .run(),
    /UNIQUE constraint failed/,
  );
});

/* ——————————————————— read ops & vault auth ——————————————————— */

test('read op executes with vault-injected bearer; plaintext secret never reaches D1', async () => {
  const { sql, env } = fixture();
  seedTenant(sql, TENANT);
  const { bindingId } = await setupBound(env);

  const stored = sql.prepare(`SELECT secrets_json FROM connector_bindings WHERE id = ?`).get(bindingId) as {
    secrets_json: string;
  };
  assert.ok(!stored.secrets_json.includes(SECRET));
  assert.ok(stored.secrets_json.includes('v2.'));

  const { calls, impl } = mockFetch(okJson);
  const res = await invoke(env, { bindingId, fetchImpl: impl });
  assert.equal(res.status, 'executed');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `https://${HOST}/v1/records/rec_1`);
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${SECRET}`);

  const logs = sql.prepare(`SELECT ok, effect, trust_tier FROM operation_logs WHERE operation = 'getRecord'`).all() as {
    ok: number;
    effect: string;
    trust_tier: string;
  }[];
  assert.equal(logs.length, 1);
  assert.equal(logs[0].ok, 1);
  assert.equal(logs[0].effect, 'read');
  assert.equal(logs[0].trust_tier, 'trusted');
  const metered = sql.prepare(`SELECT COUNT(*) AS c FROM meter_events WHERE category = 'connector_call'`).get() as {
    c: number;
  };
  assert.equal(metered.c, 1);
});

test('api_key auth injects the configured header name', async () => {
  const { sql, env } = fixture();
  seedTenant(sql, TENANT);
  const { bindingId } = await setupBound(env, 'api_key');
  const def: ConnectorDefinition = {
    ...DEF,
    operations: [{ ...DEF.operations[0], authHeader: 'X-Api-Key' }, ...DEF.operations.slice(1)],
  };
  await env.DB.prepare(`UPDATE connectors SET definition_json = ?`).bind(JSON.stringify(def)).run();
  const { calls, impl } = mockFetch(okJson);
  await invoke(env, { bindingId, fetchImpl: impl });
  assert.equal(calls[0].init.headers['X-Api-Key'], SECRET);
  assert.equal(calls[0].init.headers.Authorization, undefined);
});

test('path params are URL-encoded and secrets are scrubbed from HTTP error text', async () => {
  const { sql, env } = fixture();
  seedTenant(sql, TENANT);
  const { bindingId } = await setupBound(env);

  const { calls, impl } = mockFetch(okJson);
  await invoke(env, { bindingId, fetchImpl: impl, params: { id: 'a/b?c' } });
  assert.equal(calls[0].url, `https://${HOST}/v1/records/a%2Fb%3Fc`);

  const failing = mockFetch(() => {
    throw new Error(`upstream rejected the credential ${SECRET} loudly`);
  });
  await assert.rejects(
    invoke(env, { bindingId, fetchImpl: failing.impl }),
    (err: Error) => {
      assert.ok(!err.message.includes(SECRET));
      assert.ok(err.message.includes('[redacted]'));
      return true;
    },
  );
  const row = sql
    .prepare(`SELECT ok, error FROM operation_logs WHERE ok = 0 ORDER BY id DESC LIMIT 1`)
    .get() as { ok: number; error: string };
  assert.ok(!row.error.includes(SECRET));

  const httpErr = mockFetch(() => ({ status: 401, body: `bad token ${SECRET}` }));
  const res = await invoke(env, { bindingId, fetchImpl: httpErr.impl });
  assert.equal(res.status, 'executed');
  if (res.status === 'executed') {
    assert.equal(res.httpStatus, 401);
    assert.ok(!JSON.stringify(res.data).includes(SECRET));
  }
});

/* ————————————————— safe external writes (C5) ————————————————— */

test('write-external queues by default; approval executes it; journal follows lifecycle', async () => {
  const { sql, env } = fixture();
  seedTenant(sql, TENANT);
  const { bindingId } = await setupBound(env);
  const { calls, impl } = mockFetch(okJson);

  const res = await invoke(env, {
    bindingId,
    operation: 'createRecord',
    resource: 'records',
    params: {},
    body: { name: 'new' },
    fetchImpl: impl,
  });
  assert.equal(res.status, 'queued');
  assert.equal(calls.length, 0); // no external call while queued
  const qw = res.status === 'queued' ? res.queuedWriteId : '';
  const row = sql.prepare(`SELECT status, mode, binding_id FROM queued_writes WHERE id = ?`).get(qw) as {
    status: string;
    mode: string;
  };
  assert.equal(row.status, 'pending');
  assert.equal(row.mode, 'deferred_outbox');
  const journal = sql
    .prepare(`SELECT event FROM change_journal WHERE entity_type = 'connector' AND entity_id = ?`)
    .all(qw) as { event: string }[];
  assert.deepEqual(journal.map((j) => j.event), ['proposed']);

  const decision = await approveAndExecuteQueuedWrite(env, {
    tenantId: TENANT,
    queuedWriteId: qw,
    actorId: 'human_1',
    fetchImpl: impl,
  });
  assert.equal(decision.status, 'executed');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.body, '{"name":"new"}');
  const after = sql.prepare(`SELECT status, decided_by, result_json FROM queued_writes WHERE id = ?`).get(qw) as {
    status: string;
    decided_by: string;
    result_json: string;
  };
  assert.equal(after.status, 'executed');
  assert.equal(after.decided_by, 'human_1');
  assert.ok(!after.result_json.includes(SECRET));
  const events = (
    sql.prepare(`SELECT event FROM change_journal WHERE entity_id = ? ORDER BY id`).all(qw) as { event: string }[]
  ).map((j) => j.event);
  assert.deepEqual(events, ['proposed', 'released']);
});

test('pause_resume mode is preserved on the queued write', async () => {
  const { sql, env } = fixture();
  seedTenant(sql, TENANT);
  const { bindingId } = await setupBound(env);
  const res = await invoke(env, {
    bindingId,
    operation: 'createRecord',
    resource: 'records',
    writeMode: 'pause_resume',
    workflowInstanceId: 'wf_9',
  });
  assert.equal(res.status, 'queued');
  if (res.status !== 'queued') return;
  const row = sql.prepare(`SELECT mode, workflow_instance_id FROM queued_writes WHERE id = ?`).get(res.queuedWriteId) as {
    mode: string;
    workflow_instance_id: string;
  };
  assert.equal(row.mode, 'pause_resume');
  assert.equal(row.workflow_instance_id, 'wf_9');
});

test('rejectQueuedWrite halts the pending write without calling fetch', async () => {
  const { sql, env } = fixture();
  seedTenant(sql, TENANT);
  const { bindingId } = await setupBound(env);
  const { calls, impl } = mockFetch(okJson);
  const res = await invoke(env, {
    bindingId,
    operation: 'createRecord',
    resource: 'records',
    fetchImpl: impl,
  });
  if (res.status !== 'queued') assert.fail('expected queued');
  const rejected = await rejectQueuedWrite(env, {
    tenantId: TENANT,
    queuedWriteId: res.queuedWriteId,
    actorId: 'human_1',
    reason: 'not needed',
  });
  assert.equal(rejected.status, 'rejected');
  assert.equal(calls.length, 0);
  const row = sql.prepare(`SELECT status FROM queued_writes WHERE id = ?`).get(res.queuedWriteId) as { status: string };
  assert.equal(row.status, 'rejected');
  await assert.rejects(() =>
    approveAndExecuteQueuedWrite(env, { tenantId: TENANT, queuedWriteId: res.queuedWriteId, actorId: 'human_1' }),
  );
});

test('dry_run previews without queueing or calling fetch', async () => {
  const { sql, env } = fixture();
  seedTenant(sql, TENANT);
  const { bindingId } = await setupBound(env);
  const { calls, impl } = mockFetch(okJson);
  const res = await invoke(env, {
    bindingId,
    operation: 'createRecord',
    resource: 'records',
    body: { x: 1 },
    writeMode: 'dry_run',
    fetchImpl: impl,
  });
  assert.equal(res.status, 'dry_run');
  if (res.status !== 'dry_run') return;
  assert.equal(res.preview.method, 'POST');
  assert.equal(res.preview.url, `https://${HOST}/v1/records`);
  assert.deepEqual(res.preview.body, { x: 1 });
  assert.equal(calls.length, 0);
  const queued = sql.prepare(`SELECT COUNT(*) AS c FROM queued_writes`).get() as { c: number };
  assert.equal(queued.c, 0);
});

test('preApproved write-external executes immediately and write-internal runs unmediated', async () => {
  const { sql, env } = fixture();
  seedTenant(sql, TENANT);
  const { bindingId } = await setupBound(env);
  const { calls, impl } = mockFetch(okJson);
  const direct = await invoke(env, {
    bindingId,
    operation: 'createRecord',
    resource: 'records',
    body: { ok: 1 },
    preApproved: true,
    fetchImpl: impl,
  });
  assert.equal(direct.status, 'executed');
  const internal = await invoke(env, {
    bindingId,
    operation: 'updateRecord',
    resource: 'records/rec_1',
    params: { id: 'rec_1' },
    body: { ok: 2 },
    fetchImpl: impl,
  });
  assert.equal(internal.status, 'executed');
  if (internal.status === 'executed') assert.equal(internal.trustTier, 'untrusted');
  assert.equal(calls.length, 2);
  const queued = sql.prepare(`SELECT COUNT(*) AS c FROM queued_writes`).get() as { c: number };
  assert.equal(queued.c, 0);
});

/* ————————————————— C4 broker & policy gates ————————————————— */

test('oauth_broker connectors fetch the access token through the broker registry', async () => {
  const { sql, env } = fixture();
  seedTenant(sql, TENANT);
  const connectorId = await registerConnector(env, {
    tenantId: TENANT,
    slug: 'records-api',
    name: 'Records API',
    authKind: 'oauth_broker',
    baseUrl: `https://${HOST}`,
    definition: DEF,
  });
  const bindingId = await bindConnector(env, {
    tenantId: TENANT,
    connectorId,
    label: 'brokered',
    authBroker: 'nango',
    brokerGrantId: 'grant_1',
  });
  let sawGrant = '';
  const broker: AuthBroker = {
    id: 'nango',
    connectUrl: async () => 'https://broker.invalid/connect',
    handleCallback: async () => ({ grantId: 'grant_1', provider: 'records' }),
    getAccessToken: async ({ grantId }) => {
      sawGrant = grantId;
      return { accessToken: 'fresh-broker-token', expiresAt: 9999999999 };
    },
    revoke: async () => {},
    health: async () => ({ ok: true, scopes: ['read'], expiresAt: 9999999999 }),
  };
  const brokerRegistry: BrokerRegistry = new Map([['nango', broker]]);
  const { calls, impl } = mockFetch(okJson);
  const res = await invoke(env, { bindingId, fetchImpl: impl, brokerRegistry });
  assert.equal(res.status, 'executed');
  assert.equal(sawGrant, 'grant_1');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer fresh-broker-token');
});

test('exhausted variable budget blocks connector_call before any HTTP', async () => {
  const { sql, env } = fixture();
  seedTenant(sql, TENANT);
  const { bindingId } = await setupBound(env);
  sql.prepare(
    `INSERT INTO budget_policies (id, scope_type, scope_id, cost_class, period, limit_cents, on_limit, enabled, created_at, updated_at)
     VALUES ('bp1', 'tenant', ?, 'variable', 'total', 5, 'pause', 1, 1, 1)`,
  ).run(TENANT);
  sql.prepare(
    `INSERT INTO meter_events (tenant_id, category, units, cost_micro_usd, billable, platform_fault, created_at)
     VALUES (?, 'connector_call', 1, 60000, 1, 0, 1)`,
  ).run(TENANT);
  const { calls, impl } = mockFetch(okJson);
  const res = await invoke(env, { bindingId, fetchImpl: impl });
  assert.equal(res.status, 'blocked');
  if (res.status === 'blocked') assert.match(res.reason, /budget/);
  assert.equal(calls.length, 0);
});

test('grant denial and cross-tenant binding access are refused', async () => {
  const { sql, env } = fixture();
  seedTenant(sql, TENANT);
  seedTenant(sql, 'ten_b');
  const { bindingId } = await setupBound(env);
  const { calls, impl } = mockFetch(okJson);

  const denied = await invoke(env, { bindingId, callerGrants: [] });
  assert.equal(denied.status, 'blocked');
  if (denied.status === 'blocked') assert.match(denied.reason, /grant_denied/);

  await assert.rejects(() => invoke(env, { bindingId, tenantId: 'ten_b', fetchImpl: impl }));
  assert.equal(calls.length, 0);
});

/* ———————————————————— C3: generic ingress ———————————————————— */

async function hmacHex(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(body));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

test('webhook ingress verifies sha256 HMAC; tampered signatures fail', async () => {
  const { sql, env } = fixture();
  seedTenant(sql, TENANT);
  const secret = 'wh-topsecret';
  await registerIngressEndpoint(env, {
    tenantId: TENANT,
    kind: 'webhook',
    slug: 'inbound-hook',
    secret,
    targetOperation: 'connector:records-api:createRecord',
  });
  const enc = sql.prepare(`SELECT secret_enc FROM ingress_endpoints WHERE slug = 'inbound-hook'`).get() as {
    secret_enc: string;
  };
  assert.ok(!enc.secret_enc.includes(secret));
  assert.ok(enc.secret_enc.startsWith('v2.'));

  const body = '{"event":"created","id":"rec_9"}';
  const sig = `sha256=${await hmacHex(secret, body)}`;
  const good = await verifyWebhookIngress(env, { slug: 'inbound-hook', rawBody: body, signatureHeader: sig });
  assert.equal(good.ok, true);
  assert.equal(good.endpoint?.tenantId, TENANT);
  assert.equal(good.endpoint?.targetOperation, 'connector:records-api:createRecord');

  const bad = await verifyWebhookIngress(env, {
    slug: 'inbound-hook',
    rawBody: `${body} `,
    signatureHeader: sig,
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.endpoint, undefined);
  const wrong = await verifyWebhookIngress(env, {
    slug: 'inbound-hook',
    rawBody: body,
    signatureHeader: `sha256=${'0'.repeat(64)}`,
  });
  assert.equal(wrong.ok, false);
  const missing = await verifyWebhookIngress(env, {
    slug: 'inbound-hook',
    rawBody: body,
    signatureHeader: null,
  });
  assert.equal(missing.ok, false);
});

test('email_drop normalizes into an untrusted event envelope', async () => {
  const { sql, env } = fixture();
  seedTenant(sql, TENANT);
  sql.prepare(`INSERT INTO projects (id, slug, name, created_at) VALUES ('proj_a', 'proj-a', 'Proj A', 1)`).run();
  sql.prepare(
    `INSERT INTO artifacts (id, tenant_id, project_id, slug, name, mode, created_at, updated_at)
     VALUES ('art_1', ?, 'proj_a', 'app', 'App', 'portal_app', 1, 1)`,
  ).run(TENANT);
  await registerIngressEndpoint(env, {
    tenantId: TENANT,
    kind: 'email_drop',
    slug: 'mail-in',
    targetArtifactId: 'art_1',
    targetOperation: 'intake',
  });
  const event = await normalizeEmailDrop(env, {
    slug: 'mail-in',
    from: 'sender@example.net',
    subject: 'Hello there',
    text: 'body text',
    attachmentNames: ['a.pdf'],
  });
  assert.equal(event.trustTier, 'untrusted');
  assert.equal(event.tenantId, TENANT);
  assert.equal(event.targetArtifactId, 'art_1');
  assert.equal(event.targetOperation, 'intake');
  assert.deepEqual(event.payload, {
    from: 'sender@example.net',
    subject: 'Hello there',
    text: 'body text',
    attachmentNames: ['a.pdf'],
  });
  await assert.rejects(() => normalizeEmailDrop(env, { slug: 'nope', from: 'x', subject: 'x', text: 'x' }));
});
