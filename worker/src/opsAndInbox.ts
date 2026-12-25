/*
 * Phase 5 — Unified Approval Inbox (K3), Tenant Data Export & Complete
 * Offboarding (A5), and Cross-Tenant Ops Health View (L2).
 */
import { maybeAutoApprove } from './approve.ts';
import { now, type Env } from './shared.ts';
import { approveAndExecuteQueuedWrite, rejectQueuedWrite } from './connectors.ts';
import { resumeAutomationRun } from './automations.ts';
import { checkContextConflicts, promoteContext, retireContext } from './context.ts';
import { decideTemplateUpdate } from './templates.ts';
import { appendJournal } from './changePolicy.ts';
import type { AppRuntimeAdapter } from './portalApps.ts';
import { reportFromCheck, summarizeEveryAppStatus } from './everyapp.ts';
import { readDeployTarget } from './hosting.ts';

/* ==================== K3: Unified Approval Inbox ==================== */

export type InboxItemKind =
  | 'proposed_ticket'
  | 'queued_write'
  | 'automation_approval'
  | 'context_proposal'
  | 'template_update';

export interface InboxItem {
  kind: InboxItemKind;
  id: string;
  title: string;
  summary: string;
  projectId: string | null;
  createdAt: number;
}

/** Single approval inbox aggregating every pending item across all primitives for a tenant (K3). */
export async function listApprovalInbox(env: Pick<Env, 'DB'>, tenantId: string): Promise<InboxItem[]> {
  const [tickets, writes, autoRuns, contexts, tplUpdates] = await Promise.all([
    env.DB.prepare(
      `SELECT t.id, t.title, t.project_id, t.proposal_source, t.created_at
         FROM tickets t JOIN projects p ON p.id = t.project_id
        WHERE p.tenant_id = ? AND t.proposed = 1 AND t.status NOT IN ('done', 'declined')
        ORDER BY t.created_at DESC LIMIT 50`,
    )
      .bind(tenantId)
      .all<{ id: number; title: string; project_id: string | null; proposal_source: string | null; created_at: number }>(),
    env.DB.prepare(
      `SELECT id, project_id, operation, resource, created_at
         FROM queued_writes WHERE tenant_id = ? AND status = 'pending'
        ORDER BY created_at DESC LIMIT 50`,
    )
      .bind(tenantId)
      .all<{ id: string; project_id: string | null; operation: string; resource: string; created_at: number }>(),
    env.DB.prepare(
      `SELECT id, project_id, automation_id, paused_step_id, started_at
         FROM automation_runs WHERE tenant_id = ? AND status = 'waiting_approval'
        ORDER BY started_at DESC LIMIT 50`,
    )
      .bind(tenantId)
      .all<{ id: string; project_id: string | null; automation_id: string; paused_step_id: string | null; started_at: number }>(),
    env.DB.prepare(
      `SELECT id, project_id, kind, title, status, created_at
         FROM context_items WHERE tenant_id = ? AND status IN ('proposed', 'checked')
        ORDER BY created_at DESC LIMIT 50`,
    )
      .bind(tenantId)
      .all<{ id: string; project_id: string | null; kind: string; title: string; status: string; created_at: number }>(),
    env.DB.prepare(
      `SELECT id, instance_id, from_version, to_version, created_at
         FROM template_updates WHERE tenant_id = ? AND status = 'pending'
        ORDER BY created_at DESC LIMIT 50`,
    )
      .bind(tenantId)
      .all<{ id: string; instance_id: string; from_version: number; to_version: number; created_at: number }>(),
  ]);

  const items: InboxItem[] = [];
  for (const row of tickets.results ?? []) {
    items.push({
      kind: 'proposed_ticket',
      id: String(row.id),
      title: row.title,
      summary: `Proposed change (${row.proposal_source ?? 'manual'})`,
      projectId: row.project_id,
      createdAt: row.created_at,
    });
  }
  for (const row of writes.results ?? []) {
    items.push({
      kind: 'queued_write',
      id: row.id,
      title: `${row.operation} -> ${row.resource}`,
      summary: 'Pending external write approval',
      projectId: row.project_id,
      createdAt: row.created_at,
    });
  }
  for (const row of autoRuns.results ?? []) {
    items.push({
      kind: 'automation_approval',
      id: row.id,
      title: `Automation ${row.automation_id} paused at ${row.paused_step_id ?? 'approval'}`,
      summary: 'Automation waiting for human decision',
      projectId: row.project_id,
      createdAt: row.started_at,
    });
  }
  for (const row of contexts.results ?? []) {
    items.push({
      kind: 'context_proposal',
      id: row.id,
      title: row.title,
      summary: `${row.kind} (${row.status})`,
      projectId: row.project_id,
      createdAt: row.created_at,
    });
  }
  for (const row of tplUpdates.results ?? []) {
    items.push({
      kind: 'template_update',
      id: row.id,
      title: `Template update v${row.from_version} -> v${row.to_version}`,
      summary: `Instance ${row.instance_id}`,
      projectId: null,
      createdAt: row.created_at,
    });
  }

  return items.sort((a, b) => b.createdAt - a.createdAt);
}

