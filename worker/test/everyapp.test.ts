/*
 * EveryApp as a Software Factory runtime (Phase 6.2).
 *
 * Five behaviours, each against real handlers and an in-memory D1 built from
 * worker/migrations, with deterministic fakes for Cloudflare and the Gateway:
 *   1. the onboarding graph for everyapp-gateway + everyapp-app is honest and
 *      gated on the project owner's OAuth grant;
 *   2. adopting an existing Gateway performs zero Cloudflare mutations;
 *   3. a status report older than 24 h is `warn`, never `ok`;
 *   4. Gateway-held secrets are named by key only, never stored or asked for;
 *   5. MCP tool sync discovers per-app tools, and their queued writes show in Today.
 * Plus unit coverage of the pure pieces (target parsing, detection, NDJSON).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import {
  checkRowFromReport,
  deriveEveryAppSteps,
  everyapp,
  EVERYAPP_STALE_AFTER_SEC,
  missingGatewaySecrets,
  normalizeReport,
  probeHealth,
  redactOwnerLink,
  summarizeEveryAppStatus,
  summarizeStatus,
  type EveryAppReport,
} from '../src/everyapp.ts';
import {
  connectGateway,
  everyAppConnectorSlug,
  everyAppToolCallBody,
  syncEveryAppTools,
  toolsToOperations,
  type McpTool,
} from '../src/everyappConnector.ts';
import { completeNativeOAuthCallback, type NativeOAuthFetchImpl } from '../src/nativeOAuth.ts';
import { approveAndExecuteQueuedWrite, invokeConnectorOperation, type GrantRule } from '../src/connectors.ts';
import { appReadModels, missingCredentialCount, toEveryAppDecision } from '../src/appReadModels.ts';
import { deriveOnboarding, onboardingStepIdsFor, type OnboardingFacts, type OnboardingStep } from '../src/onboarding.ts';
import { deployTargetEnv, detectEveryApp, isGatewayDomain, parseDeployTarget, readDeployTarget } from '../src/hosting.ts';
import { seal } from '../src/cfaccess.ts';
import { sha256, type Env } from '../src/shared.ts';

const ACCOUNT = 'a'.repeat(32);
const OTHER_ACCOUNT = 'b'.repeat(32);
const GATEWAY = 'apps.client.example';
const NOW = 1_900_000_000;
const SOLUTIONS = JSON.stringify(['everyapp-gateway', 'everyapp-app']);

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
    SECRETS_MASTER_KEY: 'k1:everyapp-test-master-key',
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
    INSERT INTO projects(id,slug,name,owner_user_id,tenant_id,solutions,created_at) VALUES
      ('p1','p1','Client apps','owner','ten_owner','${SOLUTIONS}',100),
      ('p-noowner','p-noowner','Orphan',NULL,NULL,'${SOLUTIONS}',100);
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
  const request = (app: { request: (...a: any[]) => Response | Promise<Response> }, method: string, path: string, token?: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }, env);
  return { sql, env, ownerGrant, strangerGrant, request };
}

const target = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({ provider: 'everyapp', kind: 'app', gatewayDomain: GATEWAY, appId: 'crm', accountId: ACCOUNT, connectionId: 7, access: 'on', adopted: true, ...overrides });

function greenReport(overrides: Partial<EveryAppReport> = {}): EveryAppReport {
  return normalizeReport({
    gateway: { url: `https://${GATEWAY}`, owner: 'claimed', release: 'ok', access: true, tls: 'ready' },
    apps: [{ id: 'crm', status: 'live', publicRoutes: [], setup: { ready: true, unmet: [], settings: [], features: [] } }],
    fixes: [],
    next: [],
    ...overrides,
  }, NOW - 60);
}

function facts(report: EveryAppReport | null, extra: Partial<OnboardingFacts> = {}): OnboardingFacts {
  const checks = report ? [{ integration: 'everyapp', ...checkRowFromReport(report, NOW), checked_at: report.probedAt }] : [];
  return {
    project: { id: 'p1', name: 'Client apps', slug: 'p1', repo: 'https://github.com/client/apps', repo_error: null, solutions: SOLUTIONS, owner_user_id: 'owner', github_installation_id: 1, deploy_target: target() },
    githubDiag: { connected: true, reason: 'connected' } as never,
    ownerCloudflare: [{ id: 7, accounts: [{ id: ACCOUNT, name: 'Client' }], lapsed: false, revoked: false }],
    checks,
    now: NOW,
    ...extra,
  };
}

const step = (steps: OnboardingStep[], id: string) => steps.find((s) => s.id === id)!;

/* ——————————————————————— unit: targets, detection, NDJSON ——————————————————————— */

