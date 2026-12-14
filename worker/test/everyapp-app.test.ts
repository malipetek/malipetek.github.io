/*
 * App-scoped EveryApp runtime (bind / runtime / refresh / connect / sync-tools).
 *
 * The project's website keeps its own deploy_target; an app artifact binds its
 * Gateway in its manifest only. Six behaviours against real factory routes and
 * an in-memory D1 built from worker/migrations:
 *   1. GET runtime answers honest ready/draft/unbound/needs_setup/unknown;
 *   2. PUT target binds an app to a Gateway — manifest only, owner grant
 *      checked, project deploy_target untouched;
 *   3. refresh queues the existing fleet status ticket once;
 *   4. connect starts the Gateway's own OAuth (DCR + PKCE);
 *   5. sync-tools writes connector operations, filtered to this app's prefix;
 *   6. product-scoped apps resolve their project through the product's main
 *      project; a product with no main project cannot bind.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { factoryApi } from '../src/factoryApi.ts';
import { everyAppOperations, readAppBinding } from '../src/everyappApp.ts';
import { everyAppConnectorSlug } from '../src/everyappConnector.ts';
import { completeNativeOAuthCallback, type NativeOAuthFetchImpl } from '../src/nativeOAuth.ts';
import { seal } from '../src/cfaccess.ts';
import { sha256, type Env } from '../src/shared.ts';

const ACCOUNT = 'a'.repeat(32);
const OTHER_ACCOUNT = 'b'.repeat(32);
const GATEWAY = 'apps.client.example';
const OTHER_GATEWAY = 'apps.other.example';
const NOW = 1_900_000_000;

/* ——————————————————————— fixtures ——————————————————————— */

