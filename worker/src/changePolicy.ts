/*
 * Unified change decision journal & configurable review policy router.
 *
 * `change_journal` is an append-only audit log keyed by entity: every
 * proposal, approval, build, verification, review, release, halt or routing
 * decision is a new row. There is deliberately no update or delete helper —
 * history is never rewritten, only appended to.
 *
 * `review_policies` holds tenant- and project-scoped routing rules. Project
 * rules merge ahead of tenant rules, ahead of the conservative
 * DEFAULT_REVIEW_RULES backstop that is always appended so a scope can add
 * rules but never remove the safety net.
 *
 * The evaluator is pure and deterministic: the enabled rule with the lowest
 * priority number whose conditions all match the change facts wins.
 *
 * Hard safety guardrail: no policy may auto-release a change that touched
 * protected paths, adds grants, failed verification or independent review,
 * or is still only proposed. A configured auto_release route is escalated in
 * that case — safety can never be configured away.
 */
import { now, randomToken, type Env } from './shared.ts';

export type JournalEntityType = 'ticket' | 'artifact' | 'automation' | 'connector' | 'context' | 'grant';
export type JournalActorType = 'human' | 'agent' | 'verifier' | 'automation' | 'system';
export type ReviewRoute = 'auto_release' | 'owner_approval' | 'operator_review' | 'both';
export type ArtifactMode = 'portal_app' | 'external_target' | 'automation' | 'connector' | 'context' | 'grant';

/** The facts about one change the policy conditions are evaluated against. */
export interface ChangeFacts {
  artifactMode: ArtifactMode;
  touchedProtectedPaths: boolean;
  addsGrants: boolean;
  estimatedCostCents: number;
  verifiersPassed: boolean;
  independentReviewPassed: boolean;
  /** Whether the reviewer was cross-family. Undefined falls back to independentReviewPassed for older callers. */
  independentReview?: boolean;
  /** Whether this change class requires cross-family review before release. */
  requiresIndependentReview?: boolean;
  requesterRole: string;
  isProposed: boolean;
}

/**
 * A rule's match criteria. Every specified field must match the facts;
 * unspecified fields match anything.
 */
export interface PolicyConditions {
  artifactModes?: ArtifactMode[];
  touchedProtectedPaths?: boolean;
  addsGrants?: boolean;
  maxCostCents?: number;
  minCostCents?: number;
  verifiersPassed?: boolean;
  independentReviewPassed?: boolean;
  independentReview?: boolean;
  requiresIndependentReview?: boolean;
  requesterRoles?: string[];
  isProposed?: boolean;
}

export interface ReviewPolicyRule {
  id: string;
  priority: number;
  name: string;
  conditions: PolicyConditions;
  route: ReviewRoute;
  enabled: boolean;
}

export interface PolicyDecision {
  route: ReviewRoute;
  matchedRuleId: string | null;
  matchedRuleName: string;
  /** True when the guardrail escalated a configured auto_release route. */
  safetyOverride: boolean;
  /** Stable machine-readable reason when a hard guardrail decided the route. */
  reasonCode?: string;
  reason: string;
}

export interface JournalEntry {
  id: number;
  tenantId: string | null;
  entityType: JournalEntityType;
  entityId: string;
  event: string;
  actorType: JournalActorType;
  actorId: string | null;
  payload: Record<string, unknown>;
  createdAt: number;
}

/**
 * Conservative defaults — the backstop every scope evaluates after its own
 * rules. Anything risky needs a human; a normal change still needs the owner.
 */
export const DEFAULT_REVIEW_RULES: ReviewPolicyRule[] = [
  {
    id: 'default:protected-paths',
    priority: 10,
    name: 'Protected paths require owner and operator review',
    conditions: { touchedProtectedPaths: true },
    route: 'both',
    enabled: true,
  },
  {
    id: 'default:adds-grants',
    priority: 20,
    name: 'New grants require owner and operator review',
    conditions: { addsGrants: true },
    route: 'both',
    enabled: true,
  },
  {
    id: 'default:verifiers-failed',
    priority: 30,
    name: 'Failed verifiers require operator review',
    conditions: { verifiersPassed: false },
    route: 'operator_review',
    enabled: true,
  },
  {
    id: 'default:independent-review-failed',
    priority: 40,
    name: 'Failed independent review requires operator review',
    conditions: { independentReviewPassed: false },
    route: 'operator_review',
    enabled: true,
  },
  {
    id: 'default:proposal',
    priority: 50,
    name: 'Proposals require owner approval',
    conditions: { isProposed: true },
    route: 'owner_approval',
    enabled: true,
  },
  {
    id: 'default:catch-all',
    priority: 100,
    name: 'Every change requires owner approval',
    conditions: {},
    route: 'owner_approval',
    enabled: true,
  },
];