test('unit: an EveryApp deploy target parses strictly; Cloudflare rows keep working', () => {
  const good = parseDeployTarget({ provider: 'everyapp', gatewayDomain: 'Apps.Client.Example', appId: 'crm', accountId: ACCOUNT, connectionId: 7, access: 'on' });
  assert.deepEqual(good, {
    provider: 'everyapp', kind: 'app', name: 'crm', gatewayDomain: GATEWAY, appId: 'crm', productionBranch: 'main',
    accountId: ACCOUNT, connectionId: 7, access: 'on', adopted: false, builds: 'fleet',
  });
  const base = { provider: 'everyapp', gatewayDomain: GATEWAY, appId: 'crm', accountId: ACCOUNT, connectionId: 7, access: 'on' };
  assert.deepEqual(parseDeployTarget({ ...base, gatewayDomain: 'client.example' }), { error: 'bad_gateway_domain' }, 'a zone apex is never a gateway domain');
  assert.deepEqual(parseDeployTarget({ ...base, gatewayDomain: 'https://apps.client.example' }), { error: 'bad_gateway_domain' });
  assert.deepEqual(parseDeployTarget({ ...base, appId: 'CRM' }), { error: 'bad_app_id' });
  assert.deepEqual(parseDeployTarget({ ...base, builds: 'provider' }), { error: 'bad_builds' });
  assert.deepEqual(parseDeployTarget({ ...base, connectionId: undefined }), { error: 'bad_connection' }, 'rule 2: the owner grant is required');
  assert.deepEqual(parseDeployTarget({ ...base, access: undefined }), { error: 'bad_access' }, "'off' is a decision, never a default");
  assert.deepEqual(parseDeployTarget({ ...base, provider: 'vercel' }), { error: 'bad_provider' });
  assert.equal(isGatewayDomain('apps.client.co.uk'), true);
  assert.equal(isGatewayDomain('client.co.uk'), false);
  assert.equal(readDeployTarget('{"kind":"pages","name":"x"}')?.provider, 'cloudflare');
  assert.equal((parseDeployTarget({ ...base, kind: 'gateway' }) as any).name, 'every-app-gateway');

  const env = deployTargetEnv(readDeployTarget(target()));
  assert.deepEqual(Object.keys(env).sort(), [
    'PTECH_DEPLOY_APP_ID', 'PTECH_DEPLOY_BUILDS', 'PTECH_DEPLOY_GATEWAY', 'PTECH_DEPLOY_KIND', 'PTECH_DEPLOY_NAME',
    'PTECH_DEPLOY_PRODUCTION_BRANCH', 'PTECH_DEPLOY_PROVIDER', 'PTECH_EVERYAPP_VERSION',
  ]);
  assert.equal(env.PTECH_DEPLOY_PROVIDER, 'everyapp');
  assert.equal(env.PTECH_DEPLOY_GATEWAY, GATEWAY);
  assert.match(env.PTECH_EVERYAPP_VERSION, /^\d+\.\d+\.\d+$/, 'a pinned version, never latest');
  assert.ok(Object.keys(env).every((k) => !/(KEY|TOKEN|SECRET)$/.test(k)), 'no EveryApp value rides the run env');
});

test('unit: detectEveryApp only answers when exactly one gateway and one domain are found', () => {
  const workers = [
    { name: 'every-app-gateway', modifiedOn: null },
    { name: 'every-abc123-crm', modifiedOn: null },
    { name: 'every-abc123-notes', modifiedOn: null },
    { name: 'marketing-site', modifiedOn: null },
  ];
  const domain = (host: string) => ({ host, kind: 'workers' as const, name: 'every-app-gateway', via: 'Worker custom domain' });
  assert.deepEqual(detectEveryApp(workers, [domain(GATEWAY)]), {
    provider: 'everyapp', gatewayWorker: 'every-app-gateway', gatewayDomain: GATEWAY, appCandidates: ['crm', 'notes'],
  });
  assert.equal(detectEveryApp(workers, []), null, 'no custom domain: a person picks');
  assert.equal(detectEveryApp(workers, [domain(GATEWAY), domain('other.client.example')]), null, 'two domains: ambiguous');
  assert.equal(detectEveryApp([{ name: 'marketing-site', modifiedOn: null }], []), null);
});

