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
  const source = raw ?? {};
  const direct = first(source.budgetAlerts, source.budgetHits, source.budgets, []);
  if (Array.isArray(direct)) return direct;
  const nested = direct ?? {};
  if (Array.isArray(nested.alerts)) return nested.alerts;
  if (Array.isArray(nested.hits)) return nested.hits;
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

const healthOf = (row) => (row.health && typeof row.health === 'object' ? row.health : {});
const sandboxInfo = (row) => {
  const raw = healthOf(row).sandbox;
  return raw && typeof raw === 'object' ? raw : {};
};
const rowStatus = (row) => String(row.status ?? row.state ?? '').toLowerCase();
const OFFLINE_STATES = new Set(['offline', 'down', 'stale', 'dead']);
const DEGRADED_STATES = new Set(['degraded', 'busy', 'warning', 'error']);

const isOffline = (row) => row.online === false || OFFLINE_STATES.has(rowStatus(row));

const isDegraded = (row) => {
  const health = healthOf(row);
  const sandbox = sandboxInfo(row);
  const sandboxBad = [row.sandboxOk, row.sandbox_ok, health.sandboxOk, health.sandbox_ok, sandbox.ok, sandbox.available].some(
    (flag) => flag === false,
  );
  return row.draining === true || DEGRADED_STATES.has(rowStatus(row)) || sandboxBad;
};

const hasSandbox = (row) => {
  const health = healthOf(row);
  const sandbox = sandboxInfo(row);
  const direct =
    row.sandboxed === true ||
    row.sandbox === true ||
    row.kind === 'sandbox' ||
    (Array.isArray(row.capabilities) && row.capabilities.includes('sandbox'));
  const flagged = [health.sandbox, health.sandboxed, health.sandboxOk, health.sandbox_ok, sandbox.ok, sandbox.available, sandbox.enabled].some(
    (flag) => flag === true,
  );
  return direct || flagged;
};

/** The node counts an ops-health runner summary carries under several field spellings. */
const runnerNodeCounts = (input, nodeGroup) => {
  const registered = number(first(input.registeredNodes, input.registered_nodes, nodeGroup.registered, input.total, input.count, 0));
  const active = number(first(input.activeNodes, input.active_nodes, nodeGroup.active, input.healthy, input.online, input.ok, 0));
  const nestedStale = Object.keys(nodeGroup).length ? Math.max(0, registered - active) : 0;
  const stale = number(first(input.staleNodes, input.stale_nodes, nodeGroup.stale, input.offline, input.down, input.stale, nestedStale));
  const draining = number(first(input.drainingNodes, input.draining_nodes, nodeGroup.draining, input.draining, input.degraded, input.busy, input.warning, 0));
  return { registered, active, stale, draining };
};

/** The ntk token counts an ops-health runner summary carries under several field spellings. */
const runnerTokenCounts = (input, tokenGroup) => ({
  total: number(first(input.totalTokens, input.total_tokens, tokenGroup.total, 0)),
  active: number(first(input.activeNtkTokens, input.active_ntk_tokens, input.activeNodeTokens, input.active_node_tokens, tokenGroup.active, 0)),
  expired: number(first(input.expiredTokens, input.expired_tokens, tokenGroup.expired, 0)),
  revoked: number(first(input.revokedTokens, input.revoked_tokens, tokenGroup.revoked, 0)),
});

const objectGroup = (value) => (value && typeof value === 'object' ? value : {});

/** Runner health from an ops-health summary object (camelCase or snake_case fields). */
function summarizeRunnerSummary(input) {
  const nodeGroup = objectGroup(input.nodes);
  const tokenGroup = objectGroup(input.tokens);
  const counts = runnerNodeCounts(input, nodeGroup);
  const tokens = runnerTokenCounts(input, tokenGroup);
  const total = counts.registered || number(first(input.total, input.count, 0));
  const healthy = Math.max(0, counts.active || Math.max(0, total - counts.stale - counts.draining));
  const degraded = counts.draining || number(first(input.degraded, input.busy, input.warning, 0));
  const offline = counts.stale || number(first(input.offline, input.down, input.stale, 0));
  const sandboxed = number(first(input.sandboxed, input.sandboxCount, input.sandbox_count, input.isolated, 0));
  const issueCount = number(first(input.issueCount, input.issue_count, input.issues, degraded + offline));
  return {
    total,
    healthy,
    degraded,
    offline,
    sandboxed,
    registeredNodes: counts.registered || total,
    activeNodes: counts.active || healthy,
    staleNodes: offline,
    drainingNodes: degraded,
    totalTokens: tokens.total,
    activeTokens: tokens.active,
    activeNtkTokens: tokens.active,
    expiredTokens: tokens.expired,
    revokedTokens: tokens.revoked,
    available: Boolean(first(input.available, true)),
    nodesAvailable: Boolean(first(input.nodesAvailable, input.nodes_available, true)),
    tokensAvailable: Boolean(first(input.tokensAvailable, input.tokens_available, true)),
    issueCount,
    label: total ? plural(total, 'runner') : 'No runner data',
  };
}

