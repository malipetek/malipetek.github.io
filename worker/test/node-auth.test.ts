import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import {
  authenticateNode,
  assertNodeIdentity,
  assertProjectAccess,
  assertRunAccess,
  filterProjectsForAuth,
  mintNodeToken,
  mintRunToken,
  revokeNodeToken,
  revokeRunTokens,
} from '../src/nodeAuth.ts';
import { github } from '../src/github.ts';
import { node } from '../src/node.ts';

function fixture(extra: Record<string, unknown> = {}) {
  const sql = new DatabaseSync(':memory:');
  for (const file of readdirSync(new URL('../migrations/', import.meta.url)).filter(f => f.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  }
  const DB = { prepare(query: string) {
    let values: any[] = [];
    const stmt = {
      bind(...args: any[]) { values = args; return stmt; },
      async first() { return sql.prepare(query).get(...values) ?? null; },
      async all() { return { results: sql.prepare(query).all(...values) }; },
      async run() {
        if (/\breturning\b/i.test(query)) {
          const results = sql.prepare(query).all(...values);
          return { results, meta: { changes: results.length, last_row_id: Number((results[0] as any)?.id ?? 0) } };
        }
        const r = sql.prepare(query).run(...values);
        return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
      },
    };
    return stmt;
  }, async batch(statements: any[]) { return Promise.all(statements.map(s => s.run())); } };
  sql.exec(`INSERT INTO users(id,email,role,created_at,verified_at) VALUES ('owner','owner@example.com','client',1,1);
  INSERT INTO tenants(id,slug,name,created_at,updated_at) VALUES ('tenant-a','tenant-a','Tenant A',1,1),('tenant-b','tenant-b','Tenant B',1,1);
  INSERT INTO projects(id,slug,name,created_at,tenant_id) VALUES ('proj-a','proj-a','Project A',1,'tenant-a'),('proj-b','proj-b','Project B',1,'tenant-b');
  INSERT INTO tickets(id,user_id,project_id,title,created_at,updated_at) VALUES (1,'owner','proj-a','Run A',1,1),(2,'owner','proj-b','Run B',1,1);
  INSERT INTO ticket_runs(id,ticket_id,executor,status,started_at,node_id) VALUES (1,1,'dsh','running',1,'mac-a'),(2,2,'dsh','running',1,'mac-a');`);
  return { sql, env: { DB, ...extra } as any };
}

test('node token mints, authenticates, and only its hash is stored', async () => {
  const { sql, env } = fixture();
  const minted = await mintNodeToken(env, { nodeId: '  Mac-A  ', createdBy: 'admin@example.com' });
  assert.equal(minted.nodeId, 'mac-a');
  assert.ok(minted.token.startsWith('ntk_'));
  assert.equal(minted.allowedProjectIds, null);
  assert.equal(minted.expiresAt, null);

  const stored = sql.prepare(`SELECT * FROM node_tokens WHERE id = ?`).get(minted.id) as any;
  assert.equal(stored.node_id, 'mac-a');
  assert.equal(stored.created_by, 'admin@example.com');
  assert.ok(stored.token_hash !== minted.token);
  assert.equal(JSON.stringify(stored).includes(minted.token), false);

  const auth = await authenticateNode(env, minted.token);
  assert.equal(auth?.kind, 'node');
  if (auth?.kind !== 'node') assert.fail('expected node auth');
  assert.equal(auth.nodeId, 'mac-a');
  assert.equal(auth.tokenId, minted.id);
  assert.equal(auth.allowedProjectIds, null);
  assert.deepEqual(auth.scopes, ['node']);

  const touched = sql.prepare(`SELECT last_used_at FROM node_tokens WHERE id = ?`).get(minted.id) as any;
  assert.ok(touched.last_used_at > 0);
});

test('revoked node tokens stop authenticating and revoke is idempotent', async () => {
  const { env } = fixture();
  const minted = await mintNodeToken(env, { nodeId: 'mac-a' });
  assert.equal(await revokeNodeToken(env, minted.id), true);
  assert.equal(await authenticateNode(env, minted.token), null);
  assert.equal(await revokeNodeToken(env, minted.id), false);
  assert.equal(await revokeNodeToken(env, 'nt_never_existed'), false);
});

test('expired node tokens stop authenticating', async () => {
  const { env } = fixture();
  const dead = await mintNodeToken(env, { nodeId: 'mac-a', expiresInSeconds: -10 });
  assert.equal(await authenticateNode(env, dead.token), null);
  const alive = await mintNodeToken(env, { nodeId: 'mac-a', expiresInSeconds: 3600 });
  assert.equal((await authenticateNode(env, alive.token))?.kind, 'node');
});

test('a node token cannot claim another node id (spoofing blocked)', async () => {
  const { env } = fixture();
  const minted = await mintNodeToken(env, { nodeId: 'mac-a' });
  const auth = await authenticateNode(env, minted.token);
  assert.ok(auth);
  assert.equal(assertNodeIdentity(auth, 'mac-b'), false);
  assert.equal(assertNodeIdentity(auth, ''), false);
  assert.equal(assertNodeIdentity(auth, null), false);
  assert.equal(assertNodeIdentity(auth, undefined), false);
  assert.equal(assertNodeIdentity(auth, '  MAC-A '), true);
});

test('project-scoped node tokens only reach their listed projects', async () => {
  const { env } = fixture();
  const minted = await mintNodeToken(env, { nodeId: 'mac-a', allowedProjectIds: ['proj-a'] });
  const auth = await authenticateNode(env, minted.token);
  assert.ok(auth);
  assert.equal(assertProjectAccess(auth, 'proj-a'), true);
  assert.equal(assertProjectAccess(auth, 'proj-b'), false);
  assert.equal(assertProjectAccess(auth, null), false);
  const list = [{ id: 'proj-a' }, { id: 'proj-b' }, { id: 'proj-c' }];
  assert.deepEqual(filterProjectsForAuth(auth, list).map(p => p.id), ['proj-a']);
});

test('unscoped node tokens and malformed scopes behave', async () => {
  const { sql, env } = fixture();
  const minted = await mintNodeToken(env, { nodeId: 'mac-a' });
  const auth = await authenticateNode(env, minted.token);
  assert.ok(auth);
  assert.equal(assertProjectAccess(auth, 'proj-b'), true);
  assert.deepEqual(filterProjectsForAuth(auth, [{ id: 'proj-a' }, { id: 'proj-b' }]).length, 2);

  // Authorization data fails closed: a malformed allowed_project_ids grants nothing.
  sql.exec(`UPDATE node_tokens SET allowed_project_ids = 'not-json' WHERE id = '${minted.id}'`);
  const broken = await authenticateNode(env, minted.token);
  assert.ok(broken);
  assert.equal(assertProjectAccess(broken, 'proj-a'), false);
});

test('custom scopes are stored and returned', async () => {
  const { env } = fixture();
  const minted = await mintNodeToken(env, { nodeId: 'mac-a', scopes: ['node', 'deploy'] });
  const auth = await authenticateNode(env, minted.token);
  assert.ok(auth);
  assert.deepEqual(auth.scopes, ['node', 'deploy']);
});

test('run token authenticates only while its run is running', async () => {
  const { sql, env } = fixture();
  const minted = await mintRunToken(env, { runId: 1, nodeId: 'Mac-A', projectId: 'proj-a' });
  assert.ok(minted.token.startsWith('rtk_'));
  assert.equal(minted.nodeId, 'mac-a');
  assert.ok(minted.expiresAt > Math.floor(Date.now() / 1000));

  const auth = await authenticateNode(env, minted.token);
  assert.equal(auth?.kind, 'run');
  if (auth?.kind !== 'run') assert.fail('expected run auth');
  assert.equal(auth.runId, 1);
  assert.equal(auth.nodeId, 'mac-a');
  assert.equal(auth.projectId, 'proj-a');

  // Bound to this run, this node, this project — nothing else.
  assert.equal(assertRunAccess(auth, 1, 'mac-a'), true);
  assert.equal(assertRunAccess(auth, 2, 'mac-a'), false);
  assert.equal(assertRunAccess(auth, 1, 'mac-b'), false);
  assert.equal(assertNodeIdentity(auth, 'mac-b'), false);
  assert.equal(assertProjectAccess(auth, 'proj-a'), true);
  assert.equal(assertProjectAccess(auth, 'proj-b'), false);
  assert.equal(assertProjectAccess(auth, null), false);
  assert.deepEqual(filterProjectsForAuth(auth, [{ id: 'proj-a' }, { id: 'proj-b' }]).map(p => p.id), ['proj-a']);

  sql.exec(`UPDATE ticket_runs SET status = 'ok' WHERE id = 1`);
  assert.equal(await authenticateNode(env, minted.token), null);
});

test('run tokens cannot be used for another run even while both run', async () => {
  const { env } = fixture();
  const minted = await mintRunToken(env, { runId: 1, nodeId: 'mac-a', projectId: 'proj-a' });
  const auth = await authenticateNode(env, minted.token);
  assert.ok(auth);
  assert.equal(assertRunAccess(auth, 2, 'mac-a'), false);
});

test('revokeRunTokens kills only that run’s active tokens', async () => {
  const { env } = fixture();
  const a = await mintRunToken(env, { runId: 1, nodeId: 'mac-a', projectId: 'proj-a' });
  const a2 = await mintRunToken(env, { runId: 1, nodeId: 'mac-a', projectId: 'proj-a' });
  const b = await mintRunToken(env, { runId: 2, nodeId: 'mac-a', projectId: 'proj-b' });
  assert.equal(await revokeRunTokens(env, 1), 2);
  assert.equal(await authenticateNode(env, a.token), null);
  assert.equal(await authenticateNode(env, a2.token), null);
  assert.equal((await authenticateNode(env, b.token))?.kind, 'run');
  assert.equal(await revokeRunTokens(env, 1), 0);
});

test('run tokens die with their ttl', async () => {
  const { env } = fixture();
  const dead = await mintRunToken(env, { runId: 1, nodeId: 'mac-a', projectId: 'proj-a', ttlSeconds: -1 });
  assert.equal(await authenticateNode(env, dead.token), null);
});

test('legacy RUNNER_TOKEN works until DISABLE_LEGACY_RUNNER_TOKEN=1', async () => {
  const { env } = fixture({ RUNNER_TOKEN: 'shared-fleet-secret' });
  const auth = await authenticateNode(env, 'shared-fleet-secret');
  assert.equal(auth?.kind, 'legacy');
  if (auth?.kind !== 'legacy') assert.fail('expected legacy auth');
  assert.equal(assertNodeIdentity(auth, 'any-node'), true);
  assert.equal(assertNodeIdentity(auth, ''), false);
  assert.equal(assertNodeIdentity(auth, null), false);
  assert.equal(assertProjectAccess(auth, 'proj-b'), true);
  assert.equal(assertRunAccess(auth, 99, 'any-node'), true);
  assert.equal(await authenticateNode(env, 'wrong-secret'), null);

  const off = fixture({ RUNNER_TOKEN: 'shared-fleet-secret', DISABLE_LEGACY_RUNNER_TOKEN: '1' });
  assert.equal(await authenticateNode(off.env, 'shared-fleet-secret'), null);
  const other = fixture({ RUNNER_TOKEN: 'shared-fleet-secret', DISABLE_LEGACY_RUNNER_TOKEN: '0' });
  assert.equal((await authenticateNode(other.env, 'shared-fleet-secret'))?.kind, 'legacy');
});

test('empty, malformed and unknown tokens resolve to null', async () => {
  const { env } = fixture();
  assert.equal(await authenticateNode(env, ''), null);
  assert.equal(await authenticateNode(env, null), null);
  assert.equal(await authenticateNode(env, undefined), null);
  assert.equal(await authenticateNode(env, 'ntk_doesnotexist'), null);
  assert.equal(await authenticateNode(env, 'rtk_doesnotexist'), null);
  assert.equal(await authenticateNode(env, 'random-garbage'), null);
});

test('/node/probe requires authentication (regression: middleware runs before probe)', async () => {
  const { env } = fixture({ RATE_LIMIT: { async get() { return null; }, async put() {} } });
  const unauth = await node.request('/node/probe', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ site: { status: 200 } }),
  }, env);
  assert.equal(unauth.status, 401);

  const minted = await mintNodeToken(env, { nodeId: 'mac-a' });
  const authed = await node.request('/node/probe', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${minted.token}` },
    body: JSON.stringify({ site: { status: 200 } }),
  }, env);
  assert.equal(authed.status, 200);
});

test('/node/projects filters cross-tenant projects and /node/runs blocks spoofed nodeId', async () => {
  const { env } = fixture();
  const macA = await mintNodeToken(env, { nodeId: 'mac-a', allowedProjectIds: ['proj-a'] });
  const macB = await mintNodeToken(env, { nodeId: 'mac-b' });

  const listRes = await node.request('/node/projects', {
    headers: { authorization: `Bearer ${macA.token}` },
  }, env);
  assert.equal(listRes.status, 200);
  const body = (await listRes.json()) as { projects: Array<{ id: string }> };
  assert.deepEqual(body.projects.map((p) => p.id), ['proj-a']);

  // mac-b cannot spoof nodeId=mac-a to read run 1's credentials.
  const spoof = await node.request('/node/runs/1/credentials?nodeId=mac-a', {
    headers: { authorization: `Bearer ${macB.token}` },
  }, env);
  assert.equal(spoof.status, 403);

  // Ephemeral run token for run 1 works for run 1, fails for run 2, and dies on release.
  const rt = await mintRunToken(env, { runId: 1, nodeId: 'mac-a', projectId: 'proj-a' });
  const okRun = await node.request('/node/runs/1/credentials?nodeId=mac-a', {
    headers: { authorization: `Bearer ${rt.token}` },
  }, env);
  assert.equal(okRun.status, 200);

  const crossRun = await node.request('/node/runs/2/credentials?nodeId=mac-a', {
    headers: { authorization: `Bearer ${rt.token}` },
  }, env);
  assert.equal(crossRun.status, 403);

  const released = await node.request('/node/runs/1/release', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${rt.token}` },
    body: JSON.stringify({ nodeId: 'mac-a' }),
  }, env);
  assert.equal(released.status, 200);
  assert.equal(await authenticateNode(env, rt.token), null);
});


