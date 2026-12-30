/*
 * Rule 2 (docs/product/RULES.md): a project uses the connections of its
 * owner, the people on it and PTech admins; never a stranger's. These tests
 * pin the hosting read, the deploy-target write and the run-credential
 * hand-off to those grants.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { portal } from '../src/portal.ts';
import { connectionForAccount, seal } from '../src/cfaccess.ts';
import { sha256 } from '../src/shared.ts';

const ACCOUNT = '3b10da484bffbc2d9ef9f1d244cfa2f9';
const OTHER_ACCOUNT = '11111111111111111111111111111111';

async function fixture() {
  const sql = new DatabaseSync(':memory:');
  for (const file of readdirSync(new URL('../migrations/', import.meta.url)).filter(f => f.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  }
  const DB = { prepare(query: string) {
    let values: any[] = [];
    const stmt = { bind(...args: any[]) { values = args; return stmt; }, async first() { return sql.prepare(query).get(...values) ?? null; }, async all() { return { results: sql.prepare(query).all(...values) }; }, async run() { const r = sql.prepare(query).run(...values); return { meta: { changes: Number(r.changes) } }; } };
    return stmt;
  }, async batch(statements: any[]) { return Promise.all(statements.map(s => s.run())); } };
  const env = { DB, RATE_LIMIT: { async get() { return null; }, async put() {} }, SESSION_SECRET: 'test-project-secret-encryption-key' } as any;
  sql.exec(`INSERT INTO users(id,email,role,created_at,verified_at) VALUES ('owner','owner@example.com','client',1,1),('stranger','stranger@example.com','client',1,1),('admin','admin@example.com','admin',1,1);
  INSERT INTO projects(id,slug,name,created_at) VALUES ('a','petekkoleji','Petek Koleji',1),('b','noowner','No Owner',1);
  UPDATE projects SET owner_user_id='owner' WHERE id='a';`);
  // The owner's two live grants (newest first covers the same account), a
  // stranger's grant that also covers it, and the owner's revoked one.
  const grant = async (userId: string, accounts: string, created: number) =>
    sql.prepare('INSERT INTO cloudflare_connections(user_id,accounts,kind,access_enc,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(
      userId, accounts, 'token', await seal(env, `${userId}-token-${created}`), created, created,
    );
  await grant('owner', JSON.stringify([{ id: ACCOUNT, name: "Petekkoleji2023@gmail.com's Account" }]), 100);
  await grant('stranger', JSON.stringify([{ id: ACCOUNT, name: "Stranger's Account" }]), 200);
  await grant('owner', JSON.stringify([{ id: OTHER_ACCOUNT, name: 'Other Account' }]), 300);
  await grant('owner', JSON.stringify([{ id: ACCOUNT, name: 'Revoked' }]), 250);
  sql.exec("UPDATE cloudflare_connections SET revoked_at = 1 WHERE created_at = 250 AND user_id = 'owner'");
  const ids = sql.prepare('SELECT id, user_id, created_at FROM cloudflare_connections ORDER BY id').all() as any[];
  return { sql, env, ids };
}

/** An admin session, the way project-access.test.ts makes one. */
async function adminRequest(f: Awaited<ReturnType<typeof fixture>>) {
  const token = `deploy-owner-${Math.random()}`;
  f.sql.prepare('INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)')
    .run(await sha256(token), 'admin', Math.floor(Date.now() / 1000) + 3600, 1);
  return (method: string, path: string, body?: unknown) =>
    portal.request(path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }, f.env, { waitUntil() {}, passThroughOnException() {} } as any);
}

/** Cloudflare's API answers empty listings for any well-formed call. */
function stubCloudflare() {
  const real = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ success: true, result: [] }), { status: 200 })) as typeof fetch;
  return () => { globalThis.fetch = real; };
}

type AccountListings = {
  pages?: unknown[];
  workers?: unknown[];
  workerBuilds?: Record<string, unknown>;
  workerDomains?: unknown[];
  zones?: unknown[];
  zonesData?: Record<string, { routes?: unknown[]; dns?: unknown[] }>;
};

