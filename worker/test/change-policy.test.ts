/*
 * Phase 1 Track 1C: unified change decision journal & configurable review
 * policy router — unit tests over an in-memory SQLite database migrated
 * exactly like production (all migrations, 0001..0052).
 *
 * Covers the conservative default routes, the hard safety guardrail that no
 * configured auto_release can bypass, project-over-tenant rule precedence,
 * and the append-only chronological journal.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import {
  appendJournal,
  DEFAULT_REVIEW_RULES,
  evaluateReviewPolicy,
  listJournal,
  listReviewPolicies,
  routeChange,
  saveReviewPolicy,
  type ChangeFacts,
  type ReviewPolicyRule,
} from '../src/changePolicy.ts';

/* ——————————————————————— fixture ——————————————————————— */

function fixture() {
  const sql = new DatabaseSync(':memory:');
  for (const file of readdirSync(new URL('../migrations/', import.meta.url)).filter((f) => f.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  }
  const DB = {
    prepare(query: string) {
      // node:sqlite binds strictly positionally; rewrite D1-style ?NNN params.
      const order: number[] = [];
      let maxIdx = 0;
      const rewritten = query.replace(/\?(\d*)/g, (_match, digits: string) => {
        const idx = digits ? parseInt(digits, 10) : maxIdx + 1;
        if (idx > maxIdx) maxIdx = idx;
        order.push(idx - 1);
        return '?';
      });
      let values: unknown[] = [];
      const stmt = {
        bind(...args: unknown[]) {
          values = order.length ? order.map((i) => args[i]) : args;
          return stmt;
        },
        async first() {
          return sql.prepare(rewritten).get(...(values as never[])) ?? null;
        },
        async all() {
          return { results: sql.prepare(rewritten).all(...(values as never[])) };
        },
        async run() {
          const r = sql.prepare(rewritten).run(...(values as never[]));
          return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
        },
      };
      return stmt;
    },
    async batch(statements: { run: () => Promise<unknown> }[]) {
      return Promise.all(statements.map((s) => s.run()));
    },
  };
  const env = { DB } as never;
  return { sql, env };
}

/** Foreign keys are enforced: scoped ids need their rows to exist. */
function seedScope(sql: DatabaseSync) {
  sql.exec(`INSERT INTO tenants (id, slug, name, created_at, updated_at) VALUES ('t1', 't1', 'Tenant 1', 0, 0), ('t2', 't2', 'Tenant 2', 0, 0);
            INSERT INTO projects (id, slug, name, created_at) VALUES ('p1', 'p1', 'Project 1', 0), ('p2', 'p2', 'Project 2', 0);`);
}

/** A clean, verified, approved change — everything a release could want. */
function cleanFacts(patch: Partial<ChangeFacts> = {}): ChangeFacts {
  return {
    artifactMode: 'portal_app',
    touchedProtectedPaths: false,
    addsGrants: false,
    estimatedCostCents: 100,
    verifiersPassed: true,
    independentReviewPassed: true,
    requesterRole: 'member',
    isProposed: false,
    ...patch,
  };
}

function autoReleaseRule(patch: Partial<ReviewPolicyRule> = {}): ReviewPolicyRule {
  return {
    id: 'test:auto-release',
    priority: 5,
    name: 'Low-cost verified change',
    conditions: { maxCostCents: 500, verifiersPassed: true, independentReviewPassed: true },
    route: 'auto_release',
    enabled: true,
    ...patch,
  };
}

/* —————————————————— conservative defaults —————————————————— */

test('defaults: protected paths route to both', () => {
  const decision = evaluateReviewPolicy(DEFAULT_REVIEW_RULES, cleanFacts({ touchedProtectedPaths: true }));
  assert.equal(decision.route, 'both');
  assert.equal(decision.matchedRuleId, 'default:protected-paths');
  assert.equal(decision.safetyOverride, false);
});

test('defaults: added grants route to both', () => {
  const decision = evaluateReviewPolicy(DEFAULT_REVIEW_RULES, cleanFacts({ addsGrants: true }));
  assert.equal(decision.route, 'both');
  assert.equal(decision.matchedRuleId, 'default:adds-grants');
});

test('defaults: failed verifiers route to operator_review', () => {
  const decision = evaluateReviewPolicy(DEFAULT_REVIEW_RULES, cleanFacts({ verifiersPassed: false }));
  assert.equal(decision.route, 'operator_review');
  assert.equal(decision.matchedRuleId, 'default:verifiers-failed');
});

test('defaults: failed independent review routes to operator_review', () => {
  const decision = evaluateReviewPolicy(DEFAULT_REVIEW_RULES, cleanFacts({ independentReviewPassed: false }));
  assert.equal(decision.route, 'operator_review');
  assert.equal(decision.matchedRuleId, 'default:independent-review-failed');
});

test('defaults: a proposal routes to owner_approval', () => {
  const decision = evaluateReviewPolicy(DEFAULT_REVIEW_RULES, cleanFacts({ isProposed: true }));
  assert.equal(decision.route, 'owner_approval');
  assert.equal(decision.matchedRuleId, 'default:proposal');
});

test('defaults: a clean normal change routes to owner_approval via catch-all', () => {
  const decision = evaluateReviewPolicy(DEFAULT_REVIEW_RULES, cleanFacts());
  assert.equal(decision.route, 'owner_approval');
  assert.equal(decision.matchedRuleId, 'default:catch-all');
});

test('defaults: priority order — protected paths beat failed verifiers and proposals', () => {
  const decision = evaluateReviewPolicy(
    DEFAULT_REVIEW_RULES,
    cleanFacts({ touchedProtectedPaths: true, verifiersPassed: false, isProposed: true }),
  );
  assert.equal(decision.route, 'both');
  assert.equal(decision.matchedRuleId, 'default:protected-paths');
});

/* ————————————————— evaluator mechanics ————————————————— */

test('evaluator sorts enabled rules by priority regardless of input order', () => {
  const rules: ReviewPolicyRule[] = [
    { id: 'late', priority: 90, name: 'Late', conditions: {}, route: 'operator_review', enabled: true },
    { id: 'early', priority: 5, name: 'Early', conditions: {}, route: 'both', enabled: true },
  ];
  const decision = evaluateReviewPolicy(rules, cleanFacts());
  assert.equal(decision.matchedRuleId, 'early');
  assert.equal(decision.route, 'both');
});

test('evaluator skips disabled rules', () => {
  const rules: ReviewPolicyRule[] = [
    { id: 'off', priority: 1, name: 'Disabled', conditions: {}, route: 'operator_review', enabled: false },
    { id: 'on', priority: 2, name: 'Enabled', conditions: {}, route: 'owner_approval', enabled: true },
  ];
  const decision = evaluateReviewPolicy(rules, cleanFacts());
  assert.equal(decision.matchedRuleId, 'on');
});

test('evaluator matches every specified field in conditions', () => {
  const rule: ReviewPolicyRule = {
    id: 'narrow',
    priority: 1,
    name: 'Narrow',
    conditions: {
      artifactModes: ['connector'],
      requesterRoles: ['admin'],
      minCostCents: 50,
      maxCostCents: 200,
      isProposed: false,
    },
    route: 'operator_review',
    enabled: true,
  };
  assert.equal(evaluateReviewPolicy([rule], cleanFacts({ artifactMode: 'connector', requesterRole: 'admin' })).matchedRuleId, 'narrow');
  // Wrong mode, wrong role, cost out of bounds: each one alone defeats the rule.
  assert.equal(evaluateReviewPolicy([rule], cleanFacts({ requesterRole: 'admin' })).matchedRuleId, null);
  assert.equal(evaluateReviewPolicy([rule], cleanFacts({ artifactMode: 'connector' })).matchedRuleId, null);
  assert.equal(evaluateReviewPolicy([rule], cleanFacts({ artifactMode: 'connector', requesterRole: 'admin', estimatedCostCents: 201 })).matchedRuleId, null);
  assert.equal(evaluateReviewPolicy([rule], cleanFacts({ artifactMode: 'connector', requesterRole: 'admin', estimatedCostCents: 49 })).matchedRuleId, null);
});

test('fail-safe: no rules at all still requires owner_approval', () => {
  const decision = evaluateReviewPolicy([], cleanFacts());
  assert.equal(decision.route, 'owner_approval');
  assert.equal(decision.matchedRuleId, null);
});

test('fail-safe: no matching rule with protected paths or grants requires both', () => {
  assert.equal(evaluateReviewPolicy([], cleanFacts({ touchedProtectedPaths: true })).route, 'both');
  assert.equal(evaluateReviewPolicy([], cleanFacts({ addsGrants: true })).route, 'both');
});

/* —————————— configured auto_release + hard guardrail —————————— */

test('auto_release succeeds only for a fully clean change', () => {
  const decision = evaluateReviewPolicy([autoReleaseRule()], cleanFacts({ estimatedCostCents: 250 }));
  assert.equal(decision.route, 'auto_release');
  assert.equal(decision.matchedRuleId, 'test:auto-release');
  assert.equal(decision.safetyOverride, false);
});

test('guardrail: auto_release overridden when independent review failed', () => {
  const decision = evaluateReviewPolicy(
    [autoReleaseRule({ conditions: { maxCostCents: 500 } })],
    cleanFacts({ independentReviewPassed: false }),
  );
  assert.equal(decision.route, 'operator_review');
  assert.equal(decision.safetyOverride, true);
  assert.match(decision.reason, /independent review did not pass/);
});

test('guardrail: auto_release overridden when verifiers failed', () => {
  const decision = evaluateReviewPolicy(
    [autoReleaseRule({ conditions: { maxCostCents: 500 } })],
    cleanFacts({ verifiersPassed: false }),
  );
  assert.equal(decision.route, 'operator_review');
  assert.equal(decision.safetyOverride, true);
  assert.match(decision.reason, /verifiers did not pass/);
});

test('guardrail: auto_release overridden when protected paths touched', () => {
  const decision = evaluateReviewPolicy(
    [autoReleaseRule()],
    cleanFacts({ touchedProtectedPaths: true }),
  );
  assert.equal(decision.route, 'both');
  assert.equal(decision.safetyOverride, true);
  assert.match(decision.reason, /protected paths were touched/);
});

test('guardrail: auto_release overridden when the change adds grants', () => {
  const decision = evaluateReviewPolicy(
    [autoReleaseRule()],
    cleanFacts({ addsGrants: true }),
  );
  assert.equal(decision.route, 'both');
  assert.equal(decision.safetyOverride, true);
  assert.match(decision.reason, /adds grants/);
});

test('guardrail: auto_release overridden when the change is only proposed', () => {
  const decision = evaluateReviewPolicy(
    [autoReleaseRule()],
    cleanFacts({ isProposed: true }),
  );
  assert.equal(decision.route, 'owner_approval');
  assert.equal(decision.safetyOverride, true);
  assert.match(decision.reason, /only proposed/);
});

/* ——————————— scoped policies from the database ——————————— */

test('listReviewPolicies merges project, tenant and default rules in scope order', async () => {
  const { sql, env } = fixture();
  seedScope(sql);
  await saveReviewPolicy(env, { tenantId: 't1', projectId: 'p1', priority: 5, name: 'Project rule', conditions: {}, route: 'operator_review' });
  await saveReviewPolicy(env, { tenantId: 't1', priority: 15, name: 'Tenant rule', conditions: {}, route: 'owner_approval' });
  await saveReviewPolicy(env, { tenantId: 't1', projectId: 'p2', priority: 1, name: 'Other project', conditions: {}, route: 'operator_review' });

  const rules = await listReviewPolicies(env, { tenantId: 't1', projectId: 'p1' });
  assert.equal(rules[0].name, 'Project rule');
  assert.equal(rules[1].name, 'Tenant rule');
  assert.deepEqual(rules.slice(2).map((r) => r.id), DEFAULT_REVIEW_RULES.map((r) => r.id));
  // A rule scoped to another project never leaks in.
  assert.ok(!rules.some((r) => r.name === 'Other project'));
});

test('project policy overrides tenant policy through priority ordering', async () => {
  const { sql, env } = fixture();
  seedScope(sql);
  await saveReviewPolicy(env, { tenantId: 't1', priority: 10, name: 'Tenant wide review', conditions: { requesterRoles: ['member'] }, route: 'owner_approval' });
  const projectRule = await saveReviewPolicy(env, { tenantId: 't1', projectId: 'p1', priority: 5, name: 'Project operator gate', conditions: { requesterRoles: ['member'] }, route: 'operator_review' });

  const rules = await listReviewPolicies(env, { tenantId: 't1', projectId: 'p1' });
  const decision = evaluateReviewPolicy(rules, cleanFacts());
  assert.equal(decision.route, 'operator_review');
  assert.equal(decision.matchedRuleId, projectRule.id);
  assert.equal(decision.matchedRuleName, 'Project operator gate');
});

test('saved policy conditions round-trip through the database', async () => {
  const { sql, env } = fixture();
  seedScope(sql);
  await saveReviewPolicy(env, {
    tenantId: 't1',
    projectId: 'p1',
    priority: 3,
    name: 'Cheap verified connector change',
    conditions: { artifactModes: ['connector'], maxCostCents: 200, verifiersPassed: true, independentReviewPassed: true },
    route: 'auto_release',
  });
  const rules = await listReviewPolicies(env, { tenantId: 't1', projectId: 'p1' });
  const stored = rules[0];
  assert.equal(stored.route, 'auto_release');
  assert.deepEqual(stored.conditions, { artifactModes: ['connector'], maxCostCents: 200, verifiersPassed: true, independentReviewPassed: true });
});

/* ———————————————— append-only journal ———————————————— */

test('appendJournal inserts rows and returns the new id', async () => {
  const { env } = fixture();
  const first = await appendJournal(env, { entityType: 'ticket', entityId: '42', event: 'proposed', actorType: 'human', actorId: 'u1' });
  const second = await appendJournal(env, { entityType: 'ticket', entityId: '42', event: 'approved', actorType: 'human', actorId: 'u1' });
  assert.ok(first > 0);
  assert.equal(second, first + 1);
});

test('listJournal returns chronological entries with parsed payloads', async () => {
  const { sql, env } = fixture();
  seedScope(sql);
  await appendJournal(env, { tenantId: 't1', entityType: 'artifact', entityId: 'a1', event: 'proposed', actorType: 'agent', payload: { note: 'first' } });
  await appendJournal(env, { tenantId: 't1', entityType: 'artifact', entityId: 'a1', event: 'verifying', actorType: 'verifier', payload: { ok: true } });
  await appendJournal(env, { entityType: 'artifact', entityId: 'a1', event: 'released', actorType: 'system' });

  const entries = await listJournal(env, 'artifact', 'a1');
  assert.equal(entries.length, 3);
  assert.deepEqual(entries.map((e) => e.event), ['proposed', 'verifying', 'released']);
  assert.deepEqual(entries.map((e) => e.actorType), ['agent', 'verifier', 'system']);
  assert.deepEqual(entries[0].payload, { note: 'first' });
  assert.deepEqual(entries[1].payload, { ok: true });
  assert.deepEqual(entries[2].payload, {});
  assert.equal(entries[0].tenantId, 't1');
  assert.equal(entries[2].tenantId, null);
});

test('listJournal scopes to the entity and caps at the most recent limit', async () => {
  const { env } = fixture();
  for (let i = 1; i <= 5; i++) {
    await appendJournal(env, { entityType: 'connector', entityId: 'c1', event: `e${i}`, actorType: 'system' });
  }
  await appendJournal(env, { entityType: 'connector', entityId: 'c2', event: 'other', actorType: 'system' });

  const recent = await listJournal(env, 'connector', 'c1', 2);
  assert.deepEqual(recent.map((e) => e.event), ['e4', 'e5']);
  assert.ok((await listJournal(env, 'connector', 'c2')).length === 1);
});

test('routeChange evaluates effective policies and journals the decision', async () => {
  const { sql, env } = fixture();
  seedScope(sql);
  await saveReviewPolicy(env, { tenantId: 't1', projectId: 'p1', priority: 5, name: 'Cheap verified', conditions: { maxCostCents: 500, verifiersPassed: true, independentReviewPassed: true }, route: 'auto_release' });

  const decision = await routeChange(env, {
    tenantId: 't1',
    projectId: 'p1',
    entityType: 'ticket',
    entityId: 't-9',
    facts: cleanFacts({ estimatedCostCents: 120 }),
    actorId: 'runner-1',
  });
  assert.equal(decision.route, 'auto_release');
  assert.equal(decision.matchedRuleName, 'Cheap verified');

  const entries = await listJournal(env, 'ticket', 't-9');
  assert.equal(entries.length, 1);
  const entry = entries[0];
  assert.equal(entry.event, 'policy_routed');
  assert.equal(entry.actorType, 'system');
  assert.equal(entry.actorId, 'runner-1');
  assert.equal(entry.tenantId, 't1');
  assert.equal(entry.payload.route, 'auto_release');
  assert.equal(entry.payload.projectId, 'p1');
  assert.equal(entry.payload.safetyOverride, false);
  assert.equal((entry.payload.facts as ChangeFacts).estimatedCostCents, 120);
});

test('routeChange preserves append-only chronological history across events', async () => {
  const { env } = fixture();
  await appendJournal(env, { entityType: 'automation', entityId: 'au1', event: 'proposed', actorType: 'human' });
  await routeChange(env, { entityType: 'automation', entityId: 'au1', facts: cleanFacts({ isProposed: true }) });
  await appendJournal(env, { entityType: 'automation', entityId: 'au1', event: 'approved', actorType: 'human' });

  const entries = await listJournal(env, 'automation', 'au1');
  assert.deepEqual(entries.map((e) => e.event), ['proposed', 'policy_routed', 'approved']);
  // The routed decision under defaults: a proposal needs owner approval.
  assert.equal(entries[1].payload.route, 'owner_approval');
  // Repeated routing appends new rows instead of rewriting history.
  await routeChange(env, { entityType: 'automation', entityId: 'au1', facts: cleanFacts({ isProposed: true }) });
  const after = await listJournal(env, 'automation', 'au1');
  assert.equal(after.length, 4);
  assert.deepEqual(after.map((e) => e.event), ['proposed', 'policy_routed', 'approved', 'policy_routed']);
});

test('routeChange applies the guardrail even when a stored rule says auto_release', async () => {
  const { sql, env } = fixture();
  seedScope(sql);
  await saveReviewPolicy(env, { tenantId: 't1', priority: 1, name: 'Release anything', conditions: {}, route: 'auto_release' });
  const decision = await routeChange(env, {
    tenantId: 't1',
    entityType: 'grant',
    entityId: 'g1',
    facts: cleanFacts({ addsGrants: true }),
  });
  assert.equal(decision.route, 'both');
  assert.equal(decision.safetyOverride, true);
  const entries = await listJournal(env, 'grant', 'g1');
  assert.equal(entries[0].payload.route, 'both');
  assert.equal(entries[0].payload.safetyOverride, true);
});