test('unit: NDJSON status → report keeps names, drops values, hides the owner link and tokens', async () => {
  const ndjson = [
    JSON.stringify({ type: 'progress', message: 'Reading the account' }),
    JSON.stringify({ type: 'done', data: { status: {
      gateway: { url: `https://${GATEWAY}`, owner: 'none', release: 'ok', access: true, tls: 'ready' },
      apps: [{ id: 'crm', status: 'Needs setup', setup: { ready: false, unmet: [
        { kind: 'secret', id: 'OPENAI_API_KEY', holder: 'gateway', names: ['OPENAI_API_KEY'], need: { kind: 'required' }, set: false, blocking: true, value: 'sk-live-should-never-survive' },
      ] } }],
      fixes: [{ code: 'NO_OWNER', severity: 'error', message: `Open https://${GATEWAY}/setup/claim?t=onetime123 to claim. Token epat_abcdef123` }],
      next: [{ code: 'AI_KEY', command: 'everyapp provider add openai', note: 'Add an AI key' }],
    } } }),
  ].join('\n');
  const report = summarizeStatus(ndjson, NOW)!;
  assert.ok(report);
  const stored = JSON.stringify(report);
  assert.doesNotMatch(stored, /sk-live|onetime123|epat_/);
  assert.match(report.fixes[0].message, /\[owner link hidden\]/);
  assert.deepEqual(missingGatewaySecrets(report), ['OPENAI_API_KEY']);
  assert.equal(summarizeStatus('{"type":"progress"}\nnot json'), null, 'no done event: no report');
  assert.equal(redactOwnerLink('see https://x.example/owner/abc'), 'see [owner link hidden]');
  assert.equal(await probeHealth(GATEWAY, (async () => new Response('ok', { status: 200 })) as typeof fetch), true);
  assert.equal(await probeHealth(GATEWAY, (async () => { throw new Error('down'); }) as typeof fetch), false);
});

/* ——————————————————————— 1. onboarding graph ——————————————————————— */

test('1. onboarding: everyapp-gateway + everyapp-app gives five honest steps after hosting, gated on the owner grant', () => {
  assert.deepEqual(
    onboardingStepIdsFor(['everyapp-gateway', 'everyapp-app']),
    ['solutions', 'owner', 'github', 'hosting', 'everyapp:gateway', 'everyapp:access', 'everyapp:app', 'everyapp:secrets', 'everyapp:mcp', 'ready'],
  );

  // All green, no MCP connection yet: ready, because ready means "the client can open the app".
  const green = deriveOnboarding(facts(greenReport()), 'owner');
  const ids = green.steps.map((s) => s.id);
  assert.deepEqual(ids.slice(ids.indexOf('hosting'), ids.indexOf('ready') + 1), ['hosting', 'everyapp:gateway', 'everyapp:access', 'everyapp:app', 'everyapp:secrets', 'everyapp:mcp', 'ready']);
  for (const id of ['hosting', 'everyapp:gateway', 'everyapp:access', 'everyapp:app', 'everyapp:secrets']) assert.equal(step(green.steps, id).state, 'done', id);
  assert.equal(step(green.steps, 'everyapp:mcp').state, 'warning');
  assert.equal(step(green.steps, 'everyapp:mcp').required, false);
  assert.equal(green.ready, true);
  assert.match(step(green.steps, 'everyapp:app').detail, /deployed/);
  assert.doesNotMatch(step(green.steps, 'everyapp:app').detail, /answering/);

  // No report yet: nothing claims done.
  const unread = deriveOnboarding(facts(null), 'owner');
  for (const id of ['everyapp:gateway', 'everyapp:app', 'everyapp:secrets']) assert.notEqual(step(unread.steps, id).state, 'done', id);
  assert.equal(unread.ready, false);

  // Gateway not installed: todo, and no other everyapp step is done.
  const missing = deriveOnboarding(facts(greenReport({ gatewayUrl: null, fixes: [{ code: 'GATEWAY_NOT_INSTALLED', severity: 'error', message: '' }] })), 'admin');
  assert.equal(step(missing.steps, 'everyapp:gateway').state, 'todo');

  // NO_OWNER: blocked for everyone but the project owner, and the link never appears in a body.
  const unclaimed = greenReport({ gatewayOwner: 'none', fixes: [{ code: 'NO_OWNER', severity: 'error', message: 'claim https://apps.client.example/setup/xyz' }] });
  const admin = step(deriveOnboarding(facts(unclaimed), 'admin').steps, 'everyapp:gateway');
  assert.equal(admin.state, 'blocked');
  assert.equal(admin.reasonCode, 'everyapp_gateway_owner_unclaimed');
  assert.ok(!(admin.actions ?? []).some((a) => a.id === 'everyapp_claim_owner'), 'an admin never gets the claim link');
  const owner = step(deriveOnboarding(facts(unclaimed), 'owner').steps, 'everyapp:gateway');
  assert.equal(owner.state, 'todo');
  assert.ok((owner.actions ?? []).some((a) => a.id === 'everyapp_claim_owner'));
  assert.doesNotMatch(JSON.stringify(deriveOnboarding(facts(unclaimed), 'owner')), /setup\/xyz/);

  // Owner OAuth gating: a lapsed grant fails hosting; a project with no owner blocks every everyapp step for a client.
  const lapsed = deriveOnboarding(facts(greenReport(), { ownerCloudflare: [{ id: 7, accounts: [{ id: ACCOUNT }], lapsed: true, revoked: false }] }), 'owner');
  assert.equal(step(lapsed.steps, 'hosting').state, 'error');
  assert.equal(lapsed.ready, false);
  const orphan = facts(null);
  orphan.project = { ...orphan.project, owner_user_id: null };
  orphan.ownerCloudflare = null;
  const member = deriveOnboarding(orphan, 'member');
  for (const id of ['everyapp:gateway', 'everyapp:app', 'everyapp:secrets']) {
    assert.equal(step(member.steps, id).state, 'blocked', id);
    assert.equal(step(member.steps, id).blockedBy, 'owner');
  }

  // Access off is a recorded decision: skipped, not required, and ready still holds.
  const off = deriveOnboarding(facts(greenReport(), { project: { ...facts(null).project, deploy_target: target({ access: 'off' }) } }), 'owner');
  assert.equal(step(off.steps, 'everyapp:access').state, 'skipped');
  assert.equal(off.ready, true);

  // A trusted developer reads it all and acts on nothing.
  assert.ok(deriveOnboarding(facts(unclaimed), 'trusted_dev').steps.filter((s) => s.kind === 'everyapp').every((s) => (s.actions ?? []).length === 0));
});