/** A Cloudflare fake keyed by account id, for multi-account hosting reads. */
function hostedCloudflare(byAccount: Record<string, AccountListings>) {
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request) => {
    const u = String(url);
    const account = decodeURIComponent(/\/accounts\/([^/]+)\//.exec(u)?.[1] ?? '');
    const data = byAccount[account] ?? {};
    const body = (result: unknown) => new Response(JSON.stringify({ success: true, result }), { status: 200 });
    if (u.includes('/pages/projects')) return body(data.pages ?? []);
    if (u.includes('/workers/scripts')) return body(data.workers ?? []);
    if (u.includes('/workers/domains')) return body(data.workerDomains ?? []);
    if (u.includes('/builds/workers/')) {
      const tag = u.split('/builds/workers/')[1];
      const build = data.workerBuilds?.[tag];
      return build ? body(build) : new Response(JSON.stringify({ success: false }), { status: 404 });
    }
    if (u.includes('/zones?account.id=')) return body(data.zones ?? []);
    const routes = /\/zones\/([^/]+)\/workers\/routes/.exec(u);
    if (routes) return body(data.zonesData?.[routes[1]]?.routes ?? []);
    const dns = /\/zones\/([^/]+)\/dns_records/.exec(u);
    if (dns) return body(data.zonesData?.[dns[1]]?.dns ?? []);
    return body([]);
  }) as typeof fetch;
  return () => { globalThis.fetch = real; };
}

test('connectionForAccount resolves the project’s grants, falling back only to the same person', async () => {
  const f = await fixture();
  const { env, ids } = f;
  const byUser = (user: string, created: number) => ids.find((g: any) => g.user_id === user && g.created_at === created)!.id as number;
  const ownerOld = byUser('owner', 100), stranger = byUser('stranger', 200), ownerRevoked = byUser('owner', 250), ownerOther = byUser('owner', 300);
  // The named grant, when the project may use it and it is live.
  assert.equal(await connectionForAccount(env, 'a', ownerOld, ACCOUNT), ownerOld);
  assert.equal(await connectionForAccount(env, 'a', ownerOther, OTHER_ACCOUNT), ownerOther);
  // A revoked grant falls back to the same person's live grant covering the account.
  assert.equal(await connectionForAccount(env, 'a', ownerRevoked, ACCOUNT), ownerOld);
  // A stranger's grant is never used, and never falls back to anyone else's.
  assert.equal(await connectionForAccount(env, 'a', stranger, ACCOUNT), null);
  // Once the stranger is on the project, their own grant may be used.
  f.sql.exec("INSERT INTO user_projects(user_id, project_id) VALUES ('stranger', 'a')");
  assert.equal(await connectionForAccount(env, 'a', stranger, ACCOUNT), stranger);
  // A project with nobody's grants covering it, or an account no grant reaches: none.
  assert.equal(await connectionForAccount(env, 'b', ownerOld, ACCOUNT), null);
  assert.equal(await connectionForAccount(env, 'a', ownerOld, '99999999999999999999999999999999'), null);
});

