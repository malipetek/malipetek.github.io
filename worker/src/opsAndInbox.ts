/*
 * Phase 5 — Unified Approval Inbox (K3), Tenant Data Export & Complete
 * Offboarding (A5), and Cross-Tenant Ops Health View (L2).
 */
import { now, type Env } from './shared.ts';
import { approveAndExecuteQueuedWrite, rejectQueuedWrite } from './connectors.ts';
import { resumeAutomationRun } from './automations.ts';
import { checkContextConflicts, promoteContext, retireContext } from './context.ts';
import { decideTemplateUpdate } from './templates.ts';
import { appendJournal } from './changePolicy.ts';
import type { AppRuntimeAdapter } from './portalApps.ts';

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
          await env.DB.prepare(`UPDATE tickets SET proposed = 0, status = 'approved', updated_at = ? WHERE id = ?`)
            .bind(t, ticketId)
            .run();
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

export async function getCrossTenantOpsView(env: Pick<Env, 'DB'>) {
  const [failingAutos, unhealthyConns, openBreakers, deadLetters, pendingReviews] = await Promise.all([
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
  };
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

/* ==================== D6: Outbound Judge Verifier ==================== */

const OUTBOUND_SECRET_RE =
  /(?:v1\.[A-Za-z0-9+/=]{12,}\.|v2\.[a-zA-Z0-9_-]{1,32}\.|(?:ntk|rtk|cat)_[A-Za-z0-9_-]{16,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|Bearer\s+[A-Za-z0-9._-]{20,})/;
const UNRESOLVED_TEMPLATE_RE = /\{\{\s*[a-zA-Z0-9_.-]+\s*\}\}/;

export interface OutboundJudgeResult {
  pass: boolean;
  evidence: string;
  cost: number;
  reasons: string[];
}

/**
 * D6 / P9 Outbound Judge Verifier for external writes and client-facing messages.
 * Deterministic secret & placeholder checks always run first; optional model judge
 * runs only if deterministic checks pass.
 */
export async function evaluateOutboundJudge(input: {
  operation: string;
  resource: string;
  payload: unknown;
  blockedPatterns?: string[];
  modelJudge?: (ctx: {
    operation: string;
    resource: string;
    serialized: string;
  }) => Promise<{ pass: boolean; reason?: string; costCents?: number }>;
}): Promise<OutboundJudgeResult> {
  const serialized = typeof input.payload === 'string' ? input.payload : JSON.stringify(input.payload ?? {});
  const reasons: string[] = [];

  if (OUTBOUND_SECRET_RE.test(serialized)) {
    reasons.push('secret_pattern_detected');
  }
  if (UNRESOLVED_TEMPLATE_RE.test(serialized)) {
    reasons.push('unresolved_template_placeholder');
  }
  for (const pat of input.blockedPatterns ?? []) {
    if (pat && serialized.toLowerCase().includes(pat.toLowerCase())) {
      reasons.push(`blocked_phrase:${pat}`);
    }
  }

  if (reasons.length > 0) {
    return {
      pass: false,
      evidence: `Deterministic outbound judge rejected ${input.operation} -> ${input.resource}: ${reasons.join(', ')}`,
      cost: 0,
      reasons,
    };
  }

  if (input.modelJudge) {
    const verdict = await input.modelJudge({
      operation: input.operation,
      resource: input.resource,
      serialized: serialized.slice(0, 8000),
    });
    const cost = verdict.costCents ?? 0;
    if (!verdict.pass) {
      const reason = verdict.reason || 'model_judge_rejected';
      return {
        pass: false,
        evidence: `Model outbound judge rejected ${input.operation}: ${reason}`,
        cost,
        reasons: [reason],
      };
    }
    return {
      pass: true,
      evidence: `Deterministic + model outbound judge passed for ${input.operation}`,
      cost,
      reasons: [],
    };
  }

  return {
    pass: true,
    evidence: `Deterministic outbound judge passed for ${input.operation}`,
    cost: 0,
    reasons: [],
  };
}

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
