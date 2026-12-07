/*
 * Phase 3 Track 3B — Generic Durable Automation Runner (P5, F2, F3),
 * Replay/Mock Test Harness, and v1 Feature Templates (F4).
 *
 * Because Cloudflare Workflows require statically registered classes, ONE
 * platform AutomationWorkflow class executes tenant-authored declarative step
 * DAGs: deterministic code steps run at zero model cost, model steps are typed
 * and metered, approvals pause cleanly (`waiting_approval` / `waitForEvent`)
 * and resume without re-running completed steps, and D5 taint guards strip
 * direct external writes when an execution context has ingested untrusted
 * input alongside restricted data.
 */
import { now, randomToken, type Env } from './shared.ts';
import { proposeContext, type ContextKind } from './context.ts';
import { appendJournal } from './changePolicy.ts';
import { evaluateBudget, getBreakerState, recordMeterEvent } from './meter.ts';
import { buildDefaultWorkPacket } from './factory.ts';
import type { GrantRule } from './grants.ts';
import { invokeConnectorOperation, validateOutboundUrl, type BrokerRegistry } from './connectors.ts';
import { createProductionAuthBrokerRegistry } from './connectorCatalog.ts';
import { runTypedModelStep } from './eventBus.ts';
import {
  createProductionAppRuntimeAdapter,
  invokePortalAppOperation,
  type AppRuntimeAdapter,
} from './portalApps.ts';

export type AutomationStepKind =
  | 'code'
  | 'connector'
  | 'app'
  | 'model'
  | 'approval'
  | 'propose_change'
  | 'propose_context';

export interface AutomationStepDef {
  id: string;
  kind: AutomationStepKind;
  idempotencyKey?: string;
  handler?: string;
  connector?: {
    bindingId?: string;
    operation: string;
    resource: string;
    effect: 'read' | 'write-internal' | 'write-external';
    restrictedData?: boolean;
  };
  app?: { artifactId?: string; operation: string; resource: string };
  model?: { stepType: 'extract' | 'classify' | 'generate' | 'judge'; prompt: string };
  approvalPrompt?: string;
  sourceStepId?: string;
  contextKind?: ContextKind;
  config?: Record<string, unknown>;
}

export interface AutomationDag {
  steps: AutomationStepDef[];
}

export interface AutomationEventInput {
  id?: string;
  tenantId: string;
  projectId?: string | null;
  source: string;
  eventType: string;
  trustTier: 'trusted' | 'untrusted';
  payload: Record<string, unknown>;
}

export interface AutomationRecord {
  id: string;
  tenantId: string;
  projectId: string | null;
  slug: string;
  name: string;
  triggerSource: string;
  triggerEventType: string;
  scheduleCron: string | null;
  dag: AutomationDag;
  grants: GrantRule[];
  budgetCents: number | null;
  enabled: boolean;
  version: number;
  templateSlug: string | null;
  createdBy: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface AutomationStepContext {
  event: AutomationEventInput;
  results: Record<string, unknown>;
  automation?: AutomationRecord;
  approvalClearedTaint?: boolean;
}

export interface AutomationStepAdapters {
  runCode?: (step: AutomationStepDef, ctx: AutomationStepContext) => Promise<unknown>;
  runConnector?: (
    step: AutomationStepDef,
    ctx: AutomationStepContext,
  ) => Promise<{ data: unknown; restrictedData?: boolean; costMicroUsd?: number; alreadyMetered?: boolean }>;
  runApp?: (step: AutomationStepDef, ctx: AutomationStepContext) => Promise<unknown>;
  runModel?: (
    step: AutomationStepDef,
    ctx: AutomationStepContext,
  ) => Promise<{ output: unknown; costMicroUsd?: number; alreadyMetered?: boolean }>;
}

export interface AutomationRunOutcome {
  runId: string;
  status: 'completed' | 'waiting_approval' | 'failed' | 'halted' | 'rejected';
  pausedStepId: string | null;
  stepResults: Record<string, unknown>;
  error?: string;
}

interface AutomationRow {
  id: string;
  tenant_id: string;
  project_id: string | null;
  slug: string;
  name: string;
  trigger_source: string;
  trigger_event_type: string;
  schedule_cron: string | null;
  dag_json: string;
  grants_json: string;
  budget_cents: number | null;
  enabled: number;
  version: number;
  template_slug: string | null;
  created_by: string | null;
  created_at: number;
  updated_at: number;
}

interface AutomationRunRow {
  id: string;
  automation_id: string;
  tenant_id: string;
  project_id: string | null;
  event_id: string | null;
  workflow_instance_id: string | null;
  status: string;
  paused_step_id: string | null;
  step_results_json: string;
  tainted_untrusted: number;
  read_restricted: number;
  cost_micro_usd: number;
  error: string | null;
  started_at: number;
  finished_at: number | null;
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,48}$/;
const STEP_ID_RE = /^[a-z0-9_-]{1,48}$/;
const VALID_KINDS = new Set<AutomationStepKind>([
  'code',
  'connector',
  'app',
  'model',
  'approval',
  'propose_change',
  'propose_context',
]);

function toAutomation(row: AutomationRow): AutomationRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    projectId: row.project_id,
    slug: row.slug,
    name: row.name,
    triggerSource: row.trigger_source,
    triggerEventType: row.trigger_event_type,
    scheduleCron: row.schedule_cron,
    dag: JSON.parse(row.dag_json || '{"steps":[]}') as AutomationDag,
    grants: JSON.parse(row.grants_json || '[]') as GrantRule[],
    budgetCents: row.budget_cents,
    enabled: row.enabled === 1,
    version: row.version,
    templateSlug: row.template_slug,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Validate a declarative automation DAG (non-empty, unique step IDs, strictly acyclic forward order). */
export function validateAutomationDag(dag: AutomationDag): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!dag || !Array.isArray(dag.steps) || dag.steps.length === 0) {
    return { ok: false, errors: ['dag_must_have_at_least_one_step'] };
  }
  if (dag.steps.length > 32) {
    errors.push('dag_exceeds_max_32_steps');
  }
  const seen = new Set<string>();
  for (const step of dag.steps) {
    if (!step.id || !STEP_ID_RE.test(step.id)) errors.push(`invalid_step_id:${step.id}`);
    if (seen.has(step.id)) errors.push(`duplicate_step_id:${step.id}`);
    if (!VALID_KINDS.has(step.kind)) errors.push(`invalid_step_kind:${step.kind}`);
    if (step.sourceStepId && !seen.has(step.sourceStepId)) {
      errors.push(`source_step_must_precede:${step.id}->${step.sourceStepId}`);
    }
    if (step.kind === 'connector' && !step.connector?.operation) {
      errors.push(`connector_step_missing_operation:${step.id}`);
    }
    if (step.kind === 'model' && !step.model?.stepType) {
      errors.push(`model_step_missing_type:${step.id}`);
    }
    seen.add(step.id);
  }
  return { ok: errors.length === 0, errors };
}

