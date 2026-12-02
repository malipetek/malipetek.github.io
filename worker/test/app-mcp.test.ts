import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { handleAppMcpRequest } from '../src/appMcp.ts';
import { createArtifact, promoteToProduction, stageRelease, type AppRuntimeAdapter } from '../src/portalApps.ts';
import type { GrantRule } from '../src/grants.ts';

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
    INSERT INTO users(id,email,role,created_at,verified_at) VALUES ('owner-a','a@example.com','client',100,100);
    INSERT INTO tenants(id,slug,name,owner_user_id,created_at,updated_at) VALUES ('ten_a','ten-a','Tenant A','owner-a',100,100);
    INSERT INTO projects(id,slug,name,owner_user_id,tenant_id,created_at) VALUES ('proj-a','proj-a','Project A','owner-a','ten_a',100);
  `);
  return { sql, env: { DB } as any };
}

test('B9 per-app MCP server exposes initialize, tools/list, and grant-enforced tools/call', async () => {
  const { sql, env } = fixture();
  const app = await createArtifact(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    slug: 'inventory-tool',
    name: 'Inventory Tool',
    mode: 'portal_app',
    appKind: 'web_ui',
  });
  const rel = await stageRelease(env, {
    tenantId: 'ten_a',
    artifactId: app.id,
    operations: [
      { name: 'list_stock', effect: 'read', description: 'List current stock counts' },
      { name: 'adjust_stock', effect: 'write-internal', description: 'Adjust item count' },
    ],
  });
  await promoteToProduction(env, { tenantId: 'ten_a', artifactId: app.id, releaseId: rel.id, actorId: 'owner-a' });

  const adapter: AppRuntimeAdapter = {
    async invoke(req) {
      assert.equal(req.allowNetworkEgress, false);
      return { ok: true, data: { op: req.operation, input: req.input }, durationMs: 2 };
    },
  };

  const readOnlyGrants: GrantRule[] = [
    { operationPattern: 'app:list_stock', resourceSelector: '*', effect: 'allow', constraints: {} },
  ];

  // initialize
  const initRes = await handleAppMcpRequest(env, {
    tenantId: 'ten_a',
    artifactId: app.id,
    principalType: 'mcp',
    principalId: 'mcp-client-1',
    callerGrants: readOnlyGrants,
    runtimeAdapter: adapter,
    rpc: { jsonrpc: '2.0', id: 1, method: 'initialize' },
  });
  assert.equal((initRes.result as any).serverInfo.name, 'ptech-app-inventory-tool');

  // tools/list
  const listRes = await handleAppMcpRequest(env, {
    tenantId: 'ten_a',
    artifactId: app.id,
    principalType: 'mcp',
    principalId: 'mcp-client-1',
    callerGrants: readOnlyGrants,
    runtimeAdapter: adapter,
    rpc: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  });
  const tools = (listRes.result as any).tools;
  assert.equal(tools.length, 2);
  assert.equal(tools[0].annotations.readOnlyHint, true);

  // tools/call permitted op
  const okCall = await handleAppMcpRequest(env, {
    tenantId: 'ten_a',
    artifactId: app.id,
    principalType: 'mcp',
    principalId: 'mcp-client-1',
    callerGrants: readOnlyGrants,
    runtimeAdapter: adapter,
    rpc: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_stock', arguments: { sku: 'A1' } } },
  });
  assert.equal((okCall.result as any).isError, false);
  assert.deepEqual((okCall.result as any).structuredContent, { op: 'list_stock', input: { sku: 'A1' } });

  // tools/call denied op (same P2 grant checks as UI!)
  const deniedCall = await handleAppMcpRequest(env, {
    tenantId: 'ten_a',
    artifactId: app.id,
    principalType: 'mcp',
    principalId: 'mcp-client-1',
    callerGrants: readOnlyGrants,
    runtimeAdapter: adapter,
    rpc: { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'adjust_stock', arguments: { delta: -5 } } },
  });
  assert.equal((deniedCall.result as any).isError, true);
  assert.match((deniedCall.result as any).content[0].text, /^forbidden:/);

  // Audit log recorded for MCP call.
  assert.equal((sql.prepare(`SELECT COUNT(*) AS n FROM operation_logs WHERE principal_type = 'mcp'`).get() as any).n, 1);
});
