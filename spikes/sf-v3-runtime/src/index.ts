/**
 * sf-v3 runtime spike — single worker containing:
 *
 *   PortalAppSupervisor  Durable Object (SQLite storage, ctx.storage.sql).
 *                        Owns per-tenant app records and loads tenant code
 *                        through the WorkerLoader binding with
 *                        globalOutbound: null (zero direct egress — RPC only).
 *
 *   AutomationWorkflow   ONE statically registered WorkflowEntrypoint that
 *                        runs ANY tenant's declarative DAG (event.payload.dag)
 *                        using step.do for steps and step.waitForEvent for
 *                        approvals. No per-tenant workflow classes.
 *
 *   fetch entrypoint     Typed RPC-ish surface: grant intersection is
 *                        enforced here, before anything is invoked.
 */

import { DurableObject, WorkflowEntrypoint } from 'cloudflare:workers';
import type { WorkflowEvent, WorkflowStep, WorkflowTimeoutDuration } from 'cloudflare:workers';
import { runDag, localRuntime, ApprovalRejected, type DagDef, type DagRuntime, type StepDef } from './dag.ts';
import { intersectGrants, stripExternalWritesOnTaint, hasGrant, type Grant, type GrantEffect, type TaintState } from './grants.ts';
import { buildTenantWorkerCode } from './tenant-worker.ts';

export interface Env {
  PORTAL_APP_SUPERVISOR: DurableObjectNamespace<PortalAppSupervisor>;
  AUTOMATION_WORKFLOW: Workflow<{ dag: DagDef }>;
  TENANT_WORKERS: WorkerLoader;
}

/* ------------------------------------------------------------------ */
/* PortalAppSupervisor — per-tenant-app DO, SQLite-backed               */
/* ------------------------------------------------------------------ */

interface AppRow extends Record<string, SqlStorageValue> {
  id: string;
  tenant_id: string;
  worker_name: string;
  status: string;
  created_at: number;
}

