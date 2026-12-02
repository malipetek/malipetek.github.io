import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatConnectorStatus,
  formatBreakerKind,
  humanizeIdentifier,
  normalizeBudgetAlert,
  normalizeOpenBreaker,
  plural,
  summarizeChassisCanary,
  summarizeFactoryOpsHealth,
  summarizeRunnerHealth,
} from './factory-ops-model.mjs';

test('labels never leak raw snake_case enums to the UI', () => {
  for (const label of [
    formatConnectorStatus('auth_expired'),
    formatConnectorStatus('quota_exceeded'),
    formatBreakerKind('spend_velocity'),
    humanizeIdentifier('document.updated_again'),
  ]) {
    assert.equal(/_/.test(label), false);
  }
  assert.equal(formatConnectorStatus('auth_expired'), 'Auth expired');
  assert.equal(formatBreakerKind('spend_velocity'), 'Spend velocity');
  assert.equal(humanizeIdentifier('document.updated'), 'document updated');
});

test('cross-tenant health normalizes snake_case rows and counts every alert class', () => {
  const health = summarizeFactoryOpsHealth({
    checked_at: '2026-05-06T00:00:00Z',
    failingAutomations: [
      { id: 'run-1', tenant_id: 'tenant-a', automation_id: 'auto-1', status: 'waiting_approval', error: 'Paused', started_at: '2026-05-01' },
    ],
    unhealthyConnectors: [
      { binding_id: 'bind-1', tenant_id: 'tenant-a', status: 'auth_expired', error_rate: 2, last_error: 'Token expired' },
    ],
    openBreakers: [
      { tenant_id: 'tenant-a', scope_type: 'tenant', scope_id: 'tenant-a', trip_kind: 'cycle_count', reason: 'Loop stopped' },
    ],
    deadLetterEvents: [
      { id: 'event-1', tenant_id: 'tenant-a', event_type: 'github.push', attempts: 3, last_error: 'No target' },
    ],
    budgetHits: [
      { id: 'budget-1', scopeType: 'tenant', scopeId: 'tenant-a', costClass: 'variable', period: 'monthly', spentCents: 1000, limitCents: 1000, onLimit: 'notify' },
    ],
    runnerHealth: { total: 3, healthy: 2, degraded: 1, sandboxed: 3 },
    reviewQueue: { tickets_in_review: 4, pending_writes: 2, paused_automations: 1 },
  });

  assert.equal(health.checkedAt, '2026-05-06T00:00:00Z');
  assert.equal(health.failingAutomations[0].automationId, 'auto-1');
  assert.equal(health.unhealthyConnectors[0].statusLabel, 'Auth expired');
  assert.equal(health.openBreakers[0].kindLabel, 'Cycle limit');
  assert.equal(health.deadLetterEvents[0].eventLabel, 'github push');
  assert.equal(health.budgetAlerts[0].hit, true);
  assert.equal(health.reviewQueue.ticketsInReview, 4);
  assert.equal(health.reviewQueue.pendingWrites, 2);
  assert.equal(health.reviewQueue.pausedAutomations, 1);
  assert.equal(health.totalAlerts, 6);
  assert.equal(health.tone, 'bad');
});

test('open breaker normalization supplies tenant scope fallbacks and reset readiness', () => {
  const tenantScoped = normalizeOpenBreaker({ scope_type: 'tenant', scope_id: 'tenant-a', trip_kind: 'repeated_failure' });
  assert.equal(tenantScoped.tenantId, 'tenant-a');
  assert.equal(tenantScoped.canReset, true);
  assert.equal(tenantScoped.scopeLabel, 'tenant tenant-a');

  const projectScopedWithoutTenant = normalizeOpenBreaker({ scope_type: 'project', scope_id: 'project-a' });
  assert.equal(projectScopedWithoutTenant.canReset, false);
});

