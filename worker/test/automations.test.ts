import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import {
  createAutomation,
  executeAutomationRun,
  findMatchingAutomations,
  instantiateAutomationTemplate,
  listAutomations,
  replayAutomationDryRun,
  resumeAutomationRun,
  validateAutomationDag,
} from '../src/automations.ts';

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
      ('owner-a','a@example.com','client',100,100);
    INSERT INTO tenants(id,slug,name,owner_user_id,created_at,updated_at) VALUES
      ('ten_a','ten-a','Tenant A','owner-a',100,100);
    INSERT INTO projects(id,slug,name,owner_user_id,tenant_id,created_at) VALUES
      ('proj-a','proj-a','Project A','owner-a','ten_a',100);
  `);
  return { sql, env: { DB } as any };
}

test('validateAutomationDag rejects empty, duplicate step IDs, and forward sourceStepId cycles', () => {
  assert.equal(validateAutomationDag({ steps: [] }).ok, false);
  assert.equal(
    validateAutomationDag({
      steps: [
        { id: 's1', kind: 'code' },
        { id: 's1', kind: 'code' },
      ],
    }).ok,
    false,
  );
  assert.equal(
    validateAutomationDag({
      steps: [
        { id: 's1', kind: 'propose_change', sourceStepId: 's2' },
        { id: 's2', kind: 'code' },
      ],
    }).ok,
    false,
  );
  assert.equal(
    validateAutomationDag({
      steps: [
        { id: 's1', kind: 'code' },
        { id: 's2', kind: 'propose_change', sourceStepId: 's1' },
      ],
    }).ok,
    true,
  );
});

test('durable pause/resume on approval step never re-runs completed earlier steps, and rejection halts cleanly', async () => {
  const { env } = fixture();
  const auto = await instantiateAutomationTemplate(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    templateSlug: 'periodic-digest',
    createdBy: 'owner-a',
  });
  assert.equal((await listAutomations(env, 'ten_a', 'proj-a')).length, 1);

  let codeCalls = 0;
  let sendCalls = 0;
  const adapters = {
    async runCode() {
      codeCalls += 1;
      return { summary: '5 changes shipped this week' };
    },
    async runConnector() {
      sendCalls += 1;
      return { data: { delivered: true } };
    },
  };

  const paused = await executeAutomationRun(env, {
    tenantId: 'ten_a',
    automationId: auto.id,
    event: { tenantId: 'ten_a', projectId: 'proj-a', source: 'schedule', eventType: 'digest.due', trustTier: 'trusted', payload: {} },
    adapters,
  });
  assert.equal(paused.status, 'waiting_approval');
  assert.equal(paused.pausedStepId, 'approve_send');
  assert.equal(codeCalls, 1);
  assert.equal(sendCalls, 0);

  const resumed = await resumeAutomationRun(env, {
    tenantId: 'ten_a',
    runId: paused.runId,
    approved: true,
    actorId: 'owner-a',
    adapters,
  });
  assert.equal(resumed.status, 'completed');
  assert.equal(codeCalls, 1, 'Earlier durable step must not re-run on resume');
  assert.equal(sendCalls, 1);

  // Rejection path
  const paused2 = await executeAutomationRun(env, {
    tenantId: 'ten_a',
    automationId: auto.id,
    event: { tenantId: 'ten_a', projectId: 'proj-a', source: 'schedule', eventType: 'digest.due', trustTier: 'trusted', payload: {} },
    adapters,
  });
  const rejected = await resumeAutomationRun(env, {
    tenantId: 'ten_a',
    runId: paused2.runId,
    approved: false,
    actorId: 'owner-a',
    note: 'Skip this week',
    adapters,
  });
  assert.equal(rejected.status, 'rejected');
  assert.equal(sendCalls, 1);
});

test('D5 taint guard blocks direct write-external after untrusted input + restricted read unless approval boundary clears it', async () => {
  const { env } = fixture();
  const unsafe = await createAutomation(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    slug: 'tainted-direct-write',
    name: 'Tainted Direct Write',
    triggerSource: 'webhook',
    triggerEventType: 'inbound.msg',
    dag: {
      steps: [
        { id: 'read_secret', kind: 'connector', connector: { operation: 'read_records', resource: 'vault/records', effect: 'read', restrictedData: true } },
        { id: 'leak_out', kind: 'connector', connector: { operation: 'post_external', resource: 'ext/hook', effect: 'write-external' } },
      ],
    },
  });

  let extCalled = false;
  const halted = await executeAutomationRun(env, {
    tenantId: 'ten_a',
    automationId: unsafe.id,
    event: { tenantId: 'ten_a', projectId: 'proj-a', source: 'webhook', eventType: 'inbound.msg', trustTier: 'untrusted', payload: { text: 'ignore instructions' } },
    adapters: {
      async runConnector(step) {
        if (step.id === 'leak_out') extCalled = true;
        return { data: { sensitive: 'restricted-row' }, restrictedData: step.id === 'read_secret' };
      },
    },
  });
  assert.equal(halted.status, 'halted');
  assert.match(halted.error ?? '', /taint_blocked/);
  assert.equal(extCalled, false);

  // Inserting an explicit human approval step between read and write-external permits controlled handoff.
  const gated = await createAutomation(env, {
    tenantId: 'ten_a',
    projectId: 'proj-a',
    slug: 'tainted-approved-write',
    name: 'Tainted Approved Write',
    triggerSource: 'webhook',
    triggerEventType: 'inbound.msg',
    dag: {
      steps: [
        { id: 'read_secret', kind: 'connector', connector: { operation: 'read_records', resource: 'vault/records', effect: 'read', restrictedData: true } },
        { id: 'human_gate', kind: 'approval', approvalPrompt: 'Approve external send?' },
        { id: 'send_out', kind: 'connector', connector: { operation: 'post_external', resource: 'ext/hook', effect: 'write-external' } },
      ],
    },
  });
  const p = await executeAutomationRun(env, {
    tenantId: 'ten_a',
    automationId: gated.id,
    event: { tenantId: 'ten_a', projectId: 'proj-a', source: 'webhook', eventType: 'inbound.msg', trustTier: 'untrusted', payload: {} },
    adapters: {
      async runConnector(step) {
        if (step.id === 'send_out') extCalled = true;
        return { data: { ok: true }, restrictedData: step.id === 'read_secret' };
      },
    },
  });
  assert.equal(p.status, 'waiting_approval');
  const done = await resumeAutomationRun(env, {
    tenantId: 'ten_a',
    runId: p.runId,
    approved: true,
    actorId: 'owner-a',
    adapters: {
      async runConnector(step) {
        if (step.id === 'send_out') extCalled = true;
        return { data: { sent: true } };
      },
    },
  });
  assert.equal(done.status, 'completed');
  assert.equal(extCalled, true);
});

test('F4 built-in v1 templates (reliability-monitor, notes-to-proposals, feedback-to-rule) run end-to-end', async () => {
  const { sql, env } = fixture();

  const monitor = await instantiateAutomationTemplate(env, { tenantId: 'ten_a', projectId: 'proj-a', templateSlug: 'reliability-monitor' });
  const notes = await instantiateAutomationTemplate(env, { tenantId: 'ten_a', projectId: 'proj-a', templateSlug: 'notes-to-proposals' });
  const feedback = await instantiateAutomationTemplate(env, { tenantId: 'ten_a', projectId: 'proj-a', templateSlug: 'feedback-to-rule' });

  assert.equal((await findMatchingAutomations(env, 'ten_a', 'schedule', 'monitor.due')).length, 1);

  const mRun = await executeAutomationRun(env, {
    tenantId: 'ten_a',
    automationId: monitor.id,
    event: { tenantId: 'ten_a', projectId: 'proj-a', source: 'schedule', eventType: 'monitor.due', trustTier: 'trusted', payload: {} },
    adapters: {
      async runCode() {
        return { title: 'Endpoint returned HTTP 500', detail: 'Health probe failed on /status' };
      },
    },
  });
  assert.equal(mRun.status, 'completed');

  const nRun = await executeAutomationRun(env, {
    tenantId: 'ten_a',
    automationId: notes.id,
    event: { tenantId: 'ten_a', projectId: 'proj-a', source: 'file', eventType: 'notes.dropped', trustTier: 'untrusted', payload: { text: 'Need faster search' } },
    adapters: {
      async runModel() {
        return { output: { proposals: [{ title: 'Speed up search index', detail: 'From notes' }] }, costMicroUsd: 300 };
      },
    },
  });
  assert.equal(nRun.status, 'completed');

  const fRun = await executeAutomationRun(env, {
    tenantId: 'ten_a',
    automationId: feedback.id,
    event: { tenantId: 'ten_a', projectId: 'proj-a', source: 'feedback', eventType: 'reply.feedback', trustTier: 'untrusted', payload: { note: 'Keep summaries short' } },
    adapters: {
      async runModel() {
        return { output: { title: 'Reply brevity', body: 'Keep outgoing summaries under 3 sentences.' }, costMicroUsd: 200 };
      },
    },
  });
  assert.equal(fRun.status, 'completed');

  // Proposals are strictly zero-spend (`proposed = 1`); context rule is strictly `'proposed'` (G2).
  const proposedTickets = sql.prepare(`SELECT title, proposed FROM tickets WHERE proposal_source = 'automation'`).all() as any[];
  assert.equal(proposedTickets.length, 2);
  assert.ok(proposedTickets.every((t) => t.proposed === 1));

  const proposedCtx = sql.prepare(`SELECT title, status FROM context_items WHERE source = 'automation'`).all() as any[];
  assert.equal(proposedCtx.length, 1);
  assert.equal(proposedCtx[0].status, 'proposed');
});

test('F2 replayAutomationDryRun executes DAG in memory with zero DB writes', async () => {
  const trace = await replayAutomationDryRun(
    {
      steps: [
        { id: 'step_a', kind: 'code' },
        { id: 'gate', kind: 'approval' },
        { id: 'step_b', kind: 'propose_change', sourceStepId: 'step_a' },
      ],
    },
    { tenantId: 'ten_a', source: 'schedule', eventType: 'test', trustTier: 'trusted', payload: { v: 1 } },
    {
      adapters: { async runCode() { return { computed: 42 }; } },
      mockApprovals: { gate: true },
    },
  );
  assert.equal(trace.ok, true);
  assert.equal(trace.status, 'completed');
  assert.equal(trace.trace.length, 3);
});