test('the hosting read lists the live grants of the project’s people, never a stranger’s', async () => {
  const f = await fixture();
  const request = await adminRequest(f);
  const restore = stubCloudflare();
  try {
    const res = await request('GET', '/admin/projects/a/cloudflare');
    assert.equal(res.status, 200);
    const body = await res.json() as any;
    assert.equal(body.connected, true);
    assert.equal(body.via, 'oauth');
    assert.equal(body.owner, 'owner@example.com');
    // The owner's live grants, marked as the owner's: the stranger's and the revoked one are not listed.
    assert.deepEqual(body.connections.map((c: any) => c.email), ['owner@example.com', 'owner@example.com']);
    assert.ok(body.connections.every((c: any) => c.owner === true));
    assert.ok(body.connections.every((c: any) => c.accounts.some((a: any) => a.id === ACCOUNT || a.id === OTHER_ACCOUNT)));
    assert.ok(!('onProject' in body.connections[0]));
    // No target and no request: the owner's newest live grant is the resolved one.
    assert.equal(body.connectionId, Math.max(...body.connections.map((c: any) => c.id)));
    // With no site evidence the accounts are listed and no account is guessed.
    assert.equal(body.accountId, null);
    assert.deepEqual(body.accounts, [{ id: OTHER_ACCOUNT, name: 'Other Account' }]);
    assert.equal(body.detected, null);
    assert.equal(body.pages, null);
    assert.equal(body.workers, null);
    assert.equal(body.workerBuilds, null);
    assert.equal(body.domains, null);
    // The slug heuristic is gone: nothing matches grants by email or account name.
    // ?connection= may name one of the owner's grants…
    const asked = await request('GET', '/admin/projects/a/cloudflare?connection=' + Math.min(...body.connections.map((c: any) => c.id)));
    assert.equal(asked.status, 200);
    assert.equal(((await asked.json()) as any).connectionId, Math.min(...body.connections.map((c: any) => c.id)));
    // …never another user's.
    const strangerId = (f.sql.prepare("SELECT id FROM cloudflare_connections WHERE user_id='stranger'").get() as any).id;
    const foreign = await request('GET', `/admin/projects/a/cloudflare?connection=${strangerId}`);
    assert.equal(foreign.status, 400);
    assert.equal(((await foreign.json()) as any).error, 'connection_not_on_project');
    // Someone on the project lends theirs; it is listed with their own email.
    f.sql.exec("INSERT INTO user_projects(user_id, project_id) VALUES ('stranger', 'a')");
    const shared = await (await request('GET', '/admin/projects/a/cloudflare')).json() as any;
    assert.deepEqual(shared.connections.map((c: any) => [c.email, c.owner]).sort(), [['owner@example.com', true], ['owner@example.com', true], ['stranger@example.com', false]]);
  } finally {
    restore();
  }
});

test('a project with no owner is told to set one, and no one’s grants are listed', async () => {
  const f = await fixture();
  const request = await adminRequest(f);
  const res = await request('GET', '/admin/projects/b/cloudflare');
  assert.equal(res.status, 200);
  const body = await res.json() as any;
  assert.deepEqual(body, { connected: false, needsOwner: true, connections: [], accounts: [], owner: null, projectRepo: null, detected: null, target: null });
});

test('the hosting read names the project repo and the one Pages project the provider builds from it', async () => {
  const f = await fixture();
  const request = await adminRequest(f);
  f.sql.exec(`UPDATE projects SET repo='https://github.com/PetekKoleji/petekkoleji.com' WHERE id='a';
    INSERT INTO sites(id, project_id, slug, is_primary, state, host, custom_domain, created_at, updated_at)
    VALUES ('site-a', 'a', 'petekkoleji', 1, 'ready', 'cloudflare', 'petekkoleji.com', 1, 1);`);
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request) => {
    const body = (result: unknown) => new Response(JSON.stringify({ success: true, result }), { status: 200 });
    if (String(url).includes('/pages/projects')) return body([
      { name: 'petekkoleji', production_branch: 'main', domains: ['petekkoleji.com'],
        source: { type: 'github', config: { owner: 'petekkoleji', repo_name: 'petekkoleji.com', production_branch: 'main', preview_deployment_setting: 'all' } } },
      { name: 'uploads', production_branch: 'main', domains: [] },
    ]);
    return body([]);
  }) as typeof fetch;
  try {
    const res = await request('GET', '/admin/projects/a/cloudflare');
    assert.equal(res.status, 200);
    const body = await res.json() as any;
    assert.equal(body.projectRepo, 'petekkoleji/petekkoleji.com');
    assert.deepEqual(body.detected, { provider: 'cloudflare', kind: 'pages', name: 'petekkoleji', productionBranch: 'main', builds: 'provider', repo: 'petekkoleji/petekkoleji.com' });
    assert.deepEqual(body.pages.items[1].source, { type: null, repo: null, productionBranch: null, previews: false });
    // The project records an empty onboarding stub instead: the live site is
    // still named, with the repo Cloudflare really builds from.
    f.sql.exec("UPDATE projects SET repo='https://github.com/malipetek/petekkoleji' WHERE id='a'");
    const stub = await (await request('GET', '/admin/projects/a/cloudflare')).json() as any;
    assert.equal(stub.projectRepo, 'malipetek/petekkoleji');
    assert.deepEqual(stub.detected, { provider: 'cloudflare', kind: 'pages', name: 'petekkoleji', productionBranch: 'main', builds: 'provider', repo: 'petekkoleji/petekkoleji.com', repoDiffers: true });
  } finally {
    globalThis.fetch = real;
  }
});