/* ——————————————————————— 2. adoption is read-only ——————————————————————— */

test('2. adopting an existing Gateway performs zero Cloudflare mutations and honours rule 2', async (t) => {
  const { sql, request, ownerGrant, strangerGrant } = await fixture();
  const calls: { method: string; url: string }[] = [];
  let forbidScripts = false;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push({ method: (init?.method ?? 'GET').toUpperCase(), url });
    const ok = (result: unknown) => new Response(JSON.stringify({ success: true, result }), { status: 200 });
    if (url.endsWith('/workers/scripts')) {
      if (forbidScripts) return new Response(JSON.stringify({ success: false, errors: [{ code: 10000 }] }), { status: 403 });
      return ok([{ id: 'every-app-gateway' }, { id: 'every-abc123-crm' }, { id: 'every-abc123-notes' }]);
    }
    if (url.includes('/zones?')) return ok([{ id: 'z1', name: 'client.example' }]);
    if (url.endsWith('/workers/domains')) return ok([{ hostname: GATEWAY, service: 'every-app-gateway' }]);
    if (url.includes('/workers/routes') || url.includes('/dns_records')) return ok([]);
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });

  const list = await request(everyapp, 'GET', `/admin/everyapp/gateways?projectId=p1&connection=${ownerGrant}&account=${ACCOUNT}`, 'tok-admin');
  assert.equal(list.status, 200);
  const listed = await list.json() as any;
  assert.equal(listed.candidates.length, 1);
  assert.equal(listed.candidates[0].gatewayDomain, GATEWAY);
  assert.deepEqual(listed.candidates[0].appCandidates, ['crm', 'notes']);

  const adopt = await request(everyapp, 'PUT', '/admin/projects/p1/everyapp/adopt', 'tok-admin', {
    gatewayDomain: GATEWAY, appId: 'crm', accountId: ACCOUNT, connectionId: ownerGrant, access: 'on',
  });
  assert.equal(adopt.status, 200);
  const adopted = await adopt.json() as any;
  assert.equal(adopted.cloudflareWrites, 0);
  assert.equal(adopted.target.adopted, true);
  const stored = readDeployTarget((sql.prepare('SELECT deploy_target FROM projects WHERE id = ?').get('p1') as any).deploy_target);
  assert.equal(stored?.provider, 'everyapp');
  const artifact = sql.prepare("SELECT mode, manifest_json FROM artifacts WHERE project_id = 'p1' AND slug = 'crm'").get() as any;
  assert.equal(artifact.mode, 'external_target');
  assert.equal(JSON.parse(artifact.manifest_json).adopted, true);

  // The whole flow: GETs to the Cloudflare API only, nothing to the Gateway, nothing that writes.
  assert.ok(calls.length > 0);
  assert.ok(calls.every((call) => call.method === 'GET'), JSON.stringify(calls));
  assert.ok(calls.every((call) => call.url.startsWith('https://cf.test/')), 'no request reached the Gateway');

  // Rule 2: only a grant the project may use, covering the account.
  const body = (overrides: Record<string, unknown>) => ({ gatewayDomain: GATEWAY, appId: 'crm', accountId: ACCOUNT, connectionId: ownerGrant, access: 'on', ...overrides });
  assert.equal((await (await request(everyapp, 'PUT', '/admin/projects/p1/everyapp/adopt', 'tok-admin', body({ connectionId: strangerGrant }))).json() as any).error, 'connection_not_on_project');
  assert.equal((await (await request(everyapp, 'PUT', '/admin/projects/p1/everyapp/adopt', 'tok-admin', body({ accountId: OTHER_ACCOUNT }))).json() as any).error, 'account_not_in_grant');
  assert.equal((await (await request(everyapp, 'PUT', '/admin/projects/p-noowner/everyapp/adopt', 'tok-admin', body({}))).json() as any).error, 'connection_not_on_project');
  assert.equal((await request(everyapp, 'PUT', '/admin/projects/p1/everyapp/adopt', 'tok-owner', body({}))).status, 403, 'adoption is an admin action');

  // A refused listing names the missing permission instead of answering [].
  forbidScripts = true;
  const refused = await request(everyapp, 'GET', `/admin/everyapp/gateways?projectId=p1&connection=${ownerGrant}&account=${ACCOUNT}`, 'tok-admin');
  assert.equal(refused.status, 502);
  assert.equal((await refused.json() as any).permission, 'Workers Scripts: Read (Edit to deploy)');

  // Adopted: hosting, gateway and app read done once the status agrees.
  sql.prepare("UPDATE projects SET deploy_target = ? WHERE id = 'p1'").run(target({ connectionId: ownerGrant }));
  const graph = deriveOnboarding(facts(greenReport(), {
    project: { ...facts(null).project, deploy_target: target({ connectionId: ownerGrant }) },
    ownerCloudflare: [{ id: ownerGrant, accounts: [{ id: ACCOUNT }], lapsed: false, revoked: false }],
  }), 'admin');
  for (const id of ['hosting', 'everyapp:gateway', 'everyapp:app']) assert.equal(step(graph.steps, id).state, 'done', id);
  assert.match(step(graph.steps, 'everyapp:gateway').detail, /nothing changed in your account/);
});

