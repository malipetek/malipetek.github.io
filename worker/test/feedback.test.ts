/*
 * Feedback intake: TestFlight items become a project's work once each — a
 * proposal when the product runs in factory mode, a ticket otherwise.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import { feedbackBody, feedbackTitle, playReviewItem, pullFeedback, testflightItem } from '../src/feedback.ts';
import { sealProjectSecret } from '../src/projectAccess.ts';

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
        async run() { const r = sql.prepare(query).run(...values); return { meta: { changes: Number(r.changes) } }; },
      };
      return stmt;
    },
  };
  const env = { DB, SESSION_SECRET: 'test-project-secret-encryption-key' } as any;
  sql.exec(`INSERT INTO users(id,email,role,created_at,verified_at) VALUES ('owner','owner@example.com','client',1,1);
    INSERT INTO products(id,slug,name,is_default,factory_enabled,created_at,updated_at) VALUES ('prod','muhtario','Muhtario',0,0,1,1);
    INSERT INTO projects(id,slug,name,created_at,owner_user_id,product_id,deploy_target) VALUES
      ('ios','muhtario-ios','Muhtario iOS',1,'owner','prod','{"provider":"app-store","name":"malipetek.rentalmanagement","builds":"provider"}');`);
  return { sql, env };
}

const pem = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

async function withKey(f: ReturnType<typeof fixture>) {
  for (const [name, value] of [['ASC_KEY_ID', 'KEY123'], ['ASC_ISSUER_ID', 'issuer'], ['ASC_PRIVATE_KEY', pem]]) {
    f.sql.prepare('INSERT INTO project_secrets(project_id,name,value_enc,updated_at) VALUES (?,?,?,1)')
      .run('ios', name, await sealProjectSecret(f.env, 'ios', name, value));
  }
}

const submission = (id: string, comment: string, created: string) => ({
  type: 'betaFeedbackScreenshotSubmissions', id,
  attributes: { createdDate: created, comment, deviceModel: 'iPhone18_3', osVersion: '27.2', locale: 'tr-TR', screenshots: [{ url: `https://shots.test/${id}.jpg` }] },
  relationships: { build: { data: { type: 'builds', id: 'b50' } }, tester: { data: { type: 'betaTesters', id: 't1' } } },
});

/** Apple, answering one app and the given submissions; screenshots are bytes. */
function apple(submissions: any[]) {
  return (async (url: string | URL) => {
    const u = String(url);
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (u.startsWith('https://shots.test/')) return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]), { status: 200 });
    if (u.includes('/apps?filter')) return json({ data: [{ id: '6761665593' }] });
    if (u.includes('betaFeedbackScreenshotSubmissions')) {
      return json({ data: submissions, included: [
        { type: 'builds', id: 'b50', attributes: { version: '50' } },
        { type: 'betaTesters', id: 't1', attributes: { firstName: 'Furkan', lastName: 'A' } },
      ] });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
}

test('a TestFlight submission reads as a title, the words, the device facts and who sent it', () => {
  const item = testflightItem(submission('s1', 'Dönüyor dönüyor kayıt yapmıyor\nikinci satır', '2026-12-10T13:26:08Z'), [
    { type: 'builds', id: 'b50', attributes: { version: '50' } },
    { type: 'betaTesters', id: 't1', attributes: { firstName: 'Furkan', lastName: 'A' } },
  ]);
  assert.equal(feedbackTitle(item, 'TestFlight feedback'), 'Dönüyor dönüyor kayıt yapmıyor');
  const body = feedbackBody(item, 'TestFlight feedback');
  assert.match(body, /Build 50 · iPhone18_3, iOS 27\.2 · Locale tr-TR/);
  assert.match(body, /TestFlight feedback from Furkan A, 2026-12-10\./);
});