function seedSharedNode(sql: DatabaseSync) {
  sql.prepare(
    `INSERT INTO nodes (id, hostname, os, capabilities, executors, slugs, slots, version, last_seen_at, created_at)
     VALUES ('mac-a', 'mac-a', 'macos', '[]', '["dsh-go","dsh"]', '["proj-a","proj-b"]', 1, 'test', 1, 1)`,
  ).run();
}

function authHeaders(token: string, json = false): Record<string, string> {
  return { authorization: `Bearer ${token}`, ...(json ? { 'content-type': 'application/json' } : {}) };
}

test('claim: a project-scoped token never takes tenant-B work from a shared physical node', async () => {
  const { sql, env } = fixture();
  seedSharedNode(sql);
  sql.exec(`DELETE FROM ticket_runs;
            UPDATE tickets SET status = 'approved', priority = 10 WHERE id = 2;
            UPDATE tickets SET status = 'approved', priority = 1 WHERE id = 1`);
  const macA = await mintNodeToken(env, { nodeId: 'mac-a', allowedProjectIds: ['proj-a'] });

  const res = await node.request('/node/claim', {
    method: 'POST',
    headers: authHeaders(macA.token, true),
    body: JSON.stringify({ nodeId: 'mac-a' }),
  }, env);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { ticket?: { id: number; slug?: string }; runToken?: string; runExpiresAt?: number };
  assert.equal(body.ticket?.id, 1);
  assert.equal(body.ticket?.slug, 'proj-a');
  assert.ok(body.runToken?.startsWith('rtk_'));
  assert.ok(Number.isFinite(body.runExpiresAt) && body.runExpiresAt! > Math.floor(Date.now() / 1000));
  assert.equal((sql.prepare(`SELECT status FROM tickets WHERE id = 1`).get() as any).status, 'in_progress');
  assert.equal((sql.prepare(`SELECT status FROM tickets WHERE id = 2`).get() as any).status, 'approved');
  const run = sql.prepare(`SELECT ticket_id FROM ticket_runs WHERE status = 'running'`).get() as any;
  assert.equal(run.ticket_id, 1);
});

