/*
 * B5 API contract proofs: saved manifest ≠ applied snapshots, optimistic
 * revision guards, the lifecycle matrix, exact-deploy publish/rollback, the
 * write-only gateway credentials and the portal minimisation.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { portal } from '../src/portal.ts';
import { appReadModels } from '../src/appReadModels.ts';
import { portalBotsFor, botDetail } from '../src/botsAdmin.ts';
import { buildReadyStatements, buildFailedStatements, processBuild } from '../../bots-worker/scripts/build-queue.mjs';
import { sha256 } from '../src/shared.ts';

const ADMIN_TOKEN = 'b5-admin-session';
const BOY = 'b5-bot-owner-session';
const SECRET = 'b5-bot-secret-key-0123456789abcdef-0123456789abcdef';
const POPPY = JSON.parse(readFileSync(new URL('../../bots-worker/manifest/poppy.json', import.meta.url), 'utf8'));

function digest(text) { return createHash('sha256').update(text).digest('hex'); }

function fixture() {
  const sql = new DatabaseSync(':memory:');
  for (const file of readdirSync(new URL('../migrations/', import.meta.url)).filter((f) => f.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  }
  sql.exec(`
    INSERT INTO users(id,email,role,created_at,verified_at) VALUES ('ali','ali@example.com','admin',1,1), ('bob','bob@example.com','client',1,1);
    INSERT INTO projects(id,slug,name,kind,brief,created_by,created_at) VALUES ('p1','ptechsolutions','PTech Solutions site','existing','{}','ali',1);
    INSERT INTO projects(id,slug,name,kind,brief,created_by,created_at) VALUES ('p2','another','Another project','existing','{}','ali',1);
    INSERT INTO user_projects(user_id,project_id) VALUES ('bob','p1');
  `);
  const DB = {
    prepare(query: string) {
      let values: any[] = [];
      const statement = {
        bind(...args: any[]) { values = args; return statement; },
        async first() { return sql.prepare(query).get(...values) ?? null; },
        async all() { return { results: sql.prepare(query).all(...values), meta: {} }; },
        async run() { const result = sql.prepare(query).run(...values); return { meta: { changes: Number(result.changes) } }; },
      };
      return statement;
    },
    async batch(statements: any[]) {
      sql.exec('BEGIN');
      try {
        const out = [];
        for (const statement of statements) out.push(await statement.run());
        sql.exec('COMMIT');
        return out;
      } catch (error) { sql.exec('ROLLBACK'); throw error; }
    },
  };
  const env = { DB, BOT_SECRET_KEY: SECRET, SESSION_SECRET: 'b5-session-secret', PORTAL_URL: 'https://ptechsolutions.net' } as any;
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil(p: Promise<unknown>) { pending.push(p); }, passThroughOnException() {} } as any;
  const request = async (token: string, method: string, path: string, body?: unknown, origin = 'https://ptechsolutions.net') => {
    const response = await portal.request(path, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', origin },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }, env, ctx);
    await Promise.allSettled(pending.splice(0));
    return response;
  };
  const admin = async (method: string, path: string, body?: unknown) => {
    const response = await request(ADMIN_TOKEN, method, path, body);
    return { response, json: await response.clone().json().catch(() => ({})) };
  };
  return { sql, env, request, admin };
}

async function setupFixture() {
  const f = fixture();
  await f.sql.exec(`INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES ('${await sha256(ADMIN_TOKEN)}','ali',9999999999,1)`);
  await f.sql.exec(`INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES ('${await sha256(BOY)}','bob',9999999999,1)`);
  return f;
}

function waffleManifest() {
  const m = JSON.parse(JSON.stringify(POPPY));
  m.slug = 'waffle'; m.name = 'Waffle'; m.role = 'Order assistant';
  m.description = 'Takes cake orders for a bakery.'; m.icon = { seed: 'waffle' };
  m.persona = { systemPrompt: 'You are Waffle. Help customers order.', greeting: 'What can I get you?', descriptor: 'Waffle helps with cake orders.' };
  m.starters = ['What is in the case?']; m.model = { provider: 'cloudflare-workers-ai', model: '@cf/zai-org/glm-4.7-flash', mode: 'demo' };
  return m;
}

function shaOfManifest(manifest: any) { return digest(JSON.stringify(manifest)); }

function addDeploy(sql: DatabaseSync, slug: string, id: string, manifest: any, createdAt = Date.now()) {
  const text = JSON.stringify(manifest);
  sql.prepare('INSERT INTO bot_deploys (id, slug, files, bytes, created_at, manifest, manifest_sha) VALUES (?,?,?,?,?,?,?)')
    .run(id, slug, 1, 100, createdAt, text, shaOfManifest(manifest));
  return text;
}

function eventCount(sql: DatabaseSync, action: string, slug = 'waffle') {
  return Number((sql.prepare('SELECT count(*) AS n FROM bot_events WHERE slug = ? AND action = ?').get(slug, action) as any).n);
}

/** Adapter for the runner's small `d1`/`d1Batch` dependency surface. */
function sqliteRunner(sql: DatabaseSync) {
  const query = async (text: string, params: any[] = []) => {
    const statement = sql.prepare(text);
    if (/^\s*(SELECT|WITH)\b/i.test(text)) return { results: statement.all(...params), meta: {} };
    const result = statement.run(...params);
    return { results: [], meta: { changes: Number(result.changes) } };
  };
  const batch = async (statements: { sql: string; params?: any[] }[]) => {
    sql.exec('BEGIN');
    try {
      for (const statement of statements) sql.prepare(statement.sql).run(...(statement.params ?? []));
      sql.exec('COMMIT');
    } catch (error) {
      sql.exec('ROLLBACK');
      throw error;
    }
    return [];
  };
  return { query, batch };
}

/** Run `effect` immediately after the first matching .first() row read returns. */
function afterFirst(env: any, matches: (query: string) => boolean, effect: (result: any) => void) {
  const original = env.DB.prepare.bind(env.DB);
  let fired = false;
  env.DB.prepare = (query: string) => {
    const statement = original(query);
    if (!fired && matches(query)) {
      const originalFirst = statement.first;
      statement.first = async (...args: any[]) => {
        const result = await originalFirst(...args);
        if (!fired) { fired = true; effect(result); }
        return result;
      };
    }
    return statement;
  };
  return { restore: () => { env.DB.prepare = original; }, fired: () => fired };
}

const activeBuildQuery = (query: string) => query.includes('FROM bot_builds')
  && query.includes('status IN') && query.includes("'queued'") && query.includes('ORDER BY requested_at');

function insertBuild(sql: DatabaseSync, slug: string, manifest: string, id = 'race-build') {
  sql.prepare("INSERT INTO bot_builds (id, slug, status, manifest, manifest_sha, requested_by, requested_at) VALUES (?, ?, 'queued', ?, ?, 'racer', 1)")
    .run(id, slug, manifest, digest(manifest));
}

