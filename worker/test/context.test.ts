import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import {
  activeContextForScope,
  checkContextConflicts,
  promoteContext,
  proposeContext,
  recordContextUsage,
  retireContext,
  staleContextItems,
} from '../src/context.ts';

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
  sql.exec(`
    INSERT INTO users(id,email,role,created_at,verified_at) VALUES
      ('owner-a','a@example.com','client',100,100),
      ('owner-b','b@example.com','client',100,100);
    INSERT INTO tenants(id,slug,name,owner_user_id,created_at,updated_at) VALUES
      ('ten_a','ten-a','Tenant A','owner-a',100,100),
      ('ten_b','ten-b','Tenant B','owner-b',100,100);
    INSERT INTO projects(id,slug,name,owner_user_id,tenant_id,house_rules,created_at) VALUES
      ('proj-a','proj-a','Project A','owner-a','ten_a','["Keep responses concise","Always run typecheck"]',100),
      ('proj-b','proj-b','Project B','owner-b','ten_b','[]',100);
    INSERT INTO tickets(id,user_id,project_id,title,created_at,updated_at) VALUES
      (1,'owner-a','proj-a','Change 1',100,100);
    INSERT INTO ticket_runs(id,ticket_id,executor,status,started_at) VALUES
      (1,1,'dsh','ok',100);
  `);
  return { sql, env: { DB } as any };
}

test('full lifecycle: proposed -> checked -> active -> superseded retired with version bump', async () => {
  const { env } = fixture();
  const v1 = await proposeContext(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    kind: 'rule',
    title: 'Output formatting',
    body: 'Always format JSON responses with UTF-8 encoding.',
    source: 'feedback',
    createdBy: 'agent-1',
  });
  assert.equal(v1.status, 'proposed');
  assert.equal(v1.version, 1);

  // G1/G2: proposed items are invisible to activeContextForScope.
  const before = await activeContextForScope(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    kind: 'rule',
    includeLegacyHouseRules: false,
  });
  assert.equal(before.length, 0);

  // Cannot promote directly from proposed without forceFromProposed.
  await assert.rejects(() => promoteContext(env, v1.id, 'owner-a'), /cannot_promote_from_proposed/);

  const check1 = await checkContextConflicts(env, v1.id);
  assert.equal(check1.pass, true);
  assert.equal(check1.conflicts.length, 0);

  const active1 = await promoteContext(env, v1.id, 'owner-a');
  assert.equal(active1.status, 'active');
  assert.equal(active1.promotedBy, 'owner-a');

  // Superseding bumps version and retires v1 automatically on promotion.
  const v2 = await proposeContext(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    kind: 'rule',
    title: 'Output formatting',
    body: 'Always format JSON responses with UTF-8 encoding and stable keys.',
    supersedesId: v1.id,
    createdBy: 'owner-a',
  });
  assert.equal(v2.version, 2);
  const check2 = await checkContextConflicts(env, v2.id);
  assert.equal(check2.pass, true);
  await promoteContext(env, v2.id, 'owner-a');

  const after = await activeContextForScope(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    kind: 'rule',
    includeLegacyHouseRules: false,
  });
  assert.deepEqual(after.map((i) => i.id), [v2.id]);

  assert.equal(await retireContext(env, v2.id, 'owner-a'), true);
  assert.equal(await retireContext(env, v2.id, 'owner-a'), false);
});

test('cross-tenant supersedesId is rejected (A1 tenant isolation)', async () => {
  const { env } = fixture();
  const bItem = await proposeContext(env, {
    tenantId: 'ten_b',
    kind: 'knowledge',
    title: 'Tenant B note',
    body: 'Internal architecture convention for tenant B.',
  });
  await assert.rejects(
    () =>
      proposeContext(env, {
        tenantId: 'ten_a',
        kind: 'knowledge',
        title: 'Attempted cross-tenant link',
        body: 'Should fail.',
        supersedesId: bItem.id,
      }),
    /invalid_supersedes_target/,
  );
});

test('conflict verifier flags duplicate body, duplicate title, and contradiction hints', async () => {
  const { env } = fixture();
  const base = await proposeContext(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    kind: 'rule',
    title: 'Deployment branch rule',
    body: 'Always deploy releases from the verified release branch.',
  });
  await checkContextConflicts(env, base.id);
  await promoteContext(env, base.id, 'owner-a');

  const dupBody = await proposeContext(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    kind: 'rule',
    title: 'Another name',
    body: '  always   deploy releases from the verified release branch. ',
  });
  const r1 = await checkContextConflicts(env, dupBody.id);
  assert.equal(r1.pass, false);
  assert.equal(r1.conflicts[0].reason, 'duplicate_body');

  const dupTitle = await proposeContext(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    kind: 'rule',
    title: 'deployment branch rule',
    body: 'Use semantic version tags for releases.',
  });
  const r2 = await checkContextConflicts(env, dupTitle.id);
  assert.equal(r2.pass, false);
  assert.equal(r2.conflicts[0].reason, 'duplicate_title');

  const contra = await proposeContext(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    kind: 'rule',
    title: 'Direct branch override',
    body: 'Never deploy releases from the verified release branch.',
  });
  const r3 = await checkContextConflicts(env, contra.id);
  assert.equal(r3.pass, false);
  assert.equal(r3.conflicts[0].reason, 'contradiction_hint');
});

test('scope hierarchy resolves tenant -> project -> artifact and bridges legacy house_rules deduped', async () => {
  const { env } = fixture();
  const tRule = await proposeContext(env, {
    tenantId: 'ten_a',
    kind: 'rule',
    title: 'Tenant rule',
    body: 'Keep responses concise', // matches legacy house_rule #0 -> should dedupe!
  });
  const pRule = await proposeContext(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    kind: 'rule',
    title: 'Project rule',
    body: 'Include schema migration notes in every PR.',
  });
  const aRule = await proposeContext(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    artifactId: 'art-1',
    kind: 'rule',
    title: 'Artifact rule',
    body: 'Keep response latency under 50ms.',
  });
  for (const item of [tRule, pRule, aRule]) {
    await checkContextConflicts(env, item.id);
    await promoteContext(env, item.id, 'owner-a');
  }

  const resolved = await activeContextForScope(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    artifactId: 'art-1',
    kind: 'rule',
  });
  // Order: tenant -> project -> artifact -> non-duplicate legacy house_rule ("Always run typecheck")
  assert.deepEqual(
    resolved.map((i) => i.body),
    [
      'Keep responses concise',
      'Include schema migration notes in every PR.',
      'Keep response latency under 50ms.',
      'Always run typecheck',
    ],
  );
});

test('G4: usage tracking records real context items and identifies stale active items', async () => {
  const { sql, env } = fixture();
  const used = await proposeContext(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    kind: 'skill',
    title: 'Used skill',
    body: 'Run verification tests before submitting.',
  });
  const stale = await proposeContext(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    kind: 'skill',
    title: 'Unused skill',
    body: 'Legacy checklist nobody uses anymore.',
  });
  for (const item of [used, stale]) {
    await checkContextConflicts(env, item.id);
    await promoteContext(env, item.id, 'owner-a');
  }
  // Backdate created_at so both qualify as old enough to check for staleness.
  sql.prepare(`UPDATE context_items SET created_at = 1000 WHERE id IN (?, ?)`).run(used.id, stale.id);

  const recorded = await recordContextUsage(env, [used.id, 'legacy_rule_0', used.id], 1, 2500);
  assert.equal(recorded, 1);

  const dead = await staleContextItems(env, 'ten_a', 2000);
  assert.deepEqual(dead.map((i) => i.id), [stale.id]);
});
