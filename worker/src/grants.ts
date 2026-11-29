/*
 * Phase 1 Track 1A — tenancy (P1), roles & grants (P2), time-boxed operator
 * access (A3). Pure grant evaluation is deterministic and fails closed:
 * no matching allow rule means denied (D1 zero ambient authority, D4
 * deterministic enforcement). DB helpers read the tables migration
 * 0052_sf_phase1.sql adds: tenants, roles, tenant_memberships, grants,
 * operator_grants.
 */

import { now, randomToken, type Env } from './shared.ts';

export type PrincipalType = 'human' | 'agent' | 'mcp' | 'app' | 'automation' | 'runner';
export type GrantEffect = 'allow' | 'deny';

export interface GrantConstraints {
  proposedOnly?: boolean;
  deniedPaths?: string[];
  maxCostCents?: number;
}

export interface GrantRule {
  operationPattern: string;
  resourceSelector: string;
  effect: GrantEffect;
  constraints?: GrantConstraints;
}

export interface EvalInput {
  operation: string;
  resource: string;
  isProposed?: boolean;
  touchedPaths?: string[];
  estimatedCostCents?: number;
}

export interface EvalResult {
  allowed: boolean;
  reason?: string;
  matchedRule?: GrantRule;
}

export type OperatorScope = 'read' | 'review' | 'admin';

/** Longest an operator grant may live: one week, in seconds (A3). */
export const OPERATOR_MAX_TTL_SECONDS = 86400 * 7;

const OWNER_ROLE_ID = 'role_default_owner';
const OWNER_ROLE_GRANTS: GrantRule[] = [
  { operationPattern: '*', resourceSelector: '*', effect: 'allow', constraints: {} },
];

type DbEnv = Pick<Env, 'DB'>;

/* ——————————————————————— pure matching ——————————————————————— */

/** '*' matches every operation; 'foo:*' matches any 'foo:'-prefixed op; segment '*' matches one colon segment; else exact. */
export function matchOperation(pattern: string, op: string): boolean {
  if (pattern === '*') return true;
  if (pattern.endsWith(':*')) return op.startsWith(pattern.slice(0, -1));
  if (pattern.includes(':*:')) {
    const pSegs = pattern.split(':');
    const oSegs = op.split(':');
    if (pSegs.length !== oSegs.length) return false;
    return pSegs.every((seg, i) => seg === '*' || seg === oSegs[i]);
  }
  return pattern === op;
}

/** '*' matches every resource; 'prefix/*' matches 'prefix' itself and anything under it; else exact. */
export function matchResource(selector: string, resource: string): boolean {
  if (selector === '*') return true;
  if (selector.endsWith('/*')) {
    const base = selector.slice(0, -2);
    return resource === base || resource.startsWith(base + '/');
  }
  return selector === resource;
}

function normalizePath(path: string): string {
  let s = path.trim();
  while (s.startsWith('./')) s = s.slice(2);
  while (s.startsWith('/')) s = s.slice(1);
  while (s.endsWith('/')) s = s.slice(0, -1);
  return s;
}

function pathTouches(touched: string, denied: string): boolean {
  const t = normalizePath(touched);
  const d = normalizePath(denied);
  if (!t || !d) return false;
  if (t === d || t.startsWith(d + '/')) return true;
  const tSegs = t.split('/');
  const dSegs = d.split('/');
  for (let i = 0; i + dSegs.length <= tSegs.length; i += 1) {
    if (dSegs.every((seg, j) => tSegs[i + j] === seg)) return true;
  }
  return false;
}

/** True when any touched path hits a denied path — exact file, directory prefix, or path segment. */
export function touchesDeniedPath(touchedPaths: string[], deniedPaths: string[]): boolean {
  return touchedPaths.some((t) => deniedPaths.some((d) => pathTouches(t, d)));
}

/**
 * Deterministically evaluate an operation against a rule set. Deny wins over
 * allow; no matching allow fails closed. Among matching allow rules, at least
 * one must satisfy every declared constraint (proposedOnly, deniedPaths,
 * maxCostCents) for the evaluation to pass.
 */