/** Every specified condition must hold; unspecified fields match anything. */
function matchesConditions(conditions: PolicyConditions, facts: ChangeFacts): boolean {
  if (conditions.artifactModes !== undefined && !conditions.artifactModes.includes(facts.artifactMode)) return false;
  if (conditions.touchedProtectedPaths !== undefined && conditions.touchedProtectedPaths !== facts.touchedProtectedPaths) return false;
  if (conditions.addsGrants !== undefined && conditions.addsGrants !== facts.addsGrants) return false;
  if (conditions.maxCostCents !== undefined && facts.estimatedCostCents > conditions.maxCostCents) return false;
  if (conditions.minCostCents !== undefined && facts.estimatedCostCents < conditions.minCostCents) return false;
  if (conditions.verifiersPassed !== undefined && conditions.verifiersPassed !== facts.verifiersPassed) return false;
  if (conditions.independentReviewPassed !== undefined && conditions.independentReviewPassed !== facts.independentReviewPassed) return false;
  if (conditions.independentReview !== undefined && conditions.independentReview !== (facts.independentReview ?? facts.independentReviewPassed)) return false;
  if (conditions.requiresIndependentReview !== undefined && conditions.requiresIndependentReview !== facts.requiresIndependentReview) return false;
  if (conditions.requesterRoles !== undefined && !conditions.requesterRoles.includes(facts.requesterRole)) return false;
  if (conditions.isProposed !== undefined && conditions.isProposed !== facts.isProposed) return false;
  return true;
}

/**
 * Pure, deterministic policy evaluation: the enabled rule with the lowest
 * priority number whose conditions all match wins. Sort is stable, so rules
 * passed project-first keep that precedence on priority ties.
 *
 * Safety guardrail: a matched auto_release route is escalated to 'both' when
 * protected paths or grants are involved, to 'operator_review' when
 * verifiers or independent review failed, and to 'owner_approval' when the
 * change is only proposed. With no matching rule at all the result fails
 * safe to 'owner_approval' ('both' for protected paths or grants).
 */
