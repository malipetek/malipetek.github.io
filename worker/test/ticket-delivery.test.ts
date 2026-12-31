/*
 * Authoritative live-delivery evidence on GET /admin/tickets/:id.
 *
 * Ensures landing is never conflated with live deployment, rollbacks move the
 * observed live revision honestly, Cloudflare mirroring reads
 * `cloudflare_production_deploy` (never `production_deploy` alone), and
 * external deploy targets remain `unknown` until observed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { portal } from '../src/portal.ts';
import { sha256 } from '../src/shared.ts';
import { websiteAssessment } from '../src/websiteAssessment.ts';

const ADMIN = 'admin-delivery-token';
const CLIENT = 'client-delivery-token';
const SHA_NEW = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA_OLD = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

async function fixture() {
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
    SESSION_SECRET: 'test-project-secret-encryption-key',
  } as any;
  sql.exec(`INSERT INTO users(id,email,role,created_at,verified_at) VALUES
    ('client','client@example.com','client',1,1),
    ('ali','ali@example.com','admin',1,1);
  INSERT INTO projects(id,slug,name,kind,brief,created_by,owner_user_id,created_at) VALUES
    ('p1','shop','The Shop','existing','{}','client','client',1);`);
  const expires = Math.floor(Date.now() / 1000) + 3600;
  sql.prepare('INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?), (?,?,?,?)')
    .run(await sha256(ADMIN), 'ali', expires, 1, await sha256(CLIENT), 'client', expires, 1);

  const ctx = { waitUntil() {}, passThroughOnException() {} } as any;
  const getDetail = async (id = 1) => {
    const res = await portal.request(`/admin/tickets/${id}`, { headers: { authorization: `Bearer ${ADMIN}` } }, env, ctx);
    assert.equal(res.status, 200);
    return (await res.json()) as any;
  };
  const getClientDetail = async (id = 1) => {
    const res = await portal.request(`/portal/tickets/${id}`, { headers: { authorization: `Bearer ${CLIENT}` } }, env, ctx);
    assert.equal(res.status, 200);
    return (await res.json()) as any;
  };
  return { sql, env, getDetail, getClientDetail };
}

test('maintenance evidence follows a mirrored receipt on the exact site and revision, never a preview or another site', async () => {
  const { sql, env } = await fixture();
  sql.exec(`INSERT INTO tickets(id,user_id,project_id,title,status,kind,created_at,updated_at)
    VALUES (1,'client','p1','Private title','done','client',1,1);
    INSERT INTO ticket_runs(id,ticket_id,executor,status,commit_sha,verify_ok,verify_command,started_at,finished_at)
    VALUES (10,1,'dsh-go','ok','${SHA_NEW}',1,'private command',10,20);
    INSERT INTO sites(id,project_id,slug,is_primary,state,host,production_deploy,created_at,updated_at)
    VALUES ('s1','p1','shop',1,'ready','cloudflare','dep',1,1), ('s2','p1','other',0,'ready','ours',NULL,1,1);
    INSERT INTO site_deploys(id,project_id,site_id,ticket_id,commit_sha,files,bytes,created_at)
    VALUES ('dep','p1','s2',1,'${SHA_OLD}',5,100,100);`);
  const states = async () => {
    const result = await websiteAssessment(env, 'p1', 200);
    assert.equal(result?.acceptsResponsibility, false);
    assert.doesNotMatch(JSON.stringify(result), /private|aaaaaaaa|bbbbbbbb/i);
    return Object.fromEntries(result!.findings.map(f => [f.capability, f.state]));
  };
  assert.equal((await states()).release, 'unknown');
  sql.exec("UPDATE sites SET cloudflare_production_deploy='dep' WHERE id='s1'");
  assert.equal((await states()).release, 'unknown');
  sql.exec("UPDATE site_deploys SET site_id='s1'");
  assert.equal((await states()).verification, 'unknown');
  sql.exec(`UPDATE site_deploys SET commit_sha='${SHA_NEW}'`);
  assert.equal((await states()).verification, 'recorded');
  sql.exec('UPDATE ticket_runs SET verify_ok=0');
  assert.equal((await states()).verification, 'failed');
  sql.exec("UPDATE tickets SET kind='system'");
  assert.equal((await states()).verification, 'unknown');
});

test('a daily project check never establishes monitoring, recovery or operating authority', async () => {
  const { sql, env } = await fixture();
  sql.exec(`UPDATE projects SET watchmen_config='{"enabled":true,"reliability":true}';
    INSERT INTO watchman_runs(project_id,run_day,area,status,created_at) VALUES ('p1','2026-01-01','reliability','attention',100);`);
  for (const [now, expected] of [[99, 'unknown'], [100, 'recorded'], [172901, 'stale']] as const) {
    const result = await websiteAssessment(env, 'p1', now);
    const states = Object.fromEntries(result!.findings.map(f => [f.capability, f.state]));
    assert.equal(states.watchmen, expected);
    assert.equal(states.site, 'missing');
    for (const key of ['monitoring', 'recovery', 'authority', 'capacity']) assert.equal(states[key], 'unknown');
  }
  assert.equal(await websiteAssessment(env, 'unknown'), null);
});

test('PTech-hosted site confirms live revision, respects rollbacks, and distinguishes preview from production', async () => {
  const { sql, getDetail, getClientDetail } = await fixture();
  sql.exec(`INSERT INTO tickets(id,user_id,project_id,title,status,kind,landed_ref,landed_sha,created_at,updated_at)
    VALUES (1,'client','p1','Fix header','done','client','main','${SHA_NEW}',1,1);
  INSERT INTO ticket_runs(id,ticket_id,executor,status,commit_sha,verify_ok,verify_command,started_at,finished_at)
    VALUES (10,1,'dsh-go','ok','${SHA_NEW}',1,'pnpm build',10,20);
  INSERT INTO sites(id,project_id,slug,is_primary,state,host,preview_deploy,production_deploy,created_at,updated_at)
    VALUES ('s1','p1','shop',1,'ready','ours','dep-new','dep-old',1,1);
  INSERT INTO site_deploys(id,project_id,site_id,ticket_id,commit_sha,files,bytes,created_at) VALUES
    ('dep-old','p1','s1',NULL,'${SHA_OLD}',5,100,100),
    ('dep-new','p1','s1',1,'${SHA_NEW}',5,100,200);`);

  // Preview has the new commit, production still points at dep-old.
  let detail = await getDetail(1);
  assert.equal(detail.delivery.status, 'preview');
  assert.equal(detail.delivery.matchesRevision, false);
  assert.equal(detail.delivery.liveCommitSha, SHA_OLD);
  assert.equal(detail.delivery.previewCommitSha, SHA_NEW);
  assert.equal(detail.delivery.productionUrl, 'https://shop.ptechsolutions.dev');
  assert.deepEqual((await getClientDetail(1)).receipt, { verification: 'passed', delivery: 'preview', previewDeployId: 'dep-new' });

  // Publishing production_deploy to dep-new confirms live.
  sql.exec(`UPDATE sites SET production_deploy='dep-new' WHERE id='s1'`);
  detail = await getDetail(1);
  assert.equal(detail.delivery.status, 'live');
  assert.equal(detail.delivery.matchesRevision, true);
  assert.equal(detail.delivery.liveCommitSha, SHA_NEW);
  assert.deepEqual((await getClientDetail(1)).receipt, { verification: 'passed', delivery: 'live', previewDeployId: null });

  // Rolling back production_deploy to dep-old makes it not live again, even though dep-new is newer.
  sql.exec(`UPDATE sites SET production_deploy='dep-old', preview_deploy='dep-old' WHERE id='s1'`);
  detail = await getDetail(1);
  assert.equal(detail.delivery.status, 'not_live');
  assert.equal(detail.delivery.matchesRevision, false);
  assert.equal(detail.delivery.liveCommitSha, SHA_OLD);
  assert.deepEqual((await getClientDetail(1)).receipt, { verification: 'passed', delivery: 'not_live', previewDeployId: null });
});

test('Cloudflare-mirrored site uses cloudflare_production_deploy and reports mirror failures honestly', async () => {
  const { sql, getDetail, getClientDetail } = await fixture();
  sql.exec(`INSERT INTO tickets(id,user_id,project_id,title,status,kind,landed_ref,landed_sha,created_at,updated_at)
    VALUES (1,'client','p1','Fix checkout','done','client','main','${SHA_NEW}',1,1);
  INSERT INTO ticket_runs(id,ticket_id,executor,status,commit_sha,verify_ok,verify_command,verify_output,started_at,finished_at)
    VALUES (10,1,'dsh-go','ok','${SHA_NEW}',0,'pnpm test --token=SECRET_SENTINEL','SECRET_SENTINEL in output',10,20);
  INSERT INTO sites(id,project_id,slug,is_primary,state,host,preview_deploy,production_deploy,cloudflare_production_deploy,cloudflare_production_url,cloudflare_error,created_at,updated_at)
    VALUES ('s1','p1','shop',1,'ready','cloudflare','dep-new','dep-new','dep-old','https://shop.example.com','Cloudflare API 500',1,1);
  INSERT INTO site_deploys(id,project_id,site_id,ticket_id,commit_sha,files,bytes,created_at) VALUES
    ('dep-old','p1','s1',NULL,'${SHA_OLD}',5,100,100),
    ('dep-new','p1','s1',1,'${SHA_NEW}',5,100,200);`);

  // Desired pointer moved to dep-new, but Cloudflare failed to mirror: MUST NOT claim live!
  let detail = await getDetail(1);
  assert.equal(detail.delivery.source, 'cloudflare_mirror');
  assert.equal(detail.delivery.status, 'failed');
  assert.equal(detail.delivery.matchesRevision, false);
  assert.equal(detail.delivery.desiredCommitSha, SHA_NEW);
  assert.equal(detail.delivery.liveCommitSha, SHA_OLD);
  assert.equal(detail.delivery.error, 'Cloudflare API 500');
  const mirrorReceipt = (await getClientDetail(1)).receipt;
  assert.deepEqual(mirrorReceipt, { verification: 'failed', delivery: 'failed', previewDeployId: null });
  assert.equal(JSON.stringify(mirrorReceipt).includes('SECRET_SENTINEL'), false);

  // Mirror lag without error reports pending, not live.
  sql.exec(`UPDATE sites SET cloudflare_error=NULL WHERE id='s1'`);
  detail = await getDetail(1);
  assert.equal(detail.delivery.status, 'pending');
  assert.equal(detail.delivery.matchesRevision, false);
  assert.equal(detail.delivery.reason, 'cloudflare_mirror_pending');

  // Once cloudflare_production_deploy catches up to dep-new, live is confirmed.
  sql.exec(`UPDATE sites SET cloudflare_production_deploy='dep-new', cloudflare_deployed_at=300 WHERE id='s1'`);
  detail = await getDetail(1);
  assert.equal(detail.delivery.status, 'live');
  assert.equal(detail.delivery.matchesRevision, true);
  assert.equal(detail.delivery.liveCommitSha, SHA_NEW);
  assert.equal(detail.delivery.liveDeployedAt, 300);
});

test('external provider targets and projects without targets remain unknown even after landing', async () => {
  const { sql, getDetail } = await fixture();
  sql.exec(`INSERT INTO tickets(id,user_id,project_id,title,status,kind,landed_ref,landed_sha,created_at,updated_at)
    VALUES (1,'client','p1','Update portal','done','system','main','${SHA_NEW}',1,1);
  INSERT INTO ticket_runs(id,ticket_id,executor,status,commit_sha,started_at,finished_at)
    VALUES (10,1,'dsh-go','ok','${SHA_NEW}',10,20);`);

  // No deploy target recorded.
  let detail = await getDetail(1);
  assert.equal(detail.delivery.source, 'none');
  assert.equal(detail.delivery.status, 'unknown');
  assert.equal(detail.delivery.matchesRevision, false);
  assert.equal(detail.delivery.reason, 'no_deploy_target');

  // External Cloudflare Workers Builds target recorded: landing still does not prove live.
  sql.prepare(`UPDATE projects SET deploy_target=? WHERE id='p1'`).run(
    JSON.stringify({ provider: 'cloudflare', kind: 'workers', name: 'ptechsolutions', productionBranch: 'main', builds: 'provider' }),
  );
  detail = await getDetail(1);
  assert.equal(detail.delivery.source, 'external');
  assert.equal(detail.delivery.status, 'unknown');
  assert.equal(detail.delivery.matchesRevision, false);
  assert.equal(detail.delivery.provider, 'cloudflare');
  assert.equal(detail.delivery.builds, 'provider');
  assert.equal(detail.delivery.targetLabel, 'Cloudflare Workers (ptechsolutions)');
});

test('client receipt uses the newest run by id, never an older commit with a later finished_at', async () => {
  const { sql, getClientDetail } = await fixture();
  sql.exec(`INSERT INTO tickets(id,user_id,project_id,title,status,kind,created_at,updated_at)
    VALUES (1,'client','p1','Fix header','done','client',1,1);
  INSERT INTO sites(id,project_id,slug,is_primary,state,host,production_deploy,created_at,updated_at)
    VALUES ('s1','p1','shop',1,'ready','ours','dep-live',1,1);
  INSERT INTO site_deploys(id,project_id,site_id,ticket_id,commit_sha,files,bytes,created_at)
    VALUES ('dep-live','p1','s1',1,'${SHA_NEW}',5,100,100);
  INSERT INTO ticket_runs(id,ticket_id,executor,status,commit_sha,verify_ok,verify_command,started_at,finished_at) VALUES
    (10,1,'dsh-go','ok','${SHA_NEW}',1,'pnpm build',10,100),
    (11,1,'dsh-go','ok',NULL,1,'pnpm build',110,50);`);

  assert.deepEqual((await getClientDetail(1)).receipt, { verification: 'passed', delivery: 'unknown', previewDeployId: null });
});

test('client receipt distinguishes no check, an unchecked result, passed and failed verification', async () => {
  const { sql, getClientDetail } = await fixture();
  sql.exec(`INSERT INTO tickets(id,user_id,project_id,title,status,kind,created_at,updated_at)
    VALUES (1,'client','p1','Fix header','done','client',1,1);
  INSERT INTO ticket_runs(id,ticket_id,executor,status,commit_sha,verify_ok,verify_command,started_at,finished_at)
    VALUES (10,1,'dsh-go','ok',NULL,1,NULL,10,20);`);
  const unknown = { verification: 'unknown', delivery: 'unknown', previewDeployId: null };

  assert.deepEqual((await getClientDetail(1)).receipt, unknown);
  sql.exec(`UPDATE ticket_runs SET verify_command='   ', verify_ok=1 WHERE id=10`);
  assert.deepEqual((await getClientDetail(1)).receipt, unknown);
  sql.exec(`UPDATE ticket_runs SET verify_command='pnpm build', verify_ok=NULL WHERE id=10`);
  assert.deepEqual((await getClientDetail(1)).receipt, unknown);
  sql.exec(`UPDATE ticket_runs SET verify_ok=1 WHERE id=10`);
  assert.deepEqual((await getClientDetail(1)).receipt, { verification: 'passed', delivery: 'unknown', previewDeployId: null });
  sql.exec(`UPDATE ticket_runs SET verify_ok=0 WHERE id=10`);
  assert.deepEqual((await getClientDetail(1)).receipt, { verification: 'failed', delivery: 'unknown', previewDeployId: null });
});

test('client receipt stays unknown instead of breaking or leaking delivery lookup internals', async () => {
  const { sql, env, getClientDetail } = await fixture();
  sql.exec(`INSERT INTO tickets(id,user_id,project_id,title,status,kind,created_at,updated_at)
    VALUES (1,'client','p1','Fix header','done','client',1,1);
  INSERT INTO ticket_runs(id,ticket_id,executor,status,commit_sha,verify_ok,verify_command,started_at,finished_at)
    VALUES (10,1,'dsh-go','ok','${SHA_NEW}',1,'pnpm build',10,20);`);
  const prepare = env.DB.prepare;
  env.DB.prepare = (query: string) => {
    if (query.includes('FROM sites WHERE')) {
      return { bind: () => ({ first: async () => { throw new Error('secret delivery internals'); } }) };
    }
    return prepare(query);
  };
  try {
    const detail = await getClientDetail(1);
    assert.deepEqual(detail.receipt, { verification: 'passed', delivery: 'unknown', previewDeployId: null });
    assert.equal(JSON.stringify(detail.receipt).includes('secret delivery internals'), false);
  } finally {
    env.DB.prepare = prepare;
  }
});

test('client ticket detail reports bounded assignment progress without raw steps', async () => {
  const { sql, getClientDetail } = await fixture();
  sql.exec(`INSERT INTO tickets(id,user_id,project_id,title,status,kind,created_at,updated_at)
    VALUES (1,'client','p1','Fix header','in_progress','client',1,1);
  INSERT INTO ticket_runs(id,ticket_id,executor,status,started_at) VALUES (10,1,'dsh-go','running',10);
  INSERT INTO run_steps(run_id,seq,at,kind,text) VALUES
    (10,1,10,'node','Outcome task 1/2 started'),
    (10,2,11,'node','Outcome task 1/2 reported'),
    (10,3,12,'node','Outcome task 2/2 started'),
    (10,4,13,'tool','Outcome task 2/2 reported'),
    (10,5,14,'text','Outcome task 2/2 reported');`);

  let detail = await getClientDetail(1);
  assert.deepEqual(detail.assignments, { total: 2, reported: 1 });
  assert.equal(JSON.stringify(detail.assignments).includes('Outcome task'), false);

  sql.exec(`INSERT INTO run_steps(run_id,seq,at,kind,text) VALUES (10,6,15,'node','Outcome task 2/2 reported');
    UPDATE ticket_runs SET status='ok', finished_at=20 WHERE id=10;
    UPDATE tickets SET status='review' WHERE id=1;`);
  detail = await getClientDetail(1);
  assert.deepEqual(detail.assignments, { total: 2, reported: 2 });

  sql.exec(`DELETE FROM run_steps WHERE run_id=10 AND seq=6;`);
  detail = await getClientDetail(1);
  assert.equal(detail.assignments, undefined);
  sql.exec(`INSERT INTO run_steps(run_id,seq,at,kind,text) VALUES (10,6,15,'node','Outcome task 2/2 reported');
    UPDATE ticket_runs SET status='running', finished_at=NULL WHERE id=10;`);
  detail = await getClientDetail(1);
  assert.deepEqual(detail.assignments, { total: 2, reported: 2 });

  sql.exec(`INSERT INTO ticket_runs(id,ticket_id,executor,status,started_at) VALUES (11,1,'dsh-go','running',30);`);
  detail = await getClientDetail(1);
  assert.equal(detail.assignments, undefined);

  sql.exec(`DELETE FROM ticket_runs WHERE id=11;
    INSERT INTO run_steps(run_id,seq,at,kind,text) VALUES (10,7,16,'node','Outcome task 3/2 started');`);
  detail = await getClientDetail(1);
  assert.equal(detail.assignments, undefined);

  sql.exec(`UPDATE ticket_runs SET status='failed' WHERE id=10;`);
  detail = await getClientDetail(1);
  assert.equal(detail.assignments, undefined);
});
