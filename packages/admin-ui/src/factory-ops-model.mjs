/*
 * Pure model for the Super-Admin Cross-Tenant Factory Ops view (L1, L2).
 * Maps backend fields into plain-English labels with zero snake_case leaks (A7).
 */

const CONNECTOR_STATUS_LABEL = Object.freeze({
  healthy: 'Healthy',
  degraded: 'Degraded',
  auth_expired: 'Auth expired',
  quota_exceeded: 'Quota exceeded',
  unknown: 'Unknown',
});

const BREAKER_KIND_LABEL = Object.freeze({
  cycle_count: 'Cycle limit',
  repeated_failure: 'Repeated failure',
  spend_velocity: 'Spend velocity',
});

const AUTOMATION_STATUS_LABEL = Object.freeze({
  failed: 'Failed',
  halted: 'Halted',
  waiting_approval: 'Waiting for approval',
  running: 'Running',
  completed: 'Completed',
});

const first = (...values) => values.find((value) => value !== undefined);
const listOf = (value) => (Array.isArray(value) ? value : []);
const number = (value) => Number(value ?? 0);

export const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** Human-readable operation/event names without exposing raw snake_case enum text. */
export function humanizeIdentifier(value) {
  const text = String(value ?? '').trim();
  if (!text) return 'Unknown';
  return text.replace(/[._-]+/g, ' ').replace(/\s+/g, ' ');
}

export function formatConnectorStatus(status) {
  return CONNECTOR_STATUS_LABEL[status] ?? 'Needs attention';
}

export function formatBreakerKind(tripKind) {
  return BREAKER_KIND_LABEL[tripKind] ?? 'Circuit tripped';
}

export function formatAutomationStatus(status) {
  return AUTOMATION_STATUS_LABEL[status] ?? 'Needs attention';
}

export function normalizeFailingAutomation(row) {
  if (!row || typeof row !== 'object') return null;
  const status = first(row.status, 'failed');
  return {
    ...row,
    id: String(row.id ?? ''),
    tenantId: first(row.tenantId, row.tenant_id, ''),
    automationId: first(row.automationId, row.automation_id, ''),
    status,
    statusLabel: formatAutomationStatus(status),
    error: first(row.error, ''),
    startedAt: first(row.startedAt, row.started_at, null),
  };
}

export function normalizeConnectorHealth(row) {
  if (!row || typeof row !== 'object') return null;
  const status = first(row.status, 'unknown');
  return {
    ...row,
    bindingId: first(row.bindingId, row.binding_id, ''),
    tenantId: first(row.tenantId, row.tenant_id, ''),
    status,
    statusLabel: formatConnectorStatus(status),
    errorRate: number(first(row.errorRate, row.error_rate, 0)),
    lastError: first(row.lastError, row.last_error, ''),
    lastCheckedAt: first(row.lastCheckedAt, row.last_checked_at, null),
  };
}

export function normalizeOpenBreaker(row) {
  if (!row || typeof row !== 'object') return null;
  const scopeType = first(row.scopeType, row.scope_type, '');
  const scopeId = first(row.scopeId, row.scope_id, '');
  const tenantId = first(row.tenantId, row.tenant_id, scopeType === 'tenant' ? scopeId : '');
  const tripKind = first(row.tripKind, row.trip_kind, '');
  return {
    ...row,
    tenantId,
    scopeType,
    scopeId,
    tripKind,
    kindLabel: formatBreakerKind(tripKind),
    scopeLabel: `${humanizeIdentifier(scopeType)} ${scopeId}`,
    reason: first(row.reason, ''),
    trippedAt: first(row.trippedAt, row.tripped_at, null),
    canReset: Boolean(tenantId && scopeType && scopeId),
    key: `${tenantId}:${scopeType}:${scopeId}`,
  };
}