test('claim: tenant-B-only work is a 403 for a tenant-A-scoped token', async () => {
  const { sql, env } = fixture();
  seedSharedNode(sql);
  sql.exec(`DELETE FROM ticket_runs;
            UPDATE tickets SET status = 'approved', priority = 10 WHERE id = 2`);
  const macA = await mintNodeToken(env, { nodeId: 'mac-a', allowedProjectIds: ['proj-a'] });

  const res = await node.request('/node/claim', {
    method: 'POST',
    headers: authHeaders(macA.token, true),
    body: JSON.stringify({ nodeId: 'mac-a' }),
  }, env);
  assert.equal(res.status, 403);
  assert.equal((sql.prepare(`SELECT status FROM tickets WHERE id = 2`).get() as any).status, 'approved');
  assert.equal((sql.prepare(`SELECT count(*) AS n FROM ticket_runs`).get() as any).n, 0);
});

test('project-scoped token gets 403 on tenant-B repo, deploy, bundle, screenshot and run routes', async () => {
  const files = {
    async get() { return null; },
    async put() {},
    async head() { return null; },
  };
  const { sql, env } = fixture({ FILES: files });
  sql.exec(`INSERT INTO sites (id, project_id, slug, is_primary, state, host, created_at, updated_at)
            VALUES ('site-b', 'proj-b', 'site-b', 1, 'ready', 'ours', 1, 1);
            UPDATE tickets SET build_requested_at = 1 WHERE id = 2;
            UPDATE ticket_runs SET shared_to = 'bundle' WHERE id = 2`);
  const macA = await mintNodeToken(env, { nodeId: 'mac-a', allowedProjectIds: ['proj-a'] });
  const post = async (path: string, body: unknown) => node.request(path, {
    method: 'POST',
    headers: authHeaders(macA.token, true),
    body: JSON.stringify(body),
  }, env);

  const cases = await Promise.all([
    post('/node/projects/proj-b/repo-claim', { nodeId: 'mac-a' }),
    post('/node/projects/proj-b/repo', { repo: 'https://github.com/example/project-b.git' }),
    post('/node/projects/proj-b/clone-failed', { nodeId: 'mac-a', error: 'clone failed' }),
    post('/node/projects/proj-b/repo-failed', { nodeId: 'mac-a', error: 'repo failed' }),
    post('/node/sites/site-b/deploys', { files: [] }),
    node.request('/node/sites/site-b/deploys/deploy-b/files/abcdef', {
      method: 'PUT',
      headers: authHeaders(macA.token),
      body: 'x',
    }, env),
    post('/node/sites/site-b/deploys/deploy-b/finish', { ticketId: 2, nodeId: 'mac-a' }),
    post('/node/sites/site-b/rebuilt', { ok: true }),
    post('/node/sites/site-b/repo', { repo: 'https://github.com/example/project-b.git' }),
    node.request('/node/builds/2', { headers: authHeaders(macA.token) }, env),
    post('/node/builds/2/result', { nodeId: 'mac-a', ok: true }),
    post('/node/land/2/result', { ok: true, ref: 'main', sha: '0'.repeat(40) }),
    node.request('/node/runs/2/bundle?nodeId=mac-a', { headers: authHeaders(macA.token) }, env),
    post('/node/runs/2/screenshots', { before: 'data:image/png;base64,AA==', after: 'data:image/png;base64,AA==' }),
    node.request('/node/runs/2/credentials?nodeId=mac-a', { headers: authHeaders(macA.token) }, env),
    post('/node/runs/2/steps', { nodeId: 'mac-a', steps: [] }),
    node.request('/node/runs/2/session?nodeId=mac-a', {
      method: 'PUT',
      headers: { ...authHeaders(macA.token), 'content-length': '7' },
      body: 'session',
    }, env),
    post('/node/runs/2/release', { nodeId: 'mac-a' }),
    post('/node/runs/2/result', { nodeId: 'mac-a', ok: true, summary: 'done' }),
    post('/node/runs/2/connector-proxy', { nodeId: 'mac-a', bindingId: 'binding', operation: 'read', resource: 'project:proj-b' }),
    node.request('/node/tickets/2/files/0123456789abcdef01234567?nodeId=mac-a', { headers: authHeaders(macA.token) }, env),
  ]);
  assert.deepEqual(cases.map((res) => res.status), Array(cases.length).fill(403));
  assert.equal((sql.prepare(`SELECT repo FROM projects WHERE id = 'proj-b'`).get() as any).repo, null);
});