test('the hosting read picks the project’s own account from a multi-account grant, never the first account', async () => {
  const f = await fixture();
  const request = await adminRequest(f);
  const newest = f.sql.prepare("SELECT id FROM cloudflare_connections WHERE user_id='owner' AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1").get() as any;
  const accounts = [
    { id: ACCOUNT, name: 'Petekkoleji2023@gmail.com’s Account' },
    { id: OTHER_ACCOUNT, name: 'Özeltur' },
  ];
  f.sql.prepare('UPDATE cloudflare_connections SET accounts=? WHERE id=?').run(JSON.stringify(accounts), newest.id);
  f.sql.exec(`UPDATE projects SET repo=NULL WHERE id='a';
    INSERT INTO sites(id, project_id, slug, is_primary, state, host, custom_domain, created_at, updated_at)
    VALUES ('site-a', 'a', 'ozeltur-website', 1, 'ready', 'cloudflare', 'ozeltur.com.tr', 1, 1);`);
  const restore = hostedCloudflare({
    [ACCOUNT]: {
      pages: [
        { name: 'petekkoleji', production_branch: 'main', domains: ['petekkoleji.com', 'petekkoleji.pages.dev'],
          source: { type: 'github', config: { owner: 'petekkoleji', repo_name: 'petekkoleji.com', production_branch: 'main', preview_deployment_setting: 'all' } } },
      ],
      workers: [{ id: 'petekkoleji-api', modified_on: '2025-01-01T00:00:00Z' }],
      workerDomains: [{ hostname: 'petekkoleji.com', service: 'petekkoleji-api' }],
      zones: [{ id: 'z-pet', name: 'petekkoleji.com' }],
      zonesData: { 'z-pet': { dns: [{ type: 'CNAME', name: 'petekkoleji.com', content: 'petekkoleji.pages.dev' }] } },
    },
    [OTHER_ACCOUNT]: {
      pages: [
        { name: 'ozeltur-website', production_branch: 'main', domains: ['ozeltur.com.tr', 'ozeltur-website.pages.dev'],
          source: { type: 'github', config: { owner: 'malipetek', repo_name: 'ozeltur-website', production_branch: 'main', preview_deployment_setting: 'all' } } },
      ],
      workers: [{ id: 'ozeltur-api', modified_on: '2026-01-01T00:00:00Z' }],
      workerDomains: [{ hostname: 'ozeltur.com.tr', service: 'ozeltur-api' }],
      zones: [{ id: 'z-oz', name: 'ozeltur.com.tr' }],
      zonesData: { 'z-oz': { dns: [{ type: 'CNAME', name: 'ozeltur.com.tr', content: 'ozeltur-website.pages.dev' }] } },
    },
  });
  try {
    const res = await request('GET', '/admin/projects/a/cloudflare');
    assert.equal(res.status, 200);
    const body = await res.json() as any;
    assert.equal(body.connected, true);
    assert.deepEqual(body.accounts, accounts);
    assert.equal(body.accountId, OTHER_ACCOUNT);
    assert.deepEqual(body.pages.items.map((p: any) => p.name), ['ozeltur-website']);
    assert.deepEqual(body.workers.items.map((w: any) => w.name), ['ozeltur-api']);
    assert.ok(body.domains.items.every((d: any) => d.host.endsWith('ozeltur.com.tr')));
    assert.deepEqual(body.detected, {
      provider: 'cloudflare', kind: 'pages', name: 'ozeltur-website', productionBranch: 'main', builds: 'provider',
      repo: 'malipetek/ozeltur-website', repoDiffers: true,
    });
    const returned = JSON.stringify({ pages: body.pages, workers: body.workers, workerBuilds: body.workerBuilds, domains: body.domains, detected: body.detected });
    assert.doesNotMatch(returned, /petekkoleji/i);

    // ?account= names an account in the chosen grant; anything else is refused.
    const picked = await request('GET', `/admin/projects/a/cloudflare?account=${ACCOUNT}`);
    assert.equal(picked.status, 200);
    const pickedBody = await picked.json() as any;
    assert.equal(pickedBody.accountId, ACCOUNT);
    assert.deepEqual(pickedBody.pages.items.map((p: any) => p.name), ['petekkoleji']);
    const bad = await request('GET', '/admin/projects/a/cloudflare?account=ffffffffffffffffffffffffffffffff');
    assert.equal(bad.status, 400);
    assert.equal(((await bad.json()) as any).error, 'account_not_in_grant');
  } finally {
    restore();
  }
});