export function normalizeDeadLetterEvent(row) {
  if (!row || typeof row !== 'object') return null;
  return {
    ...row,
    id: String(row.id ?? ''),
    tenantId: first(row.tenantId, row.tenant_id, ''),
    source: first(row.source, ''),
    eventType: first(row.eventType, row.event_type, ''),
    eventLabel: humanizeIdentifier(first(row.eventType, row.event_type, 'event')),
    attempts: number(row.attempts),
    lastError: first(row.lastError, row.last_error, ''),
    createdAt: first(row.createdAt, row.created_at, null),
  };
}

export function normalizeBudgetAlert(row) {
  if (!row || typeof row !== 'object') return null;
  const spent = number(first(row.spentCents, row.spent_cents, row.amountCents, row.amount_cents, 0));
  const limit = number(first(row.limitCents, row.limit_cents, 0));
  return {
    ...row,
    id: String(first(row.id, `${first(row.tenantId, row.tenant_id, '')}:${first(row.scopeType, row.scope_type, '')}:${first(row.scopeId, row.scope_id, '')}`)),
    tenantId: first(row.tenantId, row.tenant_id, ''),
    scopeType: first(row.scopeType, row.scope_type, ''),
    scopeId: first(row.scopeId, row.scope_id, ''),
    costClass: first(row.costClass, row.cost_class, 'variable'),
    period: first(row.period, 'monthly'),
    spentCents: spent,
    limitCents: limit,
    ratio: limit > 0 ? spent / limit : 0,
    onLimit: first(row.onLimit, row.on_limit, 'notify'),
    hit: Boolean(first(row.hit, row.breached, limit > 0 && spent >= limit)),
    createdAt: first(row.createdAt, row.created_at, row.trippedAt, row.tripped_at, null),
  };
}

function budgetRows(raw) {
  const direct = first(raw?.budgetAlerts, raw?.budgetHits, raw?.budgets, []);
  if (Array.isArray(direct)) return direct;
  if (Array.isArray(direct?.alerts)) return direct.alerts;
  if (Array.isArray(direct?.hits)) return direct.hits;
  return [];
}

const emptyRunnerHealth = () => ({
  total: 0,
  healthy: 0,
  degraded: 0,
  offline: 0,
  sandboxed: 0,
  registeredNodes: 0,
  activeNodes: 0,
  staleNodes: 0,
  drainingNodes: 0,
  totalTokens: 0,
  activeTokens: 0,
  activeNtkTokens: 0,
  expiredTokens: 0,
  revokedTokens: 0,
  available: false,
  nodesAvailable: false,
  tokensAvailable: false,
  issueCount: 0,
  label: 'No runner data',
});