export async function createAutomation(
  env: Pick<Env, 'DB'>,
  input: {
    tenantId: string;
    projectId?: string | null;
    slug: string;
    name: string;
    triggerSource: string;
    triggerEventType: string;
    scheduleCron?: string | null;
    dag: AutomationDag;
    grants?: GrantRule[];
    budgetCents?: number | null;
    templateSlug?: string | null;
    createdBy?: string | null;
  },
): Promise<AutomationRecord> {
  if (!SLUG_RE.test(input.slug)) throw new Error(`invalid_slug:${input.slug}`);
  const valid = validateAutomationDag(input.dag);
  if (!valid.ok) throw new Error(`invalid_dag:${valid.errors.join(',')}`);
  const id = `auto_${randomToken().slice(0, 20)}`;
  const t = now();
  await env.DB.prepare(
    `INSERT INTO automations
       (id, tenant_id, project_id, slug, name, trigger_source, trigger_event_type, schedule_cron,
        dag_json, grants_json, budget_cents, enabled, version, template_slug, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      input.tenantId,
      input.projectId ?? null,
      input.slug,
      input.name.trim(),
      input.triggerSource,
      input.triggerEventType,
      input.scheduleCron ?? null,
      JSON.stringify(input.dag),
      JSON.stringify(input.grants ?? []),
      input.budgetCents ?? null,
      input.templateSlug ?? null,
      input.createdBy ?? null,
      t,
      t,
    )
    .run();
  await appendJournal(env, {
    tenantId: input.tenantId,
    entityType: 'automation',
    entityId: id,
    event: 'released',
    actorType: input.createdBy ? 'human' : 'system',
    actorId: input.createdBy ?? 'system',
    payload: { slug: input.slug, templateSlug: input.templateSlug ?? null },
  });
  const row = await env.DB.prepare(`SELECT * FROM automations WHERE id = ?`).bind(id).first<AutomationRow>();
  if (!row) throw new Error('automation_insert_failed');
  return toAutomation(row);
}

export async function listAutomations(
  env: Pick<Env, 'DB'>,
  tenantId: string,
  projectId?: string,
): Promise<AutomationRecord[]> {
  const res = projectId
    ? await env.DB.prepare(
        `SELECT * FROM automations WHERE tenant_id = ? AND project_id = ? ORDER BY created_at DESC`,
      )
        .bind(tenantId, projectId)
        .all<AutomationRow>()
    : await env.DB.prepare(`SELECT * FROM automations WHERE tenant_id = ? ORDER BY created_at DESC`)
        .bind(tenantId)
        .all<AutomationRow>();
  return (res.results ?? []).map(toAutomation);
}

export async function findMatchingAutomations(
  env: Pick<Env, 'DB'>,
  tenantId: string,
  source: string,
  eventType: string,
): Promise<AutomationRecord[]> {
  const res = await env.DB.prepare(
    `SELECT * FROM automations
      WHERE tenant_id = ? AND enabled = 1
        AND trigger_source = ?
        AND (trigger_event_type = ? OR trigger_event_type = '*')
      ORDER BY created_at ASC`,
  )
    .bind(tenantId, source, eventType)
    .all<AutomationRow>();
  return (res.results ?? []).map(toAutomation);
}

async function resolveProposalUserId(env: Pick<Env, 'DB'>, tenantId: string, projectId: string | null): Promise<string | null> {
  if (projectId) {
    const p = await env.DB.prepare(`SELECT owner_user_id FROM projects WHERE id = ?`)
      .bind(projectId)
      .first<{ owner_user_id: string | null }>();
    if (p?.owner_user_id) return p.owner_user_id;
  }
  const ten = await env.DB.prepare(`SELECT owner_user_id FROM tenants WHERE id = ?`)
    .bind(tenantId)
    .first<{ owner_user_id: string | null }>();
  return ten?.owner_user_id ?? null;
}

async function runStepsFromIndex(
  env: Env,
  args: {
    automation: AutomationRecord;
    runId: string;
    startIndex: number;
    event: AutomationEventInput;
    results: Record<string, unknown>;
    taintedUntrusted: boolean;
    readRestricted: boolean;
    approvalClearedTaint: boolean;
    costMicroUsd: number;
    adapters: AutomationStepAdapters;
  },
): Promise<AutomationRunOutcome> {
  let { taintedUntrusted, readRestricted, approvalClearedTaint, costMicroUsd } = args;
  const { automation, runId, event, results, adapters } = args;

  for (let i = args.startIndex; i < automation.dag.steps.length; i += 1) {
    const step = automation.dag.steps[i];

    // Idempotent skip if already completed in a prior durable checkpoint.
    if (Object.prototype.hasOwnProperty.call(results, step.id)) continue;

    try {
      if (step.kind === 'approval') {
        await env.DB.prepare(
          `UPDATE automation_runs
              SET status = 'waiting_approval', paused_step_id = ?, step_results_json = ?,
                  tainted_untrusted = ?, read_restricted = ?, cost_micro_usd = ?
            WHERE id = ?`,
        )
          .bind(
            step.id,
            JSON.stringify(results),
            taintedUntrusted ? 1 : 0,
            readRestricted ? 1 : 0,
            costMicroUsd,
            runId,
          )
          .run();
        return { runId, status: 'waiting_approval', pausedStepId: step.id, stepResults: results };
      }

      if (step.kind === 'code') {
        results[step.id] = adapters.runCode
          ? await adapters.runCode(step, { event, results, automation, approvalClearedTaint })
          : { ok: true, handler: step.handler ?? 'noop', payload: event.payload };
      } else if (step.kind === 'app') {
        results[step.id] = adapters.runApp
          ? await adapters.runApp(step, { event, results, automation, approvalClearedTaint })
          : { ok: true, app: step.app };
      } else if (step.kind === 'connector') {
        const spec = step.connector!;
        // D5: untrusted input + restricted read cannot directly write externally without approval handoff.
        if (spec.effect === 'write-external' && taintedUntrusted && readRestricted && !approvalClearedTaint) {
          const err = 'taint_blocked:untrusted_and_restricted_cannot_write_external';
          await env.DB.prepare(
            `UPDATE automation_runs
                SET status = 'halted', error = ?, step_results_json = ?,
                    tainted_untrusted = ?, read_restricted = ?, cost_micro_usd = ?, finished_at = ?
              WHERE id = ?`,
          )
            .bind(err, JSON.stringify(results), 1, 1, costMicroUsd, now(), runId)
            .run();
          return { runId, status: 'halted', pausedStepId: null, stepResults: results, error: err };
        }
        const out = adapters.runConnector
          ? await adapters.runConnector(step, { event, results, automation, approvalClearedTaint })
          : { data: { ok: true }, restrictedData: Boolean(spec.restrictedData), costMicroUsd: 0 };
        if (spec.restrictedData || out.restrictedData) readRestricted = true;
        if (out.costMicroUsd && out.costMicroUsd > 0) costMicroUsd += out.costMicroUsd;
        results[step.id] = out.data;
      } else if (step.kind === 'model') {
        const out = adapters.runModel
          ? await adapters.runModel(step, { event, results, automation, approvalClearedTaint })
          : { output: { ok: true }, costMicroUsd: 0 };
        if (out.costMicroUsd && out.costMicroUsd > 0) {
          costMicroUsd += out.costMicroUsd;
          if (!out.alreadyMetered) await recordMeterEvent(env, {
            tenantId: automation.tenantId,
            projectId: automation.projectId ?? undefined,
            automationId: automation.id,
            category: 'model_tokens',
            units: 1,
            costMicroUsd: out.costMicroUsd,
          });
        }
        results[step.id] = out.output;
      } else if (step.kind === 'propose_change') {
        const src = step.sourceStepId ? (results[step.sourceStepId] as Record<string, unknown> | undefined) : undefined;
        const proposals = Array.isArray(src?.proposals)
          ? (src.proposals as Array<{ title?: string; detail?: string }>)
          : [
              {
                title: String(src?.title ?? step.config?.title ?? `Proposal from ${automation.name}`),
                detail: String(src?.detail ?? step.config?.detail ?? JSON.stringify(event.payload)),
              },
            ];
        const userId = await resolveProposalUserId(env, automation.tenantId, automation.projectId);
        const createdIds: number[] = [];
        const t = now();
        for (const p of proposals) {
          const title = String(p.title ?? '').trim().slice(0, 120);
          if (!title) continue;
          const detail = String(p.detail ?? title);
          const packet = buildDefaultWorkPacket({ title, body: detail });
          if (userId && automation.projectId) {
            const ticket = await env.DB.prepare(
              `INSERT INTO tickets
                 (user_id, project_id, title, status, attention, kind, requires, proposed, proposal_source, reporter_name, work_packet, created_at, updated_at)
               VALUES (?, ?, ?, 'new', 'checked', 'client', '[]', 1, 'automation', ?, ?, ?, ?) RETURNING id`,
            )
              .bind(userId, automation.projectId, title, `Automation (${automation.slug})`, JSON.stringify(packet), t, t)
              .first<{ id: number }>();
            if (ticket) {
              createdIds.push(ticket.id);
              await appendJournal(env, {
                tenantId: automation.tenantId,
                entityType: 'ticket',
                entityId: String(ticket.id),
                event: 'proposed',
                actorType: 'automation',
                actorId: automation.id,
                payload: { automationSlug: automation.slug, title },
              });
            }
          }
        }
        results[step.id] = { proposedTicketIds: createdIds };
      } else if (step.kind === 'propose_context') {
        const src = step.sourceStepId ? (results[step.sourceStepId] as Record<string, unknown> | undefined) : undefined;
        const title = String(src?.title ?? step.config?.title ?? `Proposed rule from ${automation.name}`).slice(0, 180);
        const body = String(src?.body ?? src?.rule ?? step.config?.body ?? JSON.stringify(event.payload)).slice(0, 3800);
        const item = await proposeContext(env, {
          tenantId: automation.tenantId,
          projectId: automation.projectId,
          kind: step.contextKind ?? 'rule',
          title,
          body,
          source: 'automation',
          createdBy: automation.id,
        });
        results[step.id] = { contextId: item.id, status: item.status };
      }

      // Durable checkpoint after each step.
      await env.DB.prepare(
        `UPDATE automation_runs
            SET step_results_json = ?, tainted_untrusted = ?, read_restricted = ?, cost_micro_usd = ?
          WHERE id = ?`,
      )
        .bind(
          JSON.stringify(results),
          taintedUntrusted ? 1 : 0,
          readRestricted ? 1 : 0,
          costMicroUsd,
          runId,
        )
        .run();
    } catch (err) {
      const msg = String((err as Error).message || err).slice(0, 400);
      await env.DB.prepare(
        `UPDATE automation_runs
            SET status = 'failed', error = ?, step_results_json = ?, cost_micro_usd = ?, finished_at = ?
          WHERE id = ?`,
      )
        .bind(msg, JSON.stringify(results), costMicroUsd, now(), runId)
        .run();
      return { runId, status: 'failed', pausedStepId: null, stepResults: results, error: msg };
    }
  }

  await env.DB.prepare(
    `UPDATE automation_runs
        SET status = 'completed', paused_step_id = NULL, step_results_json = ?,
            tainted_untrusted = ?, read_restricted = ?, cost_micro_usd = ?, finished_at = ?
      WHERE id = ?`,
  )
    .bind(
      JSON.stringify(results),
      taintedUntrusted ? 1 : 0,
      readRestricted ? 1 : 0,
      costMicroUsd,
      now(),
      runId,
    )
    .run();
  return { runId, status: 'completed', pausedStepId: null, stepResults: results };
}

/** Execute one automation run through the generic durable DAG runner. */
export async function executeAutomationRun(
  env: Env,
  input: {
    tenantId: string;
    automationId: string;
    event: AutomationEventInput;
    adapters?: AutomationStepAdapters;
    workflowInstanceId?: string;
  },
): Promise<AutomationRunOutcome> {
  const row = await env.DB.prepare(
    `SELECT * FROM automations WHERE id = ? AND tenant_id = ? AND enabled = 1`,
  )
    .bind(input.automationId, input.tenantId)
    .first<AutomationRow>();
  if (!row) throw new Error('automation_not_found');
  const automation = toAutomation(row);

  // P10 breakers & variable budget guard before launching.
  const [autoBreaker, projBreaker] = await Promise.all([
    getBreakerState(env, 'automation', automation.id),
    automation.projectId ? getBreakerState(env, 'project', automation.projectId) : Promise.resolve(null),
  ]);
  const runId = `arun_${randomToken().slice(0, 20)}`;
  const t = now();
  if (autoBreaker || projBreaker) {
    const err = `breaker_open:${(autoBreaker ?? projBreaker)!.tripKind}`;
    await env.DB.prepare(
      `INSERT INTO automation_runs
         (id, automation_id, tenant_id, project_id, event_id, workflow_instance_id, status, error, started_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, 'halted', ?, ?, ?)`,
    )
      .bind(runId, automation.id, automation.tenantId, automation.projectId, input.event.id ?? null, input.workflowInstanceId ?? null, err, t, t)
      .run();
    return { runId, status: 'halted', pausedStepId: null, stepResults: {}, error: err };
  }

  const budget = await evaluateBudget(env, {
    tenantId: automation.tenantId,
    projectId: automation.projectId ?? undefined,
    automationId: automation.id,
    category: 'model_tokens',
  });
  if (!budget.allowed) {
    const err = `budget:${budget.action}`;
    await env.DB.prepare(
      `INSERT INTO automation_runs
         (id, automation_id, tenant_id, project_id, event_id, workflow_instance_id, status, error, started_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, 'halted', ?, ?, ?)`,
    )
      .bind(runId, automation.id, automation.tenantId, automation.projectId, input.event.id ?? null, input.workflowInstanceId ?? null, err, t, t)
      .run();
    return { runId, status: 'halted', pausedStepId: null, stepResults: {}, error: err };
  }

  const taintedUntrusted = input.event.trustTier === 'untrusted';
  await env.DB.prepare(
    `INSERT INTO automation_runs
       (id, automation_id, tenant_id, project_id, event_id, workflow_instance_id, status,
        step_results_json, tainted_untrusted, read_restricted, cost_micro_usd, started_at)
     VALUES (?, ?, ?, ?, ?, ?, 'running', '{}', ?, 0, 0, ?)`,
  )
    .bind(
      runId,
      automation.id,
      automation.tenantId,
      automation.projectId,
      input.event.id ?? null,
      input.workflowInstanceId ?? null,
      taintedUntrusted ? 1 : 0,
      t,
    )
    .run();

  return runStepsFromIndex(env, {
    automation,
    runId,
    startIndex: 0,
    event: input.event,
    results: {},
    taintedUntrusted,
    readRestricted: false,
    approvalClearedTaint: false,
    costMicroUsd: 0,
    adapters: input.adapters ?? {},
  });
}

/** Resume a paused (`waiting_approval`) automation run after a human decision (`waitForEvent`). */
export async function resumeAutomationRun(
  env: Env,
  input: {
    tenantId: string;
    runId: string;
    approved: boolean;
    actorId: string;
    note?: string;
    event?: AutomationEventInput;
    adapters?: AutomationStepAdapters;
  },
): Promise<AutomationRunOutcome> {
  const runRow = await env.DB.prepare(
    `SELECT * FROM automation_runs WHERE id = ? AND tenant_id = ?`,
  )
    .bind(input.runId, input.tenantId)
    .first<AutomationRunRow>();
  if (!runRow) throw new Error('automation_run_not_found');
  if (runRow.status !== 'waiting_approval' || !runRow.paused_step_id) {
    throw new Error(`run_not_waiting_approval:${runRow.status}`);
  }
  const autoRow = await env.DB.prepare(`SELECT * FROM automations WHERE id = ? AND tenant_id = ?`)
    .bind(runRow.automation_id, input.tenantId)
    .first<AutomationRow>();
  if (!autoRow) throw new Error('automation_not_found');
  const automation = toAutomation(autoRow);

  const results = JSON.parse(runRow.step_results_json || '{}') as Record<string, unknown>;
  if (!input.approved) {
    results[runRow.paused_step_id] = { approved: false, actorId: input.actorId, note: input.note ?? null };
    await env.DB.prepare(
      `UPDATE automation_runs SET status = 'rejected', paused_step_id = NULL, step_results_json = ?, finished_at = ? WHERE id = ?`,
    )
      .bind(JSON.stringify(results), now(), runRow.id)
      .run();
    await appendJournal(env, {
      tenantId: input.tenantId,
      entityType: 'automation',
      entityId: automation.id,
      event: 'halted',
      actorType: 'human',
      actorId: input.actorId,
      payload: { runId: runRow.id, stepId: runRow.paused_step_id, approved: false, note: input.note ?? null },
    });
    return { runId: runRow.id, status: 'rejected', pausedStepId: null, stepResults: results };
  }

  const pausedIdx = automation.dag.steps.findIndex((s) => s.id === runRow.paused_step_id);
  if (pausedIdx < 0) throw new Error('paused_step_missing');

  results[runRow.paused_step_id] = { approved: true, actorId: input.actorId, note: input.note ?? null };
  await appendJournal(env, {
    tenantId: input.tenantId,
    entityType: 'automation',
    entityId: automation.id,
    event: 'approved',
    actorType: 'human',
    actorId: input.actorId,
    payload: { runId: runRow.id, stepId: runRow.paused_step_id, approved: true, note: input.note ?? null },
  });

  const event: AutomationEventInput = input.event ?? {
    id: runRow.event_id ?? undefined,
    tenantId: input.tenantId,
    projectId: runRow.project_id,
    source: automation.triggerSource,
    eventType: automation.triggerEventType,
    trustTier: runRow.tainted_untrusted ? 'untrusted' : 'trusted',
    payload: {},
  };

  return runStepsFromIndex(env, {
    automation,
    runId: runRow.id,
    startIndex: pausedIdx + 1,
    event,
    results,
    taintedUntrusted: runRow.tainted_untrusted === 1,
    readRestricted: runRow.read_restricted === 1,
    approvalClearedTaint: true,
    costMicroUsd: runRow.cost_micro_usd,
    adapters: input.adapters ?? {},
  });
}


/* ==================== P1: production runtime step adapters ==================== */

type ProductionAutomationEnv = Env & {
  TENANT_WORKERS?: WorkerLoader;
  OPENAI_API_KEY?: string;
  OPENAI_BASE_URL?: string;
  OPENAI_MODEL?: string;
  ANTHROPIC_API_KEY?: string;
  ANTHROPIC_BASE_URL?: string;
  ANTHROPIC_MODEL?: string;
};

export interface ProductionAutomationAdapterOptions {
  fetchImpl?: typeof fetch;
  brokerRegistry?: BrokerRegistry;
  appRuntimeAdapter?: AppRuntimeAdapter;
  workerLoader?: WorkerLoader;
}

function stepConfig(step: AutomationStepDef): Record<string, unknown> {
  return step.config && typeof step.config === 'object' ? step.config : {};
}

function probeTargets(config: Record<string, unknown>): string[] {
  const out: string[] = [];
  const add = (value: unknown) => {
    if (typeof value === 'string' && value.trim()) out.push(value.trim());
    else if (value && typeof value === 'object' && typeof (value as { url?: unknown }).url === 'string') {
      out.push(String((value as { url: string }).url).trim());
    }
  };
  if (Array.isArray(config.targetUrls)) config.targetUrls.forEach(add);
  if (Array.isArray(config.targets)) config.targets.forEach(add);
  add(config.url);
  return [...new Set(out.filter(Boolean))].slice(0, 20);
}

/** Deterministic SSRF-safe reliability probe used by the built-in v1 monitor template. */
export async function runReliabilityProbe(
  step: AutomationStepDef,
  opts: { fetchImpl?: typeof fetch } = {},
): Promise<{
  ok: boolean;
  results: Array<{ url: string; ok: boolean; status: number; latencyMs: number; error?: string }>;
  failures: Array<{ url: string; status: number; error?: string }>;
}> {
  const doFetch = opts.fetchImpl ?? fetch;
  const results: Array<{ url: string; ok: boolean; status: number; latencyMs: number; error?: string }> = [];
  for (const rawUrl of probeTargets(stepConfig(step))) {
    const started = Date.now();
    let status = 0;
    let error: string | undefined;
    try {
      const host = new URL(rawUrl).hostname.toLowerCase();
      const url = validateOutboundUrl(rawUrl, [host]);
      const res = await doFetch(url.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(8_000),
      });
      status = res.status;
      if (status >= 400) error = `http_${status}`;
    } catch (err) {
      error = String((err as Error).message || err).slice(0, 180);
    }
    results.push({
      url: rawUrl,
      ok: !error && status > 0 && status < 400,
      status,
      latencyMs: Date.now() - started,
      ...(error ? { error } : {}),
    });
  }
  const failures = results.filter((r) => !r.ok).map(({ url, status, error }) => ({ url, status, error }));
  return { ok: failures.length === 0, results, failures };
}

async function numberQuery(
  env: Env,
  sql: string,
  params: Array<string | number | null>,
  column = 'value',
): Promise<number> {
  const row = await env.DB.prepare(sql).bind(...params).first<Record<string, unknown>>();
  const value = row?.[column];
  return typeof value === 'number' && Number.isFinite(value) ? value : Number(value ?? 0) || 0;
}

/** Real digest aggregation over tenant/project control-plane tables; no model call and no fake metrics. */
export async function runDigestAggregate(
  env: Env,
  input: { tenantId: string; projectId?: string | null; windowDays?: number },
): Promise<{
  windowDays: number;
  completedCount: number;
  openCount: number;
  variableCostMicroUsd: number;
  servingCostMicroUsd: number;
  breakerTrips: number;
}> {
  const windowDays = Math.max(1, Math.min(90, Math.floor(input.windowDays ?? 7)));
  const since = now() - windowDays * 86_400;
  const projectId = input.projectId ?? null;

  const completedCount = projectId
    ? await numberQuery(
        env,
        `SELECT COUNT(*) AS value FROM automation_runs
          WHERE tenant_id = ? AND project_id = ? AND status = 'completed' AND finished_at >= ?`,
        [input.tenantId, projectId, since],
      )
    : await numberQuery(
        env,
        `SELECT COUNT(*) AS value FROM automation_runs
          WHERE tenant_id = ? AND status = 'completed' AND finished_at >= ?`,
        [input.tenantId, since],
      );

  const openCount = projectId
    ? await numberQuery(
        env,
        `SELECT COUNT(*) AS value FROM tickets
          WHERE project_id = ? AND status NOT IN ('done', 'declined')`,
        [projectId],
      )
    : await numberQuery(
        env,
        `SELECT COUNT(*) AS value FROM tickets t
           JOIN projects p ON p.id = t.project_id
          WHERE p.tenant_id = ? AND t.status NOT IN ('done', 'declined')`,
        [input.tenantId],
      );

  const meterWhere = projectId
    ? `tenant_id = ? AND project_id = ? AND created_at >= ?`
    : `tenant_id = ? AND created_at >= ?`;
  const meterParams = projectId ? [input.tenantId, projectId, since] : [input.tenantId, since];
  const variableCostMicroUsd = await numberQuery(
    env,
    `SELECT COALESCE(SUM(cost_micro_usd), 0) AS value FROM meter_events
      WHERE ${meterWhere} AND category IN ('model_tokens', 'connector_call', 'human_review', 'build_compute')`,
    meterParams,
  );
  const servingCostMicroUsd = await numberQuery(
    env,
    `SELECT COALESCE(SUM(cost_micro_usd), 0) AS value FROM meter_events
      WHERE ${meterWhere} AND category = 'serving_compute'`,
    meterParams,
  );

  const breakerTrips = projectId
    ? await numberQuery(
        env,
        `SELECT COUNT(*) AS value FROM breaker_states
          WHERE tripped_at >= ? AND ((scope_type = 'project' AND scope_id = ?) OR (scope_type = 'tenant' AND scope_id = ?))`,
        [since, projectId, input.tenantId],
      )
    : await numberQuery(
        env,
        `SELECT COUNT(*) AS value FROM breaker_states
          WHERE tripped_at >= ? AND ((scope_type = 'tenant' AND scope_id = ?)
            OR (scope_type = 'project' AND scope_id IN (SELECT id FROM projects WHERE tenant_id = ?)))`,
        [since, input.tenantId, input.tenantId],
      );

  return { windowDays, completedCount, openCount, variableCostMicroUsd, servingCostMicroUsd, breakerTrips };
}

function dynamicCodeRunnerSource(): string {
  return `import * as handlerModule from './handler.js';

function pickHandler(module, name) {
  const candidate = module.default ?? module;
  if (typeof candidate === 'function') return candidate;
  if (candidate && typeof candidate.run === 'function') return candidate.run;
  if (candidate && name && typeof candidate[name] === 'function') return candidate[name];
  if (typeof module.run === 'function') return module.run;
  if (name && typeof module[name] === 'function') return module[name];
  return null;
}

export default {
  async fetch(request, env) {
    try {
      const payload = await request.json();
      const handler = pickHandler(handlerModule, env.HANDLER_NAME);
      if (!handler) return Response.json({ ok: false, error: 'custom_code_handler_not_exported' }, { status: 500 });
      const data = await handler({
        step: payload.step,
        event: payload.event,
        results: payload.results,
        input: payload.input,
      });
      return Response.json({ ok: true, data: data === undefined ? null : data });
    } catch (error) {
      return Response.json({ ok: false, error: String((error && error.message) || error).slice(0, 300) }, { status: 500 });
    }
  },
};
`;
}

async function invokeDynamicCodeHandler(
  env: ProductionAutomationEnv,
  loader: WorkerLoader,
  step: AutomationStepDef,
  ctx: AutomationStepContext,
): Promise<unknown> {
  const config = stepConfig(step);
  const handlerSource =
    typeof config.source === 'string'
      ? config.source
      : typeof config.code === 'string'
        ? config.code
        : typeof config.module === 'string'
          ? config.module
          : `export async function run() { throw new Error('custom_code_source_missing'); }`;
  const handlerName = step.handler ?? 'custom';
  const safeName = handlerName.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 48) || 'custom';
  const worker = loader.get(`automation-code:${safeName}`, () => ({
    compatibilityDate: '2026-09-01',
    mainModule: 'runner.js',
    modules: {
      'runner.js': dynamicCodeRunnerSource(),
      'handler.js': handlerSource,
    },
    env: { HANDLER_NAME: handlerName },
    globalOutbound: null,
  }));
  const entrypoint = worker.getEntrypoint();
  const response = await entrypoint.fetch(
    new Request('https://automation-code.internal/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        step: { id: step.id, handler: step.handler ?? null, config },
        event: ctx.event,
        results: ctx.results,
        input: config.input ?? null,
      }),
    }),
  );
  const body = (await response.json().catch(() => null)) as { ok?: boolean; data?: unknown; error?: string } | null;
  if (!response.ok || body?.ok !== true) {
    throw new Error(`dynamic_code_failed:${body?.error ?? `http_${response.status}`}`);
  }
  return body.data;
}

function envWithOpenAiCompatibleFallback(env: ProductionAutomationEnv): Env {
  if (env.DEEPSEEK_API_KEY || env.OPENROUTER_API_KEY || env.REVIEW_API_KEY) return env;
  if (env.OPENAI_API_KEY) {
    return {
      ...env,
      REVIEW_API_KEY: env.OPENAI_API_KEY,
      REVIEW_API_BASE: env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1',
      REVIEW_MODEL: env.OPENAI_MODEL ?? 'gpt-6.1-terra',
    };
  }
  if (env.ANTHROPIC_API_KEY) {
    return {
      ...env,
      REVIEW_API_KEY: env.ANTHROPIC_API_KEY,
      REVIEW_API_BASE: env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com/v1',
      REVIEW_MODEL: env.ANTHROPIC_MODEL ?? 'claude-haiku-4-5',
    };
  }
  return env;
}

/**
 * Production adapters for P5 automation steps. Every step dispatches to the
 * real subsystem (connector engine, portal-app runtime, model gateway, or a
 * deterministic built-in). Unknown custom code handlers fail closed unless a
 * zero-egress dynamic worker loader is bound; they never return fake success.
 */
export function createProductionAutomationAdapters(
  env: ProductionAutomationEnv,
  options: ProductionAutomationAdapterOptions = {},
): AutomationStepAdapters {
  const brokerRegistry = options.brokerRegistry ?? createProductionAuthBrokerRegistry(env);
  const appRuntimeAdapter = options.appRuntimeAdapter ?? createProductionAppRuntimeAdapter(env);
  const loader = options.workerLoader ?? env.TENANT_WORKERS;

  return {
    async runCode(step, ctx) {
      if (step.handler === 'reliability_probe') {
        return runReliabilityProbe(step, { fetchImpl: options.fetchImpl });
      }
      if (step.handler === 'digest_aggregate') {
        return runDigestAggregate(env, {
          tenantId: ctx.event.tenantId,
          projectId: ctx.event.projectId ?? ctx.automation?.projectId ?? null,
          windowDays: Number(stepConfig(step).windowDays ?? 7),
        });
      }
      if (!loader) {
        throw new Error(`runtime_unavailable: dynamic_worker_loader_not_bound`);
      }
      return invokeDynamicCodeHandler(env, loader, step, ctx);
    },

    async runConnector(step, ctx) {
      const spec = step.connector;
      if (!spec) throw new Error(`connector_step_missing_spec:${step.id}`);
      if (!spec.bindingId) throw new Error(`connector_binding_required:${step.id}`);
      const config = stepConfig(step);
      const result = await invokeConnectorOperation(env, {
        tenantId: ctx.event.tenantId,
        projectId: ctx.event.projectId ?? ctx.automation?.projectId ?? undefined,
        bindingId: spec.bindingId,
        operation: spec.operation,
        resource: spec.resource,
        params: (config.params as Record<string, unknown> | undefined) ?? {},
        body: config.body !== undefined ? config.body : ctx.event.payload,
        principalType: 'automation',
        principalId: ctx.automation?.id ?? 'automation',
        callerGrants: ctx.automation?.grants ?? [],
        preApproved: Boolean(config.preApproved) || Boolean(ctx.approvalClearedTaint),
        approvedByHuman: Boolean(ctx.approvalClearedTaint),
        writeMode: (config.writeMode as 'dry_run' | 'pause_resume' | 'deferred_outbox' | undefined) ?? 'deferred_outbox',
        observedClassifications: (config.classifications as string[] | undefined) ?? [],
        workflowInstanceId: ctx.event.id,
        fetchImpl: options.fetchImpl as never,
        brokerRegistry,
      });
      if (result.status === 'blocked') throw new Error(`connector_blocked:${result.reason}`);
      if (result.status === 'executed' && result.httpStatus >= 400) {
        throw new Error(`connector_http_${result.httpStatus}`);
      }
      return {
        data: result,
        restrictedData: Boolean(spec.restrictedData) || (result.status === 'executed' && result.classifications.includes('restricted')),
        costMicroUsd: 0,
        alreadyMetered: true,
      };
    },

    async runApp(step, ctx) {
      const spec = step.app;
      if (!spec) throw new Error(`app_step_missing_spec:${step.id}`);
      const artifactId = spec.artifactId ?? (stepConfig(step).artifactId as string | undefined);
      if (!artifactId) throw new Error(`app_artifact_required:${step.id}`);
      const out = await invokePortalAppOperation(env, {
        tenantId: ctx.event.tenantId,
        artifactId,
        slot: (stepConfig(step).slot as 'preview' | 'production' | undefined) ?? 'production',
        operation: spec.operation,
        resource: spec.resource,
        input: stepConfig(step).input ?? { event: ctx.event.payload, results: ctx.results },
        principalType: 'automation',
        principalId: ctx.automation?.id ?? 'automation',
        callerGrants: ctx.automation?.grants ?? [],
        runtimeAdapter: appRuntimeAdapter,
      });
      if (!out.ok) throw new Error(out.error ?? 'app_invoke_failed');
      return out.data;
    },

    async runModel(step, ctx) {
      const spec = step.model;
      if (!spec) throw new Error(`model_step_missing_spec:${step.id}`);
      const result = await runTypedModelStep(envWithOpenAiCompatibleFallback(env), {
        tenantId: ctx.event.tenantId,
        projectId: ctx.event.projectId ?? ctx.automation?.projectId ?? null,
        stepId: step.id,
        stepType: spec.stepType,
        systemPrompt: spec.prompt,
        input: { event: ctx.event.payload, results: ctx.results },
        fetchImpl: options.fetchImpl,
      });
      if (!result.ok) throw new Error(`model_step_failed:${result.error}`);
      return { output: result.output, costMicroUsd: result.costMicroUsd, alreadyMetered: true };
    },
  };
}

/* ==================== F2: Replay / Mock Test Harness ==================== */

export interface ReplayTraceEntry {
  stepId: string;
  kind: AutomationStepKind;
  ok: boolean;
  output?: unknown;
  error?: string;
}

/** Pure in-memory replay harness — tests any automation DAG with zero D1 writes and zero external calls. */
export async function replayAutomationDryRun(
  dag: AutomationDag,
  mockEvent: AutomationEventInput,
  opts: { adapters?: AutomationStepAdapters; mockApprovals?: Record<string, boolean> } = {},
): Promise<{ ok: boolean; status: string; trace: ReplayTraceEntry[] }> {
  const valid = validateAutomationDag(dag);
  if (!valid.ok) {
    return { ok: false, status: 'invalid_dag', trace: [{ stepId: '_dag', kind: 'code', ok: false, error: valid.errors.join(',') }] };
  }
  const results: Record<string, unknown> = {};
  const trace: ReplayTraceEntry[] = [];
  let taintedUntrusted = mockEvent.trustTier === 'untrusted';
  let readRestricted = false;
  let approvalCleared = false;
  const adapters = opts.adapters ?? {};

  for (const step of dag.steps) {
    if (step.kind === 'approval') {
      const decision = opts.mockApprovals?.[step.id];
      if (decision === undefined) {
        trace.push({ stepId: step.id, kind: step.kind, ok: true, output: { paused: true } });
        return { ok: true, status: 'waiting_approval', trace };
      }
      if (!decision) {
        trace.push({ stepId: step.id, kind: step.kind, ok: false, output: { approved: false } });
        return { ok: false, status: 'rejected', trace };
      }
      approvalCleared = true;
      results[step.id] = { approved: true };
      trace.push({ stepId: step.id, kind: step.kind, ok: true, output: results[step.id] });
      continue;
    }
    if (step.kind === 'connector' && step.connector?.effect === 'write-external' && taintedUntrusted && readRestricted && !approvalCleared) {
      const err = 'taint_blocked:untrusted_and_restricted_cannot_write_external';
      trace.push({ stepId: step.id, kind: step.kind, ok: false, error: err });
      return { ok: false, status: 'halted', trace };
    }
    try {
      let out: unknown = { simulated: true };
      if (step.kind === 'code' && adapters.runCode) out = await adapters.runCode(step, { event: mockEvent, results });
      else if (step.kind === 'connector' && adapters.runConnector) {
        const res = await adapters.runConnector(step, { event: mockEvent, results });
        if (step.connector?.restrictedData || res.restrictedData) readRestricted = true;
        out = res.data;
      } else if (step.kind === 'app' && adapters.runApp) out = await adapters.runApp(step, { event: mockEvent, results });
      else if (step.kind === 'model' && adapters.runModel) out = (await adapters.runModel(step, { event: mockEvent, results })).output;
      else if (step.kind === 'propose_change' || step.kind === 'propose_context') {
        out = { dryRunProposed: true, sourceStepId: step.sourceStepId ?? null };
      }
      results[step.id] = out;
      trace.push({ stepId: step.id, kind: step.kind, ok: true, output: out });
    } catch (err) {
      const msg = String((err as Error).message || err);
      trace.push({ stepId: step.id, kind: step.kind, ok: false, error: msg });
      return { ok: false, status: 'failed', trace };
    }
  }
  return { ok: true, status: 'completed', trace };
}

/* ==================== F4: Built-in v1 Feature Templates ==================== */

export interface AutomationTemplateDef {
  slug: string;
  name: string;
  triggerSource: string;
  triggerEventType: string;
  defaultCron: string | null;
  dag: AutomationDag;
}

/**
 * Domain-agnostic declarative templates that replace hard-coded SF v1 features
 * (Watchmen, Weekly Digest, Transcript Split, Feedback -> Rule).
 */
export const BUILTIN_AUTOMATION_TEMPLATES: Record<string, AutomationTemplateDef> = {
  'reliability-monitor': {
    slug: 'reliability-monitor',
    name: 'Scheduled Reliability Monitor',
    triggerSource: 'schedule',
    triggerEventType: 'monitor.due',
    defaultCron: '0 6 * * *',
    dag: {
      steps: [
        { id: 'check_target', kind: 'code', handler: 'reliability_probe' },
        { id: 'file_proposal', kind: 'propose_change', sourceStepId: 'check_target' },
      ],
    },
  },
  'periodic-digest': {
    slug: 'periodic-digest',
    name: 'Periodic Summary Digest',
    triggerSource: 'schedule',
    triggerEventType: 'digest.due',
    defaultCron: '0 15 * * 5',
    dag: {
      steps: [
        { id: 'aggregate_metrics', kind: 'code', handler: 'digest_aggregate' },
        { id: 'approve_send', kind: 'approval', approvalPrompt: 'Approve sending periodic digest?' },
        {
          id: 'send_digest',
          kind: 'connector',
          connector: { operation: 'send_message', resource: 'digest:owner', effect: 'write-external' },
        },
      ],
    },
  },
  'notes-to-proposals': {
    slug: 'notes-to-proposals',
    name: 'Notes to Change Proposals',
    triggerSource: 'file',
    triggerEventType: 'notes.dropped',
    defaultCron: null,
    dag: {
      steps: [
        {
          id: 'extract_items',
          kind: 'model',
          model: { stepType: 'extract', prompt: 'Extract concrete change proposals with quotes from the provided notes.' },
        },
        { id: 'create_proposals', kind: 'propose_change', sourceStepId: 'extract_items' },
      ],
    },
  },
  'feedback-to-rule': {
    slug: 'feedback-to-rule',
    name: 'Feedback to Proposed Context Rule',
    triggerSource: 'feedback',
    triggerEventType: 'reply.feedback',
    defaultCron: null,
    dag: {
      steps: [
        {
          id: 'extract_rule',
          kind: 'model',
          model: { stepType: 'extract', prompt: 'Draft one concise proposed context rule from the user feedback.' },
        },
        { id: 'propose_rule', kind: 'propose_context', sourceStepId: 'extract_rule', contextKind: 'rule' },
      ],
    },
  },
};

export async function instantiateAutomationTemplate(
  env: Pick<Env, 'DB'>,
  input: {
    tenantId: string;
    projectId?: string | null;
    templateSlug: string;
    slug?: string;
    name?: string;
    scheduleCron?: string | null;
    createdBy?: string | null;
  },
): Promise<AutomationRecord> {
  const tpl = BUILTIN_AUTOMATION_TEMPLATES[input.templateSlug];
  if (!tpl) throw new Error(`unknown_template:${input.templateSlug}`);
  return createAutomation(env, {
    tenantId: input.tenantId,
    projectId: input.projectId ?? null,
    slug: input.slug ?? tpl.slug,
    name: input.name ?? tpl.name,
    triggerSource: tpl.triggerSource,
    triggerEventType: tpl.triggerEventType,
    scheduleCron: input.scheduleCron !== undefined ? input.scheduleCron : tpl.defaultCron,
    dag: tpl.dag,
    templateSlug: tpl.slug,
    createdBy: input.createdBy ?? null,
  });
}