/** Batch approve or reject multiple inbox items across any primitive kind (K3). */
export async function batchDecideInbox(
  env: Env,
  input: {
    tenantId: string;
    actorId: string;
    decision: 'approve' | 'reject';
    /** An admin's yes releases a request to the fleet; anyone else's follows the usual approval rule. */
    asAdmin?: boolean;
    items: Array<{ kind: InboxItemKind; id: string }>;
    note?: string;
    fetchImpl?: typeof fetch;
  },
): Promise<Array<{ kind: InboxItemKind; id: string; ok: boolean; error?: string }>> {
  const results: Array<{ kind: InboxItemKind; id: string; ok: boolean; error?: string }> = [];
  const approve = input.decision === 'approve';
  const t = now();

  for (const item of input.items) {
    try {
      if (item.kind === 'proposed_ticket') {
        const ticketId = Number(item.id);
        const check = await env.DB.prepare(
          `SELECT t.id FROM tickets t JOIN projects p ON p.id = t.project_id
            WHERE t.id = ? AND p.tenant_id = ? AND t.proposed = 1`,
        )
          .bind(ticketId, input.tenantId)
          .first<{ id: number }>();
        if (!check) throw new Error('proposed_ticket_not_found');
        if (approve) {
          await env.DB.prepare(`UPDATE tickets SET proposed = 0, status = ?, updated_at = ? WHERE id = ?`)
            .bind(input.asAdmin ? 'approved' : 'new', t, ticketId)
            .run();
          if (!input.asAdmin) await maybeAutoApprove(env, ticketId);
        } else {
          await env.DB.prepare(`UPDATE tickets SET status = 'declined', updated_at = ? WHERE id = ?`)
            .bind(t, ticketId)
            .run();
        }
      } else if (item.kind === 'queued_write') {
        if (approve) {
          await approveAndExecuteQueuedWrite(env, {
            tenantId: input.tenantId,
            queuedWriteId: item.id,
            actorId: input.actorId,
            fetchImpl: input.fetchImpl,
          });
        } else {
          await rejectQueuedWrite(env, {
            tenantId: input.tenantId,
            queuedWriteId: item.id,
            actorId: input.actorId,
            reason: input.note,
          });
        }
      } else if (item.kind === 'automation_approval') {
        await resumeAutomationRun(env, {
          tenantId: input.tenantId,
          runId: item.id,
          approved: approve,
          actorId: input.actorId,
          note: input.note,
        });
      } else if (item.kind === 'context_proposal') {
        const ctxRow = await env.DB.prepare(`SELECT id FROM context_items WHERE id = ? AND tenant_id = ?`)
          .bind(item.id, input.tenantId)
          .first<{ id: string }>();
        if (!ctxRow) throw new Error('context_not_found');
        if (approve) {
          const checked = await checkContextConflicts(env, item.id);
          if (!checked.pass) throw new Error(`context_conflicts:${checked.evidence}`);
          await promoteContext(env, item.id, input.actorId);
        } else {
          await retireContext(env, item.id, input.actorId);
        }
      } else if (item.kind === 'template_update') {
        await decideTemplateUpdate(env, {
          tenantId: input.tenantId,
          updateId: item.id,
          approve,
          actorId: input.actorId,
        });
      }
      results.push({ kind: item.kind, id: item.id, ok: true });
    } catch (err) {
      results.push({ kind: item.kind, id: item.id, ok: false, error: String((err as Error).message || err) });
    }
  }
  return results;
}

/* ==================== A5: Data Portability & Offboarding ==================== */

/** Export all tenant-owned definitions, git repo pointers, snapshot keys, context, and journal (zero secrets!). */
export async function exportTenantData(env: Pick<Env, 'DB'>, tenantId: string) {
  const tenant = await env.DB.prepare(`SELECT id, slug, name, owner_user_id, created_at FROM tenants WHERE id = ?`)
    .bind(tenantId)
    .first();
  if (!tenant) throw new Error('tenant_not_found');

  const [projects, artifacts, releases, automations, contextItems, reviewPolicies, classifications, journal] =
    await Promise.all([
      env.DB.prepare(`SELECT id, slug, name, repo, deploy_target, created_at FROM projects WHERE tenant_id = ?`)
        .bind(tenantId)
        .all(),
      env.DB.prepare(
        `SELECT id, project_id, slug, name, mode, app_kind, visibility, manifest_json, preview_release_id, production_release_id, created_at
           FROM artifacts WHERE tenant_id = ?`,
      )
        .bind(tenantId)
        .all(),
      env.DB.prepare(
        `SELECT id, artifact_id, version, source_sha, bundle_r2_key, schema_migrations_json, operations_json, snapshot_r2_key, status, created_at
           FROM artifact_releases WHERE tenant_id = ?`,
      )
        .bind(tenantId)
        .all(),
      env.DB.prepare(
        `SELECT id, project_id, slug, name, trigger_source, trigger_event_type, schedule_cron, dag_json, version, enabled, created_at
           FROM automations WHERE tenant_id = ?`,
      )
        .bind(tenantId)
        .all(),
      env.DB.prepare(
        `SELECT id, project_id, artifact_id, kind, title, body, status, version, source, created_at
           FROM context_items WHERE tenant_id = ?`,
      )
        .bind(tenantId)
        .all(),
      env.DB.prepare(`SELECT id, project_id, priority, name, conditions_json, route, enabled FROM review_policies WHERE tenant_id = ?`)
        .bind(tenantId)
        .all(),
      env.DB.prepare(`SELECT id, label, description, block_external_write, require_approval_on_egress FROM data_classifications WHERE tenant_id = ?`)
        .bind(tenantId)
        .all(),
      env.DB.prepare(`SELECT id, entity_type, entity_id, event, actor_type, actor_id, payload_json, created_at FROM change_journal WHERE tenant_id = ? ORDER BY id ASC`)
        .bind(tenantId)
        .all(),
    ]);

  return {
    exportedAt: now(),
    formatVersion: 'sf-v3-export-1',
    tenant,
    projects: projects.results ?? [],
    artifacts: artifacts.results ?? [],
    releases: releases.results ?? [],
    automations: automations.results ?? [],
    contextItems: contextItems.results ?? [],
    reviewPolicies: reviewPolicies.results ?? [],
    classifications: classifications.results ?? [],
    journal: journal.results ?? [],
  };
}

