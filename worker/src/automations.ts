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

export interface AutomationStepAdapters {
  runCode?: (
    step: AutomationStepDef,
    ctx: { event: AutomationEventInput; results: Record<string, unknown> },
  ) => Promise<unknown>;
  runConnector?: (
    step: AutomationStepDef,
    ctx: { event: AutomationEventInput; results: Record<string, unknown> },
  ) => Promise<{ data: unknown; restrictedData?: boolean; costMicroUsd?: number }>;
  runApp?: (
    step: AutomationStepDef,
    ctx: { event: AutomationEventInput; results: Record<string, unknown> },
  ) => Promise<unknown>;
  runModel?: (
    step: AutomationStepDef,
    ctx: { event: AutomationEventInput; results: Record<string, unknown> },
  ) => Promise<{ output: unknown; costMicroUsd?: number }>;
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
          ? await adapters.runCode(step, { event, results })
          : { ok: true, handler: step.handler ?? 'noop', payload: event.payload };
      } else if (step.kind === 'app') {
        results[step.id] = adapters.runApp
          ? await adapters.runApp(step, { event, results })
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
          ? await adapters.runConnector(step, { event, results })
          : { data: { ok: true }, restrictedData: Boolean(spec.restrictedData), costMicroUsd: 0 };
        if (spec.restrictedData || out.restrictedData) readRestricted = true;
        if (out.costMicroUsd && out.costMicroUsd > 0) costMicroUsd += out.costMicroUsd;
        results[step.id] = out.data;
      } else if (step.kind === 'model') {
        const out = adapters.runModel
          ? await adapters.runModel(step, { event, results })
          : { output: { ok: true }, costMicroUsd: 0 };
        if (out.costMicroUsd && out.costMicroUsd > 0) {
          costMicroUsd += out.costMicroUsd;
          await recordMeterEvent(env, {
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
