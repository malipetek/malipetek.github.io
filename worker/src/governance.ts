/*
 * Phase 4 — Coarse Observation & Provenance ACLs (D2), Tenant-Defined Data
 * Classification Policies (D3), and Execution-Context Taint Stripping (D5).
 *
 * Scoped intentionally to invocation/artifact-level provenance (NOT fine-grained
 * row-level DIFC inside app SQLite): every execution records which source
 * resources and tenant classification labels it touched; outputs inherit
 * provenance ACL tags checked against viewers' P2 grants; and ingesting
 * untrusted data alongside restricted labels strips `write-external` grants.
 */
import { now, randomToken, type Env } from './shared.ts';
import { evaluateGrants, type GrantRule } from './grants.ts';

export type OutputKind = 'report' | 'snapshot' | 'message' | 'artifact_view';

export interface ClassificationPolicy {
  id: string;
  tenantId: string;
  label: string;
  description: string;
  blockExternalWrite: boolean;
  requireApprovalOnEgress: boolean;
  createdAt: number;
}

export interface ProvenanceRecord {
  id: string;
  tenantId: string;
  outputKind: OutputKind;
  outputId: string;
  sourceResources: string[];
  classifications: string[];
  createdByPrincipal: string | null;
  createdAt: number;
}

const LABEL_RE = /^[a-z0-9][a-z0-9_-]{1,48}$/;

/* ==================== D3: Tenant Data Classifications ==================== */

export async function defineClassification(
  env: Pick<Env, 'DB'>,
  input: {
    tenantId: string;
    label: string;
    description?: string;
    blockExternalWrite?: boolean;
    requireApprovalOnEgress?: boolean;
  },
): Promise<ClassificationPolicy> {
  const label = input.label.trim().toLowerCase();
  if (!LABEL_RE.test(label)) throw new Error(`invalid_classification_label:${label}`);
  const id = `cls_${randomToken().slice(0, 16)}`;
  const t = now();
  const blockExternal = input.blockExternalWrite !== false ? 1 : 0;
  const requireApproval = input.requireApprovalOnEgress !== false ? 1 : 0;
  await env.DB.prepare(
    `INSERT INTO data_classifications
       (id, tenant_id, label, description, block_external_write, require_approval_on_egress, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(tenant_id, label) DO UPDATE SET
       description = excluded.description,
       block_external_write = excluded.block_external_write,
       require_approval_on_egress = excluded.require_approval_on_egress`,
  )
    .bind(id, input.tenantId, label, (input.description ?? '').trim(), blockExternal, requireApproval, t)
    .run();
  return {
    id,
    tenantId: input.tenantId,
    label,
    description: (input.description ?? '').trim(),
    blockExternalWrite: blockExternal === 1,
    requireApprovalOnEgress: requireApproval === 1,
    createdAt: t,
  };
}

/** Deterministically enforce tenant classification policies at the operation boundary (D3/D4). */
export async function evaluateClassificationPolicy(
  env: Pick<Env, 'DB'>,
  input: {
    tenantId: string;
    labels: string[];
    effect: 'read' | 'write-internal' | 'write-external';
    hasApproval: boolean;
  },
): Promise<{ allowed: boolean; reason?: string; blockedLabel?: string }> {
  if (input.effect !== 'write-external' || input.labels.length === 0) {
    return { allowed: true };
  }
  const normalized = [...new Set(input.labels.map((l) => l.trim().toLowerCase()).filter(Boolean))];
  if (!normalized.length) return { allowed: true };

  const placeholders = normalized.map(() => '?').join(', ');
  const res = await env.DB.prepare(
    `SELECT label, block_external_write, require_approval_on_egress
       FROM data_classifications
      WHERE tenant_id = ? AND label IN (${placeholders})`,
  )
    .bind(input.tenantId, ...normalized)
    .all<{ label: string; block_external_write: number; require_approval_on_egress: number }>();

  for (const row of res.results ?? []) {
    if (row.block_external_write === 1 && !input.hasApproval) {
      return {
        allowed: false,
        reason: `classification_blocked:${row.label}`,
        blockedLabel: row.label,
      };
    }
    if (row.require_approval_on_egress === 1 && !input.hasApproval) {
      return {
        allowed: false,
        reason: `classification_requires_approval:${row.label}`,
        blockedLabel: row.label,
      };
    }
  }
  return { allowed: true };
}

/* ==================== D2: Coarse Observation & Provenance ACLs ==================== */

/** Per-invocation observation tracker collecting touched resources, labels, and untrusted taint. */
export class ExecutionObservationTracker {
  private readonly resources = new Set<string>();
  private readonly labels = new Set<string>();
  private untrusted = false;