async function gatewayBotFixture() {
  const f = await setupFixture();
  const accountId = '0123456789abcdef0123456789abcdef';
  const created = await f.admin('POST', '/admin/projects/p1/bots', { slug: 'waffle', manifest: waffleManifest() });
  assert.equal(created.response.status, 201);
  const setup = await f.admin('PUT', '/admin/projects/p1/bots/waffle/model-connection', {
    provider: 'cloudflare-ai-gateway', accountId, gateway: 'waffle-gateway', model: 'anthropic/claude-opus-5.6',
    token: 'cfut_b5r_initial_ALPHA_12345', baseRev: created.json.bot.manifestRev, expectedCredentialVersion: null,
  });
  assert.equal(setup.response.status, 200, JSON.stringify(setup.json));
  return { f, accountId };
}

test('B5 API: create, save revision guard, snapshot truth, publish, rollback and lifecycle', async () => {
  const f = await setupFixture();
  const manifest = waffleManifest();
  const created = await f.admin('POST', '/admin/projects/p1/bots', { slug: 'waffle', manifest });
  assert.equal(created.response.status, 201, JSON.stringify(created.json));
  assert.equal(created.json.bot.lifecycle, 'draft');
  assert.equal(created.json.bot.manifestRev, 1);
  assert.equal(created.json.bot.allowed.buildPreview, true);

  const duplicate = await f.admin('POST', '/admin/projects/p1/bots', { slug: 'waffle', manifest });
  assert.equal(duplicate.response.status, 409);
  assert.equal(duplicate.json.error, 'slug_taken');

  const bad = await f.admin('PUT', '/admin/projects/p1/bots/waffle/manifest', { baseRev: 1, manifest: { ...manifest, name: '' } });
  assert.equal(bad.response.status, 422);
  assert.ok(bad.json.fields.name);

  const changed = { ...manifest, name: 'Waffle', description: 'Takes pickup and custom cake orders.', persona: { ...manifest.persona, greeting: 'Hello there.' } };
  const saved = await f.admin('PUT', '/admin/projects/p1/bots/waffle/manifest', { baseRev: 1, manifest: changed });
  assert.equal(saved.response.status, 200, JSON.stringify(saved.json));
  assert.equal(saved.json.bot.manifestRev, 2);
  assert.equal(saved.json.bot.lifecycle, 'draft', 'saving never makes a deploy or moves a pointer');
  const stale = await f.admin('PUT', '/admin/projects/p1/bots/waffle/manifest', { baseRev: 1, manifest: changed });
  assert.equal(stale.response.status, 409);
  assert.equal(stale.json.error, 'revision_conflict');

  const savedText = f.sql.prepare('SELECT manifest FROM bots WHERE slug = ?').get('waffle') as { manifest: string };
  const snapshot = JSON.parse(savedText.manifest);
  addDeploy(f.sql, 'waffle', 'd1', snapshot, 100);
  f.sql.prepare("UPDATE bots SET preview_deploy = 'd1', preview_manifest = ? WHERE slug = 'waffle'").run(savedText.manifest);
  const preview = await f.admin('GET', '/admin/projects/p1/bots/waffle');
  assert.equal(preview.json.bot.lifecycle, 'preview_only');
  assert.equal(preview.json.bot.hasUnbuiltChanges, false);
  assert.equal(preview.json.bot.allowed.publish, true);

  const published = await f.admin('POST', '/admin/projects/p1/bots/waffle/publish', { deployId: 'd1' });
  assert.equal(published.response.status, 200, JSON.stringify(published.json));
  assert.equal(published.json.bot.lifecycle, 'live');
  assert.equal(published.json.bot.productionDeploy.id, 'd1');

  // Edit content, build d2 and preview it. Live still serves d1, and the
  // unbuilt warning must be true until d2 is built.
  const content2 = { ...snapshot, persona: { ...snapshot.persona, greeting: 'Fresh greeting.' } };
  const saved2 = await f.admin('PUT', '/admin/projects/p1/bots/waffle/manifest', { baseRev: 2, manifest: content2 });
  assert.equal(saved2.response.status, 200);
  assert.equal(saved2.json.bot.hasUnbuiltChanges, true, 'saved edit is not live or preview');
  assert.equal(f.sql.prepare("SELECT preview_manifest FROM bots WHERE slug='waffle'").get().preview_manifest, savedText.manifest);
  addDeploy(f.sql, 'waffle', 'd2', content2, 200);
  f.sql.prepare("UPDATE bots SET preview_deploy = 'd2', preview_manifest = ? WHERE slug = 'waffle'").run(JSON.stringify(content2));
  const preview2 = await f.admin('GET', '/admin/projects/p1/bots/waffle');
  assert.equal(preview2.json.bot.lifecycle, 'preview_ready');
  assert.equal(preview2.json.bot.productionDeploy.id, 'd1');
  assert.equal(preview2.json.bot.previewDeploy.id, 'd2');

  const rolledBack = await f.admin('POST', '/admin/projects/p1/bots/waffle/rollback', { deployId: 'd1' });
  assert.equal(rolledBack.response.status, 200, JSON.stringify(rolledBack.json));
  assert.equal(rolledBack.json.bot.productionDeploy.id, 'd1');
  assert.equal(rolledBack.json.bot.previewDeploy.id, 'd2');
  assert.equal(f.sql.prepare("SELECT production_manifest FROM bots WHERE slug='waffle'").get().production_manifest, savedText.manifest);

  const paused = await f.admin('POST', '/admin/projects/p1/bots/waffle/pause', { expectState: 'ready' });
  assert.equal(paused.response.status, 200);
  assert.equal(paused.json.bot.state, 'paused');
  const resumed = await f.admin('POST', '/admin/projects/p1/bots/waffle/resume', { expectState: 'paused' });
  assert.equal(resumed.json.bot.state, 'ready');
  const archived = await f.admin('POST', '/admin/projects/p1/bots/waffle/archive', { expectState: 'ready' });
  assert.equal(archived.json.bot.state, 'archived');
  const defaultList = await f.admin('GET', '/admin/projects/p1/bots');
  assert.equal(defaultList.json.bots.some((b: any) => b.slug === 'waffle'), false);
  const allList = await f.admin('GET', '/admin/projects/p1/bots?includeArchived=1');
  assert.equal(allList.json.bots.some((b: any) => b.slug === 'waffle'), true);
  const restored = await f.admin('POST', '/admin/projects/p1/bots/waffle/restore', { expectState: 'archived' });
  assert.equal(restored.json.bot.state, 'paused');
  const activated = await f.admin('POST', '/admin/projects/p1/bots/waffle/resume', { expectState: 'paused' });
  assert.equal(activated.json.bot.state, 'ready');
  assert.equal(f.sql.prepare('SELECT COUNT(*) AS n FROM bot_events WHERE slug = ?').get('waffle').n >= 8, true);
});

