import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import {
  decideTemplateUpdate,
  instantiateTemplate,
  listVisibleTemplates,
  proposeTemplateUpdate,
  publishTemplate,
  sanitizeTemplateSnapshot,
} from '../src/templates.ts';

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
      ('owner-b','b@example.com','client',100,100),
      ('owner-c','c@example.com','client',100,100);
    INSERT INTO tenants(id,slug,name,owner_user_id,created_at,updated_at) VALUES
      ('ten_a','ten-a','Tenant A','owner-a',100,100),
      ('ten_b','ten-b','Tenant B','owner-b',100,100),
      ('ten_c','ten-c','Tenant C','owner-c',100,100);
    INSERT INTO projects(id,slug,name,owner_user_id,tenant_id,created_at) VALUES
      ('proj-b','proj-b','Project B','owner-b','ten_b',100);
  `);
  return { sql, env: { DB } as any };
}

test('P11 sanitizeTemplateSnapshot strips tenant/secret/history fields and blocks embedded secret values', () => {
  const cleaned = sanitizeTemplateSnapshot({
    artifacts: [{ slug: 'board-ui', name: 'Board', mode: 'portal_app', appKind: 'web_ui', manifest: { title: 'Board', secrets: { k: 'x' }, tenant_id: 'ten_a', history: [1] } as any }],
    automations: [],
    requiredConnectorSlugs: ['mail'],
    contextSlots: [],
  });
  assert.equal((cleaned.artifacts[0].manifest as any).secrets, undefined);
  assert.equal((cleaned.artifacts[0].manifest as any).tenant_id, undefined);
  assert.equal((cleaned.artifacts[0].manifest as any).history, undefined);
  assert.equal((cleaned.artifacts[0].manifest as any).title, 'Board');

  // Embedded sealed ciphertext or token prefix is rejected outright.
  assert.throws(
    () =>
      sanitizeTemplateSnapshot({
        artifacts: [{ slug: 'bad', name: 'Bad', mode: 'portal_app', appKind: 'web_ui', manifest: { note: 'v2.k1.abc123def456' } }],
        automations: [],
        requiredConnectorSlugs: [],
        contextSlots: [],
      }),
    /template_secret_leak_blocked/,
  );
});

test('J1-J4 publish with visibility (private/shared/public), instantiate with required bindings, and track upstream merge updates', async () => {
  const { env } = fixture();

  const priv = await publishTemplate(env, {
    authorTenantId: 'ten_a',
    slug: 'private-kit',
    name: 'Private Kit',
    visibility: 'private',
    snapshot: { artifacts: [], automations: [], requiredConnectorSlugs: [], contextSlots: [] },
    createdBy: 'owner-a',
  });

  const shared = await publishTemplate(env, {
    authorTenantId: 'ten_a',
    slug: 'ops-starter',
    name: 'Ops Starter',
    visibility: 'shared',
    sharedTenantIds: ['ten_b'],
    snapshot: {
      artifacts: [{ slug: 'ops-board', name: 'Ops Board', mode: 'portal_app', appKind: 'web_ui' }],
      automations: [
        {
          slug: 'daily-check',
          name: 'Daily Check',
          triggerSource: 'schedule',
          triggerEventType: 'check.due',
          dag: { steps: [{ id: 's1', kind: 'code' }] },
        },
      ],
      requiredConnectorSlugs: ['outbound-mail'],
      contextSlots: [{ key: 'tone', kind: 'rule', title: 'Brand Tone', required: true }],
    },
    createdBy: 'owner-a',
  });

  // Visibility enforcement (J4)
  assert.equal((await listVisibleTemplates(env, 'ten_a')).length, 2);
  assert.deepEqual((await listVisibleTemplates(env, 'ten_b')).map((t) => t.id), [shared.id]);
  assert.equal((await listVisibleTemplates(env, 'ten_c')).length, 0);

  // Tenant C cannot instantiate private or unshared templates.
  await assert.rejects(
    () => instantiateTemplate(env, { tenantId: 'ten_c', projectId: 'proj-b', templateId: priv.id, actorId: 'owner-c' }),
    /template_forbidden/,
  );

  // Missing required bindings or context slots fail closed (J2).
  await assert.rejects(
    () =>
      instantiateTemplate(env, {
        tenantId: 'ten_b',
        projectId: 'proj-b',
        templateId: shared.id,
        contextSlotValues: { tone: 'Clear and direct.' },
        actorId: 'owner-b',
      }),
    /missing_bindings:outbound-mail/,
  );

  const inst = await instantiateTemplate(env, {
    tenantId: 'ten_b',
    projectId: 'proj-b',
    templateId: shared.id,
    connectorBindingsMap: { 'outbound-mail': 'bind_b_1' },
    contextSlotValues: { tone: 'Clear and direct.' },
    actorId: 'owner-b',
  });
  assert.equal(inst.templateVersion, 1);
  assert.equal(inst.artifactIds.length, 1);
  assert.equal(inst.automationIds.length, 1);
  assert.equal(inst.contextIds.length, 1);

  // Upstream v2 published -> proposeTemplateUpdate produces structured merge diff (J3).
  await publishTemplate(env, {
    authorTenantId: 'ten_a',
    slug: 'ops-starter',
    name: 'Ops Starter',
    visibility: 'shared',
    sharedTenantIds: ['ten_b'],
    snapshot: {
      artifacts: [
        { slug: 'ops-board', name: 'Ops Board', mode: 'portal_app', appKind: 'web_ui' },
        { slug: 'ops-api', name: 'Ops API', mode: 'portal_app', appKind: 'api' },
      ],
      automations: [
        {
          slug: 'daily-check',
          name: 'Daily Check',
          triggerSource: 'schedule',
          triggerEventType: 'check.due',
          dag: { steps: [{ id: 's1', kind: 'code' }, { id: 's2', kind: 'propose_change', sourceStepId: 's1' }] },
        },
      ],
      requiredConnectorSlugs: ['outbound-mail'],
      contextSlots: [{ key: 'tone', kind: 'rule', title: 'Brand Tone', required: true }],
    },
    createdBy: 'owner-a',
  });

  const proposed = await proposeTemplateUpdate(env, { tenantId: 'ten_b', instanceId: inst.instanceId, actorId: 'owner-b' });
  assert.ok(proposed);
  assert.equal(proposed.fromVersion, 1);
  assert.equal(proposed.toVersion, 2);
  assert.deepEqual(proposed.diff.addedArtifacts, ['ops-api']);
  assert.deepEqual(proposed.diff.changedAutomations, ['daily-check']);

  const applied = await decideTemplateUpdate(env, {
    tenantId: 'ten_b',
    updateId: proposed.updateId,
    approve: true,
    actorId: 'owner-b',
  });
  assert.equal(applied.status, 'applied');
  assert.equal(applied.toVersion, 2);
});
