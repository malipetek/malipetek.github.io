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
  sql.close();
});
