/*
 * Software Factory v3 — Cloudflare-native runtime entrypoint classes.
 *
 * These classes are deliberately free of runtime `cloudflare:workers` imports:
 * workerd only requires the exported constructor/run shape, and keeping the
 * module import-free lets the Node unit-test runner load the same file without
 * a shim for Cloudflare's virtual module.
 */
import type { WorkflowEvent, WorkflowStep } from 'cloudflare:workers';
import { decoder, encoder, type Env } from './shared.ts';
import {
  createProductionAutomationAdapters,
  executeAutomationRun,
  resumeAutomationRun,
  type AutomationEventInput,
  type AutomationStepAdapters,
  type AutomationStepDef,
} from './automations.ts';

type FactoryCloudflareEnv = Env & {
  TENANT_WORKERS?: WorkerLoader;
  APP_STATE?: DurableObjectNamespace;
};

export interface FactoryAutomationWorkflowParams {
  tenantId: string;
  automationId: string;
  event: AutomationEventInput;
}

function workflowBoundAdapters(env: FactoryCloudflareEnv, workflowStep: WorkflowStep): AutomationStepAdapters {
  const base = createProductionAutomationAdapters(env);
  const durable = <T>(stepDef: AutomationStepDef, work: () => Promise<T>): Promise<T> =>
    workflowStep.do(
      `automation-step:${stepDef.id}`,
      {
        retries: { limit: 3, delay: '1 second', backoff: 'exponential' },
        timeout: '5 minutes',
      },
      async () => (await work()) as never,
    ) as Promise<T>;
  return {
    runCode: base.runCode ? (stepDef, ctx) => durable(stepDef, () => base.runCode!(stepDef, ctx)) : undefined,
    runConnector: base.runConnector ? (stepDef, ctx) => durable(stepDef, () => base.runConnector!(stepDef, ctx)) : undefined,
    runApp: base.runApp ? (stepDef, ctx) => durable(stepDef, () => base.runApp!(stepDef, ctx)) : undefined,
    runModel: base.runModel ? (stepDef, ctx) => durable(stepDef, () => base.runModel!(stepDef, ctx)) : undefined,
  };
}

/**
 * One statically registered Workflow class for every tenant automation DAG.
 * Each adapter-backed DAG step is a durable `step.do` boundary; human approval
 * pauses the instance in `step.waitForEvent` and resumes the same durable run
 * without re-executing completed steps. The Workflow instance id is written to
 * `automation_runs.workflow_instance_id` by `executeAutomationRun`.
 */
export class FactoryAutomationWorkflow {
  protected readonly ctx: ExecutionContext;
  protected readonly env: FactoryCloudflareEnv;

  constructor(ctx: ExecutionContext, env: FactoryCloudflareEnv) {
    this.ctx = ctx;
    this.env = env;
  }

  async run(
    event: Readonly<WorkflowEvent<FactoryAutomationWorkflowParams>>,
    step: WorkflowStep,
  ): Promise<unknown> {
    const params = event.payload;
    if (!params?.tenantId || !params.automationId || !params.event) {
      throw new Error('invalid_factory_automation_workflow_params');
    }
    const adapters = workflowBoundAdapters(this.env, step);
    let outcome = await executeAutomationRun(this.env, {
      tenantId: params.tenantId,
      automationId: params.automationId,
      event: params.event,
      adapters,
      workflowInstanceId: event.instanceId,
    });

    const seenApprovals = new Set<string>();
    while (outcome.status === 'waiting_approval' && outcome.pausedStepId) {
      const pausedStepId = outcome.pausedStepId;
      if (seenApprovals.has(`${outcome.runId}:${pausedStepId}`)) {
        throw new Error(`approval_loop_detected:${pausedStepId}`);
      }
      seenApprovals.add(`${outcome.runId}:${pausedStepId}`);
      const approvalEvent = await step.waitForEvent<{ approved?: boolean; actorId?: string; note?: string }>(
        `approval:${outcome.runId}:${pausedStepId}`,
        { type: 'factory.automation.approval', timeout: '7 days' },
      );
      outcome = await resumeAutomationRun(this.env, {
        tenantId: params.tenantId,
        runId: outcome.runId,
        approved: Boolean(approvalEvent.payload?.approved),
        actorId: approvalEvent.payload?.actorId ?? 'workflow-event',
        note: approvalEvent.payload?.note,
        event: params.event,
        adapters,
      });
    }

    if (outcome.status === 'failed' || outcome.status === 'halted') {
      throw new Error(outcome.error ?? `automation_${outcome.status}`);
    }
    return outcome;
  }
}

interface AppStateKvRow extends Record<string, SqlStorageValue> {
  key: string;
  value_json: string;
}

/**
 * SQLite-backed per-(artifactId, slot) Portal App state object. Values are
 * JSON-serialized; snapshots are deterministic versioned bytes suitable for R2.
 */