export class PortalAppSupervisor extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS apps (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        worker_name TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )`,
    );
  }

  listApps(): AppRow[] {
    return this.ctx.storage.sql.exec<AppRow>('SELECT * FROM apps ORDER BY created_at').toArray();
  }

  /**
   * Load (or reload) a tenant's dynamic worker. The isolate is created with
   * globalOutbound: null — it physically cannot fetch outbound; RPC back to
   * this supervisor (which is grant-checked) is its only mediated path out.
   */
  spawnTenantWorker(tenantId: string, props?: Record<string, unknown>): { appId: string; workerName: string } {
    const workerName = `tenant-${tenantId}`;
    const stub = this.env.TENANT_WORKERS.get(workerName, () =>
      buildTenantWorkerCode({ tenantId, props }),
    );
    // Prove the entrypoint is reachable; the isolate now exists.
    stub.getEntrypoint();
    const appId = crypto.randomUUID();
    this.ctx.storage.sql.exec(
      'INSERT INTO apps (id, tenant_id, worker_name, status, created_at) VALUES (?, ?, ?, ?, ?)',
      appId,
      tenantId,
      workerName,
      'running',
      Date.now(),
    );
    return { appId, workerName };
  }

  stopApp(appId: string): boolean {
    const cur = this.ctx.storage.sql.exec(
      "UPDATE apps SET status = 'stopped' WHERE id = ? AND status = 'running'",
      appId,
    );
    return cur.rowsWritten > 0;
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/spawn') {
      const body = (await request.json()) as { tenantId: string; props?: Record<string, unknown> };
      return Response.json(this.spawnTenantWorker(body.tenantId, body.props));
    }
    if (request.method === 'GET' && url.pathname === '/apps') {
      return Response.json({ apps: this.listApps() });
    }
    if (request.method === 'POST' && url.pathname === '/stop') {
      const body = (await request.json()) as { appId: string };
      return Response.json({ stopped: this.stopApp(body.appId) });
    }
    return new Response('not found', { status: 404 });
  }
}

/* ------------------------------------------------------------------ */
/* AutomationWorkflow — one class, any tenant DAG                        */
/* ------------------------------------------------------------------ */

interface AutomationParams {
  dag: DagDef;
}

export class AutomationWorkflow extends WorkflowEntrypoint<Env, AutomationParams> {
  override async run(event: Readonly<WorkflowEvent<AutomationParams>>, step: WorkflowStep) {
    const { dag } = event.payload;

    const runtime: DagRuntime = {
      // Durable step boundary: retries, replay-dedup by name (idempotencyKey).
      runStep: (s: StepDef, inputs: Record<string, unknown>) =>
        step.do(s.idempotencyKey, async (): Promise<Rpc.Serializable<unknown>> => {
          if (s.kind === 'code' && s.run) {
            return (await s.run({ inputs })) as Rpc.Serializable<unknown>;
          }
          // 'connector' | 'model': in production these dispatch to bound
          // services; the spike keeps them as declared params echo.
          return { kind: s.kind, params: s.params ?? null, inputs } as Rpc.Serializable<unknown>;
        }) as Promise<unknown>,

      // Human gate: the instance hibernates until sendEvent() lands a payload
      // of type `approval:<stepId>`; timeout fails the step deterministically.
      waitForApproval: async (s: StepDef) => {
        const ev = await step.waitForEvent<{ approved: boolean; note?: string }>(
          `approval:${s.id}`,
          {
            type: s.approval?.eventType ?? `approval:${s.id}`,
            timeout: (s.approval?.timeout ?? '7 days') as WorkflowTimeoutDuration | number,
          },
        );
        return { approved: Boolean(ev.payload?.approved), payload: ev.payload };
      },
    };

    try {
      return await runDag(dag, runtime);
    } catch (err) {
      if (err instanceof ApprovalRejected) {
        return { rejected: true, stepId: err.stepId, payload: err.payload };
      }
      throw err;
    }
  }
}

/* ------------------------------------------------------------------ */
/* fetch entrypoint — typed RPC surface gated by intersectGrants         */
/* ------------------------------------------------------------------ */

interface InvokeRequest {
  op: string;
  resource: string;
  effect?: GrantEffect;
  toolGrants: Grant[];
  callerGrants: Grant[];
  taint?: Partial<TaintState>;
  /** opaque arguments forwarded to the op once allowed */
  args?: unknown;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // Grant-checked invocation surface. The caller's taint state strips
    // write-external deterministically BEFORE intersection is evaluated.
    if (request.method === 'POST' && url.pathname === '/invoke') {
      const body = (await request.json()) as InvokeRequest;
      const taint: TaintState = {
        ingestedUntrusted: Boolean(body.taint?.ingestedUntrusted),
        readRestricted: Boolean(body.taint?.readRestricted),
      };
      const effective = stripExternalWritesOnTaint(
        intersectGrants(body.toolGrants ?? [], body.callerGrants ?? []),
        taint,
      );
      const effect = body.effect ?? 'read';
      if (!hasGrant(effective, body.op, body.resource, effect)) {
        return Response.json({ allowed: false, reason: 'grant-denied' }, { status: 403 });
      }
      return Response.json({ allowed: true, op: body.op, resource: body.resource });
    }

    // Launch an automation instance for a tenant DAG (the DAG is data).
    if (request.method === 'POST' && url.pathname === '/automations') {
      const body = (await request.json()) as { dag: DagDef };
      const instance = await env.AUTOMATION_WORKFLOW.create({ params: { dag: body.dag } });
      return Response.json({ id: instance.id, status: await instance.status() });
    }

    // Resume/approve a paused instance: POST {type, payload}.
    if (request.method === 'POST' && url.pathname.startsWith('/automations/')) {
      const id = url.pathname.split('/')[2];
      const instance = await env.AUTOMATION_WORKFLOW.get(id);
      const body = (await request.json()) as { type: string; payload: unknown };
      await instance.sendEvent({ type: body.type, payload: body.payload });
      return Response.json({ id, sent: body.type });
    }

    // Supervisor RPC surface.
    if (url.pathname.startsWith('/supervisor/')) {
      const tenant = url.pathname.split('/')[2];
      const stub = env.PORTAL_APP_SUPERVISOR.get(
        env.PORTAL_APP_SUPERVISOR.idFromName(tenant),
      );
      const inner = new Request(new URL(url.pathname.slice('/supervisor/'.length + tenant.length) || '/', request.url), request);
      return stub.fetch(inner);
    }

    return new Response('sf-v3-runtime-spike', { status: 200 });
  },
};

// Referenced so tsc keeps the import honest in the spike scope.
export { localRuntime };
