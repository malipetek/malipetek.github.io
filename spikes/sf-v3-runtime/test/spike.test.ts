/**
 * sf-v3-runtime spike tests.
 *
 *   node --experimental-strip-types --no-warnings --test spikes/sf-v3-runtime/test/spike.test.ts
 *
 * Covers: grant intersection, D5 taint stripping, declarative DAG execution
 * over an injected runtime (approval pause/resume + rejection), and the
 * dynamic-worker's zero-egress guarantee (globalOutbound: null).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  intersectGrants,
  hasGrant,
  stripExternalWritesOnTaint,
  type Grant,
} from '../src/grants.ts';
import { runDag, localRuntime, ApprovalRejected, type DagDef, type DagRuntime } from '../src/dag.ts';
import { buildTenantWorkerCode, tenantWorkerSource } from '../src/tenant-worker.ts';

/* ---------------------------------------------------------------- grants */

test('intersectGrants keeps only what both tool and caller allow, narrowed', () => {
  const tool: Grant[] = [
    { opPattern: 'kb.*', resourceSelector: 'project:*', effect: 'read' },
    { opPattern: 'email.send', resourceSelector: '*', effect: 'write-external' },
    { opPattern: 'billing.charge', resourceSelector: '*', effect: 'write-internal' },
  ];
  const caller: Grant[] = [
    // caller delegates broad read on one project, write-internal anywhere
    { opPattern: 'kb.*', resourceSelector: 'project:42', effect: 'write-internal' },
  ];

  const out = intersectGrants(tool, caller);

  // kb.* read survives, narrowed to project:42.
  assert.equal(out.length, 1);
  assert.deepEqual(out[0], {
    opPattern: 'kb.*',
    resourceSelector: 'project:42',
    effect: 'read',
  });

  // The surviving grant actually gates calls.
  assert.equal(hasGrant(out, 'kb.read', 'project:42'), true);
  assert.equal(hasGrant(out, 'kb.read', 'project:7'), false);
  // write-external was never delegated, so it cannot appear.
  assert.equal(hasGrant(out, 'email.send', 'anything', 'write-external'), false);
});

test('intersectGrants drops grants minted by untrusted input', () => {
  const tool: Grant[] = [
    { opPattern: 'email.send', resourceSelector: '*', effect: 'write-external' },
  ];
  const caller: Grant[] = [
    // a prompt-injection-shaped "grant" — must never take effect
    { opPattern: '*', resourceSelector: '*', effect: 'write-external', trustTier: 'untrusted' },
  ];
  assert.equal(intersectGrants(tool, caller).length, 0);
});

test('stripExternalWritesOnTaint removes write-external on either taint (D5)', () => {
  const grants: Grant[] = [
    { opPattern: 'kb.read', resourceSelector: '*', effect: 'read' },
    { opPattern: 'ticket.update', resourceSelector: '*', effect: 'write-internal' },
    { opPattern: 'email.send', resourceSelector: '*', effect: 'write-external' },
  ];

  const clean = stripExternalWritesOnTaint(grants, { ingestedUntrusted: false, readRestricted: false });
  assert.equal(clean.length, 3);

  for (const taint of [
    { ingestedUntrusted: true, readRestricted: false },
    { ingestedUntrusted: false, readRestricted: true },
    { ingestedUntrusted: true, readRestricted: true },
  ]) {
    const stripped = stripExternalWritesOnTaint(grants, taint);
    assert.deepEqual(
      stripped.map((g) => g.opPattern).sort(),
      ['kb.read', 'ticket.update'],
    );
    assert.equal(hasGrant(stripped, 'email.send', 'x', 'write-external'), false);
  }
});

/* -------------------------------------------------------------------- dag */

function approvalDag(): DagDef {
  return {
    id: 'deploy-app',
    steps: [
      {
        id: 'plan',
        kind: 'code',
        idempotencyKey: 'deploy-app:plan:v1',
        run: () => ({ steps: 3 }),
      },
      {
        id: 'approve',
        kind: 'approval',
        idempotencyKey: 'deploy-app:approve:v1',
        needs: ['plan'],
        approval: { eventType: 'approval:approve', timeout: '7 days' },
      },
      {
        id: 'execute',
        kind: 'connector',
        idempotencyKey: 'deploy-app:execute:v1',
        needs: ['approve'],
        params: { connector: 'deploy' },
      },
    ],
  };
}