/* ——————————————————————— 3. staleness ——————————————————————— */

test('3. a status report older than 24 h surfaces warn, never ok; a fresh report clears it', async () => {
  const fresh = greenReport();
  assert.equal(summarizeEveryAppStatus(fresh, NOW).verdict, 'ok');
  const old = { ...fresh, probedAt: NOW - EVERYAPP_STALE_AFTER_SEC - 3600 };
  const verdict = summarizeEveryAppStatus(old, NOW);
  assert.equal(verdict.verdict, 'warn');
  assert.equal(verdict.stale, true);
  assert.ok(verdict.reasons.includes('everyapp_status_stale'));
  assert.equal(summarizeEveryAppStatus(null, NOW).verdict, 'unknown');
  // A stale report with an error stays an error; staleness never upgrades anything.
  assert.equal(summarizeEveryAppStatus({ ...old, release: 'behind' }, NOW).verdict, 'error');

  const steps = deriveEveryAppSteps(facts(old), 'owner');
  for (const id of ['everyapp:gateway', 'everyapp:access', 'everyapp:app', 'everyapp:secrets']) {
    const s = step(steps, id);
    assert.equal(s.state, 'warning', id);
    assert.equal(s.reasonCode, 'everyapp_status_stale', id);
    assert.ok((s.actions ?? []).some((a) => a.id === 'everyapp_refresh'), id);
  }
  assert.ok(steps.every((s) => s.state !== 'done' || s.id === 'everyapp:mcp'));
  assert.equal(deriveOnboarding(facts(old), 'owner').ready, false);
  // An unreachable gateway is an error, and a release behind is an error.
  assert.equal(step(deriveEveryAppSteps(facts({ ...fresh, health: false }), 'owner'), 'everyapp:gateway').reasonCode, 'everyapp_unreachable');
  assert.equal(step(deriveEveryAppSteps(facts({ ...fresh, release: 'behind' }), 'owner'), 'everyapp:gateway').state, 'error');

  // Through the node route: stored, then read back as fresh.
  const { sql, env, request } = await fixture();
  sql.prepare("UPDATE projects SET deploy_target = ? WHERE id = 'p1'").run(target());
  const events = [JSON.stringify({ type: 'done', data: { status: { gateway: { url: `https://${GATEWAY}`, owner: 'claimed', release: 'ok', access: true, tls: 'ready' }, apps: [{ id: 'crm', status: 'live', setup: { ready: true } }] } } })].join('\n');
  assert.equal((await request(everyapp, 'POST', '/node/projects/p1/everyapp/status', 'wrong', { events })).status, 401);
  const posted = await request(everyapp, 'POST', '/node/projects/p1/everyapp/status', 'runner-secret', { events, health: true });
  assert.equal(posted.status, 200);
  assert.equal(posted.headers.get('cache-control'), 'no-store');
  assert.equal((await posted.json() as any).summary.verdict, 'ok');
  const row = sql.prepare("SELECT ok, detail, checked_at FROM project_integration_checks WHERE project_id = 'p1' AND integration = 'everyapp'").get() as any;
  assert.equal(row.ok, 1);
  assert.ok(row.detail.length <= 24 * 1024);
  void env;
});