export function evaluateGrants(rules: GrantRule[], input: EvalInput): EvalResult {
  const matches = (rule: GrantRule) =>
    matchOperation(rule.operationPattern, input.operation) &&
    matchResource(rule.resourceSelector, input.resource);

  if (rules.some((rule) => rule.effect === 'deny' && matches(rule))) {
    return { allowed: false, reason: 'explicit_deny' };
  }

  const allows = rules.filter((rule) => rule.effect === 'allow' && matches(rule));
  if (allows.length === 0) return { allowed: false, reason: 'no_matching_grant' };

  let failure: string | undefined;
  for (const rule of allows) {
    const c = rule.constraints ?? {};
    if (c.proposedOnly && input.isProposed !== true) {
      failure ??= 'proposed_only';
      continue;
    }
    if (c.deniedPaths?.length && touchesDeniedPath(input.touchedPaths ?? [], c.deniedPaths)) {
      failure ??= 'protected_path';
      continue;
    }
    if (c.maxCostCents != null && (input.estimatedCostCents ?? 0) > c.maxCostCents) {
      failure ??= 'cost_limit_exceeded';
      continue;
    }
    return { allowed: true, matchedRule: rule };
  }
  return { allowed: false, reason: failure ?? 'no_matching_grant' };
}

/* ——————————————————————— intersection ——————————————————————— */

/** The narrowest operation pattern covering ops that match BOTH patterns, or null when disjoint. */
function narrowOperation(a: string, b: string): string | null {
  if (a === b) return a;
  if (a === '*') return b;
  if (b === '*') return a;
  const aPrefix = a.endsWith(':*') ? a.slice(0, -1) : null;
  const bPrefix = b.endsWith(':*') ? b.slice(0, -1) : null;
  if (aPrefix && bPrefix) {
    if (bPrefix.startsWith(aPrefix)) return b;
    if (aPrefix.startsWith(bPrefix)) return a;
    return null;
  }
  if (aPrefix) return b.startsWith(aPrefix) ? b : null;
  if (bPrefix) return a.startsWith(bPrefix) ? a : null;
  return null;
}

/** The narrowest resource selector covering resources that match BOTH selectors, or null when disjoint. */
function narrowResource(a: string, b: string): string | null {
  if (a === b) return a;
  if (a === '*') return b;
  if (b === '*') return a;
  const aBase = a.endsWith('/*') ? a.slice(0, -2) : null;
  const bBase = b.endsWith('/*') ? b.slice(0, -2) : null;
  if (aBase && bBase) {
    if (bBase === aBase || bBase.startsWith(aBase + '/')) return b;
    if (aBase.startsWith(bBase + '/')) return a;
    return null;
  }
  if (aBase) return b === aBase || b.startsWith(aBase + '/') ? b : null;
  if (bBase) return a === bBase || a.startsWith(bBase + '/') ? a : null;
  return null;
}

/** Union of the restrictive side of two constraint sets: OR proposedOnly, union deniedPaths, min maxCostCents. */
function mergeConstraints(a?: GrantConstraints, b?: GrantConstraints): GrantConstraints | undefined {
  const out: GrantConstraints = {};
  if (a?.proposedOnly || b?.proposedOnly) out.proposedOnly = true;
  const denied = [...(a?.deniedPaths ?? []), ...(b?.deniedPaths ?? [])];
  if (denied.length) out.deniedPaths = [...new Set(denied)];
  const costs = [a?.maxCostCents, b?.maxCostCents].filter((v): v is number => v != null);
  if (costs.length) out.maxCostCents = Math.min(...costs);
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Tool ∩ caller: keeps only allow rules both sides permit, narrowed to the
 * overlapping operation/resource and carrying the union of restrictive
 * constraints. Every deny rule from either side is preserved, so the result
 * can never grant more than the narrower of the two sets.
 */
export function intersectGrants(toolRules: GrantRule[], callerRules: GrantRule[]): GrantRule[] {
  const out: GrantRule[] = [];
  const seen = new Set<string>();
  const push = (rule: GrantRule) => {
    const key = JSON.stringify(rule);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(rule);
    }
  };
  for (const a of toolRules) {
    if (a.effect !== 'allow') continue;
    for (const b of callerRules) {
      if (b.effect !== 'allow') continue;
      const operationPattern = narrowOperation(a.operationPattern, b.operationPattern);
      const resourceSelector = narrowResource(a.resourceSelector, b.resourceSelector);
      if (operationPattern && resourceSelector) {
        push({
          operationPattern,
          resourceSelector,
          effect: 'allow',
          constraints: mergeConstraints(a.constraints, b.constraints),
        });
      }
    }
  }
  for (const rule of [...toolRules, ...callerRules]) {
    if (rule.effect === 'deny') push(rule);
  }
  return out;
}