test('DAG pauses at an approval step and resumes when the event lands', async () => {
  const order: string[] = [];
  const seenKeys: string[] = [];

  // The "human": waitForApproval parks the run until resume() is called —
  // the test's stand-in for instance.sendEvent() waking a Workflow.
  let resume!: (v: { approved: boolean; payload?: unknown }) => void;
  const gate = new Promise<{ approved: boolean; payload?: unknown }>((r) => {
    resume = r;
  });

  const runtime: DagRuntime = {
    async runStep(step, inputs) {
      seenKeys.push(step.idempotencyKey);
      if (step.run) return step.run({ inputs });
      return { ran: step.id, inputs };
    },
    waitForApproval: () => {
      order.push('waited');
      return gate;
    },
  };

  const run = runDag(approvalDag(), runtime);

  // The DAG is suspended: execute must not have run yet.
  await Promise.resolve();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(order, ['waited']);
  assert.deepEqual(seenKeys, ['deploy-app:plan:v1']);

  // The approval event lands — the instance "wakes" and finishes the DAG.
  resume({ approved: true, payload: { by: 'ali' } });
  const results = await run;

  assert.deepEqual(seenKeys, ['deploy-app:plan:v1', 'deploy-app:execute:v1']);
  assert.deepEqual(results.approve, { approved: true, payload: { by: 'ali' } });
  // the connector step saw upstream outputs as its inputs
  assert.equal((results.execute as { inputs: Record<string, unknown> }).inputs.approve !== undefined, true);
});

test('DAG rejects the run when an approval is denied', async () => {
  const executed: string[] = [];
  const runtime = localRuntime({
    runStep: async (step, inputs) => {
      executed.push(step.id);
      if (step.run) return step.run({ inputs });
      return { ran: step.id };
    },
    decide: async () => ({ approved: false, payload: { reason: 'no' } }),
  });

  await assert.rejects(runDag(approvalDag(), runtime), (err: unknown) => {
    if (!(err instanceof ApprovalRejected)) return false;
    assert.equal(err.stepId, 'approve');
    return true;
  });
  // execute never ran — rejection stops the DAG.
  assert.deepEqual(executed, ['plan']);
});

/* ----------------------------------------------------------------- egress */