export class PortalAppStateDO {
  protected readonly ctx: DurableObjectState;
  protected readonly env: unknown;
  private readonly memory = new Map<string, string>();
  private readonly sqlReady: boolean;

  constructor(ctx: DurableObjectState, env: unknown) {
    this.ctx = ctx;
    this.env = env;
    this.sqlReady = Boolean(ctx.storage.sql);
    if (this.sqlReady) {
      ctx.storage.sql.exec(
        `CREATE TABLE IF NOT EXISTS app_kv (
          key TEXT PRIMARY KEY,
          value_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        )`,
      );
    }
  }

  private nowSeconds(): number {
    return Math.floor(Date.now() / 1000);
  }

  private readJson(key: string): unknown {
    if (!this.sqlReady) {
      const raw = this.memory.get(key);
      return raw === undefined ? null : JSON.parse(raw);
    }
    const rows = this.ctx.storage.sql
      .exec<AppStateKvRow>('SELECT key, value_json FROM app_kv WHERE key = ?', key)
      .toArray();
    if (rows.length === 0) return null;
    return JSON.parse(rows[0].value_json);
  }

  private writeJson(key: string, value: unknown): void {
    const raw = JSON.stringify(value ?? null);
    if (!this.sqlReady) {
      this.memory.set(key, raw);
      return;
    }
    this.ctx.storage.sql.exec(
      'INSERT INTO app_kv (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at',
      key,
      raw,
      this.nowSeconds(),
    );
  }

  private deleteJson(key: string): boolean {
    if (!this.sqlReady) return this.memory.delete(key);
    const cursor = this.ctx.storage.sql.exec('DELETE FROM app_kv WHERE key = ?', key);
    return cursor.rowsWritten > 0;
  }

  private rows(): Array<{ key: string; value: unknown }> {
    if (!this.sqlReady) {
      return [...this.memory.entries()].map(([key, raw]) => ({ key, value: JSON.parse(raw) }));
    }
    return this.ctx.storage.sql
      .exec<AppStateKvRow>('SELECT key, value_json FROM app_kv ORDER BY key')
      .toArray()
      .map((row) => ({ key: row.key, value: JSON.parse(row.value_json) }));
  }

  async getStateValue(key: string): Promise<unknown> {
    return this.readJson(key);
  }

  async setStateValue(key: string, value: unknown): Promise<{ ok: true }> {
    if (!key) throw new Error('state_key_required');
    this.writeJson(key, value);
    return { ok: true };
  }

  async deleteStateValue(key: string): Promise<{ deleted: boolean }> {
    return { deleted: this.deleteJson(key) };
  }

  /** Export deterministic versioned snapshot bytes for R2. */
  async exportState(): Promise<Uint8Array> {
    return encoder.encode(JSON.stringify({ version: 1, exportedAt: this.nowSeconds(), rows: this.rows() }));
  }

  /** Replace the object's state from bytes produced by exportState(). */
  async importState(bytes: Uint8Array | ArrayBuffer): Promise<{ ok: true; rows: number }> {
    const bytesView = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const parsed = JSON.parse(decoder.decode(bytesView)) as { version?: number; rows?: Array<{ key: string; value: unknown }> };
    if (parsed.version !== 1 || !Array.isArray(parsed.rows)) throw new Error('invalid_state_snapshot');
    const replaceRows = () => {
      if (!this.sqlReady) this.memory.clear();
      else this.ctx.storage.sql.exec('DELETE FROM app_kv');
      for (const row of parsed.rows!) {
        if (!row || typeof row.key !== 'string' || !row.key) continue;
        this.writeJson(row.key, row.value);
      }
    };
    if (typeof this.ctx.storage.transaction === 'function') {
      await this.ctx.storage.transaction(async () => replaceRows());
    } else {
      replaceRows();
    }
    return { ok: true, rows: parsed.rows.length };
  }

  /** Small HTTP debugging/control surface; the runtime normally uses RPC methods. */
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/export') {
      return new Response(await this.exportState(), {
        headers: { 'content-type': 'application/octet-stream' },
      });
    }
    if (request.method === 'POST' && url.pathname === '/import') {
      const bytes = new Uint8Array(await request.arrayBuffer());
      return Response.json(await this.importState(bytes));
    }
    const match = url.pathname.match(/^\/state\/(.+)$/);
    if (!match) return new Response('not found', { status: 404 });
    const key = decodeURIComponent(match[1]);
    if (request.method === 'GET') return Response.json({ value: await this.getStateValue(key) });
    if (request.method === 'PUT' || request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as { value?: unknown };
      return Response.json(await this.setStateValue(key, body.value));
    }
    if (request.method === 'DELETE') return Response.json(await this.deleteStateValue(key));
    return new Response('method not allowed', { status: 405 });
  }
}