test('a pull files each new item once, as a ticket in regular mode', async () => {
  const f = fixture();
  await withKey(f);
  const posts: { ticketId: number; uploads: number }[] = [];
  const post = async (ticketId: number, _text: string, uploads: unknown[]) => { posts.push({ ticketId, uploads: uploads.length }); };
  // Recent, inside the pull's one-day overlap window whatever day the suite runs.
  const ago = (hours: number) => new Date(Date.now() - hours * 3600_000).toISOString();
  const items = [submission('s1', 'Crashes on save', ago(1)), submission('s2', '', ago(2))];
  const first = await pullFeedback(f.env, 'ios', 'testflight', post, apple(items));
  assert.deepEqual(first, { source: 'testflight', filed: 2, skipped: 0, error: null, mode: 'ticket' });
  const rows = f.sql.prepare("SELECT title, proposed, proposal_source, status FROM tickets WHERE project_id='ios' ORDER BY created_at").all() as any[];
  assert.deepEqual(rows.map((r) => [r.title, r.proposed, r.proposal_source, r.status]), [
    ['TestFlight feedback from Furkan A', 0, 'feedback', 'new'],
    ['Crashes on save', 0, 'feedback', 'new'],
  ]);
  assert.ok(posts.every((p) => p.uploads === 1), 'the screenshot is copied onto the ticket');
  // The same items again: nothing new.
  const again = await pullFeedback(f.env, 'ios', 'testflight', post, apple(items));
  assert.equal(again.filed, 0);
  assert.ok(again.skipped >= 1, 'items inside the overlap window are recognised as already filed');
  assert.equal((f.sql.prepare("SELECT count(*) AS n FROM tickets WHERE project_id='ios'").get() as any).n, 2);
});

test('in factory mode feedback lands as proposals for the backlog', async () => {
  const f = fixture();
  await withKey(f);
  f.sql.exec("UPDATE products SET factory_enabled = 1 WHERE id = 'prod'");
  const result = await pullFeedback(f.env, 'ios', 'testflight', async () => {}, apple([submission('s1', 'Add dark mode', '2026-12-10T10:00:00Z')]));
  assert.equal(result.mode, 'proposal');
  assert.equal((f.sql.prepare("SELECT proposed FROM tickets WHERE project_id='ios'").get() as any).proposed, 1);
});

test('without the App Store Connect key, a pull says what is missing and files nothing', async () => {
  const f = fixture();
  const result = await pullFeedback(f.env, 'ios', 'testflight', async () => {}, apple([submission('s1', 'x', '2026-12-10T10:00:00Z')]));
  assert.match(String(result.error), /Missing ASC_KEY_ID, ASC_PRIVATE_KEY/);
  assert.equal(result.filed, 0);
  const state = f.sql.prepare("SELECT error FROM intake_state WHERE project_id='ios'").get() as any;
  assert.match(state.error, /Missing/);
});

test('a Google Play review is pulled with only an invite to PTech’s identity', async () => {
  const f = fixture();
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  f.env.GOOGLE_SERVICE_ACCOUNT_JSON = JSON.stringify({ client_email: 'ptech-connect@ptechsolutions.iam.gserviceaccount.com', private_key: rsa });
  f.sql.exec(`INSERT INTO projects(id,slug,name,created_at,owner_user_id,product_id,solutions,deploy_target) VALUES
    ('android','muhtario-android','Muhtario Android',1,'owner','prod','["mobile-android"]','{"provider":"google-play","name":"online.malipetek.rentalmanagement","builds":"manual"}');`);
  const seconds = Math.floor(Date.now() / 1000) - 3600;
  const play = (async (url: string | URL) => {
    const u = String(url);
    if (u === 'https://oauth2.googleapis.com/token') return new Response(JSON.stringify({ access_token: 'ya29.t' }), { status: 200 });
    if (u.includes('/applications/online.malipetek.rentalmanagement/reviews')) {
      return new Response(JSON.stringify({ reviews: [{ reviewId: 'r1', authorName: 'Ayşe', comments: [{ userComment: {
        text: 'Uygulama açılmıyor', starRating: 2, appVersionName: '1.4', device: 'a52', androidOsVersion: 34, lastModified: { seconds: String(seconds) },
      } }] }] }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  const result = await pullFeedback(f.env, 'android', 'play-reviews', async () => {}, play);
  assert.deepEqual(result, { source: 'play-reviews', filed: 1, skipped: 0, error: null, mode: 'ticket' });
  const ticket = f.sql.prepare("SELECT title, reporter_name FROM tickets WHERE project_id='android'").get() as any;
  assert.deepEqual([ticket.title, ticket.reporter_name], ['Uygulama açılmıyor', 'Ayşe']);
  assert.match(feedbackBody(playReviewItem({ reviewId: 'r', comments: [{ userComment: { text: 'x', starRating: 2, appVersionName: '1.4' } }] })!, 'Google Play review'), /★★☆☆☆ · Version 1\.4/);
});