/* ——————————————————————— row shapes ——————————————————————— */

export interface TenantRow {
  id: string;
  slug: string;
  name: string;
  owner_user_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface RoleRow {
  id: string;
  tenant_id: string | null;
  name: string;
  grants_json: string;
  is_default: number;
  created_at: number;
  updated_at: number;
}

export interface GrantRow {
  id: string;
  tenant_id: string;
  principal_type: string;
  principal_id: string;
  operation_pattern: string;
  resource_selector: string;
  effect: string;
  constraints_json: string;
  granted_by: string | null;
  expires_at: number | null;
  revoked_at: number | null;
  created_at: number;
}

export interface OperatorGrantRow {
  id: string;
  tenant_id: string;
  operator_user_id: string;
  scope: string;
  reason: string;
  granted_by: string;
  expires_at: number;
  revoked_at: number | null;
  created_at: number;
}

function parseRules(json: string | null | undefined): GrantRule[] {
  try {
    const parsed = JSON.parse(json ?? '[]');
    return Array.isArray(parsed) ? (parsed as GrantRule[]) : [];
  } catch {
    return [];
  }
}

function parseConstraints(json: string | null | undefined): GrantConstraints {
  try {
    const parsed = JSON.parse(json ?? '{}');
    return parsed && typeof parsed === 'object' ? (parsed as GrantConstraints) : {};
  } catch {
    return {};
  }
}

function grantRowToRule(row: Pick<GrantRow, 'operation_pattern' | 'resource_selector' | 'effect' | 'constraints_json'>): GrantRule {
  return {
    operationPattern: row.operation_pattern,
    resourceSelector: row.resource_selector,
    effect: row.effect === 'deny' ? 'deny' : 'allow',
    constraints: parseConstraints(row.constraints_json),
  };
}

/* ——————————————————————— tenancy (P1) ——————————————————————— */

function tenantSlug(userId: string): string {
  return 'ten-' + userId.toLowerCase().replace(/_/g, '-');
}

/** The platform 'owner' bundle, present so owner membership can always attach. */
async function ensureOwnerRole(env: DbEnv, at: number): Promise<void> {
  await env.DB.prepare(
    `INSERT OR IGNORE INTO roles (id, tenant_id, name, grants_json, is_default, created_at, updated_at)
     VALUES (?, NULL, 'owner', ?, 1, ?, ?)`,
  )
    .bind(OWNER_ROLE_ID, JSON.stringify(OWNER_ROLE_GRANTS), at, at)
    .run();
}

/**
 * Idempotently create (or fetch) the personal tenant 'ten_<userId>' and attach
 * the user as its owner. Mirrors the 0052 backfill's id/slug convention.
 */
export async function ensureTenantForOwner(
  env: DbEnv,
  userId: string,
  name?: string,
): Promise<TenantRow> {
  const id = 'ten_' + userId;
  const at = now();
  await env.DB.prepare(
    `INSERT OR IGNORE INTO tenants (id, slug, name, owner_user_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, tenantSlug(userId), name?.trim() || userId, userId, at, at)
    .run();
  if (name?.trim()) {
    await env.DB.prepare(`UPDATE tenants SET name = ?, updated_at = ? WHERE id = ?`)
      .bind(name.trim(), at, id)
      .run();
  }
  await ensureOwnerRole(env, at);
  await env.DB.prepare(
    `INSERT OR IGNORE INTO tenant_memberships (tenant_id, user_id, role_id, created_at)
     VALUES (?, ?, ?, ?)`,
  )
    .bind(id, userId, OWNER_ROLE_ID, at)
    .run();
  return (await env.DB.prepare(`SELECT * FROM tenants WHERE id = ?`).bind(id).first()) as TenantRow;
}

/**
 * The tenant a project belongs to. Lazily creates and attaches the owner's
 * personal tenant when the project predates tenancy. Null when the project is
 * missing or has no owner.
 */
export async function ensureProjectTenant(env: DbEnv, projectId: string): Promise<string | null> {
  const project = await env.DB.prepare(
    `SELECT id, tenant_id, owner_user_id FROM projects WHERE id = ?`,
  )
    .bind(projectId)
    .first<{ id: string; tenant_id: string | null; owner_user_id: string | null }>();
  if (!project) return null;
  if (project.tenant_id) return project.tenant_id;
  if (!project.owner_user_id) return null;

  const owner = await env.DB.prepare(`SELECT name, email FROM users WHERE id = ?`)
    .bind(project.owner_user_id)
    .first<{ name: string | null; email: string | null }>();
  const display = owner?.name?.trim() || owner?.email || undefined;
  const tenant = await ensureTenantForOwner(env, project.owner_user_id, display);
  await env.DB.prepare(`UPDATE projects SET tenant_id = ? WHERE id = ? AND tenant_id IS NULL`)
    .bind(tenant.id, projectId)
    .run();
  return tenant.id;
}

/* ——————————————————————— roles & grants (P2) ——————————————————————— */

/** Create a tenant-scoped named grant bundle. */
export async function createTenantRole(
  env: DbEnv,
  opts: { tenantId: string; name: string; grants: GrantRule[] },
): Promise<RoleRow> {
  const id = 'role_' + randomToken();
  const at = now();
  const grantsJson = JSON.stringify(opts.grants);
  await env.DB.prepare(
    `INSERT INTO roles (id, tenant_id, name, grants_json, is_default, created_at, updated_at)
     VALUES (?, ?, ?, ?, 0, ?, ?)`,
  )
    .bind(id, opts.tenantId, opts.name, grantsJson, at, at)
    .run();
  return {
    id,
    tenant_id: opts.tenantId,
    name: opts.name,
    grants_json: grantsJson,
    is_default: 0,
    created_at: at,
    updated_at: at,
  };
}

/** Attach a user to a tenant under a role; re-assigning swaps the role idempotently. */
export async function assignTenantRole(
  env: DbEnv,
  opts: { tenantId: string; userId: string; roleId: string },
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO tenant_memberships (tenant_id, user_id, role_id, created_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(tenant_id, user_id) DO UPDATE SET role_id = excluded.role_id`,
  )
    .bind(opts.tenantId, opts.userId, opts.roleId, now())
    .run();
}

/** Insert a direct grant for any principal type. Returns the stored row. */
export async function createDirectGrant(
  env: DbEnv,
  opts: {
    tenantId: string;
    principalType: PrincipalType;
    principalId: string;
    operationPattern: string;
    resourceSelector?: string;
    effect?: GrantEffect;
    constraints?: GrantConstraints;
    grantedBy?: string;
    expiresInSeconds?: number;
  },
): Promise<GrantRow> {
  const id = 'grt_' + randomToken();
  const at = now();
  const expiresAt = opts.expiresInSeconds != null ? at + Math.floor(opts.expiresInSeconds) : null;
  const constraintsJson = JSON.stringify(opts.constraints ?? {});
  await env.DB.prepare(
    `INSERT INTO grants (id, tenant_id, principal_type, principal_id, operation_pattern,
                         resource_selector, effect, constraints_json, granted_by, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      opts.tenantId,
      opts.principalType,
      opts.principalId,
      opts.operationPattern,
      opts.resourceSelector ?? '*',
      opts.effect ?? 'allow',
      constraintsJson,
      opts.grantedBy ?? null,
      expiresAt,
      at,
    )
    .run();
  return {
    id,
    tenant_id: opts.tenantId,
    principal_type: opts.principalType,
    principal_id: opts.principalId,
    operation_pattern: opts.operationPattern,
    resource_selector: opts.resourceSelector ?? '*',
    effect: opts.effect ?? 'allow',
    constraints_json: constraintsJson,
    granted_by: opts.grantedBy ?? null,
    expires_at: expiresAt,
    revoked_at: null,
    created_at: at,
  };
}

/** Revoke a direct grant (idempotent). */
export async function revokeDirectGrant(env: DbEnv, grantId: string): Promise<void> {
  await env.DB.prepare(`UPDATE grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`)
    .bind(now(), grantId)
    .run();
}

/**
 * Every active rule a principal holds in a tenant: unexpired, unrevoked direct
 * grants, plus — for humans — the grant bundle of their tenant role. Order is
 * deterministic (direct grants first, then role grants); evaluation order does
 * not affect the outcome because deny always wins.
 */
export async function resolvePrincipalGrants(
  env: DbEnv,
  tenantId: string,
  principalType: PrincipalType,
  principalId: string,
): Promise<GrantRule[]> {
  const rules: GrantRule[] = [];
  const direct = await env.DB.prepare(
    `SELECT operation_pattern, resource_selector, effect, constraints_json
     FROM grants
     WHERE tenant_id = ? AND principal_type = ? AND principal_id = ?
       AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
     ORDER BY created_at, id`,
  )
    .bind(tenantId, principalType, principalId, now())
    .all<Pick<GrantRow, 'operation_pattern' | 'resource_selector' | 'effect' | 'constraints_json'>>();
  for (const row of direct.results) rules.push(grantRowToRule(row));

  if (principalType === 'human') {
    const roles = await env.DB.prepare(
      `SELECT r.grants_json
       FROM tenant_memberships m JOIN roles r ON r.id = m.role_id
       WHERE m.tenant_id = ? AND m.user_id = ?
       ORDER BY r.created_at, r.id`,
    )
      .bind(tenantId, principalId)
      .all<Pick<RoleRow, 'grants_json'>>();
    for (const row of roles.results) rules.push(...parseRules(row.grants_json));
  }
  return rules;
}

/* ——————————————————— operator access (A3) ——————————————————— */

const OPERATOR_SCOPES: OperatorScope[] = ['read', 'review', 'admin'];
const OPERATOR_RANK: Record<OperatorScope, number> = { read: 0, review: 1, admin: 2 };

/**
 * Grant a scoped, audited, time-boxed operator access to a tenant (A3). TTL is
 * mandatory, positive and capped at one week; a reason is mandatory. Throws on
 * invalid input — operator access is never created silently or permanently.
 */
export async function grantOperatorAccess(
  env: DbEnv,
  opts: {
    tenantId: string;
    operatorUserId: string;
    scope: OperatorScope;
    reason: string;
    grantedBy: string;
    ttlSeconds: number;
  },
): Promise<OperatorGrantRow> {
  if (!OPERATOR_SCOPES.includes(opts.scope)) throw new Error('invalid_scope');
  if (!opts.reason?.trim()) throw new Error('reason_required');
  if (
    !Number.isInteger(opts.ttlSeconds) ||
    opts.ttlSeconds <= 0 ||
    opts.ttlSeconds > OPERATOR_MAX_TTL_SECONDS
  ) {
    throw new Error('invalid_ttl');
  }
  const id = 'opg_' + randomToken();
  const at = now();
  const expiresAt = at + opts.ttlSeconds;
  await env.DB.prepare(
    `INSERT INTO operator_grants (id, tenant_id, operator_user_id, scope, reason,
                                  granted_by, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, opts.tenantId, opts.operatorUserId, opts.scope, opts.reason.trim(), opts.grantedBy, expiresAt, at)
    .run();
  return {
    id,
    tenant_id: opts.tenantId,
    operator_user_id: opts.operatorUserId,
    scope: opts.scope,
    reason: opts.reason.trim(),
    granted_by: opts.grantedBy,
    expires_at: expiresAt,
    revoked_at: null,
    created_at: at,
  };
}

/** Revoke an operator grant early (idempotent). */
export async function revokeOperatorAccess(env: DbEnv, grantId: string): Promise<void> {
  await env.DB.prepare(`UPDATE operator_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`)
    .bind(now(), grantId)
    .run();
}

/**
 * Whether the operator currently holds at least `requiredScope` on the tenant.
 * Scope ranks read < review < admin; expired or revoked grants never count —
 * the check fails closed.
 */
export async function hasOperatorGrant(
  env: DbEnv,
  tenantId: string,
  operatorUserId: string,
  requiredScope: OperatorScope = 'read',
): Promise<boolean> {
  const rows = await env.DB.prepare(
    `SELECT scope FROM operator_grants
     WHERE tenant_id = ? AND operator_user_id = ? AND revoked_at IS NULL AND expires_at > ?`,
  )
    .bind(tenantId, operatorUserId, now())
    .all<Pick<OperatorGrantRow, 'scope'>>();
  const required = OPERATOR_RANK[requiredScope];
  return rows.results.some((row) => (OPERATOR_RANK[row.scope as OperatorScope] ?? -1) >= required);
}