/* ——————————————————————— 4. gateway-secret isolation ——————————————————————— */

test('4. Gateway-held secrets are named by key only: never requested, stored or sent through PTech', async () => {
  const needsKey = greenReport({
    apps: [{
      id: 'crm', status: 'Needs setup', publicRoutes: [],
      setup: { ready: false, features: [], settings: [], unmet: [
        { kind: 'secret', id: 'STRIPE_SECRET_KEY', label: 'Stripe key', holder: 'gateway', names: ['STRIPE_SECRET_KEY'], need: { kind: 'required' }, set: false, blocking: true },
        { kind: 'provider', id: 'openai', label: 'OpenAI', holder: 'gateway', names: ['OPENAI_API_KEY'], need: { kind: 'required' }, set: false, blocking: true },
      ] },
    }],
  });
  const graph = deriveOnboarding(facts(needsKey), 'owner');
  const secrets = step(graph.steps, 'everyapp:secrets');
  assert.equal(secrets.state, 'todo');
  assert.equal(secrets.reasonCode, 'everyapp_gateway_secret_missing');
  assert.deepEqual(secrets.missingFields, ['OPENAI_API_KEY', 'STRIPE_SECRET_KEY']);
  assert.deepEqual(secrets.steps, ['everyapp secret set STRIPE_SECRET_KEY', 'everyapp provider add openai']);
  assert.match(secrets.detail, /never asks for, sees or stores/);
  const app = step(graph.steps, 'everyapp:app');
  assert.equal(app.state, 'error');
  assert.equal(app.reasonCode, 'everyapp_app_needs_setup');
  assert.deepEqual(app.actions?.map((a) => a.target), ['everyapp configure crm']);
  // No step anywhere offers a form to type a value into PTech, and no integration step exists.
  const actions = graph.steps.flatMap((s) => s.actions ?? []);
  assert.ok(actions.every((a) => a.id !== 'enter_credentials'), JSON.stringify(actions));
  const everyappActions = graph.steps.filter((s) => s.kind === 'everyapp').flatMap((s) => s.actions ?? []);
  assert.ok(everyappActions.every((a) => a.kind === 'action'), 'EveryApp steps hand over commands, never open a form');
  assert.ok(everyappActions.filter((a) => a.id === 'everyapp_configure').every((a) => /^everyapp /.test(a.target ?? '')));
  assert.ok(graph.steps.every((s) => !s.id.startsWith('integration:')));
  assert.equal(missingCredentialCount(['everyapp-gateway', 'everyapp-app'], []), 0, 'EveryApp never counts toward PTech-held credentials');

  // The node posts a report carrying a value by mistake: the value is dropped before storage.
  const { sql, request } = await fixture();
  sql.prepare("UPDATE projects SET deploy_target = ? WHERE id = 'p1'").run(target());
  const leaky = {
    gateway: { url: `https://${GATEWAY}`, owner: 'claimed', release: 'ok', access: true, tls: 'ready' },
    apps: [{ id: 'crm', status: 'Needs setup', setup: { ready: false, unmet: [{ kind: 'secret', id: 'STRIPE_SECRET_KEY', holder: 'gateway', set: false, blocking: true, value: 'sk_live_LEAK', secret: 'sk_live_LEAK' }] } }],
    token: 'epat_LEAKTOKEN',
  };
  const res = await request(everyapp, 'POST', '/node/projects/p1/everyapp/status', 'runner-secret', { report: leaky });
  assert.equal(res.status, 200);
  const everything = JSON.stringify([
    sql.prepare('SELECT * FROM project_integration_checks').all(),
    sql.prepare('SELECT * FROM project_secrets').all(),
    sql.prepare('SELECT * FROM change_journal').all(),
    await res.json(),
  ]);
  assert.doesNotMatch(everything, /sk_live_LEAK|epat_/);
  assert.match(everything, /STRIPE_SECRET_KEY/, 'the key is named');
  assert.equal((sql.prepare("SELECT count(*) AS n FROM project_secrets WHERE project_id = 'p1'").get() as any).n, 0);
});