function d1(sql: DatabaseSync) {
  return {
    prepare(query: string) {
      const order: number[] = [];
      let maxIdx = 0;
      const rewritten = query.replace(/\?(\d*)/g, (_m, digits: string) => {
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
}

async function fixture() {
  const sql = new DatabaseSync(':memory:');
  for (const file of readdirSync(new URL('../migrations/', import.meta.url)).filter((f) => f.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  }
  const env = {
    DB: d1(sql),
    SECRETS_MASTER_KEY: 'k1:everyapp-app-test-master-key',
    OAUTH_CALLBACK_BASE: 'https://intercom.test',
    PORTAL_URL: 'https://portal.test',
    CF_API_BASE: 'https://cf.test/client/v4',
    RUNNER_TOKEN: 'runner-secret',
  } as unknown as Env;
  sql.exec(`
    INSERT INTO users(id,email,role,created_at,verified_at) VALUES
      ('admin','admin@ptech.test','admin',100,100),
      ('owner','owner@client.test','client',100,100),
      ('stranger','stranger@else.test','client',100,100);
    INSERT INTO tenants(id,slug,name,owner_user_id,created_at,updated_at) VALUES ('ten_owner','ten-owner','Client','owner',100,100);
    INSERT INTO tenant_memberships(tenant_id,user_id,role_id,created_at) VALUES ('ten_owner','owner','role_default_owner',100);
    INSERT INTO projects(id,slug,name,owner_user_id,tenant_id,created_at) VALUES
      ('p1','p1','Client apps','owner','ten_owner',100),
      ('p-main','p-main','Main project','owner','ten_owner',100);
    INSERT INTO products(id,slug,name,is_default,factory_enabled,owner_tenant_id,main_project_id,created_by,created_at,updated_at) VALUES
      ('prod-1','prod-1','Product',0,1,'ten_owner','p-main','owner',100,100),
      ('prod-nomain','prod-nomain','No main',0,1,'ten_owner',NULL,'owner',100,100);
    INSERT INTO artifacts(id,tenant_id,project_id,product_id,slug,name,mode,app_kind,visibility,manifest_json,chassis_version,status,created_at,updated_at) VALUES
      ('art-crm','ten_owner','p1',NULL,'crm','CRM','external_target',NULL,'internal','{}','none','active',100,100),
      ('art-seo','ten_owner',NULL,'prod-1','seo','SEO','external_target',NULL,'internal','{}','none','active',100,100),
      ('art-lonely','ten_owner',NULL,'prod-nomain','lonely','Lonely','external_target',NULL,'internal','{}','none','active',100,100),
      ('art-dash','ten_owner','p1',NULL,'dash','Dash','portal_app','web_ui','internal','{}','v1','active',100,100);
  `);
  const t = Math.floor(Date.now() / 1000);
  for (const [token, user] of [['tok-admin', 'admin'], ['tok-owner', 'owner'], ['tok-stranger', 'stranger']]) {
    sql.prepare('INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES (?,?,?,100)').run(await sha256(token), user, t + 3600);
  }
  const grant = async (user: string, accounts: string[]) =>
    Number(sql.prepare(
      `INSERT INTO cloudflare_connections(user_id,accounts,scopes,access_enc,refresh_enc,expires_at,created_at,updated_at,kind)
       VALUES (?,?,?,?,NULL,NULL,100,100,'token')`,
    ).run(user, JSON.stringify(accounts.map((id) => ({ id, name: 'Client' }))), '', await seal(env, 'cf-owner-token')).lastInsertRowid);
  const ownerGrant = await grant('owner', [ACCOUNT]);
  const strangerGrant = await grant('stranger', [ACCOUNT]);
  const request = (method: string, path: string, token?: string, body?: unknown) =>
    factoryApi.request(path, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }, env);
  const reportRow = (projectId: string, report: unknown, checkedAt = NOW) =>
    sql.prepare(
      `INSERT INTO project_integration_checks (project_id, integration, ok, detail, checked_at) VALUES (?, 'everyapp', 1, ?, ?)
       ON CONFLICT(project_id, integration) DO UPDATE SET ok = excluded.ok, detail = excluded.detail, checked_at = excluded.checked_at`,
    ).run(projectId, JSON.stringify(report), checkedAt);
  return { sql, env, ownerGrant, strangerGrant, request, reportRow };
}

const bindBody = (ownerGrant: number, overrides: Record<string, unknown> = {}) => ({
  provider: 'everyapp', gatewayDomain: GATEWAY, appId: 'crm', connectionId: ownerGrant, accountId: ACCOUNT, ...overrides,
});

function greenReport(overrides: Record<string, unknown> = {}) {
  return {
    probedAt: NOW - 60,
    source: 'status',
    gatewayUrl: `https://${GATEWAY}`,
    gatewayOwner: 'claimed',
    release: 'ok',
    access: true,
    tls: 'ready',
    health: true,
    apps: [{ id: 'crm', status: 'live', publicRoutes: [`https://${GATEWAY}/crm`], setup: { ready: true, unmet: [], settings: [], features: [] } }],
    fixes: [],
    next: [],
    ...overrides,
  };
}

const RUNTIME = '/factory/tenants/ten_owner/artifacts/art-crm/runtime';
const TARGET = '/factory/tenants/ten_owner/artifacts/art-crm/target';

/* ——————————————————————— 1. runtime states ——————————————————————— */

test('1. GET runtime answers honest states; auth and tenant scoping hold', async () => {
  const { sql, request, ownerGrant, reportRow } = await fixture();

  // Unauthenticated and a stranger are refused.
  assert.equal((await request('GET', RUNTIME)).status, 401);
  assert.equal((await request('GET', RUNTIME, 'tok-stranger')).status, 403);
  assert.equal((await request('GET', '/factory/tenants/ten_owner/artifacts/art-none/runtime', 'tok-owner')).status, 404);

  // Unbound external target.
  let res = await request('GET', RUNTIME, 'tok-owner');
  assert.equal(res.status, 200);
  let body = (await res.json()) as any;
  assert.equal(body.artifact.id, 'art-crm');
  assert.equal(body.artifact.attachedTo, 'project');
  assert.equal(body.runtime, 'external');
  assert.equal(body.state, 'unbound');
  assert.equal(body.binding, null);
  assert.equal(body.url, null);
  assert.equal(body.report, null);
  assert.equal(body.mcp.connected, false);
  assert.deepEqual(body.operations, []);

  // Bound, no status report yet: unknown — never guessed ready.
  await request('PUT', TARGET, 'tok-owner', bindBody(ownerGrant));
  body = (await (await request('GET', RUNTIME, 'tok-owner')).json()) as any;
  assert.equal(body.runtime, 'everyapp');
  assert.equal(body.state, 'unknown');
  assert.ok(body.reasons.includes('everyapp_status_unknown'));
  assert.equal(body.binding.gatewayDomain, GATEWAY);
  assert.equal(body.binding.appId, 'crm');
  assert.equal(body.url, `https://crm.${GATEWAY}`, 'the app lives at <app>.<gateway>');
  assert.ok(!('accountId' in body.binding) && !('connectionId' in body.binding), 'grant ids stay server-side');
  assert.ok(!JSON.stringify(body).includes(ACCOUNT));

  // A report that does not list this app: the artifact is a draft record.
  reportRow('p1', { ...greenReport(), apps: [] });
  body = (await (await request('GET', RUNTIME, 'tok-owner')).json()) as any;
  assert.equal(body.state, 'draft');
  assert.ok(body.reasons.includes('everyapp_app_not_on_gateway'));

  // A report for a different gateway never describes this app.
  reportRow('p1', { ...greenReport(), gatewayUrl: `https://${OTHER_GATEWAY}` });
  body = (await (await request('GET', RUNTIME, 'tok-owner')).json()) as any;
  assert.equal(body.state, 'unknown');
  assert.ok(body.reasons.includes('everyapp_report_other_gateway'));

  // App present but needs setup.
  reportRow('p1', greenReport({
    apps: [{
      id: 'crm', status: 'Needs setup', publicRoutes: [],
      setup: { ready: false, features: [], settings: [], unmet: [
        { kind: 'secret', id: 'STRIPE_SECRET_KEY', holder: 'gateway', names: ['STRIPE_SECRET_KEY'], need: { kind: 'required' }, set: false, blocking: true },
      ] },
    }],
  }));
  body = (await (await request('GET', RUNTIME, 'tok-owner')).json()) as any;
  assert.equal(body.state, 'needs_setup');
  assert.deepEqual(body.missingSecrets, ['STRIPE_SECRET_KEY']);
  assert.equal(body.report.app.status, 'Needs setup');

  // Settling rows ('waiting for certificate', a settling fix) stay drafts.
  reportRow('p1', greenReport({ apps: [{ id: 'crm', status: 'waiting for certificate', publicRoutes: [], setup: { ready: true, unmet: [], settings: [], features: [] } }] }));
  body = (await (await request('GET', RUNTIME, 'tok-owner')).json()) as any;
  assert.equal(body.state, 'draft');
  assert.ok(body.reasons.includes('everyapp_app_settling'));

  // Never-deployed and switched-off rows stay drafts, honestly named.
  reportRow('p1', greenReport({ apps: [{ id: 'crm', status: 'never deployed', publicRoutes: [], setup: { ready: true, unmet: [], settings: [], features: [] } }] }));
  body = (await (await request('GET', RUNTIME, 'tok-owner')).json()) as any;
  assert.equal(body.state, 'draft');
  assert.ok(body.reasons.includes('everyapp_app_never_deployed'));

  // Live and ready: the URL is the app's own <app>.<gateway> address — a
  // public route (a tracking or collector endpoint) is never the launch URL.
  reportRow('p1', greenReport());
  body = (await (await request('GET', RUNTIME, 'tok-owner')).json()) as any;
  assert.equal(body.state, 'ready');
  assert.equal(body.url, `https://crm.${GATEWAY}`);
  assert.equal(body.report.app.ready, true);
  assert.equal(body.report.app.publicRoutes[0], `https://${GATEWAY}/crm`);

  // 'live on first visit' is live.
  reportRow('p1', greenReport({ apps: [{ id: 'crm', status: 'live on first visit', publicRoutes: [], setup: { ready: true, unmet: [], settings: [], features: [] } }] }));
  body = (await (await request('GET', RUNTIME, 'tok-owner')).json()) as any;
  assert.equal(body.state, 'ready');

  // A stale report never says ready (probedAt is compared to real now()).
  reportRow('p1', { ...greenReport(), probedAt: Math.floor(Date.now() / 1000) - 25 * 3600 });
  body = (await (await request('GET', RUNTIME, 'tok-owner')).json()) as any;
  assert.equal(body.state, 'unknown');
  assert.equal(body.stale, true);
  assert.ok(body.reasons.includes('everyapp_status_stale'));

  // A portal app answers from its own releases, no binding required.
  res = await request('GET', '/factory/tenants/ten_owner/artifacts/art-dash/runtime', 'tok-owner');
  body = (await res.json()) as any;
  assert.equal(body.runtime, 'portal');
  assert.equal(body.state, 'draft');
  sql.prepare(`INSERT INTO artifact_releases (id, artifact_id, tenant_id, version, operations_json, status, created_at)
               VALUES ('rel-1', 'art-dash', 'ten_owner', 1, '[]', 'production', 100)`).run();
  sql.prepare(`UPDATE artifacts SET production_release_id = 'rel-1' WHERE id = 'art-dash'`).run();
  body = (await (await request('GET', '/factory/tenants/ten_owner/artifacts/art-dash/runtime', 'tok-owner')).json()) as any;
  assert.equal(body.state, 'ready');
});

/* ——————————————————————— 2. bind ——————————————————————— */

test('2. PUT target binds the app in its manifest only: grant checked, deploy_target untouched', async () => {
  const { sql, request, ownerGrant, strangerGrant } = await fixture();

  const res = await request('PUT', TARGET, 'tok-owner', bindBody(ownerGrant, { adopted: true }));
  assert.equal(res.status, 200);
  const body = (await res.json()) as any;
  assert.equal(body.ok, true);
  assert.equal(body.cloudflareWrites, 0);
  assert.equal(body.binding.gatewayDomain, GATEWAY);
  assert.equal(body.binding.adopted, true);
  assert.equal(typeof body.binding.boundAt, 'number');
  assert.equal(body.runtime.state, 'unknown');

  const manifest = JSON.parse((sql.prepare(`SELECT manifest_json FROM artifacts WHERE id = 'art-crm'`).get() as any).manifest_json);
  assert.equal(manifest.gateway, GATEWAY);
  assert.equal(manifest.appId, 'crm');
  assert.equal(manifest.adopted, true);
  assert.equal(manifest.accountId, ACCOUNT, 'kept for grant re-checks; never echoed');
  assert.equal(readAppBinding(manifest)?.gatewayDomain, GATEWAY);
  assert.equal((sql.prepare(`SELECT deploy_target FROM projects WHERE id = 'p1'`).get() as any).deploy_target, null,
    'the website deploy target is never touched');

  const journal = sql.prepare(`SELECT payload_json FROM change_journal WHERE entity_id = 'art-crm'`).all() as any[];
  assert.equal(JSON.parse(journal.at(-1).payload_json).action, 'everyapp_bound');

  // A second bind of the same app is idempotent and keeps the artifact row.
  const again = await request('PUT', TARGET, 'tok-owner', bindBody(ownerGrant));
  assert.equal(again.status, 200);
  assert.equal((sql.prepare(`SELECT COUNT(*) AS n FROM artifacts WHERE slug = 'crm'`).get() as any).n, 1);
});

test('2b. PUT target refuses bad input, wrong grants and wrong scopes', async () => {
  const { request, ownerGrant, strangerGrant } = await fixture();
  const put = (path: string, body: unknown, token = 'tok-owner') => request('PUT', path, token, body);

  for (const [patch, error] of [
    [{ gatewayDomain: 'client.example' }, 'bad_gateway_domain'],
    [{ gatewayDomain: 'https://apps.client.example' }, 'bad_gateway_domain'],
    [{ appId: 'CRM' }, 'bad_app_id'],
    [{ connectionId: -1 }, 'bad_connection'],
    [{ accountId: 'zzz' }, 'bad_account'],
    [{ provider: 'cloudflare' }, 'bad_provider'],
    [{ access: 'maybe' }, 'bad_access'],
    [{ connectionId: strangerGrant }, 'connection_not_on_project'],
    [{ accountId: OTHER_ACCOUNT }, 'account_not_in_grant'],
  ] as const) {
    const res = await put(TARGET, bindBody(ownerGrant, patch));
    assert.equal(res.status, 400, JSON.stringify(patch));
    assert.equal(((await res.json()) as any).error, error, JSON.stringify(patch));
  }
  assert.equal((await put(TARGET, bindBody(ownerGrant), 'tok-stranger')).status, 403);
  assert.equal(((await (await put('/factory/tenants/ten_owner/artifacts/art-dash/target', bindBody(ownerGrant))).json()) as any).error, 'not_external_target');
  assert.equal(((await (await put('/factory/tenants/ten_owner/artifacts/art-lonely/target', bindBody(ownerGrant))).json()) as any).error, 'no_project');
});

test('2c. PUT target resolves omitted grant ids — never guesses an account', async () => {
  const { env, sql, request, ownerGrant } = await fixture();
  const minimal = (overrides: Record<string, unknown> = {}) => ({ provider: 'everyapp', gatewayDomain: GATEWAY, appId: 'crm', ...overrides });
  const manifest = () => JSON.parse((sql.prepare(`SELECT manifest_json FROM artifacts WHERE id = 'art-crm'`).get() as any).manifest_json);

  // No ids at all: the owner's grant reaches exactly one account → resolved.
  let res = await request('PUT', TARGET, 'tok-owner', minimal());
  assert.equal(res.status, 200);
  assert.equal(manifest().connectionId, ownerGrant);
  assert.equal(manifest().accountId, ACCOUNT);

  // An everyapp deploy_target on the project wins over the grant default.
  const other = Number(sql.prepare(
    `INSERT INTO cloudflare_connections(user_id,accounts,scopes,access_enc,refresh_enc,expires_at,created_at,updated_at,kind)
     VALUES ('owner',?,'',?,NULL,NULL,100,100,'token')`,
  ).run(JSON.stringify([{ id: OTHER_ACCOUNT, name: 'Other' }]), await seal(env, 'cf-owner-token')).lastInsertRowid);
  sql.prepare(`UPDATE projects SET deploy_target = ? WHERE id = 'p1'`).run(
    JSON.stringify({ provider: 'everyapp', kind: 'app', gatewayDomain: 'site.client.example', appId: 'web', connectionId: other, accountId: OTHER_ACCOUNT, access: 'on', adopted: true, builds: 'fleet' }),
  );
  res = await request('PUT', TARGET, 'tok-owner', minimal({ appId: 'crm2' }));
  assert.equal(res.status, 200);
  assert.equal(manifest().appId, 'crm2');
  assert.equal(manifest().connectionId, other, 'the deploy_target grant is reused, not re-guessed');
  assert.equal(manifest().accountId, OTHER_ACCOUNT);

  // Ambiguous — the owner's grant reaches two accounts and no target names one.
  sql.prepare(`UPDATE projects SET deploy_target = NULL WHERE id = 'p1'`).run();
  sql.prepare(`UPDATE cloudflare_connections SET accounts = ? WHERE id = ?`).run(
    JSON.stringify([{ id: ACCOUNT, name: 'Client' }, { id: OTHER_ACCOUNT, name: 'Other' }]),
    ownerGrant,
  );
  res = await request('PUT', TARGET, 'tok-owner', minimal({ appId: 'crm3' }));
  assert.equal(res.status, 400);
  const ambiguous = (await res.json()) as any;
  assert.equal(ambiguous.error, 'account_required');
  assert.deepEqual(
    ambiguous.accounts.map((a: any) => a.id).sort(),
    [ACCOUNT, OTHER_ACCOUNT].sort(),
    'the candidates come back for the UI to pick from',
  );
  assert.ok(ambiguous.accounts.every((a: any) => Number.isInteger(a.connectionId) && typeof a.name === 'string'));
  assert.equal(manifest().appId, 'crm2', 'a refused bind never rewrites the manifest');

  // Explicit ids still work — and a foreign account is still refused.
  res = await request('PUT', TARGET, 'tok-owner', minimal({ appId: 'crm4', connectionId: ownerGrant, accountId: OTHER_ACCOUNT }));
  assert.equal(res.status, 200, 'an account the grant reaches may be picked explicitly');
  res = await request('PUT', TARGET, 'tok-owner', minimal({ appId: 'crm5', connectionId: ownerGrant, accountId: 'c'.repeat(32) }));
  assert.equal(res.status, 400);
  assert.equal(((await res.json()) as any).error, 'account_not_in_grant');
});

/* ——————————————————————— 3. refresh ——————————————————————— */

test('3. refresh queues the existing fleet status ticket once, on the runtime project', async () => {
  const { sql, request, ownerGrant } = await fixture();
  const refresh = '/factory/tenants/ten_owner/artifacts/art-crm/everyapp/refresh';

  assert.equal(((await (await request('POST', refresh, 'tok-owner')).json()) as any).error, 'not_bound');
  await request('PUT', TARGET, 'tok-owner', bindBody(ownerGrant));

  const first = (await (await request('POST', refresh, 'tok-owner')).json()) as any;
  assert.equal(first.queued, true);
  const ticket = sql.prepare(`SELECT title, kind, source, status, project_id FROM tickets WHERE id = ?`).get(first.ticketId) as any;
  assert.equal(ticket.title, 'EveryApp: refresh gateway status');
  assert.equal(ticket.kind, 'system');
  assert.equal(ticket.project_id, 'p1');
  const instruction = (sql.prepare(`SELECT body FROM ticket_messages WHERE ticket_id = ?`).get(first.ticketId) as any).body;
  assert.match(instruction, /everyapp status --json --account-id a{32}/);
  assert.match(instruction, /\/node\/projects\/p1\/everyapp\/status/);

  const second = (await (await request('POST', refresh, 'tok-owner')).json()) as any;
  assert.equal(second.queued, false);
  assert.equal(second.ticketId, first.ticketId);
  assert.equal((await request('POST', refresh, 'tok-stranger')).status, 403);
});

/* ——————————————————————— 4/5. connect + sync-tools ——————————————————————— */

test('4+5. connect starts Gateway OAuth; sync-tools filters operations to this app', async (t) => {
  const { env, request, ownerGrant } = await fixture();
  const tools = [
    { name: 'crm_list_deals', annotations: { readOnlyHint: true }, inputSchema: { type: 'object' } },
    { name: 'crm_create_deal', risk: 'write', inputSchema: { type: 'object' } },
    { name: 'notes_delete_note', risk: 'write', destructive: true },
  ];
  const calls: { url: string; method: string }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push({ url, method: init?.method ?? 'GET' });
    const ok = (status: number, body: unknown) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
    if (url === `https://${GATEWAY}/.well-known/oauth-authorization-server`) {
      return ok(200, {
        authorization_endpoint: `https://${GATEWAY}/oauth/authorize`,
        token_endpoint: `https://${GATEWAY}/oauth/token`,
        registration_endpoint: `https://${GATEWAY}/oauth/register`,
      });
    }
    if (url === `https://${GATEWAY}/oauth/register`) return ok(201, { client_id: 'dcr-client-1' });
    if (url === `https://${GATEWAY}/mcp`) {
      const rpc = JSON.parse(String(init?.body ?? '{}'));
      if (rpc.method === 'tools/list') return ok(200, { jsonrpc: '2.0', id: rpc.id, result: { tools } });
    }
    return ok(404, {});
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });

  const connect = '/factory/tenants/ten_owner/artifacts/art-crm/everyapp/connect';
  const sync = '/factory/tenants/ten_owner/artifacts/art-crm/everyapp/sync-tools';
  assert.equal(((await (await request('POST', connect, 'tok-owner')).json()) as any).error, 'not_bound');
  assert.equal(((await (await request('POST', sync, 'tok-owner')).json()) as any).error, 'not_bound');

  await request('PUT', TARGET, 'tok-owner', bindBody(ownerGrant));

  const started = (await (await request('POST', connect, 'tok-owner')).json()) as any;
  const authorize = new URL(started.authorizeUrl);
  assert.equal(authorize.host, GATEWAY);
  assert.equal(authorize.searchParams.get('client_id'), 'dcr-client-1');
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
  const slug = await everyAppConnectorSlug(GATEWAY);
  assert.equal(started.slug, slug);

  // The owner approves on the Gateway; the callback stores the sealed binding.
  const gateway: NativeOAuthFetchImpl = async (url, init) => ({
    status: 200,
    text: async () => url.endsWith('/oauth/token')
      ? JSON.stringify({ access_token: 'gw-access-1', refresh_token: 'gw-refresh-1', expires_in: 3600 })
      : '{}',
  });
  const done = await completeNativeOAuthCallback(env, { provider: slug, code: 'code-1', state: authorize.searchParams.get('state')!, fetchImpl: gateway });

  const synced = (await (await request('POST', sync, 'tok-owner')).json()) as any;
  assert.equal(synced.ok, true);
  assert.equal(synced.toolCount, 3);
  assert.equal(synced.appToolCount, 2, 'only this app’s tools come back');
  assert.deepEqual(synced.operations.map((o: any) => o.name).sort(), ['crm_create_deal', 'crm_list_deals']);
  assert.ok(synced.operations.every((o: any) => !o.name.startsWith('notes_')), 'unrelated app actions are never exposed');

  const runtime = (await (await request('GET', RUNTIME, 'tok-owner')).json()) as any;
  assert.equal(runtime.mcp.connected, true);
  assert.equal(runtime.mcp.toolCount, 3);
  assert.deepEqual(runtime.operations.map((o: any) => o.name).sort(), ['crm_create_deal', 'crm_list_deals']);
  assert.equal(runtime.operations.find((o: any) => o.name === 'crm_create_deal').effect, 'write-external');
  assert.ok(done.bindingId);

  // Unit: the filter follows the synced app field or the `app_` prefix.
  const filtered = everyAppOperations([
    { name: 'crm_a', app: 'crm', effect: 'read' },
    { name: 'notes_b', app: 'notes', effect: 'read' },
    { name: 'crm_legacy', app: null, effect: 'read' },
    { name: 'everyapp_tools_list', app: null, effect: 'read' },
  ], 'crm');
  assert.deepEqual(filtered.map((o) => o.name), ['crm_a', 'crm_legacy']);
});

/* ——————————————————————— 6. product scope ——————————————————————— */

test('6. product-scoped apps resolve the product’s main project; no main project cannot bind', async () => {
  const { sql, request, ownerGrant, reportRow } = await fixture();
  const seoTarget = '/factory/tenants/ten_owner/artifacts/art-seo/target';
  const seoRuntime = '/factory/tenants/ten_owner/artifacts/art-seo/runtime';

  const bound = await request('PUT', seoTarget, 'tok-owner', bindBody(ownerGrant, { appId: 'seo' }));
  assert.equal(bound.status, 200);
  assert.equal(((await bound.json()) as any).binding.appId, 'seo');
  const manifest = JSON.parse((sql.prepare(`SELECT manifest_json FROM artifacts WHERE id = 'art-seo'`).get() as any).manifest_json);
  assert.equal(manifest.appId, 'seo');

  // The status report lives on the product's main project.
  reportRow('p-main', greenReport({ apps: [{ id: 'seo', status: 'live', publicRoutes: [`https://${GATEWAY}/seo`], setup: { ready: true, unmet: [], settings: [], features: [] } }] }));
  const runtime = (await (await request('GET', seoRuntime, 'tok-owner')).json()) as any;
  assert.equal(runtime.artifact.attachedTo, 'product');
  assert.equal(runtime.state, 'ready');
  assert.equal(runtime.url, `https://seo.${GATEWAY}`);

  // Refresh queues the ticket on the main project, not the product.
  const refresh = (await (await request('POST', '/factory/tenants/ten_owner/artifacts/art-seo/everyapp/refresh', 'tok-owner')).json()) as any;
  assert.equal(refresh.queued, true);
  assert.equal((sql.prepare(`SELECT project_id FROM tickets WHERE id = ?`).get(refresh.ticketId) as any).project_id, 'p-main');
});

/* ——————————————————————— 7. gateway discovery ——————————————————————— */

test('7. gateways discovery lists the owner’s already-used gateways and the grants bind accepts', async () => {
  const { sql, request, ownerGrant, reportRow } = await fixture();
  const GW = '/factory/tenants/ten_owner/artifacts/art-crm/everyapp/gateways';

  assert.equal((await request('GET', GW)).status, 401);
  assert.equal((await request('GET', GW, 'tok-stranger')).status, 403);
  assert.equal(((await (await request('GET', '/factory/tenants/ten_owner/artifacts/art-dash/everyapp/gateways', 'tok-owner')).json()) as any).error, 'not_external_target');
  assert.equal((await request('GET', '/factory/tenants/ten_owner/artifacts/art-none/everyapp/gateways', 'tok-owner')).status, 404);

  // The website's own deploy_target: a claimed gateway still hosts apps.
  sql.prepare(`UPDATE projects SET deploy_target = ? WHERE id = 'p1'`).run(
    JSON.stringify({ provider: 'everyapp', kind: 'app', gatewayDomain: 'site.client.example', appId: 'web', connectionId: ownerGrant, accountId: ACCOUNT, access: 'on', adopted: true, builds: 'fleet' }),
  );
  // A gateway the tenant already connected OAuth for (no app bound yet).
  sql.prepare(`INSERT INTO connectors (id, tenant_id, slug, name, auth_kind, base_url, definition_json, status, created_by, created_at, updated_at)
               VALUES ('conn-1', 'ten_owner', 'everyapp-aaaaaaaaaaaa', 'EveryApp gateway shared.client.example', 'oauth_native', 'https://shared.client.example', ?, 'active', 'owner', 100, 100)`)
    .run(JSON.stringify({ everyapp: { gatewayDomain: 'shared.client.example' }, allowedHosts: ['shared.client.example'], operations: [] }));
  // A gateway the last status probe reported (a third one).
  reportRow('p1', greenReport({ gatewayUrl: `https://${OTHER_GATEWAY}`, apps: [{ id: 'openseo', status: 'live', publicRoutes: [], setup: { ready: true, unmet: [], settings: [], features: [] } }] }));

  const body = (await (await request('GET', GW, 'tok-owner')).json()) as any;
  assert.equal(body.ok, true);
  assert.equal(body.runtimeProjectId, 'p1');

  const byDomain = new Map(body.gateways.map((g: any) => [g.domain, g]));
  assert.ok(byDomain.has('site.client.example'), 'the website’s claimed gateway is offered too');
  assert.deepEqual(byDomain.get('site.client.example').via, ['project']);
  assert.deepEqual(byDomain.get('site.client.example').apps, ['web']);
  assert.ok(byDomain.has('shared.client.example'));
  assert.deepEqual(byDomain.get('shared.client.example').via, ['connector']);
  assert.equal(byDomain.get('shared.client.example').connected, false, 'a connector without an OAuth binding is not "connected"');
  assert.ok(byDomain.has(OTHER_GATEWAY));
  assert.deepEqual(byDomain.get(OTHER_GATEWAY).via, ['report']);
  assert.equal(byDomain.get(OTHER_GATEWAY).claimed, true);
  assert.deepEqual(byDomain.get(OTHER_GATEWAY).apps, ['openseo']);
  assert.equal(byDomain.get(OTHER_GATEWAY).lastReportAt, NOW - 60);

  // The grants PUT /target accepts — the owner's grant, accounts and all.
  const owner = body.connections.find((c: any) => c.owner);
  assert.equal(owner.id, ownerGrant);
  assert.equal(owner.accounts[0].id, ACCOUNT);
  assert.equal(body.connections.every((c: any) => c.email !== 'stranger@else.test'), true, 'strangers’ grants are never listed');

  // Binding to the shared gateway works with the listed grant — no "unclaimed" rule.
  const bound = await request('PUT', TARGET, 'tok-owner', bindBody(ownerGrant, { gatewayDomain: 'shared.client.example' }));
  assert.equal(bound.status, 200);

  // The bound artifact's gateway now lists the app too.
  const again = (await (await request('GET', GW, 'tok-owner')).json()) as any;
  assert.deepEqual(again.gateways.find((g: any) => g.domain === 'shared.client.example').apps, ['crm']);
  assert.equal((sql.prepare(`SELECT deploy_target FROM projects WHERE id = 'p1'`).get() as any).deploy_target.includes('site.client.example'), true, 'the website target is never rewritten');

  // A product app without a main project still discovers tenant-known gateways.
  const lonely = (await (await request('GET', '/factory/tenants/ten_owner/artifacts/art-lonely/everyapp/gateways', 'tok-owner')).json()) as any;
  assert.equal(lonely.runtimeProjectId, null);
  assert.ok(lonely.gateways.some((g: any) => g.domain === 'shared.client.example'));
  assert.deepEqual(lonely.connections, []);
});

/* ——————————————————————— 8. invoke ——————————————————————— */

test('8. invoke runs only this app’s ops through the connector; discovery names the grant in use', async (t) => {
  const { env, sql, request, ownerGrant } = await fixture();
  const tools = [
    { name: 'crm_list_deals', annotations: { readOnlyHint: true }, inputSchema: { type: 'object' } },
    { name: 'crm_create_deal', risk: 'write', inputSchema: { type: 'object' } },
    { name: 'notes_delete_note', risk: 'write', destructive: true },
  ];
  const calls: { url: string; authorization: string | null; rpc: any }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const ok = (status: number, body: unknown) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
    if (url === `https://${GATEWAY}/.well-known/oauth-authorization-server`) {
      return ok(200, {
        authorization_endpoint: `https://${GATEWAY}/oauth/authorize`,
        token_endpoint: `https://${GATEWAY}/oauth/token`,
        registration_endpoint: `https://${GATEWAY}/oauth/register`,
      });
    }
    if (url === `https://${GATEWAY}/oauth/register`) return ok(201, { client_id: 'dcr-client-1' });
    if (url === `https://${GATEWAY}/mcp`) {
      const rpc = JSON.parse(String(init?.body ?? '{}'));
      calls.push({ url, authorization: (init?.headers as Record<string, string> | undefined)?.Authorization ?? null, rpc });
      if (rpc.method === 'tools/list') return ok(200, { jsonrpc: '2.0', id: rpc.id, result: { tools } });
      if (rpc.method === 'tools/call') return ok(200, { jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: '[]' }] } });
    }
    return ok(404, {});
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });

  const connect = '/factory/tenants/ten_owner/artifacts/art-crm/everyapp/connect';
  const sync = '/factory/tenants/ten_owner/artifacts/art-crm/everyapp/sync-tools';
  const invoke = '/factory/tenants/ten_owner/artifacts/art-crm/everyapp/invoke';

  assert.equal(((await (await request('POST', invoke, 'tok-owner', { operation: 'crm_list_deals' })).json()) as any).error, 'not_bound');
  assert.equal(((await (await request('POST', invoke, 'tok-owner', {})).json()) as any).error, 'operation_required');

  await request('PUT', TARGET, 'tok-owner', bindBody(ownerGrant));
  const started = (await (await request('POST', connect, 'tok-owner')).json()) as any;
  const slug = await everyAppConnectorSlug(GATEWAY);
  const gateway: NativeOAuthFetchImpl = async (url) => ({
    status: 200,
    text: async () => url.endsWith('/oauth/token')
      ? JSON.stringify({ access_token: 'gw-access-1', refresh_token: 'gw-refresh-1', expires_in: 3600 })
      : '{}',
  });
  await completeNativeOAuthCallback(env, {
    provider: slug,
    code: 'code-1',
    state: new URL(started.authorizeUrl).searchParams.get('state')!,
    fetchImpl: gateway,
  });
  await request('POST', sync, 'tok-owner');

  // A foreign app's op — destructive or not — is refused before any token or wire.
  const foreign = await request('POST', invoke, 'tok-owner', { operation: 'notes_delete_note' });
  assert.equal(foreign.status, 400);
  assert.equal(((await foreign.json()) as any).error, 'app_operation_not_found');
  assert.equal(((await (await request('POST', invoke, 'tok-owner', { operation: 'crm_no_such_tool' })).json()) as any).error, 'app_operation_not_found');
  assert.equal(((await (await request('POST', invoke, 'tok-owner', { operation: 'crm_list_deals', input: 'deals' })).json()) as any).error, 'bad_input');
  assert.equal((await request('POST', invoke, 'tok-stranger', { operation: 'crm_list_deals' })).status, 403);
  assert.equal(calls.filter((c) => c.rpc.method === 'tools/call').length, 0, 'refusals never reach the gateway');

  // A read op executes tools/call with the app's own tool name and the input as arguments.
  const res = await request('POST', invoke, 'tok-owner', { operation: 'crm_list_deals', input: { limit: 2 } });
  assert.equal(res.status, 200);
  const invoked = (await res.json()) as any;
  assert.equal(invoked.ok, true);
  assert.equal(invoked.status, 'executed');
  assert.equal(invoked.httpStatus, 200);
  assert.equal(invoked.data.result.content[0].text, '[]');
  const toolCall = calls.find((c) => c.rpc.method === 'tools/call');
  assert.ok(toolCall);
  assert.deepEqual(toolCall.rpc.params, { name: 'crm_list_deals', arguments: { limit: 2 } });
  assert.equal(toolCall.authorization, 'Bearer gw-access-1');
  assert.ok(!JSON.stringify(invoked).includes('gw-access-1'), 'the OAuth token is never echoed back');

  // A write op is mediated: deferred outbox, approved later — never executed now.
  const write = await request('POST', invoke, 'tok-owner', { operation: 'crm_create_deal', input: { name: 'Acme' } });
  assert.equal(write.status, 200);
  const queued = (await write.json()) as any;
  assert.equal(queued.ok, true);
  assert.equal(queued.status, 'queued');
  const row = sql.prepare(`SELECT operation, resource, mode, status FROM queued_writes WHERE id = ?`).get(queued.data.queuedWriteId) as any;
  assert.equal(row.operation, 'crm_create_deal');
  assert.equal(row.resource, 'artifact:art-crm');
  assert.equal(row.mode, 'deferred_outbox');
  assert.equal(row.status, 'pending');
  assert.equal(calls.filter((c) => c.rpc.method === 'tools/call').length, 1, 'the write never reached the gateway');

  // Discovery: the project deploy_target's grant is surfaced on its gateway…
  sql.prepare(`UPDATE projects SET deploy_target = ? WHERE id = 'p1'`).run(
    JSON.stringify({ provider: 'everyapp', kind: 'app', gatewayDomain: 'site.client.example', appId: 'web', connectionId: ownerGrant, accountId: ACCOUNT, access: 'on', adopted: true, builds: 'fleet' }),
  );
  const gw = (await (await request('GET', '/factory/tenants/ten_owner/artifacts/art-crm/everyapp/gateways', 'tok-owner')).json()) as any;
  const site = gw.gateways.find((g: any) => g.domain === 'site.client.example');
  assert.equal(site.connectionId, ownerGrant);
  assert.equal(site.accountId, ACCOUNT);
  // …and the artifact's own gateway reads the grant back from its manifest binding.
  const bound = gw.gateways.find((g: any) => g.domain === GATEWAY);
  assert.equal(bound.connectionId, ownerGrant);
  assert.equal(bound.accountId, ACCOUNT);
});