test('B5 API: ownership is project-scoped; unknown and foreign slugs are 404', async () => {
  const f = await setupFixture();
  const created = await f.admin('POST', '/admin/projects/p1/bots', { slug: 'waffle', manifest: waffleManifest() });
  assert.equal(created.response.status, 201);
  const foreign = await f.admin('GET', '/admin/projects/p2/bots/waffle');
  assert.equal(foreign.response.status, 404);
  const foreignPost = await f.admin('POST', '/admin/projects/p2/bots/waffle/builds', {});
  assert.equal(foreignPost.response.status, 404);
  const noProject = await f.admin('GET', '/admin/projects/nope/bots');
  assert.equal(noProject.response.status, 404);
  const invalidAvail = await f.admin('GET', '/admin/projects/p1/bots/availability?slug=Poppy');
  assert.deepEqual(invalidAvail.json, { slug: 'Poppy', available: false, reason: 'invalid' });
  const takenAvail = await f.admin('GET', '/admin/projects/p1/bots/availability?slug=waffle');
  assert.equal(takenAvail.json.available, false);
  assert.equal(takenAvail.json.reason, 'taken');
  const freeAvail = await f.admin('GET', '/admin/projects/p1/bots/availability?slug=free-one');
  assert.equal(freeAvail.json.available, true);

  // A project member who is not a super-admin has no admin workbench access.
  const denied = await f.request(BOY, 'GET', '/admin/projects/p1/bots');
  assert.equal(denied.status, 403);
});

test('B5 API: a gateway credential is write-only, versioned, audited and clearable', async () => {
  const f = await setupFixture();
  await f.admin('POST', '/admin/projects/p1/bots', { slug: 'waffle', manifest: waffleManifest() });
  const detail = await f.admin('GET', '/admin/projects/p1/bots/waffle');
  const accountId = '0123456789abcdef0123456789abcdef';
  const token = 'cfut_b5_sentinel_ALPHA_12345';
  const invalidToken = 'zz9';
  const invalid = await f.admin('PUT', '/admin/projects/p1/bots/waffle/model-connection', {
    provider: 'cloudflare-ai-gateway', accountId, gateway: 'waffle-gateway', model: 'anthropic/claude-opus-5.6',
    token: invalidToken, baseRev: detail.json.bot.manifestRev, expectedCredentialVersion: null,
  });
  assert.equal(invalid.response.status, 422);
  assert.ok(invalid.json.fields.token);
  assert.equal(JSON.stringify(invalid.json).includes(invalidToken), false);

  const saved = await f.admin('PUT', '/admin/projects/p1/bots/waffle/model-connection', {
    provider: 'cloudflare-ai-gateway', accountId, gateway: 'waffle-gateway', model: 'anthropic/claude-opus-5.6',
    token, baseRev: detail.json.bot.manifestRev, expectedCredentialVersion: null,
  });
  assert.equal(saved.response.status, 200, JSON.stringify(saved.json));
  assert.equal(saved.json.bot.modelConnection.provider, 'cloudflare-ai-gateway');
  assert.equal(saved.json.bot.modelConnection.status, 'configured');
  assert.equal(saved.json.bot.modelConnection.credential.version, 1);
  assert.equal(saved.json.bot.manifest.model.apiTokenRef, 'waffle-gateway-token');
  assert.equal(JSON.stringify(saved.json).includes(token), false, 'token is never in the response');
  const credRow = f.sql.prepare('SELECT token_ciphertext, token_iv, version FROM bot_gateway_credentials WHERE slug=?').get('waffle') as any;
  assert.notEqual(credRow.token_ciphertext, token);
  assert.equal(JSON.stringify(credRow).includes(token), false);
  assert.equal((f.sql.prepare("SELECT detail FROM bot_events WHERE action='gateway_saved'").get() as any).detail.includes(token), false);

  const token2 = 'cfut_b5_sentinel_BETA_67890';
  const rotated = await f.admin('POST', '/admin/projects/p1/bots/waffle/model-connection/rotate', { token: token2, expectedVersion: 1 });
  assert.equal(rotated.response.status, 200, JSON.stringify(rotated.json));
  assert.equal(rotated.json.bot.modelConnection.credential.version, 2);
  assert.equal(JSON.stringify(rotated.json).includes(token2), false);
  const staleRotate = await f.admin('POST', '/admin/projects/p1/bots/waffle/model-connection/rotate', { token: token2, expectedVersion: 1 });
  assert.equal(staleRotate.response.status, 409);
  assert.equal(staleRotate.json.error, 'credential_changed');

  const cleared = await f.admin('POST', '/admin/projects/p1/bots/waffle/model-connection/clear', { expectedVersion: 2, expectState: 'ready' });
  assert.equal(cleared.response.status, 200, JSON.stringify(cleared.json));
  assert.equal(cleared.json.bot.modelConnection.status, 'not_configured');
  assert.equal(cleared.json.bot.manifest.model.provider, 'cloudflare-ai-gateway');
  const demo = await f.admin('POST', '/admin/projects/p1/bots/waffle/model-connection/demo', {
    baseRev: cleared.json.bot.manifestRev, expectedCredentialVersion: null, expectState: 'ready',
  });
  assert.equal(demo.response.status, 200, JSON.stringify(demo.json));
  assert.equal(demo.json.bot.modelConnection.provider, 'demo');
  assert.equal(demo.json.bot.modelConnection.status, 'demo');
  assert.equal(f.sql.prepare('SELECT COUNT(*) AS n FROM bot_gateway_credentials').get().n, 0);
});

test('B5 API: active build, unbuilt changes and exact deploy guards are 409', async () => {
  const f = await setupFixture();
  const created = await f.admin('POST', '/admin/projects/p1/bots', { slug: 'waffle', manifest: waffleManifest() });
  assert.equal(created.response.status, 201);
  const detail = await f.admin('GET', '/admin/projects/p1/bots/waffle');
  const saved = await f.admin('PUT', '/admin/projects/p1/bots/waffle/manifest', { baseRev: 1, manifest: { ...waffleManifest(), name: 'Waffle' } });
  assert.equal(saved.response.status, 200);
  f.sql.exec("INSERT INTO bot_builds (id, slug, status, manifest, manifest_sha, requested_by, requested_at) VALUES ('b1','waffle','queued','{}','x','ali',1)");
  const blocked = await f.admin('POST', '/admin/projects/p1/bots/waffle/builds', {});
  assert.equal(blocked.response.status, 409);
  assert.equal(blocked.json.error, 'build_active');
  const blockedSave = await f.admin('PUT', '/admin/projects/p1/bots/waffle/manifest', { baseRev: 2, manifest: waffleManifest() });
  assert.equal(blockedSave.response.status, 409);
  assert.equal(blockedSave.json.error, 'build_active');
  f.sql.exec("UPDATE bot_builds SET status='failed', error='safe reason', finished_at=1 WHERE id='b1'");
  const detail2 = await f.admin('GET', '/admin/projects/p1/bots/waffle');
  assert.equal(detail2.json.bot.displayState, 'build_failed');
  assert.equal(detail2.json.bot.allowed.publish, false);
  const publish = await f.admin('POST', '/admin/projects/p1/bots/waffle/publish', { deployId: 'missing' });
  assert.equal(publish.response.status, 409);

  // Simulate a successful preview pointer by the builder; then make the
  // saved working copy differ from the snapshot and publishing must refuse.
  const current = f.sql.prepare('SELECT manifest FROM bots WHERE slug=?').get('waffle') as { manifest: string };
  const snap = JSON.parse(current.manifest);
  addDeploy(f.sql, 'waffle', 'd1', snap, 10);
  f.sql.prepare("UPDATE bots SET preview_deploy='d1', preview_manifest=? WHERE slug='waffle'").run(current.manifest);
  f.sql.exec("UPDATE bot_builds SET status='ready', deploy_id='d1' WHERE id='b1'");
  const saved3 = await f.admin('PUT', '/admin/projects/p1/bots/waffle/manifest', { baseRev: 2, manifest: { ...snap, description: 'A new unbuilt description.' } });
  assert.equal(saved3.response.status, 200);
  assert.equal(saved3.json.bot.hasUnbuiltChanges, true);
  const publish2 = await f.admin('POST', '/admin/projects/p1/bots/waffle/publish', { deployId: 'd1' });
  assert.equal(publish2.response.status, 409);
  assert.equal(publish2.json.error, 'unbuilt_changes');
});

