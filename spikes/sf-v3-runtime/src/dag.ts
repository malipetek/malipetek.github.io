/**
 * Declarative automation DAG runner.
 *
 * The DAG is data (serializable), not code: one statically registered
 * WorkflowEntrypoint can run any tenant's DAG. The runner itself is
 * runtime-agnostic — it executes over an injected { runStep, waitForApproval }
 * port, so the exact same code path runs:
 *   - inside AutomationWorkflow, where runStep → step.do() and
 *     waitForApproval → step.waitForEvent(), and
 *   - in unit tests, where both are plain fakes.
 *
 * Step kinds:
 *   code      — runs the step's own `run` function (or the adapter's executor)
 *   connector — calls a bound connector service (adapter decides which)
 *   model     — a model call (adapter decides which provider)
 *   approval  — pauses for a human/event; resolves or rejects the DAG
 */

export type StepKind = 'code' | 'connector' | 'model' | 'approval';

export interface StepDef {
  id: string;
  kind: StepKind;
  /**
   * Retry-safe identity for the work this step does (drives step.do naming /
   * dedup on replay). Required — steps without one must never be declared.
   */
  idempotencyKey: string;
  /** ids of steps that must complete first. Defaults to previous-step chain. */
  needs?: string[];
  /** for 'code' steps: the step's body, executed by the adapter's runStep. */
  run?: (input: { inputs: Record<string, unknown> }) => unknown | Promise<unknown>;
  /** for 'approval' steps: event type + timeout of the human gate. */
  approval?: { eventType?: string; timeout?: string | number };
  /** adapter-level parameters (connector name, model id, prompt, …). */
  params?: Record<string, unknown>;
}

export interface DagDef {
  id: string;
  steps: StepDef[];
}

export interface ApprovalDecision {
  approved: boolean;
  payload?: unknown;
}

/** The port every runtime (Workflows, tests, future engines) implements. */
export interface DagRuntime {
  runStep(step: StepDef, inputs: Record<string, unknown>): Promise<unknown>;
  waitForApproval(step: StepDef): Promise<ApprovalDecision>;
}

export class DagError extends Error {
  readonly stepId?: string;
  constructor(message: string, stepId?: string) {
    super(message);
    this.name = 'DagError';
    this.stepId = stepId;
  }
}

export class ApprovalRejected extends DagError {
  readonly payload?: unknown;
  constructor(stepId: string, payload?: unknown) {
    super(`approval step '${stepId}' was rejected`, stepId);
    this.name = 'ApprovalRejected';
    this.payload = payload;
  }
}

/**
 * Declaration-order-preserving topological order. Steps with no `needs`
 * depend on nothing (parallel heads); the runner still executes them
 * sequentially in that order — parallel execution is the adapter's business
 * (step.do may run them however the engine likes; results are keyed by id).
 */
export function topoOrder(dag: DagDef): StepDef[] {
  const byId = new Map(dag.steps.map((s) => [s.id, s]));
  const done = new Set<string>();
  const ordered: StepDef[] = [];
  let progress = true;
  while (ordered.length < dag.steps.length && progress) {
    progress = false;
    for (const s of dag.steps) {
      if (done.has(s.id)) continue;
      const needs = s.needs ?? [];
      for (const n of needs) {
        if (!byId.has(n)) throw new DagError(`step '${s.id}' needs unknown step '${n}'`, s.id);
      }
      if (needs.every((n) => done.has(n))) {
        ordered.push(s);
        done.add(s.id);
        progress = true;
      }
    }
  }
  if (ordered.length < dag.steps.length) {
    const stuck = dag.steps.filter((s) => !done.has(s.id)).map((s) => s.id);
    throw new DagError(`cycle or unsatisfiable needs among: ${stuck.join(', ')}`, dag.id);
  }
  return ordered;
}

/**
 * Execute the DAG over the injected runtime. Returns a map of step id →
 * output. A rejected approval throws ApprovalRejected; the Workflow engine
 * records it against the instance so the run resumable state is inspectable.
 *
 * Every non-approval step goes through runtime.runStep — including 'code'
 * steps, whose step.run closure the adapter invokes inside its own durable
 * boundary (step.do on Workflows). `localRuntime` below is that adapter for
 * tests and other non-durable hosts.
 */
export async function runDag(
  dag: DagDef,
  runtime: DagRuntime,
): Promise<Record<string, unknown>> {
  const results: Record<string, unknown> = {};
  for (const step of topoOrder(dag)) {
    if (!step.idempotencyKey) {
      throw new DagError(`step '${step.id}' is missing idempotencyKey`, step.id);
    }
    if (step.kind === 'approval') {
      const decision = await runtime.waitForApproval(step);
      if (!decision.approved) throw new ApprovalRejected(step.id, decision.payload);
      results[step.id] = { approved: true, payload: decision.payload };
      continue;
    }
    results[step.id] = await runtime.runStep(step, results);
  }
  return results;
}

/**
 * Non-durable DagRuntime for unit tests and local execution: 'code' steps run
 * their own `run` closure; 'connector'/'model' steps fail unless the caller
 * overrides `runStep`. Approvals resolve from `decide`.
 */
export function localRuntime(overrides: {
  runStep?: DagRuntime['runStep'];
  decide?: (step: StepDef) => Promise<ApprovalDecision> | ApprovalDecision;
} = {}): DagRuntime {
  return {
    async runStep(step, inputs) {
      if (overrides.runStep) return overrides.runStep(step, inputs);
      if (step.kind === 'code' && step.run) return step.run({ inputs });
      throw new DagError(`no executor for '${step.kind}' step '${step.id}'`, step.id);
    },
    async waitForApproval(step) {
      if (overrides.decide) return overrides.decide(step);
      return { approved: true };
    },
  };
}