test('runner health accepts the ops endpoint node/ntk token summary, a flat summary, or a raw node list', () => {
  const opsShape = summarizeRunnerHealth({
    available: true,
    nodesAvailable: true,
    tokensAvailable: true,
    registeredNodes: 5,
    activeNodeTokens: 4,
    nodes: { registered: 5, active: 3, stale: 2, draining: 1 },
    tokens: { total: 6, active: 4, expired: 1, revoked: 1 },
  });
  assert.deepEqual(
    {
      total: opsShape.total,
      activeNodes: opsShape.activeNodes,
      staleNodes: opsShape.staleNodes,
      drainingNodes: opsShape.drainingNodes,
      activeNtkTokens: opsShape.activeNtkTokens,
      expiredTokens: opsShape.expiredTokens,
      revokedTokens: opsShape.revokedTokens,
      issueCount: opsShape.issueCount,
    },
    { total: 5, activeNodes: 3, staleNodes: 2, drainingNodes: 1, activeNtkTokens: 4, expiredTokens: 1, revokedTokens: 1, issueCount: 3 },
  );

  const summarized = summarizeRunnerHealth({ total: 4, online: 3, offline: 1, isolated: 4 });
  assert.equal(summarized.issueCount, 1);
  assert.equal(summarized.label, '4 runners');

  const nodes = summarizeRunnerHealth([
    { status: 'online', sandboxed: true },
    { status: 'busy', sandboxed: true },
    { status: 'stale', sandboxed: true },
  ]);
  assert.deepEqual(
    { total: nodes.total, healthy: nodes.healthy, degraded: nodes.degraded, offline: nodes.offline, sandboxed: nodes.sandboxed },
    { total: 3, healthy: 1, degraded: 1, offline: 1, sandboxed: 3 },
  );
  assert.equal(nodes.issueCount, 2);

  const wrapped = summarizeRunnerHealth({ nodes: [{ online: true }, { online: false }] });
  assert.equal(wrapped.total, 2);
  assert.equal(wrapped.offline, 1);
});

test('budget alert normalization computes hit ratios without enum leaks', () => {
  const alert = normalizeBudgetAlert({ tenant_id: 'tenant-a', cost_class: 'variable_ai', spent_cents: 750, limit_cents: 1000 });
  assert.equal(alert.tenantId, 'tenant-a');
  assert.equal(alert.costClass, 'variable_ai');
  assert.equal(alert.ratio, 0.75);
  assert.equal(alert.hit, false);
});

test('chassis canary normalization exposes structured per-app results and runtime binding state', () => {
  const canary = summarizeChassisCanary({
    pass: false,
    target_chassis_version: '2026-05',
    checked_count: 2,
    runtime_bound: true,
    results: [
      { artifact_id: 'art-1', tenant_id: 'tenant-a', slug: 'alpha', pass: true, runtime_bound: true },
      { artifact_id: 'art-2', tenant_id: 'tenant-b', slug: 'beta', pass: false, error: 'boot timeout' },
    ],
  });

  assert.equal(canary.targetChassisVersion, '2026-05');
  assert.equal(canary.checkedCount, 2);
  assert.equal(canary.failureCount, 1);
  assert.equal(canary.passedCount, 1);
  assert.equal(canary.runtimeBoundActive, true);
  assert.equal(canary.results.length, 2);
  assert.equal(canary.results[1].artifactId, 'art-2');
  assert.equal(canary.results[1].pass, false);
});

test('failure-only canary reports still expose structured app entries', () => {
  const canary = summarizeChassisCanary({
    pass: false,
    targetChassisVersion: '2026-05',
    checkedCount: 3,
    runtimeBound: true,
    failures: [{ artifactId: 'art-1', tenantId: 'tenant-a', error: 'missing health endpoint' }],
  });
  assert.equal(canary.results.length, 1);
  assert.equal(canary.results[0].pass, false);
  assert.equal(canary.results[0].runtimeBound, true);
  assert.equal(canary.passedCount, 2);
});

test('plural uses proper singular and plural wording', () => {
  assert.equal(plural(1, 'app'), '1 app');
  assert.equal(plural(2, 'app'), '2 apps');
});