test('B5 portal read model omits model/credential/admin data and only includes live or ready preview', async () => {
  const f = await setupFixture();
  const manifest = waffleManifest();
  await f.admin('POST', '/admin/projects/p1/bots', { slug: 'waffle', manifest });
  // Draft is hidden.
  assert.deepEqual(await portalBotsFor(f.env, 'p1'), []);
  const text = JSON.stringify(manifest);
  f.sql.prepare("UPDATE bots SET preview_deploy='d1', preview_manifest=? WHERE slug='waffle'").run(text);
  addDeploy(f.sql, 'waffle', 'd1', manifest, 1);
  const previewBots = await portalBotsFor(f.env, 'p1');
  assert.equal(previewBots.length, 1);
  assert.equal(previewBots[0].kind, 'preview');
  assert.equal(previewBots[0].label, 'Preview — not public yet');
  assert.equal(previewBots[0].name, 'Waffle');
  assert.equal(JSON.stringify(previewBots[0]).includes('model'), false);
  assert.equal(JSON.stringify(previewBots[0]).includes('gateway'), false);
  assert.equal(JSON.stringify(previewBots[0]).includes('token'), false);

  f.sql.prepare("UPDATE bots SET production_deploy='d1', production_manifest=? WHERE slug='waffle'").run(text);
  const liveBots = await portalBotsFor(f.env, 'p1');
  assert.equal(liveBots[0].kind, 'live');
  assert.equal(liveBots[0].label, 'Live');
  assert.equal(liveBots[0].host, 'waffle.ptechsolutions.dev');

  // The active portal reads its project cards from /portal/me, not /app.
  const meResponse = await f.request(BOY, 'GET', '/portal/me');
  assert.equal(meResponse.status, 200);
  const me = await meResponse.json() as { projects: { id: string; bots: any[] }[] };
  const meBots = me.projects.find((p) => p.id === 'p1')?.bots ?? [];
  assert.equal(meBots.length, 1, 'active portal project payload carries the live bot');
  assert.equal(meBots[0].slug, 'waffle');
  assert.equal(JSON.stringify(meBots[0]).includes('model'), false);
  assert.equal(JSON.stringify(meBots[0]).includes('gateway'), false);

  f.sql.prepare("UPDATE bots SET state='paused' WHERE slug='waffle'").run();
  assert.deepEqual(await portalBotsFor(f.env, 'p1'), []);
  assert.deepEqual(await portalBotsFor(f.env, 'p2'), []);
});

test('B5 migration 0073 upgrades B2/B3 Poppy data: ownership, snapshots, sha, credentials, triggers', () => {
  const sql = new DatabaseSync(':memory:');
  sql.exec('PRAGMA foreign_keys = ON');
  sql.exec('CREATE TABLE projects(id TEXT PRIMARY KEY, slug TEXT)');
  sql.exec("INSERT INTO projects VALUES ('p1','ptechsolutions')");
  sql.exec('CREATE TABLE sites(slug TEXT PRIMARY KEY, name TEXT)');
  sql.exec(readFileSync(new URL('../migrations/0071_bots.sql', import.meta.url), 'utf8'));
  const text = JSON.stringify(POPPY);
  sql.prepare('INSERT INTO bots (slug,name,manifest,state,preview_deploy,production_deploy,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)')
    .run('poppy', 'Poppy', text, 'ready', 'olddeploy', 'olddeploy', 1, 1);
  sql.prepare('INSERT INTO bot_deploys (id, slug, files, bytes, created_at) VALUES (?,?,?,?,?)').run('olddeploy', 'poppy', 21, 100, 1);
  sql.exec(readFileSync(new URL('../migrations/0072_bot_gateway_credentials.sql', import.meta.url), 'utf8'));
  sql.prepare("INSERT INTO bot_gateway_credentials VALUES ('poppy','0123456789abcdef0123456789abcdef','gw','m','ref','cipher','iv',3,1,2)").run();
  sql.exec('BEGIN');
  sql.exec(readFileSync(new URL('../migrations/0073_bots_workbench.sql', import.meta.url), 'utf8'));
  sql.exec('COMMIT');
  const bot = sql.prepare('SELECT * FROM bots WHERE slug = ?').get('poppy') as any;
  assert.equal(bot.project_id, 'p1');
  assert.equal(bot.state, 'ready');
  assert.equal(bot.manifest_rev, 1);
  assert.equal(bot.preview_manifest, text);
  assert.equal(bot.production_manifest, text);
  const deploy = sql.prepare('SELECT * FROM bot_deploys WHERE id = ?').get('olddeploy') as any;
  assert.equal(deploy.manifest, text);
  assert.equal(deploy.manifest_sha, shaOfManifest(POPPY));
  assert.equal((sql.prepare('SELECT version FROM bot_gateway_credentials WHERE slug = ?').get('poppy') as any).version, 3);
  assert.equal(sql.prepare('PRAGMA foreign_key_check').all().length, 0);
  assert.throws(() => sql.prepare("INSERT INTO sites (slug,name) VALUES ('poppy','x')").run(), /slug is already a bot/);
  sql.prepare("UPDATE bots SET state = 'archived' WHERE slug = 'poppy'").run();
  assert.equal((sql.prepare('SELECT state FROM bots WHERE slug = ?').get('poppy') as any).state, 'archived');
  sql.prepare("INSERT INTO bot_builds (id, slug, status, manifest, manifest_sha, requested_at) VALUES ('b1','poppy','queued',?,?,1)").run(text, shaOfManifest(POPPY));
  assert.throws(() => sql.prepare("INSERT INTO bot_builds (id, slug, status, manifest, manifest_sha, requested_at) VALUES ('b2','poppy','queued',?,?,2)").run(text, shaOfManifest(POPPY)), /UNIQUE/i);
  assert.doesNotThrow(() => sql.exec(readFileSync(new URL('../migrations/0074_b5_hardening.sql', import.meta.url), 'utf8')), '0074 passes the pinned Poppy state');
  sql.close();
});