test('dynamic tenant worker is loaded with globalOutbound: null (no direct egress)', async () => {
  const code = buildTenantWorkerCode({ tenantId: 't-123', props: { plan: 'pro' } });

  // Zero outbound: workerd refuses any fetch/connect the isolate attempts;
  // its only path out is RPC through the grant-checked supervisor.
  assert.equal(code.globalOutbound, null);
  assert.equal(code.mainModule, 'tenant.js');

  // The module source the loader receives actually executes.
  const mod = (await import(
    'data:text/javascript;charset=utf-8,' + encodeURIComponent(tenantWorkerSource())
  )) as {
    default: {
      fetch: (req: Request, env: Record<string, unknown>, ctx: unknown) => Promise<Response>;
    };
  };
  const res = await mod.default.fetch(
    new Request('https://tenant.invalid/whoami'),
    code.env as Record<string, unknown>,
    {},
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as { tenant: string; egress: string };
  assert.equal(body.tenant, 't-123');
  assert.equal(body.egress, 'mediated-rpc-only');
});

/* ------------------------------------------------- retry + idempotency */

test('DAG boundary retries a flaky step and replays finished work by idempotencyKey', async () => {
  // step.do(name) is the durable boundary the real adapter wraps each step
  // in: retries happen inside it, and the name memoizes the result across
  // instance restarts. This fake reproduces that contract — the DAG itself
  // stays data, so one Workflow class serves every tenant.
  const memo = new Map<string, unknown>();
  const calls: string[] = [];
  let flakyAttempts = 0;
  const durableBoundary = async (key: string, work: () => Promise<unknown>) => {
    if (memo.has(key)) return memo.get(key);
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const out = await work();
        memo.set(key, out);
        return out;
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr;
  };
  const dag: DagDef = {
    id: 'retry',
    steps: [
      { id: 'one', kind: 'connector', idempotencyKey: 'retry:one', params: { connector: 'a' } },
      { id: 'two', kind: 'connector', idempotencyKey: 'retry:two', needs: ['one'], params: { connector: 'b' } },
    ],
  };
  const runtime: DagRuntime = {
    runStep: (step) =>
      durableBoundary(step.idempotencyKey, async () => {
        calls.push(step.id);
        if (step.id === 'two' && ++flakyAttempts < 2) throw new Error('flaky');
        return `did-${step.id}`;
      }) as Promise<unknown>,
    waitForApproval: async () => ({ approved: true }),
  };

  await runDag(dag, runtime);
  assert.deepEqual(calls, ['one', 'two', 'two']); // retried inside the boundary

  // Simulate a restart after 'one' finished: replay never re-runs it.
  calls.length = 0;
  memo.delete('retry:two');
  await runDag(dag, runtime);
  assert.deepEqual(calls, ['two']);
});

/* ------------------------------------------- supervisor DO (mocked) */

test('supervisor DO isolates tenants: grant-checked invoke over an egress-sealed stub', async () => {
  // Replays PortalAppSupervisor.invoke: SQLite is a Map, TENANT_WORKERS is a
  // mock WorkerLoader that enforces the same contract as workerd — every
  // loaded isolate must declare globalOutbound: null.
  const apps = new Map<string, { toolGrants: Grant[] }>();
  const invoked: string[] = [];
  const TENANT_WORKERS = {
    get(name: string, getCode: () => WorkerLoaderWorkerCode) {
      const code = getCode();
      assert.equal(code.globalOutbound, null);
      return {
        getEntrypoint: () => ({
          fetch: async (req: Request) => {
            invoked.push(name);
            const mod = (await import(
              'data:text/javascript;charset=utf-8,' +
                encodeURIComponent(code.modules[code.mainModule] as string)
            )) as { default: { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> } };
            return mod.default.fetch(req, code.env, {});
          },
        }),
      };
    },
  };
  const supervisor = {
    register(tenantId: string, toolGrants: Grant[]) {
      apps.set(tenantId, { toolGrants });
    },
    async invoke(
      tenantId: string,
      op: string,
      resource: string,
      effect: 'read' | 'write-internal' | 'write-external',
      callerGrants: Grant[],
      taint: { ingestedUntrusted: boolean; readRestricted: boolean },
    ) {
      const app = apps.get(tenantId);
      if (!app) throw new Error('tenant not registered');
      const effective = stripExternalWritesOnTaint(
        intersectGrants(app.toolGrants, callerGrants),
        taint,
      );
      if (!hasGrant(effective, op, resource, effect)) {
        throw new Error(`grant denied: ${op} ${resource}`);
      }
      return TENANT_WORKERS.get(`tenant-${tenantId}`, () =>
        buildTenantWorkerCode({ tenantId }),
      )
        .getEntrypoint()
        .fetch(new Request('https://tenant.internal/whoami'))
        .then((r) => r.json());
    },
  };

  supervisor.register('t-1', [{ opPattern: 'kb.*', resourceSelector: 'project:*', effect: 'read' }]);

  const res = (await supervisor.invoke(
    't-1',
    'kb.read',
    'project:42',
    'read',
    [{ opPattern: '*', resourceSelector: 'project:42', effect: 'write-internal' }],
    { ingestedUntrusted: false, readRestricted: false },
  )) as { tenant: string; egress: string };
  assert.equal(res.tenant, 't-1');
  assert.equal(res.egress, 'mediated-rpc-only');
  assert.deepEqual(invoked, ['tenant-t-1']);

  // Tainted input can never reach the stub: the gate fires first.
  await assert.rejects(
    supervisor.invoke(
      't-1',
      'email.send',
      'victim@x',
      'write-external',
      [{ opPattern: '*', resourceSelector: '*', effect: 'write-external' }],
      { ingestedUntrusted: true, readRestricted: false },
    ),
    /grant denied/,
  );
  assert.deepEqual(invoked, ['tenant-t-1']);
});