test('the hosting read returns a chooser and no account data when no granted account holds the project site', async () => {
  const f = await fixture();
  const request = await adminRequest(f);
  const newest = f.sql.prepare("SELECT id FROM cloudflare_connections WHERE user_id='owner' AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1").get() as any;
  const accounts = [
    { id: ACCOUNT, name: 'Petekkoleji2023' },
    { id: OTHER_ACCOUNT, name: 'Özeltur' },
  ];
  f.sql.prepare('UPDATE cloudflare_connections SET accounts=? WHERE id=?').run(JSON.stringify(accounts), newest.id);
  f.sql.exec(`UPDATE projects SET repo='https://github.com/malipetek/elsewhere' WHERE id='a';
    INSERT INTO sites(id, project_id, slug, is_primary, state, host, custom_domain, created_at, updated_at)
    VALUES ('site-a', 'a', 'elsewhere', 1, 'ready', 'cloudflare', 'elsewhere.example', 1, 1);`);
  const restore = hostedCloudflare({
    [ACCOUNT]: { pages: [{ name: 'petekkoleji', production_branch: 'main', domains: ['petekkoleji.com'], source: { type: null } }] },
    [OTHER_ACCOUNT]: { pages: [{ name: 'ozeltur-website', production_branch: 'main', domains: ['ozeltur.com.tr'], source: { type: null } }] },
  });
  try {
    const res = await request('GET', '/admin/projects/a/cloudflare');
    assert.equal(res.status, 200);
    const body = await res.json() as any;
    assert.equal(body.connected, true);
    assert.equal(body.via, 'oauth');
    assert.deepEqual(body.accounts, accounts);
    assert.equal(body.accountId, null);
    assert.equal(body.detected, null);
    assert.equal(body.pages, null);
    assert.equal(body.workers, null);
    assert.equal(body.workerBuilds, null);
    assert.equal(body.domains, null);
  } finally {
    restore();
  }
});

test('the hosting read resolves by the project repo, its domains listing, or a matching deploy target', async () => {
  const f = await fixture();
  const request = await adminRequest(f);
  const newest = f.sql.prepare("SELECT id FROM cloudflare_connections WHERE user_id='owner' AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1").get() as any;
  const accounts = [{ id: ACCOUNT, name: 'Petekkoleji' }, { id: OTHER_ACCOUNT, name: 'Özeltur' }];
  f.sql.prepare('UPDATE cloudflare_connections SET accounts=? WHERE id=?').run(JSON.stringify(accounts), newest.id);
  f.sql.exec("UPDATE projects SET repo='https://github.com/malipetek/ozeltur-website' WHERE id='a'");
  const restore = hostedCloudflare({
    [ACCOUNT]: {
      pages: [{ name: 'petekkoleji', production_branch: 'main', domains: ['petekkoleji.com'],
        source: { type: 'github', config: { owner: 'petekkoleji', repo_name: 'petekkoleji.com', production_branch: 'main' } } }],
    },
    [OTHER_ACCOUNT]: {
      pages: [{ name: 'ozeltur-website', production_branch: 'main', domains: ['ozeltur.com.tr'],
        source: { type: 'github', config: { owner: 'malipetek', repo_name: 'ozeltur-website', production_branch: 'main' } } }],
    },
  });
  try {
    // The repo in the second account wins over the first account's unrelated site.
    const byRepo = await (await request('GET', '/admin/projects/a/cloudflare')).json() as any;
    assert.equal(byRepo.accountId, OTHER_ACCOUNT);
    assert.deepEqual(byRepo.detected, {
      provider: 'cloudflare', kind: 'pages', name: 'ozeltur-website', productionBranch: 'main', builds: 'provider',
      repo: 'malipetek/ozeltur-website',
    });

    // A custom domain found only in an account's DNS/Worker domains also resolves it.
    f.sql.exec(`UPDATE projects SET repo=NULL WHERE id='a';
      INSERT INTO sites(id, project_id, slug, is_primary, state, host, custom_domain, created_at, updated_at)
      VALUES ('site-a', 'a', 'ozeltur-website', 1, 'ready', 'cloudflare', 'ozeltur.com.tr', 1, 1);`);
    const restoreDomains = hostedCloudflare({
      [ACCOUNT]: { zones: [{ id: 'z-pet', name: 'petekkoleji.com' }] },
      [OTHER_ACCOUNT]: {
        pages: [{ name: 'ozeltur-upload', production_branch: 'main', domains: [] }],
        workerDomains: [{ hostname: 'ozeltur.com.tr', service: 'ozeltur-site' }],
      },
    });
    try {
      const byDomain = await (await request('GET', '/admin/projects/a/cloudflare')).json() as any;
      assert.equal(byDomain.accountId, OTHER_ACCOUNT);
      assert.equal(byDomain.pages.ok, true);
    } finally {
      restoreDomains();
    }

    // The recorded deploy target's account wins when its grant matches.
    f.sql.exec(`UPDATE projects SET repo=NULL, deploy_target='${JSON.stringify({
      provider: 'cloudflare', kind: 'pages', name: 'petekkoleji', productionBranch: 'main', builds: 'provider',
      connectionId: newest.id, accountId: ACCOUNT,
    })}' WHERE id='a';`);
    const byTarget = await (await request('GET', '/admin/projects/a/cloudflare')).json() as any;
    assert.equal(byTarget.accountId, ACCOUNT);
    assert.equal(byTarget.detected.name, 'petekkoleji');
    assert.equal(byTarget.detected.repoDiffers, true);
  } finally {
    restore();
  }
});