test('B5R BLOCKER: runner claims a build with empty bot_deploys and publish succeeds', async () => {
  const f = await setupFixture();
  const manifest = waffleManifest();
  const manifestText = JSON.stringify(manifest);
  f.sql.prepare("INSERT INTO bots (slug,name,manifest,state,project_id,manifest_rev,manifest_updated_at,created_at,updated_at) VALUES ('waffle','Waffle',?,'ready','p1',1,1,1,1)").run(manifestText);
  f.sql.prepare("INSERT INTO bot_builds (id, slug, status, manifest, manifest_sha, requested_by, requested_at) VALUES ('b1','waffle','queued',?,?,'ali',1)").run(manifestText, digest(manifestText));
  const build = f.sql.prepare("SELECT * FROM bot_builds WHERE id='b1'").get() as any;
  assert.equal(f.sql.prepare('SELECT count(*) AS n FROM bot_deploys').get().n, 0, 'starts with an empty deploy ledger');

  const io = sqliteRunner(f.sql);
  const did = await processBuild(build, {
    query: io.query,
    batch: io.batch,
    buildBot: async () => ({ deployId: 'd1', manifestSha: digest(manifestText) }),
    uploadDeploy: async () => ({ files: 21, bytes: 1234 }),
    now: () => 777,
  });
  assert.equal(did, true);

  const deploy = f.sql.prepare('SELECT id, slug, manifest, manifest_sha FROM bot_deploys').get() as any;
  const attempt = f.sql.prepare("SELECT status, deploy_id FROM bot_builds WHERE id='b1'").get() as any;
  const row = f.sql.prepare("SELECT preview_deploy, preview_manifest FROM bots WHERE slug='waffle'").get() as any;
  assert.equal(deploy.id, 'd1', 'deploy row id is result.deployId, never the slug');
  assert.equal(attempt.status, 'ready');
  assert.equal(attempt.deploy_id, 'd1');
  assert.equal(row.preview_deploy, 'd1');
  assert.equal(row.preview_manifest, manifestText);
  assert.equal(deploy.manifest_sha, digest(manifestText));
  assert.equal(f.sql.prepare("SELECT count(*) AS n FROM bot_events WHERE action='build_ready'").get().n, 1);
  assert.match(f.sql.prepare("SELECT detail FROM bot_events WHERE action='build_ready'").get().detail, /"pointerMoved":1/);

  const detail = await f.admin('GET', '/admin/projects/p1/bots/waffle');
  assert.equal(detail.response.status, 200);
  assert.equal(detail.json.bot.previewDeploy.id, 'd1');
  assert.equal(detail.json.bot.previewDeploy.available, true);
  assert.equal(detail.json.bot.allowed.publish, true);
  const published = await f.admin('POST', '/admin/projects/p1/bots/waffle/publish', { deployId: 'd1' });
  assert.equal(published.response.status, 200, JSON.stringify(published.json));
  assert.equal(published.json.bot.productionDeploy.id, 'd1');
  assert.equal(f.sql.prepare("SELECT production_deploy FROM bots WHERE slug='waffle'").get().production_deploy, 'd1');
});

test('B5R HIGH: runner ready batch is atomic at every boundary and a retry succeeds', async () => {
  const boundaries = [
    { name: 'deploy insert', fail: "CREATE TRIGGER b5r_fault BEFORE INSERT ON bot_deploys BEGIN SELECT RAISE(ABORT, 'injected deploy'); END;" },
    { name: 'build ready', fail: "CREATE TRIGGER b5r_fault BEFORE UPDATE OF status ON bot_builds WHEN NEW.status = 'ready' BEGIN SELECT RAISE(ABORT, 'injected ready'); END;" },
    { name: 'preview pointer', fail: "CREATE TRIGGER b5r_fault BEFORE UPDATE OF preview_deploy ON bots BEGIN SELECT RAISE(ABORT, 'injected pointer'); END;" },
    { name: 'ready event', fail: "CREATE TRIGGER b5r_fault BEFORE INSERT ON bot_events WHEN NEW.action = 'build_ready' BEGIN SELECT RAISE(ABORT, 'injected event'); END;" },
  ];
  for (const boundary of boundaries) {
    const f = await setupFixture();
    await f.admin('POST', '/admin/projects/p1/bots', { slug: 'waffle', manifest: waffleManifest() });
    const manifestText = (f.sql.prepare("SELECT manifest FROM bots WHERE slug='waffle'").get() as any).manifest;
    const io = sqliteRunner(f.sql);
    const fakeBuild = async () => ({ deployId: 'd1', manifestSha: digest(manifestText) });
    const fakeUpload = async () => ({ files: 21, bytes: 1234 });
    const opts = { query: io.query, batch: io.batch, buildBot: fakeBuild, uploadDeploy: fakeUpload, now: () => 777 };

    f.sql.prepare("INSERT INTO bot_builds (id, slug, status, manifest, manifest_sha, requested_by, requested_at) VALUES ('b1','waffle','queued',?,?,'ali',1)").run(manifestText, digest(manifestText));
    f.sql.exec(boundary.fail);
    const first = await processBuild(f.sql.prepare("SELECT * FROM bot_builds WHERE id='b1'").get() as any, opts);
    assert.equal(first, true, boundary.name);
    const failed = f.sql.prepare("SELECT status, error, deploy_id FROM bot_builds WHERE id='b1'").get() as any;
    assert.equal(failed.status, 'failed', `${boundary.name}: failed truthfully`);
    assert.match(failed.error, /injected/);
    assert.equal(failed.deploy_id, null);
    assert.equal(f.sql.prepare('SELECT count(*) AS n FROM bot_deploys').get().n, 0, `${boundary.name}: no deploy row remains`);
    const botAfter = f.sql.prepare("SELECT preview_deploy, preview_manifest FROM bots WHERE slug='waffle'").get() as any;
    assert.equal(botAfter.preview_deploy, null, `${boundary.name}: pointer did not move`);
    assert.equal(botAfter.preview_manifest, null);
    assert.equal(eventCount(f.sql, 'build_ready'), 0);
    assert.equal(eventCount(f.sql, 'build_failed'), 1);
    assert.equal(f.sql.prepare('SELECT count(*) AS n FROM _b5_write_guards').get().n, 0);

    // The same attempt cannot be left as a hidden deploy, and a fresh queued
    // build runs through after the fault is removed.
    f.sql.exec('DROP TRIGGER b5r_fault');
    f.sql.prepare("INSERT INTO bot_builds (id, slug, status, manifest, manifest_sha, requested_by, requested_at) VALUES ('b2','waffle','queued',?,?,'ali',2)").run(manifestText, digest(manifestText));
    const second = await processBuild(f.sql.prepare("SELECT * FROM bot_builds WHERE id='b2'").get() as any, opts);
    assert.equal(second, true);
    assert.equal((f.sql.prepare("SELECT status, deploy_id FROM bot_builds WHERE id='b2'").get() as any).deploy_id, 'd1');
    assert.equal((f.sql.prepare("SELECT preview_deploy FROM bots WHERE slug='waffle'").get() as any).preview_deploy, 'd1');
    assert.equal(f.sql.prepare('SELECT count(*) AS n FROM bot_deploys').get().n, 1);
  }
});