export function evaluateReviewPolicy(rules: ReviewPolicyRule[], facts: ChangeFacts): PolicyDecision {
  const sorted = [...rules].filter((rule) => rule.enabled).sort((a, b) => a.priority - b.priority);
  const matched = sorted.find((rule) => matchesConditions(rule.conditions, facts));

  if (!matched) {
    if (facts.touchedProtectedPaths || facts.addsGrants) {
      return {
        route: 'both',
        matchedRuleId: null,
        matchedRuleName: 'fail-safe',
        safetyOverride: true,
        reason: 'No enabled policy rule matched and the change touches protected paths or adds grants; failing safe to owner and operator review.',
      };
    }
    return {
      route: 'owner_approval',
      matchedRuleId: null,
      matchedRuleName: 'fail-safe',
      safetyOverride: false,
      reason: 'No enabled policy rule matched; failing safe to owner approval.',
    };
  }

  if (matched.route !== 'auto_release') {
    return {
      route: matched.route,
      matchedRuleId: matched.id,
      matchedRuleName: matched.name,
      safetyOverride: false,
      reason: `Matched rule "${matched.name}" (priority ${matched.priority}).`,
    };
  }

  if (facts.touchedProtectedPaths || facts.addsGrants) {
    const violations = [
      facts.touchedProtectedPaths ? 'protected paths were touched' : '',
      facts.addsGrants ? 'the change adds grants' : '',
    ].filter(Boolean);
    return {
      route: 'both',
      matchedRuleId: matched.id,
      matchedRuleName: matched.name,
      safetyOverride: true,
      reason: `Rule "${matched.name}" routes to auto_release, but ${violations.join(' and ')}; overridden to owner and operator review.`,
    };
  }
  // E5 hard gate: auto-release always requires evidence that an independent
  // cross-family reviewer saw the diff. A same-family reviewer, a missing
  // reviewer, or older callers that only say the independent check failed all
  // fail closed here; no configured policy can waive it.
  const independentReview = facts.independentReview ?? facts.independentReviewPassed;
  if (independentReview === false) {
    return {
      route: 'operator_review',
      matchedRuleId: matched.id,
      matchedRuleName: matched.name,
      safetyOverride: true,
      reasonCode: 'independent_review_required',
      reason: `Rule "${matched.name}" routes to auto_release, but independent_review_required: independent review did not pass or was not cross-family; overridden to operator review.`,
    };
  }
  if (!facts.verifiersPassed || !facts.independentReviewPassed) {
    const violations = [
      facts.verifiersPassed ? '' : 'verifiers did not pass',
      facts.independentReviewPassed ? '' : 'independent review did not pass',
    ].filter(Boolean);
    return {
      route: 'operator_review',
      matchedRuleId: matched.id,
      matchedRuleName: matched.name,
      safetyOverride: true,
      reason: `Rule "${matched.name}" routes to auto_release, but ${violations.join(' and ')}; overridden to operator review.`,
    };
  }
  if (facts.isProposed) {
    return {
      route: 'owner_approval',
      matchedRuleId: matched.id,
      matchedRuleName: matched.name,
      safetyOverride: true,
      reason: `Rule "${matched.name}" routes to auto_release, but the change is only proposed; overridden to owner approval.`,
    };
  }

  return {
    route: 'auto_release',
    matchedRuleId: matched.id,
    matchedRuleName: matched.name,
    safetyOverride: false,
    reason: `Matched rule "${matched.name}" (priority ${matched.priority}).`,
  };
}

interface PolicyRow {
  id: string;
  priority: number;
  name: string;
  conditions_json: string;
  route: ReviewRoute;
  enabled: number;
}

function parseConditions(raw: string | null | undefined): PolicyConditions {
  try {
    const parsed: unknown = JSON.parse(raw ?? '{}');
    return parsed && typeof parsed === 'object' ? (parsed as PolicyConditions) : {};
  } catch {
    return {};
  }
}

function rowToRule(row: PolicyRow): ReviewPolicyRule {
  return {
    id: row.id,
    priority: row.priority,
    name: row.name,
    conditions: parseConditions(row.conditions_json),
    route: row.route,
    enabled: row.enabled !== 0,
  };
}

const POLICY_COLUMNS = 'id, priority, name, conditions_json, route, enabled';

