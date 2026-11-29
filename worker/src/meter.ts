/*
 * Phase 1 Track 1D (P10, I1-I4): the attribution meter, serving vs
 * variable-cost budgets, and the 3-way circuit breakers.
 *
 * I1 — every metered operation lands in `meter_events` attributed to its
 *      scope tree (tenant -> project -> change -> automation) and principal.
 * I2 — spend splits into two classes: `serving` (deterministic compute that
 *      keeps released apps answering traffic) and `variable` (model tokens,
 *      connector calls, human review, build compute). A variable-class budget
 *      can never pause serving traffic; an `all` budget spans both.
 * I3 — three independent circuit breakers: cycle count, repeated failure and
 *      spend velocity (the last catches runaway *successful* loops).
 * I4 — platform-caused failures are recorded for audit but are never
 *      billable to the client.
 */

import { now, randomToken, type Env } from './shared.ts';

export type MeterCategory =
  | 'serving_compute'
  | 'model_tokens'
  | 'connector_call'
  | 'human_review'
  | 'build_compute';
export type CostClass = 'serving' | 'variable' | 'all';
export type ScopeType = 'tenant' | 'project' | 'change' | 'automation';
export type BudgetAction = 'pause' | 'require_approval' | 'notify';
export type BudgetPeriod = 'monthly' | 'daily' | 'total';
export type TripKind = 'cycle_count' | 'repeated_failure' | 'spend_velocity';

/** I2: only `serving_compute` is serving-class spend; everything else is variable. */
export function costClassFor(category: MeterCategory): 'serving' | 'variable' {
  return category === 'serving_compute' ? 'serving' : 'variable';
}

const SCOPE_COLUMN: Record<ScopeType, string> = {
  tenant: 'tenant_id',
  project: 'project_id',
  change: 'change_id',
  automation: 'automation_id',
};

interface SqlRow {
  [key: string]: unknown;
}

async function firstRow(env: Env, sql: string, params: (string | number | null)[]): Promise<SqlRow | null> {
  return (await env.DB.prepare(sql).bind(...params).first()) as SqlRow | null;
}

async function allRows(env: Env, sql: string, params: (string | number | null)[]): Promise<SqlRow[]> {
  const out = (await env.DB.prepare(sql).bind(...params).all()) as { results?: SqlRow[] };
  return out.results ?? [];
}

/* ================================ I1 / I4: ledger ================================ */

export interface MeterEventInput {
  tenantId: string;
  projectId?: string;
  changeId?: string;
  automationId?: string;
  runId?: number;
  principalId?: string;
  category: MeterCategory;
  units?: number;
  costMicroUsd?: number;
  /** I4: platform-caused failures are audited but never billed to the client. */
  platformFault?: boolean;
  createdAt?: number;
}