test('heartbeat: a scoped token renews only in-scope runs and sees only in-scope land work', async () => {
  const { sql, env } = fixture();
  sql.exec(`UPDATE tickets SET land_requested_at = 1 WHERE id IN (1, 2)`);
  sql.exec(`INSERT INTO github_installations(id, account_login, created_at, updated_at) VALUES (12345, 'example', 1, 1)`);
  sql.exec(`UPDATE projects SET repo = 'https://github.com/example/a.git', github_installation_id = 12345 WHERE id = 'proj-a'`);
  const macA = await mintNodeToken(env, { nodeId: 'mac-a', allowedProjectIds: ['proj-a'] });

  const res = await node.request('/node/heartbeat', {
    method: 'POST',
    headers: authHeaders(macA.token, true),
    body: JSON.stringify({
      node: {
        id: 'mac-a',
        hostname: 'mac-a',
        os: 'macos',
        capabilities: [],
        executors: ['dsh-go'],
        slugs: ['proj-a', 'proj-b'],
        slots: 1,
        version: 'test',
        health: {},
      },
      running: [1, 2],
    }),
  }, env);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { land: { ticketId: number; slug: string; shared: string; repo: string | null; githubApp: boolean }[] };
  assert.deepEqual(body.land.map((item) => item.ticketId), [1]);
  assert.deepEqual(body.land.map((item) => item.slug), ['proj-a']);
  assert.equal(body.land[0].repo, 'https://github.com/example/a.git');
  assert.equal(body.land[0].githubApp, true);
  assert.equal(body.land[0].shared, 'malipetek/ticket-1');
  const run1 = sql.prepare(`SELECT lease_expires_at FROM ticket_runs WHERE id = 1`).get() as any;
  const run2 = sql.prepare(`SELECT lease_expires_at FROM ticket_runs WHERE id = 2`).get() as any;
  assert.ok(run1.lease_expires_at > 1);
  assert.equal(run2.lease_expires_at, null);
});