/** Insert a tenant- or project-scoped review rule; returns the stored rule. */
export async function saveReviewPolicy(
  env: Pick<Env, 'DB'>,
  input: {
    tenantId?: string | null;
    projectId?: string | null;
    priority: number;
    name: string;
    conditions: PolicyConditions;
    route: ReviewRoute;
    enabled?: boolean;
  },
): Promise<ReviewPolicyRule> {
  const id = `rp_${randomToken()}`;
  const ts = now();
  const enabled = input.enabled ?? true;
  await env.DB.prepare(
    `INSERT INTO review_policies (id, tenant_id, project_id, priority, name, conditions_json, route, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    id,
    input.tenantId ?? null,
    input.projectId ?? null,
    input.priority,
    input.name,
    JSON.stringify(input.conditions ?? {}),
    input.route,
    enabled ? 1 : 0,
    ts,
    ts,
  ).run();
  return { id, priority: input.priority, name: input.name, conditions: input.conditions ?? {}, route: input.route, enabled };
}

/**
 * Effective rule set for a change: project-scoped rules first, then
 * tenant-scoped rules (rules bound to a different project are invisible),
 * then DEFAULT_REVIEW_RULES as the always-on fallback.
 */
export async function listReviewPolicies(
  env: Pick<Env, 'DB'>,
  scope: { tenantId?: string | null; projectId?: string | null } = {},
): Promise<ReviewPolicyRule[]> {
  const rules: ReviewPolicyRule[] = [];
  if (scope.projectId) {
    const { results } = await env.DB.prepare(
      `SELECT ${POLICY_COLUMNS} FROM review_policies WHERE project_id = ? ORDER BY priority ASC`,
    ).bind(scope.projectId).all<PolicyRow>();
    rules.push(...results.map(rowToRule));
  }
  if (scope.tenantId) {
    const { results } = await env.DB.prepare(
      `SELECT ${POLICY_COLUMNS} FROM review_policies WHERE project_id IS NULL AND tenant_id = ? ORDER BY priority ASC`,
    ).bind(scope.tenantId).all<PolicyRow>();
    rules.push(...results.map(rowToRule));
  }
  rules.push(...DEFAULT_REVIEW_RULES);
  return rules;
}

/**
 * Append one event to the journal; returns the new row id. Append-only by
 * design — no companion update or delete exists.
 */
export async function appendJournal(
  env: Pick<Env, 'DB'>,
  input: {
    tenantId?: string | null;
    entityType: JournalEntityType;
    entityId: string;
    event: string;
    actorType: JournalActorType;
    actorId?: string | null;
    payload?: unknown;
  },
): Promise<number> {
  const result = await env.DB.prepare(
    `INSERT INTO change_journal (tenant_id, entity_type, entity_id, event, actor_type, actor_id, payload_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    input.tenantId ?? null,
    input.entityType,
    input.entityId,
    input.event,
    input.actorType,
    input.actorId ?? null,
    JSON.stringify(input.payload ?? {}),
    now(),
  ).run();
  const id = Number(result.meta.last_row_id);
  if (Number.isFinite(id) && id > 0) return id;
  const row = await env.DB.prepare('SELECT last_insert_rowid() AS id').first<{ id: number }>();
  return Number(row?.id ?? 0);
}

interface JournalRow {
  id: number;
  tenant_id: string | null;
  entity_type: JournalEntityType;
  entity_id: string;
  event: string;
  actor_type: JournalActorType;
  actor_id: string | null;
  payload_json: string;
  created_at: number;
}

function parsePayload(raw: string | null | undefined): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw ?? '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The most recent `limit` journal entries for one entity, oldest first. */
export async function listJournal(
  env: Pick<Env, 'DB'>,
  entityType: JournalEntityType,
  entityId: string,
  limit = 100,
): Promise<JournalEntry[]> {
  const { results } = await env.DB.prepare(
    `SELECT id, tenant_id, entity_type, entity_id, event, actor_type, actor_id, payload_json, created_at
       FROM change_journal
      WHERE entity_type = ? AND entity_id = ?
      ORDER BY id DESC
      LIMIT ?`,
  ).bind(entityType, entityId, limit).all<JournalRow>();
  return results.reverse().map((row) => ({
    id: row.id,
    tenantId: row.tenant_id,
    entityType: row.entity_type,
    entityId: row.entity_id,
    event: row.event,
    actorType: row.actor_type,
    actorId: row.actor_id,
    payload: parsePayload(row.payload_json),
    createdAt: row.created_at,
  }));
}

/**
 * Route one change through the effective policy set and record the decision
 * in the journal as a 'policy_routed' event by the system actor.
 */
export async function routeChange(
  env: Pick<Env, 'DB'>,
  input: {
    tenantId?: string | null;
    projectId?: string | null;
    entityType: JournalEntityType;
    entityId: string;
    facts: ChangeFacts;
    actorId?: string | null;
  },
): Promise<PolicyDecision> {
  const rules = await listReviewPolicies(env, { tenantId: input.tenantId, projectId: input.projectId });
  const decision = evaluateReviewPolicy(rules, input.facts);
  await appendJournal(env, {
    tenantId: input.tenantId,
    entityType: input.entityType,
    entityId: input.entityId,
    event: 'policy_routed',
    actorType: 'system',
    actorId: input.actorId ?? null,
    payload: {
      projectId: input.projectId ?? null,
      route: decision.route,
      matchedRuleId: decision.matchedRuleId,
      matchedRuleName: decision.matchedRuleName,
      safetyOverride: decision.safetyOverride,
      reasonCode: decision.reasonCode ?? null,
      reason: decision.reason,
      facts: input.facts,
    },
  });
  return decision;
}