export async function recordMeterEvent(env: Env, input: MeterEventInput): Promise<void> {
  const platformFault = input.platformFault === true;
  await env.DB.prepare(
    `INSERT INTO meter_events
       (tenant_id, project_id, change_id, automation_id, run_id, principal_id,
        category, units, cost_micro_usd, billable, platform_fault, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      input.tenantId,
      input.projectId ?? null,
      input.changeId ?? null,
      input.automationId ?? null,
      input.runId ?? null,
      input.principalId ?? null,
      input.category,
      input.units ?? 0,
      Math.round(input.costMicroUsd ?? 0),
      platformFault ? 0 : 1,
      platformFault ? 1 : 0,
      input.createdAt ?? now(),
    )
    .run();
}

/**
 * Billable spend at one scope node, in whole cents rounded up from micro-USD.
 * Only `billable = 1 AND platform_fault = 0` rows count (I4).
 */
export async function summarizeSpendCents(
  env: Env,
  args: { scopeType: ScopeType; scopeId: string; costClass: CostClass; sinceUnix?: number },
): Promise<number> {
  const where = [`${SCOPE_COLUMN[args.scopeType]} = ?`, 'billable = 1', 'platform_fault = 0'];
  const params: (string | number)[] = [args.scopeId];
  if (args.costClass === 'serving') where.push(`category = 'serving_compute'`);
  else if (args.costClass === 'variable') where.push(`category != 'serving_compute'`);
  if (args.sinceUnix != null) {
    where.push('created_at >= ?');
    params.push(args.sinceUnix);
  }
  const row = await firstRow(
    env,
    `SELECT COALESCE(SUM(cost_micro_usd), 0) AS micro FROM meter_events WHERE ${where.join(' AND ')}`,
    params,
  );
  return Math.ceil(Number(row?.micro ?? 0) / 10000);
}

/* ================================ I2: budgets ================================ */

export interface BudgetPolicyInput {
  id?: string;
  scopeType: ScopeType;
  scopeId: string;
  costClass: CostClass;
  period: BudgetPeriod;
  limitCents: number;
  onLimit: BudgetAction;
  enabled?: boolean;
}

export async function upsertBudgetPolicy(env: Env, input: BudgetPolicyInput): Promise<string> {
  const id = input.id ?? randomToken();
  const t = now();
  await env.DB.prepare(
    `INSERT INTO budget_policies
       (id, scope_type, scope_id, cost_class, period, limit_cents, on_limit, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       scope_type = excluded.scope_type,
       scope_id = excluded.scope_id,
       cost_class = excluded.cost_class,
       period = excluded.period,
       limit_cents = excluded.limit_cents,
       on_limit = excluded.on_limit,
       enabled = excluded.enabled,
       updated_at = excluded.updated_at`,
  )
    .bind(
      id,
      input.scopeType,
      input.scopeId,
      input.costClass,
      input.period,
      Math.round(input.limitCents),
      input.onLimit,
      input.enabled === false ? 0 : 1,
      t,
      t,
    )
    .run();
  return id;
}

export interface BudgetBreach {
  scopeType: ScopeType;
  scopeId: string;
  costClass: CostClass;
  spentCents: number;
  limitCents: number;
  onLimit: BudgetAction;
}

export interface BudgetDecision {
  allowed: boolean;
  action: 'allow' | BudgetAction;
  breached?: BudgetBreach;
}

interface PolicyRow {
  scope_type: string;
  scope_id: string;
  cost_class: string;
  period: string;
  limit_cents: number;
  on_limit: string;
}

/** Unix second where the current budget period started (UTC), or none for `total`. */
function periodStart(period: string, tSec: number): number | undefined {
  if (period === 'total') return undefined;
  const d = new Date(tSec * 1000);
  if (period === 'daily') return Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) / 1000);
  return Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000);
}

const ACTION_SEVERITY: Record<BudgetAction, number> = { pause: 3, require_approval: 2, notify: 1 };

/**
 * I2 check for one metered operation. The operation's cost class decides which
 * policies apply: a `variable` (or `all`) policy can gate model tokens and
 * connector calls, but a `serving_compute` op only answers to `serving`/`all`
 * policies — released apps keep serving deterministic traffic even when the
 * whole variable budget is spent.
 */
export async function evaluateBudget(
  env: Env,
  args: {
    tenantId: string;
    projectId?: string;
    changeId?: string;
    automationId?: string;
    category: MeterCategory;
    nowSec?: number;
  },
): Promise<BudgetDecision> {
  const opClass = costClassFor(args.category);
  const t = args.nowSec ?? now();

  const nodes: { scopeType: ScopeType; scopeId: string }[] = [{ scopeType: 'tenant', scopeId: args.tenantId }];
  if (args.projectId) nodes.push({ scopeType: 'project', scopeId: args.projectId });
  if (args.changeId) nodes.push({ scopeType: 'change', scopeId: args.changeId });
  if (args.automationId) nodes.push({ scopeType: 'automation', scopeId: args.automationId });

  const nodeCond = nodes.map(() => '(scope_type = ? AND scope_id = ?)').join(' OR ');
  const policies = (await allRows(
    env,
    `SELECT scope_type, scope_id, cost_class, period, limit_cents, on_limit
       FROM budget_policies
      WHERE enabled = 1 AND (cost_class = ? OR cost_class = 'all') AND (${nodeCond})`,
    [opClass, ...nodes.flatMap((n) => [n.scopeType, n.scopeId])],
  )) as unknown as PolicyRow[];

  /*
   * v1 bridge: a project's legacy `monthly_budget_cents` acts as an implicit
   * monthly variable `pause` policy — unless an explicit monthly policy that
   * already covers variable spend exists on that project node.
   */
  if (args.projectId) {
    const explicitMonthlyVariable = policies.some(
      (p) =>
        p.scope_type === 'project' &&
        p.scope_id === args.projectId &&
        p.period === 'monthly' &&
        (p.cost_class === 'variable' || p.cost_class === 'all'),
    );
    if (!explicitMonthlyVariable) {
      const project = await firstRow(env, `SELECT monthly_budget_cents FROM projects WHERE id = ?`, [args.projectId]);
      const legacyLimit = Number(project?.monthly_budget_cents ?? 0);
      if (legacyLimit > 0 && (opClass === 'variable' || opClass === 'serving')) {
        policies.push({
          scope_type: 'project',
          scope_id: args.projectId,
          cost_class: 'variable',
          period: 'monthly',
          limit_cents: legacyLimit,
          on_limit: 'pause',
        });
      }
    }
  }

  let best: BudgetBreach | null = null;
  for (const policy of policies) {
    // A variable-only policy never gates a serving-class op (I2) — the query
    // already filtered, this is the belt-and-suspenders guarantee.
    if (policy.cost_class !== 'all' && policy.cost_class !== opClass) continue;
    const spentCents = await summarizeSpendCents(env, {
      scopeType: policy.scope_type as ScopeType,
      scopeId: policy.scope_id,
      costClass: policy.cost_class as CostClass,
      sinceUnix: periodStart(policy.period, t),
    });
    if (spentCents < policy.limit_cents) continue;
    const breach: BudgetBreach = {
      scopeType: policy.scope_type as ScopeType,
      scopeId: policy.scope_id,
      costClass: policy.cost_class as CostClass,
      spentCents,
      limitCents: policy.limit_cents,
      onLimit: policy.on_limit as BudgetAction,
    };
    if (!best || ACTION_SEVERITY[breach.onLimit] > ACTION_SEVERITY[best.onLimit]) best = breach;
  }

  if (!best) return { allowed: true, action: 'allow' };
  if (best.onLimit === 'notify') return { allowed: true, action: 'notify', breached: best };
  return { allowed: false, action: best.onLimit, breached: best };
}

/* ================================ I3: circuit breakers ================================ */

export interface BreakerState {
  scopeType: ScopeType;
  scopeId: string;
  trippedAt: number;
  tripKind: TripKind;
  reason: string;
}

/** The active (unreset) trip on a scope node, or null. */
export async function getBreakerState(env: Env, scopeType: ScopeType, scopeId: string): Promise<BreakerState | null> {
  const row = await firstRow(
    env,
    `SELECT scope_type, scope_id, tripped_at, trip_kind, reason
       FROM breaker_states
      WHERE scope_type = ? AND scope_id = ? AND reset_at IS NULL`,
    [scopeType, scopeId],
  );
  if (!row) return null;
  return {
    scopeType: row.scope_type as ScopeType,
    scopeId: String(row.scope_id),
    trippedAt: Number(row.tripped_at),
    tripKind: row.trip_kind as TripKind,
    reason: String(row.reason),
  };
}

/** A person (or the platform) clears the active trip; the node may run again. */
export async function resetBreaker(env: Env, scopeType: ScopeType, scopeId: string, actorId: string): Promise<void> {
  await env.DB.prepare(
    `UPDATE breaker_states SET reset_by = ?, reset_at = ?
      WHERE scope_type = ? AND scope_id = ? AND reset_at IS NULL`,
  )
    .bind(actorId, now(), scopeType, scopeId)
    .run();
}

export interface BreakerDecision {
  tripped: boolean;
  tripKind?: TripKind;
  reason?: string;
}

/**
 * I3 — three independent trip conditions, checked in order once the node has
 * no active trip: cycle count, consecutive failures, and billable variable
 * spend velocity over the trailing hour (the runaway-successful-loop guard).
 * A trip is persisted to `breaker_states` and stands until `resetBreaker`.
 */
export async function evaluateBreakers(
  env: Env,
  args: {
    scopeType: ScopeType;
    scopeId: string;
    cycleCount?: number;
    consecutiveFailures?: number;
    maxCycles?: number;
    maxConsecutiveFailures?: number;
    maxVelocityCentsPerHour?: number;
    nowSec?: number;
  },
): Promise<BreakerDecision> {
  const existing = await getBreakerState(env, args.scopeType, args.scopeId);
  if (existing) return { tripped: true, tripKind: existing.tripKind, reason: existing.reason };

  const t = args.nowSec ?? now();
  let tripKind: TripKind | null = null;
  let reason: string | undefined;

  if (args.maxCycles != null && (args.cycleCount ?? 0) >= args.maxCycles) {
    tripKind = 'cycle_count';
    reason = `cycle count ${args.cycleCount ?? 0} reached limit ${args.maxCycles}`;
  } else if (args.maxConsecutiveFailures != null && (args.consecutiveFailures ?? 0) >= args.maxConsecutiveFailures) {
    tripKind = 'repeated_failure';
    reason = `consecutive failures ${args.consecutiveFailures ?? 0} reached limit ${args.maxConsecutiveFailures}`;
  } else if (args.maxVelocityCentsPerHour != null) {
    const spentLastHourCents = await summarizeSpendCents(env, {
      scopeType: args.scopeType,
      scopeId: args.scopeId,
      costClass: 'variable',
      sinceUnix: t - 3600,
    });
    if (spentLastHourCents >= args.maxVelocityCentsPerHour) {
      tripKind = 'spend_velocity';
      reason = `variable spend ${spentLastHourCents}c in the last hour reached limit ${args.maxVelocityCentsPerHour}c/h`;
    }
  }

  if (!tripKind) return { tripped: false };

  await env.DB.prepare(
    `INSERT INTO breaker_states (scope_type, scope_id, tripped_at, trip_kind, reason, reset_by, reset_at)
     VALUES (?, ?, ?, ?, ?, NULL, NULL)
     ON CONFLICT(scope_type, scope_id) DO UPDATE SET
       tripped_at = excluded.tripped_at,
       trip_kind = excluded.trip_kind,
       reason = excluded.reason,
       reset_by = NULL,
       reset_at = NULL`,
  )
    .bind(args.scopeType, args.scopeId, t, tripKind, reason)
    .run();
  return { tripped: true, tripKind, reason };
}