/** Complete tenant offboarding & data deletion (A5). Requires explicit `confirmTenantId === tenantId`. */
export async function offboardTenant(
  env: Env,
  input: { tenantId: string; actorId: string; confirmTenantId: string },
): Promise<{ deleted: boolean; deletedR2Keys: string[] }> {
  if (input.confirmTenantId !== input.tenantId) throw new Error('confirmation_mismatch');
  const exists = await env.DB.prepare(`SELECT id FROM tenants WHERE id = ?`).bind(input.tenantId).first();
  if (!exists) throw new Error('tenant_not_found');

  // Collect R2 keys (app bundles + SQLite snapshots) before deleting D1 rows.
  const rels = await env.DB.prepare(
    `SELECT bundle_r2_key, snapshot_r2_key FROM artifact_releases WHERE tenant_id = ?`,
  )
    .bind(input.tenantId)
    .all<{ bundle_r2_key: string | null; snapshot_r2_key: string | null }>();
  const r2Keys = [
    ...new Set(
      (rels.results ?? [])
        .flatMap((r) => [r.bundle_r2_key, r.snapshot_r2_key])
        .filter((k): k is string => Boolean(k)),
    ),
  ];

  const deletedR2Keys: string[] = [];
  if (env.FILES && r2Keys.length > 0 && typeof (env.FILES as any).delete === 'function') {
    for (const key of r2Keys) {
      await (env.FILES as any).delete(key);
      deletedR2Keys.push(key);
    }
  }

  // Delete child rows explicitly alongside FK cascade (SQLite foreign_keys pragma may vary per connection).
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM template_updates WHERE tenant_id = ?`).bind(input.tenantId),
    env.DB.prepare(`DELETE FROM template_instances WHERE tenant_id = ?`).bind(input.tenantId),
    env.DB.prepare(`DELETE FROM templates WHERE author_tenant_id = ?`).bind(input.tenantId),
    env.DB.prepare(`DELETE FROM connector_health WHERE tenant_id = ?`).bind(input.tenantId),
    env.DB.prepare(`DELETE FROM mcp_wrappers WHERE tenant_id = ?`).bind(input.tenantId),
    env.DB.prepare(`DELETE FROM observation_provenance WHERE tenant_id = ?`).bind(input.tenantId),
    env.DB.prepare(`DELETE FROM data_classifications WHERE tenant_id = ?`).bind(input.tenantId),
    env.DB.prepare(`DELETE FROM automation_runs WHERE tenant_id = ?`).bind(input.tenantId),
    env.DB.prepare(`DELETE FROM automations WHERE tenant_id = ?`).bind(input.tenantId),
    env.DB.prepare(`DELETE FROM events WHERE tenant_id = ?`).bind(input.tenantId),
    env.DB.prepare(`DELETE FROM ingress_endpoints WHERE tenant_id = ?`).bind(input.tenantId),
    env.DB.prepare(`DELETE FROM operation_logs WHERE tenant_id = ?`).bind(input.tenantId),
    env.DB.prepare(`DELETE FROM queued_writes WHERE tenant_id = ?`).bind(input.tenantId),
    env.DB.prepare(`DELETE FROM connector_bindings WHERE tenant_id = ?`).bind(input.tenantId),
    env.DB.prepare(`DELETE FROM connectors WHERE tenant_id = ?`).bind(input.tenantId),
    env.DB.prepare(`DELETE FROM artifact_releases WHERE tenant_id = ?`).bind(input.tenantId),
    env.DB.prepare(`DELETE FROM artifacts WHERE tenant_id = ?`).bind(input.tenantId),
    env.DB.prepare(`DELETE FROM context_items WHERE tenant_id = ?`).bind(input.tenantId),
    env.DB.prepare(`DELETE FROM review_policies WHERE tenant_id = ?`).bind(input.tenantId),
    env.DB.prepare(`DELETE FROM change_journal WHERE tenant_id = ?`).bind(input.tenantId),
    env.DB.prepare(`DELETE FROM meter_events WHERE tenant_id = ?`).bind(input.tenantId),
    env.DB.prepare(`DELETE FROM operator_grants WHERE tenant_id = ?`).bind(input.tenantId),
    env.DB.prepare(`DELETE FROM grants WHERE tenant_id = ?`).bind(input.tenantId),
    env.DB.prepare(`DELETE FROM tenant_memberships WHERE tenant_id = ?`).bind(input.tenantId),
    env.DB.prepare(`DELETE FROM roles WHERE tenant_id = ?`).bind(input.tenantId),
    env.DB.prepare(`UPDATE projects SET tenant_id = NULL WHERE tenant_id = ?`).bind(input.tenantId),
    env.DB.prepare(`DELETE FROM tenants WHERE id = ?`).bind(input.tenantId),
  ]);

  return { deleted: true, deletedR2Keys };
}

/* ==================== L2: Cross-Tenant Ops View ==================== */

async function safeCount(env: Pick<Env, 'DB'>, sql: string, params: (string | number)[] = []): Promise<number | null> {
  try {
    const row = await env.DB.prepare(sql).bind(...params).first<{ n: number }>();
    return Number(row?.n ?? 0);
  } catch {
    return null;
  }
}

async function runnerHealthSummary(env: Pick<Env, 'DB'>) {
  const t = now();
  const activeWindowSec = 15 * 60;
  const [registeredNodes, activeNodes, drainingNodes, totalTokens, activeTokens, expiredTokens, revokedTokens] =
    await Promise.all([
      safeCount(env, `SELECT COUNT(*) AS n FROM nodes`),
      safeCount(env, `SELECT COUNT(*) AS n FROM nodes WHERE last_seen_at >= ?`, [t - activeWindowSec]),
      safeCount(env, `SELECT COUNT(*) AS n FROM nodes WHERE draining = 1`),
      safeCount(env, `SELECT COUNT(*) AS n FROM node_tokens`),
      safeCount(env, `SELECT COUNT(*) AS n FROM node_tokens WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`, [t]),
      safeCount(env, `SELECT COUNT(*) AS n FROM node_tokens WHERE revoked_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?`, [t]),
      safeCount(env, `SELECT COUNT(*) AS n FROM node_tokens WHERE revoked_at IS NOT NULL`),
    ]);
  const nodesAvailable = registeredNodes !== null;
  const tokensAvailable = totalTokens !== null;
  const registered = registeredNodes ?? 0;
  const active = activeNodes ?? 0;
  return {
    available: nodesAvailable || tokensAvailable,
    nodesAvailable,
    tokensAvailable,
    registeredNodes: registered,
    activeNodeTokens: activeTokens ?? 0,
    nodes: {
      registered,
      active,
      stale: Math.max(0, registered - active),
      draining: drainingNodes ?? 0,
    },
    tokens: {
      total: totalTokens ?? 0,
      active: activeTokens ?? 0,
      expired: expiredTokens ?? 0,
      revoked: revokedTokens ?? 0,
    },
  };
}

function budgetPeriodStart(period: string, tSec: number): number | null {
  if (period === 'total') return null;
  const date = new Date(tSec * 1000);
  if (period === 'daily') return Math.floor(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) / 1000);
  return Math.floor(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1) / 1000);
}

async function spendForPolicyCents(
  env: Pick<Env, 'DB'>,
  policy: { scope_type: string; scope_id: string; cost_class: string; period: string },
  tSec: number,
): Promise<number | null> {
  const scopeColumn: Record<string, string> = {
    tenant: 'tenant_id',
    project: 'project_id',
    change: 'change_id',
    automation: 'automation_id',
  };
  const column = scopeColumn[policy.scope_type];
  if (!column) return null;
  const where = [`${column} = ?`, 'billable = 1', 'platform_fault = 0'];
  const params: (string | number)[] = [policy.scope_id];
  if (policy.cost_class === 'serving') where.push(`category = 'serving_compute'`);
  else if (policy.cost_class === 'variable') where.push(`category != 'serving_compute'`);
  const since = budgetPeriodStart(policy.period, tSec);
  if (since !== null) {
    where.push('created_at >= ?');
    params.push(since);
  }
  try {
    const row = await env.DB.prepare(
      `SELECT COALESCE(SUM(cost_micro_usd), 0) AS micro FROM meter_events WHERE ${where.join(' AND ')}`,
    )
      .bind(...params)
      .first<{ micro: number }>();
    return Math.ceil(Number(row?.micro ?? 0) / 10000);
  } catch {
    return null;
  }
}

async function budgetHitsSummary(env: Pick<Env, 'DB'>) {
  type PolicyRow = {
    id: string;
    scope_type: string;
    scope_id: string;
    cost_class: string;
    period: string;
    limit_cents: number;
    on_limit: string;
  };
  let policies: PolicyRow[] = [];
  try {
    const res = await env.DB.prepare(
      `SELECT id, scope_type, scope_id, cost_class, period, limit_cents, on_limit
         FROM budget_policies WHERE enabled = 1 ORDER BY created_at ASC`,
    ).all<PolicyRow>();
    policies = res.results ?? [];
  } catch {
    return [];
  }
  const t = now();
  const hits = [];
  for (const policy of policies) {
    const spentCents = await spendForPolicyCents(env, policy, t);
    if (spentCents === null || spentCents < Number(policy.limit_cents)) continue;
    hits.push({
      id: policy.id,
      scopeType: policy.scope_type,
      scopeId: policy.scope_id,
      costClass: policy.cost_class,
      period: policy.period,
      spentCents,
      limitCents: Number(policy.limit_cents),
      onLimit: policy.on_limit,
    });
  }
  return hits;
}

export async function getCrossTenantOpsView(env: Pick<Env, 'DB'>) {
  const [failingAutos, unhealthyConns, openBreakers, deadLetters, pendingReviews, runnerHealth, budgetHits] = await Promise.all([
    env.DB.prepare(
      `SELECT id, tenant_id, automation_id, status, error, started_at
         FROM automation_runs WHERE status IN ('failed', 'halted')
        ORDER BY started_at DESC LIMIT 50`,
    ).all(),
    env.DB.prepare(
      `SELECT binding_id, tenant_id, status, error_rate, last_error, last_checked_at
         FROM connector_health WHERE status <> 'healthy'
        ORDER BY last_checked_at DESC LIMIT 50`,
    ).all(),
    env.DB.prepare(
      `SELECT scope_type, scope_id, trip_kind, reason, tripped_at
         FROM breaker_states WHERE reset_at IS NULL
        ORDER BY tripped_at DESC LIMIT 50`,
    ).all(),
    env.DB.prepare(
      `SELECT id, tenant_id, source, event_type, attempts, last_error, created_at
         FROM events WHERE status = 'dead_letter'
        ORDER BY created_at DESC LIMIT 50`,
    ).all(),
    env.DB.prepare(
      `SELECT
         (SELECT COUNT(*) FROM tickets WHERE status = 'review') AS tickets_in_review,
         (SELECT COUNT(*) FROM queued_writes WHERE status = 'pending') AS pending_writes,
         (SELECT COUNT(*) FROM automation_runs WHERE status = 'waiting_approval') AS paused_automations`,
    ).first<{ tickets_in_review: number; pending_writes: number; paused_automations: number }>(),
    runnerHealthSummary(env),
    budgetHitsSummary(env),
  ]);

  return {
    checkedAt: now(),
    failingAutomations: failingAutos.results ?? [],
    unhealthyConnectors: unhealthyConns.results ?? [],
    openBreakers: openBreakers.results ?? [],
    deadLetterEvents: deadLetters.results ?? [],
    reviewQueue: {
      ticketsInReview: pendingReviews?.tickets_in_review ?? 0,
      pendingWrites: pendingReviews?.pending_writes ?? 0,
      pausedAutomations: pendingReviews?.paused_automations ?? 0,
    },
    runnerHealth,
    budgetHits,
  };
}

type OpsTenantRow = {
  id: string;
  slug: string;
  name: string | null;
  owner_user_id: string | null;
  owner_name: string | null;
};

type OpsProjectRow = {
  id: string;
  slug: string;
  name: string | null;
  tenant_id: string | null;
  owner_user_id: string | null;
  owner_name: string | null;
  deploy_target: string | null;
  product_id: string | null;
  product_slug: string | null;
  product_name: string | null;
  product_is_default: number | null;
  product_factory_enabled: number | null;
  product_owner_tenant_id: string | null;
  product_main_project_id: string | null;
  main_project_name: string | null;
};

type OpsArtifactRow = {
  id: string;
  tenant_id: string;
  project_id: string | null;
  product_id?: string | null;
  slug: string;
  name: string | null;
  mode: string;
  app_kind: string | null;
  status: string;
  preview_release_id: string | null;
  production_release_id: string | null;
  chassis_version: string | null;
  updated_at: number;
};

type OpsProductRow = {
  id: string;
  slug: string;
  name: string | null;
  is_default: number;
  factory_enabled: number;
  owner_tenant_id: string | null;
  main_project_id: string | null;
  main_project_name: string | null;
};

type OpsAutomationCountRow = { project_id: string | null; total: number | null; enabled: number | null };
type OpsPendingCountRow = { project_id: string | null; total: number | null };
type OpsEveryAppCheckRow = { project_id: string; integration: string; ok: number; detail: string | null; checked_at: number };

export interface FactoryOpsAppView {
  id: string;
  slug: string;
  name: string;
  mode: string;
  runtime: 'portal' | 'everyapp' | 'external';
  releaseStage: string;
  live: boolean;
  appKind: string | null;
  status: string;
  previewReleaseId: string | null;
  productionReleaseId: string | null;
  chassisVersion: string | null;
  updatedAt: number;
}

export interface FactoryOpsProjectView {
  projectId: string;
  projectName: string;
  factoryEnabled: boolean;
  runtime: 'everyapp' | 'portal' | null;
  everyapp: {
    gatewayDomain: string;
    appId: string;
    verdict: 'ok' | 'warn' | 'error' | 'unknown';
    stale: boolean;
    reasons: string[];
  } | null;
  apps: FactoryOpsAppView[];
  automations: { total: number; enabled: number };
  pendingApprovals: number;
}

export interface FactoryOpsProductProjectView extends FactoryOpsProjectView {
  isMain: boolean;
}

export interface FactoryOpsProductAppView extends FactoryOpsAppView {
  /** 'product': an app of the whole product; 'project': one project's helper. */
  attachedTo: 'product' | 'project';
  projectId: string | null;
  projectName: string | null;
}

export interface FactoryOpsProductView {
  productId: string | null;
  name: string;
  isDefault: boolean;
  factoryEnabled: boolean;
  mainProjectId: string | null;
  projects: FactoryOpsProductProjectView[];
  apps: FactoryOpsProductAppView[];
  totals: { apps: number; live: number; pendingApprovals: number };
}

export interface FactoryOpsClientView {
  tenantId: string | null;
  name: string | null;
  ownerUserId: string | null;
  projects: FactoryOpsProjectView[];
  products: FactoryOpsProductView[];
}

function nonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function groupRows<Row>(rows: Row[], key: (row: Row) => string | null): Map<string, Row[]> {
  const grouped = new Map<string, Row[]>();
  for (const row of rows) {
    const id = key(row);
    if (!id) continue;
    const list = grouped.get(id) ?? [];
    list.push(row);
    grouped.set(id, list);
  }
  return grouped;
}

export async function getCrossTenantAppsView(env: Pick<Env, 'DB'>): Promise<{
  checkedAt: number;
  clients: FactoryOpsClientView[];
  totals: { clients: number; products: number; projects: number; apps: number; live: number; pendingApprovals: number };
}> {
  const [tenantRows, projectRows, artifactRows, automationRows, pendingRows, everyappCheckRows, productRows] = await Promise.all([
    env.DB.prepare(
      `SELECT t.id, t.slug, t.name, t.owner_user_id, u.name AS owner_name
         FROM tenants t LEFT JOIN users u ON u.id = t.owner_user_id`,
    ).all<OpsTenantRow>(),
    env.DB.prepare(
      `SELECT p.id, p.slug, p.name, p.tenant_id, p.owner_user_id, u.name AS owner_name,
              p.deploy_target, p.product_id, pr.slug AS product_slug, pr.name AS product_name,
              pr.is_default AS product_is_default, pr.factory_enabled AS product_factory_enabled,
              pr.owner_tenant_id AS product_owner_tenant_id, pr.main_project_id AS product_main_project_id,
              mp.name AS main_project_name
         FROM projects p
         LEFT JOIN users u ON u.id = p.owner_user_id
         LEFT JOIN products pr ON pr.id = p.product_id
         LEFT JOIN projects mp ON mp.id = pr.main_project_id`,
    ).all<OpsProjectRow>(),
    env.DB.prepare(
      `SELECT id, tenant_id, project_id, product_id, slug, name, mode, app_kind, status,
              preview_release_id, production_release_id, chassis_version, updated_at
         FROM artifacts`,
    ).all<OpsArtifactRow>(),
    env.DB.prepare(
      `SELECT project_id, COUNT(*) AS total, SUM(CASE WHEN enabled = 1 THEN 1 ELSE 0 END) AS enabled
         FROM automations GROUP BY project_id`,
    ).all<OpsAutomationCountRow>(),
    env.DB.prepare(
      `SELECT project_id, COUNT(*) AS total
         FROM (
           SELECT project_id
             FROM tickets
            WHERE proposed = 1 AND status NOT IN ('done', 'declined')
           UNION ALL
           SELECT project_id FROM queued_writes WHERE status = 'pending'
           UNION ALL
           SELECT project_id FROM automation_runs WHERE status = 'waiting_approval'
           UNION ALL
           SELECT project_id FROM context_items WHERE status IN ('proposed', 'checked')
           UNION ALL
           SELECT ti.project_id
             FROM template_updates tu
             JOIN template_instances ti ON ti.id = tu.instance_id
            WHERE tu.status = 'pending'
         ) approval_counts
        WHERE project_id IS NOT NULL
        GROUP BY project_id`,
    ).all<OpsPendingCountRow>(),
    env.DB.prepare(
      `SELECT project_id, integration, ok, detail, checked_at
         FROM project_integration_checks WHERE integration = 'everyapp'`,
    ).all<OpsEveryAppCheckRow>(),
    env.DB.prepare(
      `SELECT pr.id, pr.slug, pr.name, pr.is_default, pr.factory_enabled, pr.owner_tenant_id, pr.main_project_id,
              mp.name AS main_project_name
         FROM products pr LEFT JOIN projects mp ON mp.id = pr.main_project_id
        WHERE pr.id IN (SELECT product_id FROM artifacts WHERE product_id IS NOT NULL)`,
    ).all<OpsProductRow>(),
  ]);

  const tenants = tenantRows.results ?? [];
  const projects = projectRows.results ?? [];
  const artifacts = artifactRows.results ?? [];
  const tenantById = new Map(tenants.map((row) => [row.id, row]));
  const tenantsByOwner = new Map<string, OpsTenantRow[]>();
  for (const tenant of tenants) {
    if (!tenant.owner_user_id) continue;
    const owned = tenantsByOwner.get(tenant.owner_user_id) ?? [];
    owned.push(tenant);
    tenantsByOwner.set(tenant.owner_user_id, owned);
  }
  const artifactsByProject = groupRows(artifacts, (row) => row.project_id);
  const artifactsByProduct = groupRows(artifacts, (row) => row.product_id ?? null);
  const productGroupById = new Map<string, FactoryOpsProductView>();
  const appView = (row: OpsArtifactRow, everyappTarget: unknown, everyappStatuses: Map<string, { id: string; status: string; ready: boolean }>): FactoryOpsAppView => {
    const appRuntime: FactoryOpsAppView['runtime'] = row.mode === 'portal_app' ? 'portal' : everyappTarget ? 'everyapp' : 'external';
    const everyappStatus = appRuntime === 'everyapp' ? everyappStatuses.get(row.slug) : undefined;
    const provenanceStage = row.production_release_id
      ? 'production'
      : row.preview_release_id
        ? 'preview'
        : row.mode === 'portal_app'
          ? 'draft'
          : 'unknown';
    return {
      id: row.id,
      slug: row.slug,
      name: nonEmpty(row.name) ?? row.slug,
      mode: row.mode,
      runtime: appRuntime,
      releaseStage: everyappStatus?.status ?? provenanceStage,
      live: row.status === 'active' && (everyappStatus ? ['live', 'active'].includes(everyappStatus.status.toLowerCase()) : Boolean(row.production_release_id)),
      appKind: row.app_kind ?? null,
      status: row.status,
      previewReleaseId: row.preview_release_id ?? null,
      productionReleaseId: row.production_release_id ?? null,
      chassisVersion: row.chassis_version ?? null,
      updatedAt: Number(row.updated_at ?? 0),
    };
  };
  const automationsByProject = new Map(
    (automationRows.results ?? [])
      .filter((row) => row.project_id)
      .map((row) => [row.project_id as string, { total: Number(row.total ?? 0), enabled: Number(row.enabled ?? 0) }]),
  );
  const pendingByProject = new Map(
    (pendingRows.results ?? [])
      .filter((row) => row.project_id)
      .map((row) => [row.project_id as string, Number(row.total ?? 0)]),
  );
  const everyappCheckByProject = new Map((everyappCheckRows.results ?? []).map((row) => [row.project_id, row]));

  const clients = new Map<string, FactoryOpsClientView>();
  const productGroupsByClient = new Map<FactoryOpsClientView, Map<string, FactoryOpsProductView>>();
  const totals = { clients: 0, products: 0, projects: 0, apps: 0, live: 0, pendingApprovals: 0 };

  for (const project of projects) {
    const appRows = (artifactsByProject.get(project.id) ?? []).slice().sort((a, b) => a.slug.localeCompare(b.slug));
    const target = readDeployTarget(project.deploy_target);
    const everyappTarget = target?.provider === 'everyapp' ? target : null;
    const factoryEnabled = Boolean(project.product_factory_enabled);
    if (appRows.length === 0 && !factoryEnabled && !everyappTarget) continue;

    const runtime: FactoryOpsProjectView['runtime'] = everyappTarget
      ? 'everyapp'
      : appRows.some((row) => row.mode === 'portal_app')
        ? 'portal'
        : null;
    let everyapp: FactoryOpsProjectView['everyapp'] = null;
    let everyappStatuses = new Map<string, { id: string; status: string; ready: boolean }>();
    if (everyappTarget) {
      const summary = summarizeEveryAppStatus(reportFromCheck(everyappCheckByProject.get(project.id)));
      everyappStatuses = new Map(summary.apps.map((app) => [app.id, app]));
      everyapp = {
        gatewayDomain: everyappTarget.gatewayDomain,
        appId: everyappTarget.appId,
        verdict: summary.verdict,
        stale: summary.stale,
        reasons: summary.reasons,
      };
    }

    const ownedTenants = project.owner_user_id ? tenantsByOwner.get(project.owner_user_id) ?? [] : [];
    const ownerTenant = ownedTenants.length === 1 ? ownedTenants[0] : undefined;
    const tenant =
      (project.tenant_id ? tenantById.get(project.tenant_id) : undefined) ??
      (appRows[0]?.tenant_id ? tenantById.get(appRows[0].tenant_id) : undefined) ??
      (project.product_owner_tenant_id ? tenantById.get(project.product_owner_tenant_id) : undefined) ??
      ownerTenant;
    const ownerUserId = tenant?.owner_user_id ?? project.owner_user_id ?? null;
    const ownerName = tenant?.owner_name ?? project.owner_name ?? null;
    const key = tenant ? `tenant:${tenant.id}` : ownerUserId ? `owner:${ownerUserId}` : `project:${project.id}`;
    let client = clients.get(key);
    if (!client) {
      client = {
        tenantId: tenant?.id ?? null,
        name: nonEmpty(tenant?.name) ?? nonEmpty(ownerName),
        ownerUserId,
        projects: [],
        products: [],
      };
      clients.set(key, client);
      productGroupsByClient.set(client, new Map());
    }

    const apps = appRows.map((row) => appView(row, everyappTarget, everyappStatuses));
    const pendingApprovals = pendingByProject.get(project.id) ?? 0;
    const projectName = nonEmpty(project.name) ?? project.slug;
    const projectView: FactoryOpsProjectView = {
      projectId: project.id,
      projectName,
      factoryEnabled,
      runtime,
      everyapp,
      apps,
      automations: automationsByProject.get(project.id) ?? { total: 0, enabled: 0 },
      pendingApprovals,
    };
    client.projects.push(projectView);

    const productKey = project.product_id ? `product:${project.product_id}` : `synthetic:${project.id}`;
    let productGroups = productGroupsByClient.get(client);
    if (!productGroups) {
      productGroups = new Map();
      productGroupsByClient.set(client, productGroups);
    }
    let productGroup = productGroups.get(productKey);
    if (!productGroup) {
      productGroup = {
        productId: project.product_id ?? null,
        name: project.product_id
          ? (nonEmpty(project.product_name) ?? nonEmpty(project.main_project_name) ?? nonEmpty(project.product_slug) ?? projectName)
          : projectName,
        isDefault: project.product_id ? Boolean(project.product_is_default) : true,
        factoryEnabled,
        mainProjectId: project.product_id ? (project.product_main_project_id ?? null) : project.id,
        projects: [],
        apps: [],
        totals: { apps: 0, live: 0, pendingApprovals: 0 },
      };
      productGroups.set(productKey, productGroup);
      if (project.product_id) productGroupById.set(project.product_id, productGroup);
    }
    productGroup.projects.push({
      ...projectView,
      isMain: project.product_id ? project.id === project.product_main_project_id : true,
    });
    productGroup.apps.push(...apps.map((app) => ({ ...app, attachedTo: 'project' as const, projectId: project.id, projectName })));
    productGroup.totals.apps += apps.length;
    productGroup.totals.live += apps.filter((app) => app.live).length;
    productGroup.totals.pendingApprovals += pendingApprovals;

    totals.projects += 1;
    totals.apps += apps.length;
    totals.live += apps.filter((app) => app.live).length;
    totals.pendingApprovals += pendingApprovals;
  }

  // Apps of a whole product: into the product's group, or a group of their own
  // under the product's workspace when none of its projects is listed.
  for (const product of productRows.results ?? []) {
    const rows = (artifactsByProduct.get(product.id) ?? []).slice().sort((a, b) => a.slug.localeCompare(b.slug));
    if (rows.length === 0) continue;
    let group = productGroupById.get(product.id);
    if (!group) {
      const tenant = (product.owner_tenant_id ? tenantById.get(product.owner_tenant_id) : undefined) ?? tenantById.get(rows[0].tenant_id);
      const key = tenant ? `tenant:${tenant.id}` : `product:${product.id}`;
      let client = clients.get(key);
      if (!client) {
        client = { tenantId: tenant?.id ?? null, name: nonEmpty(tenant?.name) ?? nonEmpty(tenant?.owner_name), ownerUserId: tenant?.owner_user_id ?? null, projects: [], products: [] };
        clients.set(key, client);
        productGroupsByClient.set(client, new Map());
      }
      group = {
        productId: product.id,
        name: nonEmpty(product.name) ?? nonEmpty(product.main_project_name) ?? product.slug,
        isDefault: Boolean(product.is_default),
        factoryEnabled: Boolean(product.factory_enabled),
        mainProjectId: product.main_project_id ?? null,
        projects: [],
        apps: [],
        totals: { apps: 0, live: 0, pendingApprovals: 0 },
      };
      productGroupsByClient.get(client)!.set(`product:${product.id}`, group);
      productGroupById.set(product.id, group);
    }
    const apps = rows.map((row) => appView(row, null, new Map()));
    group.apps.push(...apps.map((app) => ({ ...app, attachedTo: 'product' as const, projectId: null, projectName: null })));
    group.totals.apps += apps.length;
    group.totals.live += apps.filter((app) => app.live).length;
    totals.apps += apps.length;
    totals.live += apps.filter((app) => app.live).length;
  }

  const sortProjects = (a: FactoryOpsProjectView, b: FactoryOpsProjectView) =>
    a.projectName.localeCompare(b.projectName) || a.projectId.localeCompare(b.projectId);
  const clientList = [...clients.values()]
    .map((client) => {
      const products = [...(productGroupsByClient.get(client)?.values() ?? [])]
        .map((product) => ({
          ...product,
          projects: product.projects.sort(sortProjects),
          apps: product.apps.sort(
            // Product apps first, then each project's helpers.
            (a, b) => (a.projectName ?? '').localeCompare(b.projectName ?? '') || a.slug.localeCompare(b.slug) || a.id.localeCompare(b.id),
          ),
        }))
        .sort((a, b) => a.name.localeCompare(b.name) || (a.productId ?? '').localeCompare(b.productId ?? ''));
      return {
        ...client,
        projects: client.projects.sort(sortProjects),
        products,
      };
    })
    .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? '') || (a.tenantId ?? '').localeCompare(b.tenantId ?? ''));
  totals.clients = clientList.length;
  totals.products = clientList.reduce((sum, client) => sum + client.products.length, 0);

  return { checkedAt: now(), clients: clientList, totals };
}

/* ==================== A4: Principal Ownership Transfer ==================== */

/**
 * Cleanly transfer a departing principal's tenant ownership, project ownership,
 * active human grants, and resource attribution to a designated target principal (A4).
 */
export async function transferPrincipalOwnership(
  env: Pick<Env, 'DB'>,
  input: {
    tenantId: string;
    fromUserId: string;
    toUserId: string;
    actorId: string;
    removeFromTenant?: boolean;
  },
): Promise<{
  transferredProjects: number;
  transferredGrants: number;
  transferredTenantOwner: boolean;
  removedMembership: boolean;
}> {
  if (!input.fromUserId || !input.toUserId || input.fromUserId === input.toUserId) {
    throw new Error('invalid_transfer_principals');
  }
  const targetUser = await env.DB.prepare(`SELECT id FROM users WHERE id = ?`)
    .bind(input.toUserId)
    .first<{ id: string }>();
  if (!targetUser) throw new Error('target_user_not_found');

  const fromMembership = await env.DB.prepare(
    `SELECT role_id FROM tenant_memberships WHERE tenant_id = ? AND user_id = ?`,
  )
    .bind(input.tenantId, input.fromUserId)
    .first<{ role_id: string }>();
  const toMembership = await env.DB.prepare(
    `SELECT role_id FROM tenant_memberships WHERE tenant_id = ? AND user_id = ?`,
  )
    .bind(input.tenantId, input.toUserId)
    .first<{ role_id: string }>();
  if (!toMembership && !fromMembership) {
    throw new Error('source_principal_not_in_tenant');
  }

  const t = now();
  // Ensure target has membership in the tenant (inheriting source role if needed).
  if (!toMembership && fromMembership) {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO tenant_memberships (tenant_id, user_id, role_id, created_at) VALUES (?, ?, ?, ?)`,
    )
      .bind(input.tenantId, input.toUserId, fromMembership.role_id, t)
      .run();
  }

  const tenantRes = await env.DB.prepare(
    `UPDATE tenants SET owner_user_id = ?, updated_at = ? WHERE id = ? AND owner_user_id = ?`,
  )
    .bind(input.toUserId, t, input.tenantId, input.fromUserId)
    .run();
  const projRes = await env.DB.prepare(
    `UPDATE projects SET owner_user_id = ? WHERE tenant_id = ? AND owner_user_id = ?`,
  )
    .bind(input.toUserId, input.tenantId, input.fromUserId)
    .run();
  const grantRes = await env.DB.prepare(
    `UPDATE grants SET principal_id = ? WHERE tenant_id = ? AND principal_type = 'human' AND principal_id = ? AND revoked_at IS NULL`,
  )
    .bind(input.toUserId, input.tenantId, input.fromUserId)
    .run();
  await env.DB.batch([
    env.DB.prepare(`UPDATE automations SET created_by = ?, updated_at = ? WHERE tenant_id = ? AND created_by = ?`).bind(
      input.toUserId,
      t,
      input.tenantId,
      input.fromUserId,
    ),
    env.DB.prepare(`UPDATE templates SET created_by = ?, updated_at = ? WHERE author_tenant_id = ? AND created_by = ?`).bind(
      input.toUserId,
      t,
      input.tenantId,
      input.fromUserId,
    ),
  ]);

  let removedMembership = false;
  if (input.removeFromTenant !== false) {
    const del = await env.DB.prepare(`DELETE FROM tenant_memberships WHERE tenant_id = ? AND user_id = ?`)
      .bind(input.tenantId, input.fromUserId)
      .run();
    removedMembership = Number(del.meta?.changes ?? 0) > 0;
  }

  await appendJournal(env, {
    tenantId: input.tenantId,
    entityType: 'grant',
    entityId: `${input.fromUserId}->${input.toUserId}`,
    event: 'released',
    actorType: 'human',
    actorId: input.actorId,
    payload: {
      action: 'ownership_transfer',
      fromUserId: input.fromUserId,
      toUserId: input.toUserId,
      transferredProjects: Number(projRes.meta?.changes ?? 0),
      transferredGrants: Number(grantRes.meta?.changes ?? 0),
      removedMembership,
    },
  });

  return {
    transferredProjects: Number(projRes.meta?.changes ?? 0),
    transferredGrants: Number(grantRes.meta?.changes ?? 0),
    transferredTenantOwner: Number(tenantRes.meta?.changes ?? 0) > 0,
    removedMembership,
  };
}

