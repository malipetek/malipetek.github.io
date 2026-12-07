import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { changeEmailHtml, changeShotsForEmail, EMAIL_SHOT_TTL_SECONDS, latestShotsByProject, shippedShotsForEmail, stripEmailHtml, verifyShotToken } from '../src/screenshots.ts';
import { portal } from '../src/portal.ts';
import { sha256 } from '../src/shared.ts';

function fixture() {
  const sql = new DatabaseSync(':memory:');
  for (const file of readdirSync(new URL('../migrations/', import.meta.url)).filter((f) => f.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  }
  const DB = {
    prepare(query: string) {
      let values: any[] = [];
      const stmt = {
        bind(...args: any[]) {
          values = args;
          return stmt;
        },
        async first() {
          return sql.prepare(query).get(...values) ?? null;
        },
        async all() {
          return { results: sql.prepare(query).all(...values) };
        },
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
  const env = {
    DB,
    RATE_LIMIT: { async get() { return null; }, async put() {} },
    FILES: {},
    SESSION_SECRET: 'test-shot-signing-secret',
    PORTAL_URL: 'https://portal.test',
  } as any;
  sql.exec(`INSERT INTO users(id,email,role,created_at,verified_at) VALUES
      ('owner','owner@example.com','client',1,1),
      ('admin','admin@example.com','admin',1,1);
    INSERT INTO projects(id,slug,name,created_at,owner_user_id) VALUES
      ('a','a','A',1,'owner'),
      ('b','b','B',1,'owner'),
      ('c','c','C',1,'owner');
    INSERT INTO user_projects(user_id,project_id) VALUES ('owner','a'),('owner','b'),('owner','c');
    INSERT INTO tickets(id,user_id,project_id,title,created_at,updated_at) VALUES
      (1,'owner','a','Old A',1,1),
      (2,'owner','a','New A',2,2),
      (3,'owner','b','Only before',3,3);
    INSERT INTO ticket_runs(id,ticket_id,executor,status,started_at) VALUES
      (1,1,'dsh','ok',1),
      (2,2,'dsh','ok',2),
      (3,2,'dsh','ok',3),
      (4,3,'dsh','ok',4);
    INSERT INTO run_screenshots(run_id,ticket_id,kind,r2_key,page_url,created_at) VALUES
      (1,1,'after','shots/old-a.png','https://a.test/old',100),
      (2,2,'before','shots/ignored-before.png','https://a.test/before',300),
      (3,2,'after','shots/new-a.png','https://a.test/new',200),
      (4,3,'before','shots/b-before.png','https://b.test/before',400);`);
  return { sql, env };
}

test('latestShotsByProject picks the newest after shot, ignores before shots and signs the URL', async () => {
  const { env } = fixture();
  const shots = await latestShotsByProject(env, ['a', 'b', 'missing'], 'https://portal.test');
  assert.equal(shots.size, 1);
  const shot = shots.get('a');
  assert.ok(shot);
  assert.equal(shot.runId, 3);
  assert.equal(shot.pageUrl, 'https://a.test/new');
  assert.equal(shot.createdAt, 200);
  const url = new URL(shot.url);
  assert.equal(`${url.origin}${url.pathname}`, 'https://portal.test/api/shot/3/after');
  assert.equal(await verifyShotToken(env, 3, 'after', url.searchParams.get('t') ?? ''), true);
  assert.equal(shots.get('b'), undefined);
  assert.equal(shots.get('missing'), undefined);
});

test('latestShotsByProject skips its query when empty or files are unavailable', async () => {
  const { env } = fixture();
  assert.deepEqual(await latestShotsByProject(env, [], 'https://portal.test'), new Map());
  const missingFiles = { ...env, FILES: undefined };
  assert.deepEqual(await latestShotsByProject(missingFiles, ['a'], 'https://portal.test'), new Map());
});

async function authenticated(sql: DatabaseSync, env: any, userId: string) {
  const token = `session-${userId}`;
  sql.prepare('INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)').run(
    await sha256(token),
    userId,
    Math.floor(Date.now() / 1000) + 3600,
    1,
  );
  return (path: string) =>
    portal.request(path, { headers: { authorization: `Bearer ${token}` } }, env, {
      waitUntil() {},
      passThroughOnException() {},
    } as any);
}

test('portal and admin project lists carry identityShot, null for projects without an after shot', async () => {
  const { sql, env } = fixture();
  const asOwner = await authenticated(sql, env, 'owner');
  const me = await asOwner('/portal/me');
  assert.equal(me.status, 200);
  const meBody = await me.json() as any;
  const mine = new Map<string, any>(meBody.projects.map((project: any) => [project.id, project]));
  assert.equal(mine.get('a').identityShot.pageUrl, 'https://a.test/new');
  assert.equal(mine.get('a').identityShot.createdAt, 200);
  assert.equal(mine.get('a').identityShot.runId, undefined);
  assert.match(mine.get('a').identityShot.url, /^https:\/\/portal\.test\/api\/shot\/3\/after\?t=/);
  assert.equal(mine.get('b').identityShot, null);
  assert.equal(mine.get('c').identityShot, null);

  const asAdmin = await authenticated(sql, env, 'admin');
  const admin = await asAdmin('/admin/projects');
  assert.equal(admin.status, 200);
  const adminBody = await admin.json() as any;
  const adminProjects = new Map<string, any>(adminBody.projects.map((project: any) => [project.id, project]));
  assert.equal(adminProjects.get('a').identityShot.pageUrl, 'https://a.test/new');
  assert.equal(adminProjects.get('b').identityShot, null);
  assert.equal(adminProjects.get('c').identityShot, null);
});

test('changeShotsForEmail takes the newest run with an after shot and signs for a month', async () => {
  const { sql, env } = fixture();
  sql.exec(`INSERT INTO run_screenshots(run_id,ticket_id,kind,r2_key,page_url,created_at) VALUES (3,2,'before','shots/new-a-before.png','https://a.test/new',190)`);
  const shots = await changeShotsForEmail(env, 2, 'https://portal.test');
  assert.ok(shots.after && shots.before);
  const after = new URL(shots.after.url);
  assert.equal(after.pathname, '/api/shot/3/after');
  assert.match(shots.before.url, /\/api\/shot\/3\/before\?t=/);
  const expiry = Number((after.searchParams.get('t') ?? '').split('.')[0]);
  assert.ok(expiry - Date.now() / 1000 > EMAIL_SHOT_TTL_SECONDS - 60);
  assert.equal(await verifyShotToken(env, 3, 'after', after.searchParams.get('t') ?? ''), true);
});

test('an email never shows only the before picture', async () => {
  const { env } = fixture();
  assert.deepEqual(await changeShotsForEmail(env, 3, 'https://portal.test'), { before: null, after: null });
  const labels = { before: 'Before', after: 'After', alt: 'Your page for "Menu" <b>' };
  assert.equal(changeEmailHtml('Hi', { before: { url: 'https://x/b', pageUrl: null }, after: null }, labels), undefined);
  const html = changeEmailHtml('Done: https://portal.test/t', { before: { url: 'https://x/b', pageUrl: null }, after: { url: 'https://x/a?t=1&k=2', pageUrl: null } }, labels) ?? '';
  assert.match(html, /max-width:600px/);
  assert.match(html, /src="https:\/\/x\/a\?t=1&amp;k=2"/);
  assert.match(html, /alt="Your page for &quot;Menu&quot; &lt;b&gt; \(After\)"/);
  assert.match(html, /<a href="https:\/\/portal\.test\/t"/);
  const single = changeEmailHtml('Done', { before: null, after: { url: 'https://x/a', pageUrl: null } }, labels) ?? '';
  assert.doesNotMatch(single, /<table/);
});

test('weekly digest strip: shipped tickets with an after capture, newest first', async () => {
  const { sql, env } = fixture();
  sql.exec(`UPDATE tickets SET status = 'done', updated_at = 1000 WHERE id IN (1, 2, 3)`);
  sql.exec(`UPDATE tickets SET updated_at = 2000 WHERE id = 2`);
  const cells = await shippedShotsForEmail(env, 'a', 500, 'https://portal.test');
  assert.deepEqual(cells.map((c) => c.title), ['New A', 'Old A']);
  assert.match(cells[0].url, /\/api\/shot\/3\/after\?t=/);
  assert.deepEqual(await shippedShotsForEmail(env, 'b', 500, 'https://portal.test'), []);
  assert.deepEqual(await shippedShotsForEmail(env, 'a', 5000, 'https://portal.test'), []);
  assert.equal(stripEmailHtml('Hi', [], (t) => t), undefined);
  const strip = stripEmailHtml('Hi', cells, (t) => `${t} after`) ?? '';
  assert.match(strip, /max-width:140px/);
  assert.match(strip, /alt="New A after"/);
  const one = stripEmailHtml('Hi', cells.slice(0, 1), (t) => t) ?? '';
  assert.match(one, /max-width:600px;height/);
  assert.doesNotMatch(one, /<table/);
});