/** Runner health counted from a raw node list. */
function summarizeRunnerRows(rows) {
  const offline = rows.filter(isOffline).length;
  const degraded = rows.filter((row) => !isOffline(row) && isDegraded(row)).length;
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

/** Normalize either an ops-health runner summary object or a raw node list. */
export function summarizeRunnerHealth(input) {
  if (!input) return emptyRunnerHealth();
  if (!Array.isArray(input) && typeof input === 'object') {
    if (Array.isArray(input.nodes)) return summarizeRunnerHealth(input.nodes);
    return summarizeRunnerSummary(input);
  }
  return summarizeRunnerRows(listOf(input));
}

const reviewQueueOf = (review) => {
  const source = review ?? {};
  return {
    ticketsInReview: number(first(source.ticketsInReview, source.tickets_in_review, 0)),
    pendingWrites: number(first(source.pendingWrites, source.pending_writes, 0)),
    pausedAutomations: number(first(source.pausedAutomations, source.paused_automations, 0)),
  };
};

/** Cross-tenant health for L2, tolerant of both current camelCase and raw D1 snake_case rows. */
export function summarizeFactoryOpsHealth(raw) {
  const source = raw ?? {};
  const failingAutomations = listOf(source.failingAutomations).map(normalizeFailingAutomation).filter(Boolean);
  const unhealthyConnectors = listOf(source.unhealthyConnectors).map(normalizeConnectorHealth).filter(Boolean);
  const openBreakers = listOf(source.openBreakers).map(normalizeOpenBreaker).filter(Boolean);
  const deadLetterEvents = listOf(source.deadLetterEvents).map(normalizeDeadLetterEvent).filter(Boolean);
  const budgetAlerts = budgetRows(source).map(normalizeBudgetAlert).filter(Boolean);
  const runnerHealth = summarizeRunnerHealth(first(source.runnerHealth, source.runnerSandboxHealth, source.runners, source.nodes, null));
  const reviewQueue = reviewQueueOf(source.reviewQueue);

  const totalAlerts =
    failingAutomations.length + unhealthyConnectors.length + openBreakers.length + deadLetterEvents.length + budgetAlerts.length + runnerHealth.issueCount;

  return {
    checkedAt: source.checkedAt ?? source.checked_at ?? null,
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
  const source = raw ?? {};
  const direct = first(source.results, source.apps, source.checks, null);
  const failures = listOf(source.failures).map((row) => normalizeCanaryResult({ ...row, pass: false })).filter(Boolean);
  const results = Array.isArray(direct)
    ? direct.map(normalizeCanaryResult).filter(Boolean)
    : failures;
  const checkedCount = number(first(source.checkedCount, source.checked_count, results.length));
  const failureCount = number(first(source.failureCount, source.failure_count, failures.length || results.filter((row) => !row.pass).length));
  const runtimeBoundActive = Boolean(
    first(source.runtimeBound, source.runtime_bound, results.length ? results.some((row) => row.runtimeBound) : false),
  );
  const bound = (row) => ({ ...row, runtimeBound: row.runtimeBound ?? runtimeBoundActive });
  return {
    pass: Boolean(first(source.pass, failureCount === 0)),
    targetChassisVersion: first(source.targetChassisVersion, source.target_chassis_version, 'latest'),
    checkedCount,
    failureCount,
    passedCount: Math.max(0, checkedCount - failureCount),
    failures: failures.map(bound),
    results: results.map(bound),
    runtimeBoundActive,
  };
}