/** Normalize either an ops-health runner summary object or a raw node list. */
export function summarizeRunnerHealth(input) {
  if (!input) return emptyRunnerHealth();
  if (!Array.isArray(input) && typeof input === 'object') {
    if (Array.isArray(input.nodes)) return summarizeRunnerHealth(input.nodes);

    const nodeGroup = input.nodes && typeof input.nodes === 'object' ? input.nodes : {};
    const tokenGroup = input.tokens && typeof input.tokens === 'object' ? input.tokens : {};
    const hasNestedNodes = Object.keys(nodeGroup).length > 0;
    const registeredNodes = number(first(input.registeredNodes, input.registered_nodes, nodeGroup.registered, input.total, input.count, 0));
    const activeNodes = number(first(input.activeNodes, input.active_nodes, nodeGroup.active, input.healthy, input.online, input.ok, 0));
    const staleNodes = number(first(input.staleNodes, input.stale_nodes, nodeGroup.stale, input.offline, input.down, input.stale, hasNestedNodes ? Math.max(0, registeredNodes - activeNodes) : 0));
    const drainingNodes = number(first(input.drainingNodes, input.draining_nodes, nodeGroup.draining, input.draining, input.degraded, input.busy, input.warning, 0));
    const totalTokens = number(first(input.totalTokens, input.total_tokens, tokenGroup.total, 0));
    const activeTokens = number(first(input.activeNtkTokens, input.active_ntk_tokens, input.activeNodeTokens, input.active_node_tokens, tokenGroup.active, 0));
    const expiredTokens = number(first(input.expiredTokens, input.expired_tokens, tokenGroup.expired, 0));
    const revokedTokens = number(first(input.revokedTokens, input.revoked_tokens, tokenGroup.revoked, 0));
    const total = registeredNodes || number(first(input.total, input.count, 0));
    const healthy = Math.max(0, activeNodes || Math.max(0, total - staleNodes - drainingNodes));
    const degraded = drainingNodes || number(first(input.degraded, input.busy, input.warning, 0));
    const offline = staleNodes || number(first(input.offline, input.down, input.stale, 0));
    const sandboxed = number(first(input.sandboxed, input.sandboxCount, input.sandbox_count, input.isolated, 0));
    const issueCount = number(first(input.issueCount, input.issue_count, input.issues, degraded + offline));
    return {
      total,
      healthy,
      degraded,
      offline,
      sandboxed,
      registeredNodes: registeredNodes || total,
      activeNodes: activeNodes || healthy,
      staleNodes: offline,
      drainingNodes: degraded,
      totalTokens,
      activeTokens,
      activeNtkTokens: activeTokens,
      expiredTokens,
      revokedTokens,
      available: Boolean(first(input.available, true)),
      nodesAvailable: Boolean(first(input.nodesAvailable, input.nodes_available, true)),
      tokensAvailable: Boolean(first(input.tokensAvailable, input.tokens_available, true)),
      issueCount,
      label: total ? plural(total, 'runner') : 'No runner data',
    };
  }
  const rows = listOf(input);
  const healthOf = (row) => (row.health && typeof row.health === 'object' ? row.health : {});
  const sandboxInfo = (row) => {
    const raw = healthOf(row).sandbox;
    return raw && typeof raw === 'object' ? raw : {};
  };
  const isOffline = (row) => row.online === false || ['offline', 'down', 'stale', 'dead'].includes(String(row.status ?? row.state ?? '').toLowerCase());
  const isDegraded = (row) => {
    const health = healthOf(row);
    const sandbox = sandboxInfo(row);
    return (
      row.draining === true ||
      ['degraded', 'busy', 'warning', 'error'].includes(String(row.status ?? row.state ?? '').toLowerCase()) ||
      row.sandboxOk === false ||
      row.sandbox_ok === false ||
      health.sandboxOk === false ||
      health.sandbox_ok === false ||
      sandbox.ok === false ||
      sandbox.available === false
    );
  };
  const offline = rows.filter(isOffline).length;
  const degraded = rows.filter((row) => !isOffline(row) && isDegraded(row)).length;
  const hasSandbox = (row) => {
    const health = healthOf(row);
    const sandbox = sandboxInfo(row);
    return (
      row.sandboxed === true ||
      row.sandbox === true ||
      row.kind === 'sandbox' ||
      (Array.isArray(row.capabilities) && row.capabilities.includes('sandbox')) ||
      health.sandbox === true ||
      health.sandboxed === true ||
      health.sandboxOk === true ||
      health.sandbox_ok === true ||
      sandbox.ok === true ||
      sandbox.available === true ||
      sandbox.enabled === true
    );
  };
  const sandboxed = rows.filter(hasSandbox).length;
  const healthy = Math.max(0, rows.length - offline - degraded);
  return {
    ...emptyRunnerHealth(),
    total: rows.length,
    healthy,
    degraded,
    offline,
    sandboxed,
    available: true,
    nodesAvailable: true,
    registeredNodes: rows.length,
    activeNodes: healthy,
    staleNodes: offline,
    drainingNodes: degraded,
    issueCount: offline + degraded,
    label: rows.length ? plural(rows.length, 'runner') : 'No runner data',
  };
}

