import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import {
  createHttpOAuthBrokerAdapter,
  generateConnectorFromGraphQL,
  generateConnectorFromOpenApi,
  listConnectorCatalog,
  publishConnectorToCatalog,
  recordConnectorHealthCheck,
  registerMcpWrapper,
  verifyMcpWrapperCall,
} from '../src/connectorCatalog.ts';
import { bindConnector, registerConnector } from '../src/connectors.ts';
import { listPendingEvents } from '../src/eventBus.ts';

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
      ('proj-a','proj-a','Project A','owner-a','ten_a',100);
  `);
  return { sql, env: { DB, SECRETS_MASTER_KEY: 'k1:phase4-catalog-key' } as any };
}

test('C2 OpenAPI generator curates operations, sets allowedHosts, and emits typed client', () => {
  const spec = {
    servers: [{ url: 'https://api.records.example' }],
    paths: {
      '/v1/items': {
        get: { operationId: 'listItems' },
        post: { operationId: 'createItem' },
      },
      '/v1/items/{id}': {
        delete: { operationId: 'deleteItem' },
      },
    },
  };
  const out = generateConnectorFromOpenApi(spec, {
    slug: 'records-api',
    name: 'Records API',
    allowOperations: ['listItems', 'createItem'],
  });
  assert.equal(out.totalSpecOperations, 3);
  assert.equal(out.curatedCount, 2);
  assert.deepEqual(out.definition.allowedHosts, ['api.records.example']);
  assert.equal(out.definition.operations[0].effect, 'read');
  assert.equal(out.definition.operations[1].effect, 'write-external');
  assert.match(out.typedClientSource, /listItems\(/);
  assert.doesNotMatch(out.typedClientSource, /deleteItem\(/);

  // Rejects private/local host in OpenAPI spec (SSRF guard).
  assert.throws(
    () =>
      generateConnectorFromOpenApi(
        { servers: [{ url: 'https://127.0.0.1' }], paths: { '/x': { get: { operationId: 'x' } } } },
        { slug: 'bad', name: 'Bad' },
      ),
    /openapi_invalid_host/,
  );
});

test('C2 GraphQL generator maps Query -> read and Mutation -> write-external', () => {
  const sdl = `
    type Query {
      listEntries(limit: Int): [Entry]
      getEntry(id: ID!): Entry
    }
    type Mutation {
      updateEntry(id: ID!): Entry
    }
  `;
  const out = generateConnectorFromGraphQL(sdl, {
    slug: 'graph-api',
    name: 'Graph API',
    baseUrl: 'https://graph.service.example',
    allowFields: ['listEntries', 'updateEntry'],
  });
  assert.equal(out.definition.operations.length, 2);
  assert.equal(out.definition.operations[0].effect, 'read');
  assert.equal(out.definition.operations[1].effect, 'write-external');
});

test('C2 MCP wrapper enforces remote egress consent, tool allowlist, and schema hash pinning', async () => {
  const { env } = fixture();
  const schema = { tools: [{ name: 'search_docs', schema: { q: 'string' } }] };

  // Remote third-party MCP without consent is rejected.
  await assert.rejects(
    () =>
      registerMcpWrapper(env, {
        tenantId: 'ten_a',
        slug: 'remote-mcp',
        hostingMode: 'remote_third_party',
        endpointUrl: 'https://mcp.partner.example/rpc',
        allowedTools: ['search_docs'],
        schemaObject: schema,
      }),
    /remote_mcp_requires_egress_consent/,
  );

  const wrapper = await registerMcpWrapper(env, {
    tenantId: 'ten_a',
    slug: 'remote-mcp',
    hostingMode: 'remote_third_party',
    endpointUrl: 'https://mcp.partner.example/rpc',
    allowedTools: ['search_docs'],
    schemaObject: schema,
    egressConsentBy: 'owner-a',
  });

  assert.equal(
    (await verifyMcpWrapperCall(env, { tenantId: 'ten_a', wrapperId: wrapper.id, toolName: 'search_docs', currentSchemaObject: schema })).ok,
    true,
  );
  assert.equal(
    (await verifyMcpWrapperCall(env, { tenantId: 'ten_a', wrapperId: wrapper.id, toolName: 'delete_all', currentSchemaObject: schema })).reason,
    'tool_not_allowlisted',
  );
  assert.equal(
    (await verifyMcpWrapperCall(env, { tenantId: 'ten_a', wrapperId: wrapper.id, toolName: 'search_docs', currentSchemaObject: { tools: ['drifted'] } })).reason,
    'schema_drift_detected',
  );
});

test('C7 shared connector catalog publishes tenant connector without tenant state and exposes to other tenants', async () => {
  const { env } = fixture();
  const connId = await registerConnector(env, {
    tenantId: 'ten_a',
    slug: 'custom-ledger',
    name: 'Custom Ledger',
    authKind: 'bearer',
    baseUrl: 'https://api.ledger.example',
    definition: { allowedHosts: ['api.ledger.example'], operations: [{ name: 'list', method: 'GET', pathTemplate: '/v1/items', effect: 'read' }] },
  });

  // Before publishing, Tenant B cannot see Tenant A's private connector.
  assert.equal((await listConnectorCatalog(env, 'ten_b')).length, 0);

  await publishConnectorToCatalog(env, {
    tenantId: 'ten_a',
    connectorId: connId,
    catalogSlug: 'shared-ledger',
    actorId: 'owner-a',
  });

  const visibleToB = await listConnectorCatalog(env, 'ten_b');
  assert.equal(visibleToB.length, 1);
  assert.equal(visibleToB[0].slug, 'shared-ledger');
  assert.equal(visibleToB[0].shared, true);
});

test('C4 pure-fetch OAuth broker adapter works for Nango and Pipedream REST contracts', async () => {
  const requests: string[] = [];
  const mockFetch = (async (url: string) => {
    requests.push(url);
    if (url.includes('/connect/sessions')) {
      return new Response(JSON.stringify({ data: { connect_link: 'https://connect.broker.example/s1' } }), { status: 200 });
    }
    if (url.includes('/connection/g1')) {
      return new Response(JSON.stringify({ credentials: { access_token: 'tok_live_123', expires_at: 9999999999 } }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as unknown as typeof fetch;

  const broker = createHttpOAuthBrokerAdapter({
    id: 'nango',
    apiBase: 'https://api.broker.example',
    apiKey: 'bk_123',
    fetchImpl: mockFetch,
  });

  const url = await broker.connectUrl({ tenantId: 'ten_a', provider: 'calendar' });
  assert.equal(url, 'https://connect.broker.example/s1');
  const tok = await broker.getAccessToken({ tenantId: 'ten_a', grantId: 'g1', forceRefresh: true });
  assert.equal(tok.accessToken, 'tok_live_123');
  assert.equal((await broker.health({ tenantId: 'ten_a', grantId: 'g1' })).ok, true);
  assert.ok(requests.some((u) => u.includes('force_refresh=true')));
});

test('C8 connector health checks persist state and publish P6 events when auth expires or degrades', async () => {
  const { env } = fixture();
  const connId = await registerConnector(env, {
    tenantId: 'ten_a',
    slug: 'mail-api',
    name: 'Mail API',
    authKind: 'bearer',
    baseUrl: 'https://api.mail.example',
    definition: { allowedHosts: ['api.mail.example'], operations: [{ name: 'ping', method: 'GET', pathTemplate: '/ping', effect: 'read' }] },
  });
  const bindingId = await bindConnector(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    connectorId: connId,
    label: 'Primary',
    secrets: { token: 'sec_1' },
  });

  const healthy = await recordConnectorHealthCheck(env, { tenantId: 'ten_a', projectId: 'proj-a', bindingId, ok: true });
  assert.equal(healthy.status, 'healthy');
  assert.equal(healthy.eventId, null);

  const expired = await recordConnectorHealthCheck(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    bindingId,
    ok: false,
    authExpired: true,
    error: 'HTTP 401 token expired',
  });
  assert.equal(expired.status, 'auth_expired');
  assert.ok(expired.eventId);

  const events = await listPendingEvents(env, { tenantId: 'ten_a' });
  assert.equal(events.length, 1);
  assert.equal(events[0].eventType, 'connector.auth_expired');
});