/* ——————————————————————— 5. MCP tool sync + Today ——————————————————————— */

test('5. MCP: DCR + OAuth connect, per-app tool sync, and queued writes in Today', async () => {
  const { sql, env, request } = await fixture();
  sql.prepare("UPDATE projects SET deploy_target = ? WHERE id = 'p1'").run(target());
  const tools: McpTool[] = [
    { name: 'crm_list_deals', annotations: { readOnlyHint: true }, inputSchema: { type: 'object' } },
    { name: 'crm_create_deal', risk: 'write', inputSchema: { type: 'object' } },
    { name: 'notes_delete_note', risk: 'write', destructive: true },
  ];
  const calls: { url: string; method: string; body?: string }[] = [];
  const gateway: NativeOAuthFetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body });
    const reply = (status: number, body: unknown) => ({ status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });
    if (url === `https://${GATEWAY}/.well-known/oauth-authorization-server`) {
      return reply(200, {
        authorization_endpoint: `https://${GATEWAY}/oauth/authorize`,
        token_endpoint: `https://${GATEWAY}/oauth/token`,
        registration_endpoint: `https://${GATEWAY}/oauth/register`,
      });
    }
    if (url === `https://${GATEWAY}/oauth/register`) return reply(201, { client_id: 'dcr-client-1', client_secret: 'dcr-secret-ignored' });
    if (url === `https://${GATEWAY}/oauth/token`) return reply(200, { access_token: 'gw-access-1', refresh_token: 'gw-refresh-1', expires_in: 3600, scope: 'mcp:read mcp:write' });
    if (url === `https://${GATEWAY}/mcp`) {
      const rpc = JSON.parse(init.body ?? '{}');
      if (rpc.method === 'tools/list') return reply(200, `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { tools } })}\n\n`);
      if (rpc.method === 'tools/call') return reply(200, { jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: 'ok' }] } });
    }
    return reply(404, {});
  };

  // Connect: one DCR, a public client, PKCE.
  const started = await connectGateway(env, { tenantId: 'ten_owner', projectId: 'p1', userId: 'owner', gatewayDomain: GATEWAY, fetchImpl: gateway });
  const slug = await everyAppConnectorSlug(GATEWAY);
  assert.equal(started.slug, slug);
  const authorize = new URL(started.authorizeUrl);
  assert.equal(authorize.host, GATEWAY);
  assert.equal(authorize.searchParams.get('client_id'), 'dcr-client-1');
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(authorize.searchParams.get('redirect_uri'), `https://intercom.test/api/factory/oauth/${slug}/callback`);
  // A second connect reuses the registration.
  await connectGateway(env, { tenantId: 'ten_owner', projectId: 'p1', userId: 'owner', gatewayDomain: GATEWAY, fetchImpl: gateway });
  assert.equal(calls.filter((c) => c.url.endsWith('/oauth/register')).length, 1);

  const done = await completeNativeOAuthCallback(env, { provider: slug, code: 'code-1', state: authorize.searchParams.get('state')!, fetchImpl: gateway });
  const tokenCall = calls.find((c) => c.url.endsWith('/oauth/token'))!;
  const tokenForm = new URLSearchParams(tokenCall.body);
  assert.equal(tokenForm.get('client_id'), 'dcr-client-1');
  assert.equal(tokenForm.get('client_secret'), null, 'a public client sends no secret');
  assert.ok(tokenForm.get('code_verifier'));

  // Sync: one operation per tool, effects from the tool's own risk.
  const synced = await syncEveryAppTools(env, { tenantId: 'ten_owner', connectorId: done.connectorId, bindingId: done.bindingId, projectId: 'p1', fetchImpl: gateway });
  assert.equal(synced.toolCount, 3);
  assert.deepEqual(synced.apps, ['crm', 'notes']);
  const byName = new Map(synced.operations.map((o) => [o.name, o]));
  assert.equal(byName.get('crm_list_deals')?.effect, 'read');
  assert.equal(byName.get('crm_create_deal')?.effect, 'write-external');
  assert.equal(byName.get('notes_delete_note')?.destructive, true);
  assert.equal(toolsToOperations(Array.from({ length: 201 }, (_, i) => ({ name: `app_tool${i}` }))).compact, true);

  // Nothing secret at rest: no client secret, no plaintext token, no epat_.
  const atRest = JSON.stringify([sql.prepare('SELECT * FROM connectors').all(), sql.prepare('SELECT * FROM connector_bindings').all()]);
  assert.doesNotMatch(atRest, /dcr-secret-ignored|gw-access-1|gw-refresh-1|epat_/);
  const mcpCheck = sql.prepare("SELECT ok, detail FROM project_integration_checks WHERE project_id = 'p1' AND integration = 'everyapp-mcp'").get() as any;
  assert.equal(mcpCheck.ok, 1);
  assert.equal(JSON.parse(mcpCheck.detail).toolCount, 3);

  // A read runs; a write queues; a destructive write queues even when pre-approved.
  const grants: GrantRule[] = [{ operationPattern: `connector:${slug}:*`, resourceSelector: '*', effect: 'allow' }];
  const invoke = (operation: string, preApproved = false) => invokeConnectorOperation(env, {
    tenantId: 'ten_owner', projectId: 'p1', bindingId: done.bindingId, operation, resource: `everyapp:${operation}`,
    body: everyAppToolCallBody(operation, { title: 'Big deal' }), principalType: 'agent', principalId: 'agent-1',
    callerGrants: grants, preApproved, disableOutboundJudge: true, fetchImpl: gateway,
  });
  assert.equal((await invoke('crm_list_deals')).status, 'executed');
  const queued = await invoke('crm_create_deal');
  assert.equal(queued.status, 'queued');
  assert.equal((await invoke('notes_delete_note', true)).status, 'queued', 'destructive never auto-executes');

  // Today shows the waiting writes to the project owner (and an admin), as decisions.
  const today = await request(appReadModels, 'GET', '/app/work?lens=today', 'tok-owner');
  assert.equal(today.status, 200);
  const decisions = (await today.json() as any).decisions;
  assert.deepEqual(decisions.map((d: any) => d.operation).sort(), ['crm_create_deal', 'notes_delete_note']);
  const deal = decisions.find((d: any) => d.operation === 'crm_create_deal');
  assert.equal(deal.app, 'crm');
  assert.equal(deal.gateway, GATEWAY);
  assert.equal(deal.title, 'EveryApp: crm_create_deal waiting');
  assert.match(deal.approvePath, /\/queued-writes\/.+\/approve$/);
  assert.equal(decisions.find((d: any) => d.operation === 'notes_delete_note').destructive, true);
  assert.equal(((await (await request(appReadModels, 'GET', '/app/work?lens=today', 'tok-admin')).json()) as any).decisions.length, 2);
  assert.equal(((await (await request(appReadModels, 'GET', '/app/work?lens=today', 'tok-stranger')).json()) as any).decisions.length, 0);
  assert.equal(((await (await request(appReadModels, 'GET', '/app/work?lens=open', 'tok-owner')).json()) as any).decisions, undefined);
  assert.equal(toEveryAppDecision({ id: 'q', tenant_id: 't', project_id: null, operation: 'x', created_at: 1, connector_slug: 'stripe' }), null);

  // Approval is the existing queued-write path, and it executes the call through the Gateway.
  const approved = await approveAndExecuteQueuedWrite(env, { tenantId: 'ten_owner', queuedWriteId: (queued as any).queuedWriteId, actorId: 'owner', fetchImpl: gateway });
  assert.equal(approved.status, 'executed');
  const executedCall = calls.filter((c) => c.url.endsWith('/mcp')).map((c) => JSON.parse(c.body ?? '{}')).find((b) => b.method === 'tools/call' && b.params.name === 'crm_create_deal');
  assert.deepEqual(executedCall.params.arguments, { title: 'Big deal' });

  // The sync route answers for the owner; a stranger is refused.
  assert.equal((await request(everyapp, 'POST', '/portal/projects/p1/everyapp/sync-tools', 'tok-stranger')).status, 403);
});