test('/node/git-token accepts per-node ntk_ tokens and enforces project scope', async () => {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const pem = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64')}\n-----END PRIVATE KEY-----`;
  const { sql, env } = fixture({
    RUNNER_TOKEN: 'legacy-runner-token',
    GITHUB_APP_ID: '123',
    GITHUB_APP_PRIVATE_KEY: pem,
  });
  sql.exec(`
    INSERT INTO github_installations(id, user_id, account_login, account_type, repository_selection, created_at, updated_at)
      VALUES (189539739, 'owner', 'malipetek', 'User', 'all', 1, 1);
    UPDATE projects SET repo = 'https://github.com/malipetek/petekkoleji.com.tr', github_installation_id = 189539739 WHERE id = 'proj-a';
    UPDATE projects SET repo = 'https://github.com/malipetek/other-repo', github_installation_id = 189539739 WHERE id = 'proj-b';
  `);
  const g500 = await mintNodeToken(env, { nodeId: 'g500', allowedProjectIds: ['proj-a'] });

  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init: any) => {
    assert.equal(String(input), 'https://api.github.com/app/installations/189539739/access_tokens');
    assert.deepEqual(JSON.parse(init.body).repositories, ['petekkoleji.com.tr']);
    return new Response(JSON.stringify({ token: 'ghs_node_scoped', expires_at: '2030-01-01T00:00:00Z' }), { status: 201 });
  }) as typeof fetch;
  try {
    const ok = await github.request(
      '/node/git-token',
      { method: 'POST', headers: authHeaders(g500.token, true), body: JSON.stringify({ slug: 'proj-a' }) },
      env,
    );
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), {
      ok: true,
      token: 'ghs_node_scoped',
      expiresAt: 1893456000,
      repo: 'https://github.com/malipetek/petekkoleji.com.tr',
    });

    // Scoped node token is forbidden from requesting a token for another project.
    const forbidden = await github.request(
      '/node/git-token',
      { method: 'POST', headers: authHeaders(g500.token, true), body: JSON.stringify({ slug: 'proj-b' }) },
      env,
    );
    assert.equal(forbidden.status, 403);

    // Unauthenticated requests are rejected.
    const unauth = await github.request(
      '/node/git-token',
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ slug: 'proj-a' }) },
      env,
    );
    assert.equal(unauth.status, 401);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('heartbeat project fingerprint changes when a repo URL changes, and claim includes authoritative repo + githubApp', async () => {
  const { sql, env } = fixture();
  sql.exec(`
    DELETE FROM ticket_runs;
    INSERT INTO github_installations(id, user_id, account_login, account_type, repository_selection, created_at, updated_at)
      VALUES (189539739, 'owner', 'malipetek', 'User', 'all', 1, 1);
    UPDATE projects SET repo = 'https://github.com/malipetek/petekkoleji.com.tr', github_installation_id = 189539739 WHERE id = 'proj-a';
    UPDATE tickets SET status = 'approved' WHERE id = 1;
  `);
  const macA = await mintNodeToken(env, { nodeId: 'mac-a' });
  const beatPayload = JSON.stringify({
    node: { id: 'mac-a', hostname: 'mac-a', os: 'macos', capabilities: [], executors: ['dsh-go'], slugs: ['proj-a'], slots: 1, version: 'test', health: {} },
    running: [],
  });
  const beat1 = (await (
    await node.request('/node/heartbeat', { method: 'POST', headers: authHeaders(macA.token, true), body: beatPayload }, env)
  ).json()) as { projects: string };

  sql.exec(`UPDATE projects SET repo = 'https://github.com/petekkoleji/petekkoleji.com', github_installation_id = NULL WHERE id = 'proj-a'`);
  const beat2 = (await (
    await node.request('/node/heartbeat', { method: 'POST', headers: authHeaders(macA.token, true), body: beatPayload }, env)
  ).json()) as { projects: string };
  assert.notEqual(beat1.projects, beat2.projects, 'changing repo URL must invalidate heartbeat projects fingerprint even when repo count stays 1');

  const claimRes = await node.request(
    '/node/claim',
    { method: 'POST', headers: authHeaders(macA.token, true), body: JSON.stringify({ nodeId: 'mac-a' }) },
    env,
  );
  assert.equal(claimRes.status, 200);
  const claimed = (await claimRes.json()) as any;
  assert.equal(claimed.ticket.repo, 'https://github.com/petekkoleji/petekkoleji.com');
  assert.equal(claimed.ticket.githubApp, false);
});
