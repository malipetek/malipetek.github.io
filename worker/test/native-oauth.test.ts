/*
 * Native OAuth2 hub tests: data-driven provider catalog, PKCE state, sealed
 * D1 token custody, connector-engine injection, refresh rotation, revocation,
 * state/shop validation, and the public HTTP callback redirect.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import {
  completeNativeOAuthCallback,
  getNativeOAuthAccessToken,
  listNativeOAuthProviders,
  revokeNativeOAuthBinding,
  startNativeOAuth,
  type NativeOAuthFetchImpl,
} from '../src/nativeOAuth.ts';
import { invokeConnectorOperation, type ConnectorDefinition } from '../src/connectors.ts';
import { factoryApi } from '../src/factoryApi.ts';
import { openSecret, sealSecret } from '../src/vault.ts';
import { sha256, type Env } from '../src/shared.ts';

const MASTER_KEY = 'k1:native-oauth-test-master-key';
const TENANT = 'ten_oauth';
const USER = 'owner-oauth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const API_HOST = 'www.googleapis.com';

interface CapturedCall {
  url: string;
  init: { method: string; headers: Record<string, string>; body?: string };
}

async function fixture() {
  const sql = new DatabaseSync(':memory:');
  for (const file of readdirSync(new URL('../migrations/', import.meta.url)).filter((f) => f.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  }
  const DB = {
    prepare(query: string) {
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

  sql.exec(`
    INSERT INTO users(id,email,role,created_at,verified_at) VALUES
      ('${USER}','oauth@example.com','client',100,100);
    INSERT INTO tenants(id,slug,name,owner_user_id,created_at,updated_at) VALUES
      ('${TENANT}','ten-oauth','OAuth Tenant','${USER}',100,100);
    INSERT INTO tenant_memberships(tenant_id,user_id,role_id,created_at) VALUES
      ('${TENANT}','${USER}','role_default_owner',100);
    INSERT INTO projects(id,slug,name,owner_user_id,tenant_id,created_at) VALUES
      ('proj-oauth','proj-oauth','OAuth Project','${USER}','${TENANT}',100);
  `);
  sql.prepare(`INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES (?,?,?,100)`)
    .run(await sha256('tok-oauth'), USER, Math.floor(Date.now() / 1000) + 3600);

  const env = {
    DB,
    SECRETS_MASTER_KEY: MASTER_KEY,
    OAUTH_CALLBACK_BASE: 'https://intercom.test',
    PORTAL_URL: 'https://portal.test',
    OAUTH_GOOGLE_CLIENT_ID: 'google-client-id',
    OAUTH_GOOGLE_CLIENT_SECRET: 'google-client-secret',
    OAUTH_SLACK_CLIENT_ID: 'slack-client-id',
    OAUTH_SLACK_CLIENT_SECRET: 'slack-client-secret',
    OAUTH_SHOPIFY_CLIENT_ID: 'shopify-client-id',
    OAUTH_SHOPIFY_CLIENT_SECRET: 'shopify-client-secret',
  } as unknown as Env;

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

function mockFetch(
  handler: (call: CapturedCall) => { status: number; body?: string },
): { calls: CapturedCall[]; impl: NativeOAuthFetchImpl } {
  const calls: CapturedCall[] = [];
  const impl: NativeOAuthFetchImpl = async (url, init) => {
    const call = { url, init };
    calls.push(call);
    const out = handler(call);
    return { status: out.status, text: async () => out.body ?? '{}' };
  };
  return { calls, impl };
}

function form(body: string | undefined): URLSearchParams {
  return new URLSearchParams(body ?? '');
}

async function startGoogle(env: Env) {
  return startNativeOAuth(env, {
    tenantId: TENANT,
    projectId: 'proj-oauth',
    userId: USER,
    provider: 'google',
    label: 'Work Google',
  });
}

async function completeGoogle(env: Env, fetchImpl: NativeOAuthFetchImpl, tokenBody = '{"access_token":"google-access-1","refresh_token":"google-refresh-1","expires_in":3600,"scope":"openid email"}') {
  const start = await startGoogle(env);
  const authorize = new URL(start.authorizeUrl);
  const state = authorize.searchParams.get('state') ?? '';
  const completed = await completeNativeOAuthCallback(env, {
    provider: 'google',
    code: 'code-123',
    state,
    fetchImpl,
  });
  return { start, authorize, state, completed };
}

function installGoogleOperation(sql: DatabaseSync, connectorId: string) {
  const definition: ConnectorDefinition = {
    allowedHosts: [API_HOST],
    operations: [{ name: 'getRecord', method: 'GET', pathTemplate: '/v1/records/{id}', effect: 'read' }],
  };
  sql.prepare(`UPDATE connectors SET definition_json = ? WHERE id = ?`).run(JSON.stringify(definition), connectorId);
}

test('listNativeOAuthProviders reports configured state without exposing client secrets', async () => {
  const { env } = await fixture();
  const providers = listNativeOAuthProviders(env);
  const google = providers.find((provider) => provider.slug === 'google');
  const notion = providers.find((provider) => provider.slug === 'notion');
  assert.equal(providers.length, 10);
  assert.equal(google?.configured, true);
  assert.equal(notion?.configured, false);
  assert.equal(google?.callbackUrl, 'https://intercom.test/api/factory/oauth/google/callback');
  assert.deepEqual(google?.defaultScopes, [
    'openid',
    'email',
    'https://www.googleapis.com/auth/spreadsheets',
    'https://www.googleapis.com/auth/calendar.events',
    'https://www.googleapis.com/auth/drive.file',
    'https://www.googleapis.com/auth/analytics.readonly',
    'https://www.googleapis.com/auth/webmasters.readonly',
  ]);
  assert.ok(!google?.defaultScopes.some((scope) => scope.includes('gmail') || scope === 'https://www.googleapis.com/auth/drive'));
  assert.equal(providers.find((provider) => provider.slug === 'shopify')?.requiresShopDomain, true);
  const serialized = JSON.stringify(providers);
  assert.ok(!serialized.includes('google-client-secret'));
  assert.ok(!serialized.includes('clientSecret'));
});

test('PKCE start -> callback -> sealed D1 storage -> oauth_native connector invocation', async () => {
  const { sql, env } = await fixture();
  const tokenExchange = mockFetch((call) => {
    assert.equal(call.url, GOOGLE_TOKEN_URL);
    const body = form(call.init.body);
    assert.equal(body.get('grant_type'), 'authorization_code');
    assert.equal(body.get('code'), 'code-123');
    assert.equal(body.get('client_id'), 'google-client-id');
    assert.equal(body.get('client_secret'), 'google-client-secret');
    assert.ok((body.get('code_verifier') ?? '').length > 20);
    return { status: 200, body: '{"access_token":"google-access-1","refresh_token":"google-refresh-1","expires_in":3600,"scope":"openid email"}' };
  });

  const start = await startGoogle(env);
  const authorize = new URL(start.authorizeUrl);
  assert.equal(authorize.origin, 'https://accounts.google.com');
  assert.equal(authorize.searchParams.get('client_id'), 'google-client-id');
  assert.equal(authorize.searchParams.get('redirect_uri'), 'https://intercom.test/api/factory/oauth/google/callback');
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
  assert.ok((authorize.searchParams.get('code_challenge') ?? '').length > 20);
  assert.equal(authorize.searchParams.get('access_type'), 'offline');
  const state = authorize.searchParams.get('state') ?? '';
  assert.ok(state.startsWith('v2.'));

  const completed = await completeNativeOAuthCallback(env, {
    provider: 'google',
    code: 'code-123',
    state,
    fetchImpl: tokenExchange.impl,
  });
  assert.equal(completed.tenantId, TENANT);
  assert.equal(completed.provider, 'google');
  assert.equal(tokenExchange.calls.length, 1);

  const connector = sql.prepare(`SELECT slug, auth_kind, base_url FROM connectors WHERE id = ?`).get(completed.connectorId) as {
    slug: string;
    auth_kind: string;
    base_url: string;
  };
  assert.equal(connector.slug, 'google');
  assert.equal(connector.auth_kind, 'oauth_native');
  assert.equal(connector.base_url, 'https://www.googleapis.com');
  const binding = sql.prepare(`SELECT secrets_json, config_json, auth_broker, status FROM connector_bindings WHERE id = ?`).get(completed.bindingId) as {
    secrets_json: string;
    config_json: string;
    auth_broker: string;
    status: string;
  };
  assert.equal(binding.auth_broker, 'vault');
  assert.equal(binding.status, 'active');
  assert.ok(!binding.secrets_json.includes('google-access-1'));
  assert.ok(!binding.secrets_json.includes('google-refresh-1'));
  assert.ok(binding.secrets_json.includes('v2.'));
  assert.ok(!binding.config_json.includes('google-access-1'));
  const journal = sql.prepare(`SELECT event, payload_json FROM change_journal WHERE entity_id = ?`).get(completed.bindingId) as {
    event: string;
    payload_json: string;
  };
  assert.equal(journal.event, 'approved');
  assert.ok(journal.payload_json.includes('oauth_connected'));

  installGoogleOperation(sql, completed.connectorId);
  const upstream = mockFetch(() => ({ status: 200, body: '{"ok":true}' }));
  const invoked = await invokeConnectorOperation(env, {
    tenantId: TENANT,
    bindingId: completed.bindingId,
    operation: 'getRecord',
    resource: 'records/rec_1',
    params: { id: 'rec_1' },
    principalType: 'agent',
    principalId: 'agent-oauth',
    callerGrants: [{ operationPattern: 'connector:google:*', resourceSelector: '*', effect: 'allow' }],
    fetchImpl: upstream.impl,
  });
  assert.equal(invoked.status, 'executed');
  assert.equal(upstream.calls.length, 1);
  assert.equal(upstream.calls[0].url, 'https://www.googleapis.com/v1/records/rec_1');
  assert.equal(upstream.calls[0].init.headers.Authorization, 'Bearer google-access-1');
});

test('expired access tokens refresh through the engine and rotated tokens are re-sealed in D1', async () => {
  const { sql, env } = await fixture();
  const initialExchange = mockFetch(() => ({
    status: 200,
    body: '{"access_token":"old-access","refresh_token":"old-refresh","expires_in":1}',
  }));
  const { completed } = await completeGoogle(env, initialExchange.impl);
  const before = sql.prepare(`SELECT secrets_json FROM connector_bindings WHERE id = ?`).get(completed.bindingId) as {
    secrets_json: string;
  };
  assert.ok(!before.secrets_json.includes('old-access'));
  assert.ok(!before.secrets_json.includes('old-refresh'));
  installGoogleOperation(sql, completed.connectorId);

  const wire = mockFetch((call) => {
    if (call.url === GOOGLE_TOKEN_URL) {
      const body = form(call.init.body);
      assert.equal(body.get('grant_type'), 'refresh_token');
      assert.equal(body.get('refresh_token'), 'old-refresh');
      return { status: 200, body: '{"access_token":"new-access","refresh_token":"new-refresh","expires_in":7200}' };
    }
    return { status: 200, body: '{"ok":true}' };
  });
  const result = await invokeConnectorOperation(env, {
    tenantId: TENANT,
    bindingId: completed.bindingId,
    operation: 'getRecord',
    resource: 'records/rec_1',
    params: { id: 'rec_1' },
    principalType: 'agent',
    principalId: 'agent-oauth',
    callerGrants: [{ operationPattern: 'connector:google:*', resourceSelector: '*', effect: 'allow' }],
    fetchImpl: wire.impl,
  });
  assert.equal(result.status, 'executed');
  assert.equal(wire.calls.length, 2);
  assert.equal(wire.calls[1].init.headers.Authorization, 'Bearer new-access');

  const after = sql.prepare(`SELECT secrets_json, config_json FROM connector_bindings WHERE id = ?`).get(completed.bindingId) as {
    secrets_json: string;
    config_json: string;
  };
  assert.notEqual(after.secrets_json, before.secrets_json);
  assert.ok(!after.secrets_json.includes('new-access'));
  assert.ok(!after.secrets_json.includes('new-refresh'));
  const secrets = JSON.parse(after.secrets_json) as Record<string, string>;
  assert.equal(
    (await openSecret(env, 'oauth-token', TENANT, `${completed.connectorId}:access_token`, secrets.access_token)).plaintext,
    'new-access',
  );
  assert.equal(
    (await openSecret(env, 'oauth-token', TENANT, `${completed.connectorId}:refresh_token`, secrets.refresh_token)).plaintext,
    'new-refresh',
  );
  assert.ok(Number((JSON.parse(after.config_json) as { expiresAt: number }).expiresAt) > Math.floor(Date.now() / 1000) + 3000);
});

test('getNativeOAuthAccessToken returns an unexpired token without a refresh call', async () => {
  const { env } = await fixture();
  const exchange = mockFetch(() => ({ status: 200, body: '{"access_token":"fresh-access","refresh_token":"fresh-refresh","expires_in":3600}' }));
  const { completed } = await completeGoogle(env, exchange.impl);
  const refresh = mockFetch(() => ({ status: 500, body: '{"error":"should not be called"}' }));
  const token = await getNativeOAuthAccessToken(env, {
    tenantId: TENANT,
    bindingId: completed.bindingId,
    fetchImpl: refresh.impl,
  });
  assert.equal(token.accessToken, 'fresh-access');
  assert.equal(refresh.calls.length, 0);
});

test('tampered, expired, and provider-mismatched states are rejected', async () => {
  const { env } = await fixture();
  const exchange = mockFetch(() => ({ status: 200, body: '{"access_token":"unused"}' }));
  const start = await startGoogle(env);
  const state = new URL(start.authorizeUrl).searchParams.get('state') ?? '';
  const tampered = `${state.slice(0, -2)}${state.endsWith('a') ? 'b' : 'a'}`;
  await assert.rejects(
    completeNativeOAuthCallback(env, { provider: 'google', code: 'code', state: tampered, fetchImpl: exchange.impl }),
    /invalid_oauth_state/,
  );

  const opened = await openSecret(env, 'oauth-token', 'oauth-state', 'google', state);
  const stateObject = JSON.parse(opened.plaintext) as Record<string, unknown>;
  stateObject.exp = Math.floor(Date.now() / 1000) - 1;
  const expired = await sealSecret(env, 'oauth-token', 'oauth-state', 'google', JSON.stringify(stateObject));
  await assert.rejects(
    completeNativeOAuthCallback(env, { provider: 'google', code: 'code', state: expired, fetchImpl: exchange.impl }),
    /expired_oauth_state/,
  );

  stateObject.exp = Math.floor(Date.now() / 1000) + 600;
  stateObject.provider = 'slack';
  const mismatched = await sealSecret(env, 'oauth-token', 'oauth-state', 'google', JSON.stringify(stateObject));
  await assert.rejects(
    completeNativeOAuthCallback(env, { provider: 'google', code: 'code', state: mismatched, fetchImpl: exchange.impl }),
    /oauth_state_provider_mismatch/,
  );
  assert.equal(exchange.calls.length, 0);
});

test('Shopify rejects invalid shop domains and interpolates only strict myshopify domains', async () => {
  const { env } = await fixture();
  for (const bad of [
    'evil.com',
    'https://shop.myshopify.com',
    'shop.myshopify.com.evil.com',
    '127.0.0.1',
    'localhost',
    'shop..myshopify.com',
    '-shop.myshopify.com',
  ]) {
    await assert.rejects(
      startNativeOAuth(env, { tenantId: TENANT, userId: USER, provider: 'shopify', shop: bad }),
      /invalid_shop_domain/,
      bad,
    );
  }
  const start = await startNativeOAuth(env, {
    tenantId: TENANT,
    userId: USER,
    provider: 'shopify',
    shop: 'My-Shop.myshopify.com',
  });
  const url = new URL(start.authorizeUrl);
  assert.equal(url.host, 'my-shop.myshopify.com');
  assert.equal(url.pathname, '/admin/oauth/authorize');
});

test('Slack ok:false is an error and authed_user access tokens are accepted', async () => {
  const { env } = await fixture();
  const start = await startNativeOAuth(env, { tenantId: TENANT, userId: USER, provider: 'slack' });
  const state = new URL(start.authorizeUrl).searchParams.get('state') ?? '';
  const failing = mockFetch(() => ({ status: 200, body: '{"ok":false,"error":"invalid_code"}' }));
  await assert.rejects(
    completeNativeOAuthCallback(env, { provider: 'slack', code: 'bad', state, fetchImpl: failing.impl }),
    /oauth_token_exchange_failed/,
  );

  const startAgain = await startNativeOAuth(env, { tenantId: TENANT, userId: USER, provider: 'slack' });
  const stateAgain = new URL(startAgain.authorizeUrl).searchParams.get('state') ?? '';
  const userToken = mockFetch((call) => {
    const body = form(call.init.body);
    assert.equal(body.get('client_secret'), 'slack-client-secret');
    return {
      status: 200,
      body: '{"ok":true,"authed_user":{"access_token":"xoxp-user-token","scope":"chat:write"},"team":{"name":"OAuth Team"}}',
    };
  });
  const completed = await completeNativeOAuthCallback(env, {
    provider: 'slack',
    code: 'good',
    state: stateAgain,
    fetchImpl: userToken.impl,
  });
  const token = await getNativeOAuthAccessToken(env, { tenantId: TENANT, bindingId: completed.bindingId });
  assert.equal(token.accessToken, 'xoxp-user-token');
});

test('revokeNativeOAuthBinding calls the revoke endpoint best-effort, clears secrets, and marks revoked', async () => {
  const { sql, env } = await fixture();
  const exchange = mockFetch(() => ({ status: 200, body: '{"access_token":"revoke-me","refresh_token":"revoke-refresh","expires_in":3600}' }));
  const { completed } = await completeGoogle(env, exchange.impl);
  const revoke = mockFetch((call) => {
    assert.equal(call.url, GOOGLE_REVOKE_URL);
    assert.ok((form(call.init.body).get('token') ?? '').startsWith('revoke-'));
    return { status: 200, body: '{}' };
  });
  const out = await revokeNativeOAuthBinding(env, { tenantId: TENANT, bindingId: completed.bindingId, fetchImpl: revoke.impl });
  assert.equal(out.ok, true);
  assert.equal(revoke.calls.length, 1);
  const row = sql.prepare(`SELECT status, secrets_json FROM connector_bindings WHERE id = ?`).get(completed.bindingId) as {
    status: string;
    secrets_json: string;
  };
  assert.equal(row.status, 'revoked');
  assert.equal(row.secrets_json, '{}');
  await assert.rejects(
    getNativeOAuthAccessToken(env, { tenantId: TENANT, bindingId: completed.bindingId }),
    /oauth_binding_not_active/,
  );
});

test('factoryApi exposes OAuth provider/start/revoke routes and public callback redirect', async () => {
  const { env, req } = await fixture();
  assert.equal((await req('GET', '/factory/tenants/ten_oauth/oauth/providers')).status, 401);
  const providers = await req('GET', '/factory/tenants/ten_oauth/oauth/providers', 'tok-oauth');
  assert.equal(providers.status, 200);
  const providerBody = (await providers.json()) as { providers: Array<{ slug: string; configured: boolean }> };
  assert.equal(providerBody.providers.find((provider) => provider.slug === 'google')?.configured, true);

  const started = await req('POST', '/factory/tenants/ten_oauth/oauth/google/start', 'tok-oauth', {
    projectId: 'proj-oauth',
    label: 'HTTP Google',
  });
  assert.equal(started.status, 200);
  const startBody = (await started.json()) as { authorizeUrl: string };
  const state = new URL(startBody.authorizeUrl).searchParams.get('state') ?? '';

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response('{"access_token":"http-access","refresh_token":"http-refresh","expires_in":3600}', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  try {
    const callback = await factoryApi.request(
      `/factory/oauth/google/callback?code=http-code&state=${encodeURIComponent(state)}`,
      { method: 'GET' },
      env,
    );
    assert.equal(callback.status, 302);
    assert.equal(
      callback.headers.get('location'),
      'https://portal.test/portal#/factory?tab=connectors&connected=google',
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  const binding = await req('GET', '/factory/tenants/ten_oauth/bindings', 'tok-oauth');
  const bindings = ((await binding.json()) as { bindings: Array<{ id: string }> }).bindings;
  assert.equal(bindings.length, 1);
  const revoked = await req('DELETE', `/factory/tenants/ten_oauth/bindings/${bindings[0].id}/oauth`, 'tok-oauth');
  assert.equal(revoked.status, 200);
  assert.equal(((await revoked.json()) as { ok: boolean }).ok, true);

  const failed = await factoryApi.request(
    `/factory/oauth/google/callback?code=x&state=${encodeURIComponent('v2.bad.bad.bad')}`,
    { method: 'GET' },
    env,
  );
  assert.equal(failed.status, 302);
  assert.equal(
    failed.headers.get('location'),
    'https://portal.test/portal#/factory?tab=connectors&oauthError=invalid_oauth_state',
  );
});

test('Shopify token exchange uses shop-interpolated JSON and reconnection updates the existing binding', async () => {
  const { sql, env } = await fixture();
  const start = await startNativeOAuth(env, {
    tenantId: TENANT,
    projectId: 'proj-oauth',
    userId: USER,
    provider: 'shopify',
    shop: 'widgets.myshopify.com',
  });
  const authorize = new URL(start.authorizeUrl);
  assert.equal(authorize.searchParams.get('response_type'), null);
  const state = authorize.searchParams.get('state') ?? '';
  const exchange = mockFetch((call) => {
    assert.equal(call.url, 'https://widgets.myshopify.com/admin/oauth/access_token');
    assert.equal(call.init.headers['content-type'], 'application/json');
    const body = JSON.parse(call.init.body ?? '{}') as Record<string, unknown>;
    assert.equal(body.client_id, 'shopify-client-id');
    assert.equal(body.client_secret, 'shopify-client-secret');
    assert.equal(body.code, 'shop-code');
    assert.equal(body.grant_type, undefined);
    assert.equal(body.redirect_uri, undefined);
    return { status: 200, body: '{"access_token":"shpat-test","scope":"read_products,write_products"}' };
  });
  const completed = await completeNativeOAuthCallback(env, {
    provider: 'shopify',
    code: 'shop-code',
    state,
    fetchImpl: exchange.impl,
  });
  const connector = sql.prepare(`SELECT base_url, definition_json FROM connectors WHERE id = ?`).get(completed.connectorId) as {
    base_url: string;
    definition_json: string;
  };
  assert.equal(connector.base_url, 'https://widgets.myshopify.com/admin/api/2026-01');
  assert.deepEqual((JSON.parse(connector.definition_json) as { allowedHosts: string[] }).allowedHosts, ['widgets.myshopify.com']);

  const secondStart = await startNativeOAuth(env, {
    tenantId: TENANT,
    projectId: 'proj-oauth',
    userId: USER,
    provider: 'shopify',
    shop: 'widgets.myshopify.com',
  });
  const secondState = new URL(secondStart.authorizeUrl).searchParams.get('state') ?? '';
  const secondExchange = mockFetch(() => ({ status: 200, body: '{"access_token":"shpat-updated"}' }));
  const updated = await completeNativeOAuthCallback(env, {
    provider: 'shopify',
    code: 'shop-code-2',
    state: secondState,
    fetchImpl: secondExchange.impl,
  });
  assert.equal(updated.bindingId, completed.bindingId);
  const count = sql.prepare(`SELECT COUNT(*) AS c FROM connector_bindings WHERE connector_id = ?`).get(completed.connectorId) as { c: number };
  assert.equal(count.c, 1);
  const token = await getNativeOAuthAccessToken(env, { tenantId: TENANT, bindingId: completed.bindingId });
  assert.equal(token.accessToken, 'shpat-updated');
});

test('Airtable uses S256 PKCE and Basic client authentication without leaking the secret into the form body', async () => {
  const { env } = await fixture();
  env.OAUTH_AIRTABLE_CLIENT_ID = 'airtable-client-id';
  env.OAUTH_AIRTABLE_CLIENT_SECRET = 'airtable-client-secret';
  const start = await startNativeOAuth(env, { tenantId: TENANT, userId: USER, provider: 'airtable' });
  const authorize = new URL(start.authorizeUrl);
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
  const state = authorize.searchParams.get('state') ?? '';
  const exchange = mockFetch((call) => {
    assert.equal(call.url, 'https://airtable.com/oauth2/v1/token');
    assert.equal(call.init.headers.authorization, `Basic ${btoa('airtable-client-id:airtable-client-secret')}`);
    assert.equal(call.init.headers['content-type'], 'application/x-www-form-urlencoded');
    const body = form(call.init.body);
    assert.equal(body.get('client_id'), 'airtable-client-id');
    assert.equal(body.get('client_secret'), null);
    assert.ok((body.get('code_verifier') ?? '').length > 20);
    return { status: 200, body: '{"access_token":"airtable-access","refresh_token":"airtable-refresh","expires_in":7200}' };
  });
  const completed = await completeNativeOAuthCallback(env, {
    provider: 'airtable',
    code: 'airtable-code',
    state,
    fetchImpl: exchange.impl,
  });
  const token = await getNativeOAuthAccessToken(env, { tenantId: TENANT, bindingId: completed.bindingId });
  assert.equal(token.accessToken, 'airtable-access');
});