test('B5R HIGH: stale baseRev gateway save rolls back manifest, credential and event', async () => {
  const { f, accountId } = await gatewayBotFixture();
  const beforeBot = f.sql.prepare('SELECT manifest, manifest_rev FROM bots WHERE slug=?').get('waffle') as any;
  const beforeCred = f.sql.prepare('SELECT * FROM bot_gateway_credentials WHERE slug=?').get('waffle') as any;
  const beforeEvents = eventCount(f.sql, 'gateway_saved');
  let hook: any;
  hook = afterFirst(f.env, (q) => q.includes('SELECT * FROM bots WHERE slug = ? AND project_id = ?'), () => {
    f.sql.prepare('UPDATE bots SET manifest_rev = manifest_rev + 1, updated_at = updated_at + 1 WHERE slug=?').run('waffle');
  });
  const res = await f.admin('PUT', '/admin/projects/p1/bots/waffle/model-connection', {
    provider: 'cloudflare-ai-gateway', accountId, gateway: 'waffle-gateway-2', model: 'anthropic/claude-opus-5.6',
    token: 'cfut_b5r_stale_ALPHA_67890', baseRev: beforeBot.manifest_rev, expectedCredentialVersion: beforeCred.version,
  });
  hook.restore();
  assert.equal(hook.fired(), true);
  assert.equal(res.response.status, 409);
  assert.equal(res.json.error, 'revision_conflict');
  const afterBot = f.sql.prepare('SELECT manifest, manifest_rev FROM bots WHERE slug=?').get('waffle') as any;
  assert.equal(afterBot.manifest, beforeBot.manifest, 'the manifest was not overwritten');
  assert.equal(afterBot.manifest_rev, beforeBot.manifest_rev + 1, 'only the simulated competing save bumped the revision');
  assert.deepEqual(f.sql.prepare('SELECT * FROM bot_gateway_credentials WHERE slug=?').get('waffle') as any, beforeCred, 'credential unchanged');
  assert.equal(eventCount(f.sql, 'gateway_saved'), beforeEvents, 'no gateway_saved event');
});

test('B5R HIGH: stale expectedCredentialVersion gateway save aborts before manifest/event change', async () => {
  const { f, accountId } = await gatewayBotFixture();
  const beforeBot = f.sql.prepare('SELECT manifest, manifest_rev FROM bots WHERE slug=?').get('waffle') as any;
  const beforeEvents = eventCount(f.sql, 'gateway_saved');
  const hook = afterFirst(f.env, (q) => q.includes('FROM bot_gateway_credentials WHERE slug = ?'), () => {
    f.sql.prepare("UPDATE bot_gateway_credentials SET version = version + 1, token_ciphertext = 'competitor' WHERE slug='waffle'").run();
  });
  const res = await f.admin('PUT', '/admin/projects/p1/bots/waffle/model-connection', {
    provider: 'cloudflare-ai-gateway', accountId, gateway: 'waffle-gateway-2', model: 'anthropic/claude-opus-5.6',
    token: 'cfut_b5r_stale_BETA_67890', baseRev: beforeBot.manifest_rev, expectedCredentialVersion: 1,
  });
  hook.restore();
  assert.equal(hook.fired(), true);
  assert.equal(res.response.status, 409);
  assert.equal(res.json.error, 'credential_changed');
  assert.equal((f.sql.prepare('SELECT manifest, manifest_rev FROM bots WHERE slug=?').get('waffle') as any).manifest, beforeBot.manifest);
  assert.equal((f.sql.prepare('SELECT manifest_rev FROM bots WHERE slug=?').get('waffle') as any).manifest_rev, beforeBot.manifest_rev, 'manifest rev was rolled back');
  const cred = f.sql.prepare('SELECT version, token_ciphertext FROM bot_gateway_credentials WHERE slug=?').get('waffle') as any;
  assert.equal(cred.version, 2, 'the simulated competitor credential survives');
  assert.equal(cred.token_ciphertext, 'competitor');
  assert.equal(eventCount(f.sql, 'gateway_saved'), beforeEvents, 'no gateway_saved event');
});

test('B5R HIGH: stale baseRev switch-to-Demo does not delete the credential', async () => {
  const { f } = await gatewayBotFixture();
  const beforeBot = f.sql.prepare('SELECT manifest, manifest_rev FROM bots WHERE slug=?').get('waffle') as any;
  const beforeCred = f.sql.prepare('SELECT * FROM bot_gateway_credentials WHERE slug=?').get('waffle') as any;
  const beforeDemoEvents = eventCount(f.sql, 'model_switched_demo');
  const hook = afterFirst(f.env, (q) => q.includes('SELECT * FROM bots WHERE slug = ? AND project_id = ?'), () => {
    f.sql.prepare('UPDATE bots SET manifest_rev = manifest_rev + 1, updated_at = updated_at + 1 WHERE slug=?').run('waffle');
  });
  const res = await f.admin('POST', '/admin/projects/p1/bots/waffle/model-connection/demo', {
    baseRev: beforeBot.manifest_rev, expectedCredentialVersion: beforeCred.version, expectState: 'ready',
  });
  hook.restore();
  assert.equal(hook.fired(), true);
  assert.equal(res.response.status, 409);
  assert.equal(res.json.error, 'revision_conflict');
  const after = f.sql.prepare('SELECT manifest, manifest_rev FROM bots WHERE slug=?').get('waffle') as any;
  assert.equal(after.manifest, beforeBot.manifest);
  assert.equal(after.manifest_rev, beforeBot.manifest_rev + 1);
  assert.deepEqual(f.sql.prepare('SELECT * FROM bot_gateway_credentials WHERE slug=?').get('waffle') as any, beforeCred);
  assert.equal(eventCount(f.sql, 'model_switched_demo'), beforeDemoEvents);
});

test('B5R HIGH: stale expectedCredentialVersion switch-to-Demo rolls back the manifest and credential delete', async () => {
  const { f } = await gatewayBotFixture();
  const beforeBot = f.sql.prepare('SELECT manifest, manifest_rev FROM bots WHERE slug=?').get('waffle') as any;
  const beforeEvents = eventCount(f.sql, 'model_switched_demo');
  const hook = afterFirst(f.env, (q) => q.includes('FROM bot_gateway_credentials WHERE slug = ?'), () => {
    f.sql.prepare("UPDATE bot_gateway_credentials SET version = version + 1, token_ciphertext = 'competitor' WHERE slug='waffle'").run();
  });
  const res = await f.admin('POST', '/admin/projects/p1/bots/waffle/model-connection/demo', {
    baseRev: beforeBot.manifest_rev, expectedCredentialVersion: 1, expectState: 'ready',
  });
  hook.restore();
  assert.equal(hook.fired(), true);
  assert.equal(res.response.status, 409);
  assert.equal(res.json.error, 'credential_changed');
  const after = f.sql.prepare('SELECT manifest, manifest_rev FROM bots WHERE slug=?').get('waffle') as any;
  assert.equal(after.manifest, beforeBot.manifest);
  assert.equal(after.manifest_rev, beforeBot.manifest_rev, 'the manifest update was rolled back too');
  const cred = f.sql.prepare('SELECT version, token_ciphertext FROM bot_gateway_credentials WHERE slug=?').get('waffle') as any;
  assert.equal(cred.version, 2, 'the credential was not deleted');
  assert.equal(cred.token_ciphertext, 'competitor');
  assert.equal(eventCount(f.sql, 'model_switched_demo'), beforeEvents);
});

