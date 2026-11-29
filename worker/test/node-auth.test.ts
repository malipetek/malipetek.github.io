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
import { node } from '../src/node.ts';

function fixture(extra: Record<string, unknown> = {}) {
  const sql = new DatabaseSync(':memory:');
  for (const file of readdirSync(new URL('../migrations/', import.meta.url)).filter(f => f.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  }
  const DB = { prepare(query: string) {
    let values: any[] = [];
    const stmt = { bind(...args: any[]) { values = args; return stmt; }, async first() { return sql.prepare(query).get(...values) ?? null; }, async all() { return { results: sql.prepare(query).all(...values) }; }, async run() { const r = sql.prepare(query).run(...values); return { meta: { changes: Number(r.changes) } }; } };
    return stmt;
  }, async batch(statements: any[]) { return Promise.all(statements.map(s => s.run())); } };
  sql.exec(`INSERT INTO users(id,email,role,created_at,verified_at) VALUES ('owner','owner@example.com','client',1,1);
  INSERT INTO projects(id,slug,name,created_at) VALUES ('proj-a','proj-a','Project A',1),('proj-b','proj-b','Project B',1);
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