/* ==================== D6: Outbound Judge Verifier (re-export) ==================== */

export { evaluateOutboundJudge, type OutboundJudgeResult } from './governance.ts';

/* ==================== L1: Staged Chassis Canary Rollout ==================== */

export interface ChassisCanaryReport {
  pass: boolean;
  targetChassisVersion: string;
  checkedCount: number;
  failures: Array<{ artifactId: string; tenantId: string; slug: string; error: string }>;
}

/**
 * L1 Staged chassis rollout canary: executes read-only smoke checks against
 * representative released Portal Apps via the isolated runtime adapter before
 * promoting a new chassis version.
 */
export async function runChassisCanaryCheck(
  env: Pick<Env, 'DB'>,
  input: {
    targetChassisVersion: string;
    sampleLimit?: number;
    runtimeAdapter: AppRuntimeAdapter;
  },
): Promise<ChassisCanaryReport> {
  const limit = Math.max(1, Math.min(50, Math.floor(input.sampleLimit ?? 10)));
  const { results } = await env.DB.prepare(
    `SELECT a.id, a.tenant_id, a.slug, a.production_release_id, r.bundle_r2_key
       FROM artifacts a
       JOIN artifact_releases r ON r.id = a.production_release_id
      WHERE a.mode = 'portal_app' AND a.production_release_id IS NOT NULL
      ORDER BY a.updated_at DESC
      LIMIT ?`,
  )
    .bind(limit)
    .all<{
      id: string;
      tenant_id: string;
      slug: string;
      production_release_id: string;
      bundle_r2_key: string | null;
    }>();

  const apps = results ?? [];
  const failures: ChassisCanaryReport['failures'] = [];

  for (const app of apps) {
    try {
      const res = await input.runtimeAdapter.invoke({
        tenantId: app.tenant_id,
        artifactId: app.id,
        slot: 'production',
        releaseId: app.production_release_id,
        bundleCode: null,
        storageKey: `${app.tenant_id}:${app.id}:production`,
        operation: '__chassis_health__',
        input: { targetChassisVersion: input.targetChassisVersion },
        allowNetworkEgress: false,
      });
      if (!res.ok) {
        failures.push({
          artifactId: app.id,
          tenantId: app.tenant_id,
          slug: app.slug,
          error: res.error || 'canary_failed',
        });
      }
    } catch (err) {
      failures.push({
        artifactId: app.id,
        tenantId: app.tenant_id,
        slug: app.slug,
        error: String((err as Error).message || err),
      });
    }
  }

  return {
    pass: failures.length === 0,
    targetChassisVersion: input.targetChassisVersion,
    checkedCount: apps.length,
    failures,
  };
}