test('the deploy-target write validates who builds the deploys', async () => {
  const f = await fixture();
  const request = await adminRequest(f);
  const bad = await request('PUT', '/admin/projects/a/deploy-target', { target: { kind: 'pages', name: 'petekkoleji', builds: 'nobody' } });
  assert.equal(bad.status, 400);
  assert.equal(((await bad.json()) as any).error, 'bad_builds');
  const provider = await request('PUT', '/admin/projects/a/deploy-target', { target: { kind: 'pages', name: 'petekkoleji', builds: 'provider' } });
  assert.equal(provider.status, 200);
  assert.equal(((await provider.json()) as any).target.builds, 'provider');
  const stored = f.sql.prepare("SELECT deploy_target FROM projects WHERE id='a'").get() as any;
  assert.equal(JSON.parse(stored.deploy_target).builds, 'provider');
});

test('the deploy-target write accepts a grant the project may use and refuses a stranger’s', async () => {
  const f = await fixture();
  const request = await adminRequest(f);
  const strangerId = (f.sql.prepare("SELECT id FROM cloudflare_connections WHERE user_id='stranger'").get() as any).id;
  const ownerId = (f.sql.prepare('SELECT id FROM cloudflare_connections WHERE user_id=? AND revoked_at IS NULL AND accounts LIKE ? ORDER BY created_at DESC LIMIT 1').get('owner', `%${ACCOUNT}%`) as any).id;
  const target = (connectionId: number) => ({ kind: 'workers', name: 'petekkoleji', connectionId, accountId: ACCOUNT });

  const foreign = await request('PUT', '/admin/projects/a/deploy-target', { target: target(strangerId) });
  assert.equal(foreign.status, 400);
  assert.equal(((await foreign.json()) as any).error, 'connection_not_on_project');

  const owned = await request('PUT', '/admin/projects/a/deploy-target', { target: target(ownerId) });
  assert.equal(owned.status, 200);
  assert.equal(((await owned.json()) as any).target.connectionId, ownerId);

  const noOwner = await request('PUT', '/admin/projects/b/deploy-target', { target: target(ownerId) });
  assert.equal(noOwner.status, 400);
  assert.equal(((await noOwner.json()) as any).error, 'connection_not_on_project');
  // Clearing a target never needs an owner.
  assert.equal((await request('PUT', '/admin/projects/a/deploy-target', { target: null })).status, 200);
  const stored = f.sql.prepare("SELECT deploy_target FROM projects WHERE id='a'").get() as any;
  assert.equal(stored.deploy_target, null);
});
