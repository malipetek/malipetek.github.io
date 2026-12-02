import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import {
  canViewOutput,
  defineClassification,
  enforceContextTaint,
  evaluateClassificationPolicy,
  ExecutionObservationTracker,
  persistOutputProvenance,
} from '../src/governance.ts';
import { evaluateGrants, type GrantRule } from '../src/grants.ts';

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
    INSERT INTO users(id,email,role,created_at,verified_at) VALUES ('owner-a','a@example.com','client',100,100);
    INSERT INTO tenants(id,slug,name,owner_user_id,created_at,updated_at) VALUES ('ten_a','ten-a','Tenant A','owner-a',100,100);
  `);
  return { env: { DB } as any };
}

test('D3 tenant-defined classification labels deterministically block unapproved external writes', async () => {
  const { env } = fixture();
  await defineClassification(env, {
    tenantId: 'ten_a',
    label: 'confidential-records',
    description: 'Internal sensitive records',
    blockExternalWrite: true,
    requireApprovalOnEgress: true,
  });

  const readOk = await evaluateClassificationPolicy(env, {
    tenantId: 'ten_a',
    labels: ['confidential-records'],
    effect: 'read',
    hasApproval: false,
  });
  assert.equal(readOk.allowed, true);

  const blocked = await evaluateClassificationPolicy(env, {
    tenantId: 'ten_a',
    labels: ['confidential-records'],
    effect: 'write-external',
    hasApproval: false,
  });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.blockedLabel, 'confidential-records');

  const approved = await evaluateClassificationPolicy(env, {
    tenantId: 'ten_a',
    labels: ['confidential-records'],
    effect: 'write-external',
    hasApproval: true,
  });
  assert.equal(approved.allowed, true);
});

test('D2 coarse observation tracking verifies viewer grants against EVERY source resource', async () => {
  const { env } = fixture();
  const tracker = new ExecutionObservationTracker();
  tracker.recordRead('ledger/invoices', { classifications: ['internal'] });
  tracker.recordRead('hr/salaries', { classifications: ['confidential-records'] });

  const prov = await persistOutputProvenance(env, {
    tenantId: 'ten_a',
    outputKind: 'report',
    outputId: 'rep-weekly-1',
    tracker,
    createdByPrincipal: 'auto-1',
  });
  assert.deepEqual(prov.sourceResources, ['hr/salaries', 'ledger/invoices']);

  // Viewer who can read ledger/* but NOT hr/* is denied viewing the derived report!
  const partialViewer: GrantRule[] = [
    { operationPattern: 'resource:read', resourceSelector: 'ledger/*', effect: 'allow', constraints: {} },
  ];
  const denied = await canViewOutput(env, {
    tenantId: 'ten_a',
    outputKind: 'report',
    outputId: 'rep-weekly-1',
    viewerGrants: partialViewer,
  });
  assert.equal(denied.allowed, false);
  assert.deepEqual(denied.missingResources, ['hr/salaries']);

  // Viewer with read access to all source resources is allowed.
  const fullViewer: GrantRule[] = [
    { operationPattern: 'resource:read', resourceSelector: '*', effect: 'allow', constraints: {} },
  ];
  const allowed = await canViewOutput(env, {
    tenantId: 'ten_a',
    outputKind: 'report',
    outputId: 'rep-weekly-1',
    viewerGrants: fullViewer,
  });
  assert.equal(allowed.allowed, true);
});

test('D5 enforceContextTaint strips external write grants when untrusted input meets restricted data', () => {
  const tracker = new ExecutionObservationTracker();
  tracker.recordRead('inbound/webhook', { trustTier: 'untrusted' });
  tracker.recordRead('vault/records', { classifications: ['restricted'], trustTier: 'trusted' });

  const baseGrants: GrantRule[] = [
    { operationPattern: '*', resourceSelector: '*', effect: 'allow', constraints: {} },
  ];
  const enforced = enforceContextTaint(tracker, baseGrants, ['restricted']);
  assert.equal(enforced.stripped, true);
  assert.deepEqual(enforced.matchedLabels, ['restricted']);

  // Reads still work; write-external is deterministically denied.
  assert.equal(evaluateGrants(enforced.grants, { operation: 'resource:read', resource: 'vault/records' }).allowed, true);
  assert.equal(evaluateGrants(enforced.grants, { operation: 'write-external:send', resource: 'ext/email' }).allowed, false);
  assert.equal(
    evaluateGrants(enforced.grants, { operation: 'connector:mail:write-external', resource: 'ext/email' }).allowed,
    false,
  );
});