/** Cross-tenant health for L2, tolerant of both current camelCase and raw D1 snake_case rows. */
export function summarizeFactoryOpsHealth(raw) {
  const failingAutomations = listOf(raw?.failingAutomations).map(normalizeFailingAutomation).filter(Boolean);
  const unhealthyConnectors = listOf(raw?.unhealthyConnectors).map(normalizeConnectorHealth).filter(Boolean);
  const openBreakers = listOf(raw?.openBreakers).map(normalizeOpenBreaker).filter(Boolean);
  const deadLetterEvents = listOf(raw?.deadLetterEvents).map(normalizeDeadLetterEvent).filter(Boolean);
  const budgetAlerts = budgetRows(raw).map(normalizeBudgetAlert).filter(Boolean);
  const runnerHealth = summarizeRunnerHealth(first(raw?.runnerHealth, raw?.runnerSandboxHealth, raw?.runners, raw?.nodes, null));
  const review = raw?.reviewQueue ?? {};
  const reviewQueue = {
    ticketsInReview: number(first(review.ticketsInReview, review.tickets_in_review, 0)),
    pendingWrites: number(first(review.pendingWrites, review.pending_writes, 0)),
    pausedAutomations: number(first(review.pausedAutomations, review.paused_automations, 0)),
  };

  const totalAlerts =
    failingAutomations.length + unhealthyConnectors.length + openBreakers.length + deadLetterEvents.length + budgetAlerts.length + runnerHealth.issueCount;

  return {
    checkedAt: raw?.checkedAt ?? raw?.checked_at ?? null,
    totalAlerts,
    tone: totalAlerts > 0 ? 'bad' : 'ok',
    failingAutomations,
    unhealthyConnectors,
    openBreakers,
    deadLetterEvents,
    budgetAlerts,
    runnerHealth,
    reviewQueue,
  };
}

function normalizeCanaryResult(row) {
  if (!row || typeof row !== 'object') return null;
  const data = row.data && typeof row.data === 'object' ? row.data : {};
  const ok = Boolean(first(row.pass, row.ok, row.healthy, !row.error));
  return {
    artifactId: String(first(row.artifactId, row.artifact_id, row.id, '')),
    tenantId: String(first(row.tenantId, row.tenant_id, '')),
    slug: String(first(row.slug, row.name, row.artifactId, row.artifact_id, row.id, 'app')),
    pass: ok,
    error: first(row.error, ''),
    runtimeBound: first(row.runtimeBound, row.runtime_bound, data.runtimeBound, data.runtime_bound, null) === null
      ? null
      : Boolean(first(row.runtimeBound, row.runtime_bound, data.runtimeBound, data.runtime_bound)),
    durationMs: number(first(row.durationMs, row.duration_ms, 0)),
  };
}

/** Structured L1 chassis canary report: per-app result, pass/fail counts, and runtime binding readiness. */
export function summarizeChassisCanary(raw) {
  const direct = first(raw?.results, raw?.apps, raw?.checks, null);
  const failures = listOf(raw?.failures).map((row) => normalizeCanaryResult({ ...row, pass: false })).filter(Boolean);
  const results = Array.isArray(direct)
    ? direct.map(normalizeCanaryResult).filter(Boolean)
    : failures;
  const checkedCount = number(first(raw?.checkedCount, raw?.checked_count, results.length));
  const failureCount = number(first(raw?.failureCount, raw?.failure_count, failures.length || results.filter((row) => !row.pass).length));
  const runtimeBoundActive = Boolean(
    first(raw?.runtimeBound, raw?.runtime_bound, results.length ? results.some((row) => row.runtimeBound) : false),
  );
  const rows = results.map((row) => ({ ...row, runtimeBound: row.runtimeBound ?? runtimeBoundActive }));
  return {
    pass: Boolean(first(raw?.pass, failureCount === 0)),
    targetChassisVersion: first(raw?.targetChassisVersion, raw?.target_chassis_version, 'latest'),
    checkedCount,
    failureCount,
    passedCount: Math.max(0, checkedCount - failureCount),
    failures: failures.map((row) => ({ ...row, runtimeBound: row.runtimeBound ?? runtimeBoundActive })),
    results: rows,
    runtimeBoundActive,
  };
}