  recordRead(resource: string, opts: { classifications?: string[]; trustTier?: 'trusted' | 'untrusted' } = {}): void {
    if (resource.trim()) this.resources.add(resource.trim());
    for (const c of opts.classifications ?? []) {
      const norm = c.trim().toLowerCase();
      if (norm) this.labels.add(norm);
    }
    if (opts.trustTier === 'untrusted') this.untrusted = true;
  }

  markUntrustedInput(): void {
    this.untrusted = true;
  }

  get ingestedUntrusted(): boolean {
    return this.untrusted;
  }

  get sourceResources(): string[] {
    return [...this.resources].sort();
  }

  get classifications(): string[] {
    return [...this.labels].sort();
  }
}

export async function persistOutputProvenance(
  env: Pick<Env, 'DB'>,
  input: {
    tenantId: string;
    outputKind: OutputKind;
    outputId: string;
    tracker: ExecutionObservationTracker;
    createdByPrincipal?: string | null;
  },
): Promise<ProvenanceRecord> {
  const id = `prov_${randomToken().slice(0, 18)}`;
  const t = now();
  const sources = input.tracker.sourceResources;
  const labels = input.tracker.classifications;
  await env.DB.prepare(
    `INSERT INTO observation_provenance
       (id, tenant_id, output_kind, output_id, source_resources_json, classifications_json, created_by_principal, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(tenant_id, output_kind, output_id) DO UPDATE SET
       source_resources_json = excluded.source_resources_json,
       classifications_json = excluded.classifications_json,
       created_by_principal = excluded.created_by_principal`,
  )
    .bind(
      id,
      input.tenantId,
      input.outputKind,
      input.outputId,
      JSON.stringify(sources),
      JSON.stringify(labels),
      input.createdByPrincipal ?? null,
      t,
    )
    .run();

  return {
    id,
    tenantId: input.tenantId,
    outputKind: input.outputKind,
    outputId: input.outputId,
    sourceResources: sources,
    classifications: labels,
    createdByPrincipal: input.createdByPrincipal ?? null,
    createdAt: t,
  };
}

/**
 * D2 check: a viewer may see a shared output ONLY if their P2 grants allow reading
 * EVERY underlying resource the output was derived from. Fails closed.
 */
export async function canViewOutput(
  env: Pick<Env, 'DB'>,
  input: {
    tenantId: string;
    outputKind: OutputKind;
    outputId: string;
    viewerGrants: GrantRule[];
    readOperation?: string;
  },
): Promise<{ allowed: boolean; missingResources: string[] }> {
  const row = await env.DB.prepare(
    `SELECT source_resources_json FROM observation_provenance
      WHERE tenant_id = ? AND output_kind = ? AND output_id = ?`,
  )
    .bind(input.tenantId, input.outputKind, input.outputId)
    .first<{ source_resources_json: string }>();
  if (!row) return { allowed: false, missingResources: ['provenance_not_found'] };

  const sources: string[] = JSON.parse(row.source_resources_json || '[]');
  const op = input.readOperation ?? 'resource:read';
  const missing: string[] = [];
  for (const res of sources) {
    const evalRes = evaluateGrants(input.viewerGrants, { operation: op, resource: res });
    if (!evalRes.allowed) missing.push(res);
  }
  return { allowed: missing.length === 0, missingResources: missing };
}

/* ==================== D5: Execution-Context Taint Stripping ==================== */

/**
 * D5 deterministic boundary: when an execution context has ingested untrusted input
 * AND observed any restricted classification label, append an explicit `deny` rule
 * stripping `write-external` operations for the remainder of that execution context.
 */
export function enforceContextTaint(
  tracker: ExecutionObservationTracker,
  activeGrants: GrantRule[],
  restrictedLabels: string[],
): { grants: GrantRule[]; stripped: boolean; matchedLabels: string[] } {
  if (!tracker.ingestedUntrusted) {
    return { grants: activeGrants, stripped: false, matchedLabels: [] };
  }
  const restrictedSet = new Set(restrictedLabels.map((l) => l.trim().toLowerCase()).filter(Boolean));
  const matchedLabels = tracker.classifications.filter((l) => restrictedSet.has(l));
  if (matchedLabels.length === 0) {
    return { grants: activeGrants, stripped: false, matchedLabels: [] };
  }
  const denyExternalWrites: GrantRule[] = [
    { operationPattern: 'write-external:*', resourceSelector: '*', effect: 'deny', constraints: {} },
    { operationPattern: 'connector:*:write-external', resourceSelector: '*', effect: 'deny', constraints: {} },
  ];
  return {
    grants: [...activeGrants, ...denyExternalWrites],
    stripped: true,
    matchedLabels,
  };
}