test('B5R MEDIUM: an active build that lands after the precheck blocks every lifecycle write', async () => {
  const cases = [
    { name: 'discard', path: '/preview/discard', body: { expectedPreviewDeployId: 'd1', expectState: 'ready' }, action: 'discard_preview', state: 'ready' },
    { name: 'publish', path: '/publish', body: { deployId: 'd1' }, action: 'publish', state: 'ready' },
    { name: 'rollback', path: '/rollback', body: { deployId: 'd1' }, action: 'rollback', state: 'ready' },
    { name: 'pause', path: '/pause', body: { expectState: 'ready' }, action: 'pause', state: 'ready' },
    { name: 'resume', path: '/resume', body: { expectState: 'paused' }, action: 'resume', state: 'paused' },
    { name: 'archive', path: '/archive', body: { expectState: 'ready' }, action: 'archive', state: 'ready' },
    { name: 'restore', path: '/restore', body: { expectState: 'archived' }, action: 'restore', state: 'archived', preInsert: true },
  ];
  for (const item of cases) {
    const f = await setupFixture();
    await f.admin('POST', '/admin/projects/p1/bots', { slug: 'waffle', manifest: waffleManifest() });
    const text = (f.sql.prepare("SELECT manifest FROM bots WHERE slug='waffle'").get() as any).manifest;
    addDeploy(f.sql, 'waffle', 'd1', JSON.parse(text), 100);
    let production: string | null = null;
    if (item.name === 'rollback') {
      addDeploy(f.sql, 'waffle', 'd0', JSON.parse(text), 90);
      production = 'd0';
    }
    f.sql.prepare("UPDATE bots SET preview_deploy='d1', preview_manifest=?, production_deploy=?, production_manifest=?, state=? WHERE slug='waffle'")
      .run(text, production, production ? text : null, item.state);
    const before = f.sql.prepare('SELECT manifest, manifest_rev, state, preview_deploy, production_deploy, preview_manifest, production_manifest FROM bots WHERE slug=?').get('waffle') as any;
    const beforeEvents = eventCount(f.sql, item.action);
    const hook = item.preInsert ? null : afterFirst(f.env, activeBuildQuery, () => insertBuild(f.sql, 'waffle', text));
    if (item.preInsert) insertBuild(f.sql, 'waffle', text);
    const res = await f.admin('POST', `/admin/projects/p1/bots/waffle${item.path}`, item.body);
    hook?.restore();
    assert.equal(res.response.status, 409, `${item.name} must lose the race`);
    assert.equal(res.json.error, 'build_active', item.name);
    assert.deepEqual(f.sql.prepare('SELECT manifest, manifest_rev, state, preview_deploy, production_deploy, preview_manifest, production_manifest FROM bots WHERE slug=?').get('waffle') as any, before, `${item.name}: bot untouched`);
    assert.equal(eventCount(f.sql, item.action), beforeEvents, `${item.name}: no event`);
    assert.equal(f.sql.prepare("SELECT count(*) AS n FROM bot_builds WHERE slug='waffle' AND status IN ('queued','building')").get().n, 1);
  }
});

test('B5R MEDIUM: a pause that lands after the build precheck stops the build insert and event', async () => {
  const f = await setupFixture();
  await f.admin('POST', '/admin/projects/p1/bots', { slug: 'waffle', manifest: waffleManifest() });
  const hook = afterFirst(f.env, activeBuildQuery, () => {
    f.sql.prepare("UPDATE bots SET state='paused', updated_at=updated_at+1 WHERE slug='waffle'").run();
  });
  const res = await f.admin('POST', '/admin/projects/p1/bots/waffle/builds', {});
  hook.restore();
  assert.equal(hook.fired(), true);
  assert.equal(res.response.status, 409);
  assert.equal(res.json.error, 'bot_not_ready');
  assert.equal(f.sql.prepare("SELECT state FROM bots WHERE slug='waffle'").get().state, 'paused');
  assert.equal(f.sql.prepare("SELECT count(*) AS n FROM bot_builds WHERE slug='waffle'").get().n, 0);
  assert.equal(eventCount(f.sql, 'build_requested'), 0, 'no build_requested event without a build row');
});

test('B5R MEDIUM: an active build arriving after any credential precheck blocks save/rotate/clear/Demo', async () => {
  const accountId = '0123456789abcdef0123456789abcdef';
  const actions = [
    { name: 'gateway save', method: 'PUT', suffix: '/model-connection', action: 'gateway_saved', body: (before: any) => ({
      provider: 'cloudflare-ai-gateway', accountId, gateway: 'waffle-gateway-2', model: 'anthropic/claude-opus-5.6',
      token: 'cfut_b5r_active_ALPHA_12345', baseRev: before.manifest_rev, expectedCredentialVersion: 1,
    }) },
    { name: 'rotate', method: 'POST', suffix: '/model-connection/rotate', action: 'gateway_token_rotated', body: () => ({
      token: 'cfut_b5r_active_BETA_67890', expectedVersion: 1,
    }) },
    { name: 'clear', method: 'POST', suffix: '/model-connection/clear', action: 'gateway_credential_cleared', body: () => ({
      expectedVersion: 1, expectState: 'ready',
    }) },
    { name: 'switch to Demo', method: 'POST', suffix: '/model-connection/demo', action: 'model_switched_demo', body: (before: any) => ({
      baseRev: before.manifest_rev, expectedCredentialVersion: 1, expectState: 'ready',
    }) },
  ];
  for (const item of actions) {
    const { f } = await gatewayBotFixture();
    const before = f.sql.prepare('SELECT manifest, manifest_rev, state, preview_deploy, production_deploy FROM bots WHERE slug=?').get('waffle') as any;
    const beforeCred = f.sql.prepare('SELECT * FROM bot_gateway_credentials WHERE slug=?').get('waffle') as any;
    const beforeEvents = eventCount(f.sql, item.action);
    const hook = afterFirst(f.env, activeBuildQuery, () => insertBuild(f.sql, 'waffle', before.manifest, 'race-credential'));
    const res = await f.admin(item.method, `/admin/projects/p1/bots/waffle${item.suffix}`, item.body(before));
    hook.restore();
    assert.equal(res.response.status, 409, item.name);
    assert.equal(res.json.error, 'build_active', item.name);
    assert.deepEqual(f.sql.prepare('SELECT manifest, manifest_rev, state, preview_deploy, production_deploy FROM bots WHERE slug=?').get('waffle') as any, before, `${item.name}: bot/binding untouched`);
    assert.deepEqual(f.sql.prepare('SELECT * FROM bot_gateway_credentials WHERE slug=?').get('waffle') as any, beforeCred, `${item.name}: credential untouched`);
    assert.equal(eventCount(f.sql, item.action), beforeEvents, `${item.name}: no event`);
  }
});


test('B5R LOW: create and save share one 32KB UTF-8 byte cap before validation', async () => {
  const f = await setupFixture();
  const tooBigAscii = { ...waffleManifest(), description: 'x'.repeat(33000) };
  const post = await f.admin('POST', '/admin/projects/p1/bots', { slug: 'waffle', manifest: tooBigAscii });
  assert.equal(post.response.status, 422);
  assert.equal(post.json.fields.manifest, 'Keep the manifest to 32 KB or less.');
  assert.equal(f.sql.prepare("SELECT count(*) AS n FROM bots WHERE slug='waffle'").get().n, 0);

  const created = await f.admin('POST', '/admin/projects/p1/bots', { slug: 'waffle', manifest: waffleManifest() });
  assert.equal(created.response.status, 201);
  const before = f.sql.prepare("SELECT manifest, manifest_rev FROM bots WHERE slug='waffle'").get() as any;

  // 17k characters but > 32KB in UTF-8: proves the cap is byte length.
  const tooBigUtf8 = { ...waffleManifest(), description: 'é'.repeat(17000) };
  const put = await f.admin('PUT', '/admin/projects/p1/bots/waffle/manifest', { baseRev: 1, manifest: tooBigUtf8 });
  assert.equal(put.response.status, 422);
  assert.equal(put.json.fields.manifest, 'Keep the manifest to 32 KB or less.');
  const after = f.sql.prepare("SELECT manifest, manifest_rev FROM bots WHERE slug='waffle'").get() as any;
  assert.equal(after.manifest, before.manifest);
  assert.equal(after.manifest_rev, before.manifest_rev);

  const postUtf8 = await f.admin('POST', '/admin/projects/p1/bots', { slug: 'waffle-two', manifest: tooBigUtf8 });
  assert.equal(postUtf8.response.status, 422);
  assert.equal(postUtf8.json.fields.manifest, 'Keep the manifest to 32 KB or less.');
});


test('B5R LOW: 0074 fails closed on a changed Poppy manifest when a fresh 0073 did not abort', () => {
  const sql = new DatabaseSync(':memory:');
  sql.exec('PRAGMA foreign_keys = ON');
  sql.exec('CREATE TABLE projects(id TEXT PRIMARY KEY, slug TEXT)');
  sql.exec("INSERT INTO projects VALUES ('p1','ptechsolutions')");
  sql.exec('CREATE TABLE sites(slug TEXT PRIMARY KEY, name TEXT)');
  sql.exec(readFileSync(new URL('../migrations/0071_bots.sql', import.meta.url), 'utf8'));
  const wrong = JSON.stringify({ ...POPPY, role: 'Changed before migration' });
  sql.prepare('INSERT INTO bots (slug,name,manifest,state,preview_deploy,production_deploy,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)')
    .run('poppy', 'Poppy', wrong, 'ready', 'olddeploy', 'olddeploy', 1, 1);
  sql.prepare('INSERT INTO bot_deploys (id, slug, files, bytes, created_at) VALUES (?,?,?,?,?)').run('olddeploy', 'poppy', 21, 100, 1);
  sql.exec(readFileSync(new URL('../migrations/0072_bot_gateway_credentials.sql', import.meta.url), 'utf8'));

  sql.exec('BEGIN');
  sql.exec(readFileSync(new URL('../migrations/0073_bots_workbench.sql', import.meta.url), 'utf8'));
  assert.equal((sql.prepare('SELECT manifest_sha FROM bot_deploys WHERE id = ?').get('olddeploy') as any).manifest_sha, '91f60b2ee3da165d4d796dfb54ab61c97b1b3ce5b55655bb06ecc51387b3c833', '0073 is immutable and did not abort');
  let error: any = null;
  try {
    sql.exec(readFileSync(new URL('../migrations/0074_b5_hardening.sql', import.meta.url), 'utf8'));
  } catch (caught) { error = caught; }
  sql.exec('ROLLBACK');
  assert.ok(error, '0074 must abort on the legacy sentinel');
  assert.match(String(error?.message), /b5_poppy_manifest_pin/);
  sql.close();
});

test('B5R LOW: 0074 ensures the write-guard table exists and rejects a malformed manifest_sha insert', () => {
  const f = fixture();
  assert.equal(f.sql.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = '_b5_write_guards'").get().n, 1);
  f.sql.prepare("INSERT INTO bots (slug,name,manifest,state,project_id,manifest_rev,created_at,updated_at) VALUES ('waffle','Waffle',?,'ready','p1',1,1,1)").run(JSON.stringify(waffleManifest()));
  assert.throws(() => f.sql.prepare("INSERT INTO bot_deploys (id, slug, files, bytes, created_at, manifest, manifest_sha) VALUES ('bad','waffle',1,1,1,'{}','not-a-digest')").run(), /64 lowercase hex/);
  f.sql.close();
});

test('B5R BLOCKER follow-up: a rebuild with the same content reuses the immutable deploy', async () => {
  const f = await setupFixture();
  const manifestText = JSON.stringify(waffleManifest());
  f.sql.prepare("INSERT INTO bots (slug,name,manifest,state,project_id,manifest_rev,manifest_updated_at,created_at,updated_at) VALUES ('waffle','Waffle',?,'ready','p1',1,1,1,1)").run(manifestText);
  const insertBuild = (id: string, requestedAt: number) => f.sql.prepare(
    "INSERT INTO bot_builds (id, slug, status, manifest, manifest_sha, requested_by, requested_at) VALUES (?, 'waffle', 'queued', ?, ?, 'ali', ?)",
  ).run(id, manifestText, digest(manifestText), requestedAt);
  insertBuild('b1', 1);
  const io = sqliteRunner(f.sql);
  const opts = {
    query: io.query, batch: io.batch,
    buildBot: async () => ({ deployId: 'd1', manifestSha: digest(manifestText) }),
    uploadDeploy: async () => ({ files: 21, bytes: 1234 }), now: () => 777,
  };
  assert.equal(await processBuild(f.sql.prepare("SELECT * FROM bot_builds WHERE id='b1'").get() as any, opts), true);
  insertBuild('b2', 2);
  assert.equal(await processBuild(f.sql.prepare("SELECT * FROM bot_builds WHERE id='b2'").get() as any, opts), true, 'same deploy id must not fail the rebuild');
  assert.equal(f.sql.prepare('SELECT count(*) AS n FROM bot_deploys').get().n, 1);
  const b2 = f.sql.prepare("SELECT status, deploy_id FROM bot_builds WHERE id='b2'").get() as any;
  assert.equal(b2.status, 'ready');
  assert.equal(b2.deploy_id, 'd1');
  assert.equal(f.sql.prepare("SELECT preview_deploy FROM bots WHERE slug='waffle'").get().preview_deploy, 'd1');
  assert.equal(f.sql.prepare("SELECT count(*) AS n FROM bot_events WHERE action='build_ready'").get().n, 2);
});

test('B5R MEDIUM: a manifest save that loses to an active build returns build_active and preserves the manifest', async () => {
  const f = await setupFixture();
  await f.admin('POST', '/admin/projects/p1/bots', { slug: 'waffle', manifest: waffleManifest() });
  const before = f.sql.prepare("SELECT manifest, manifest_rev FROM bots WHERE slug='waffle'").get() as any;
  const hook = afterFirst(f.env, activeBuildQuery, () => insertBuild(f.sql, 'waffle', before.manifest));
  const res = await f.admin('PUT', '/admin/projects/p1/bots/waffle/manifest', { baseRev: 1, manifest: waffleManifest() });
  hook.restore();
  assert.equal(res.response.status, 409);
  assert.equal(res.json.error, 'build_active');
  assert.deepEqual(f.sql.prepare("SELECT manifest, manifest_rev FROM bots WHERE slug='waffle'").get() as any, before);
  assert.equal(eventCount(f.sql, 'save_manifest'), 0);
});
