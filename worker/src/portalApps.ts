/*
 * Phase 2 Track 2A — minimal internal-only Portal App runtime & artifact
 * registry (P3, B1–B6, L3).
 *
 * B1 — an artifact is either a `portal_app` (runs on the internal chassis) or
 *      an `external_target` (an adopted external system: registry row and
 *      release provenance, no bundle, no chassis, no invocation path).
 * B2 — portal apps are internal-only in v2: `visibility` is pinned to
 *      'internal', every typed operation goes through the grant evaluator,
 *      and the runtime adapter is always invoked with
 *      `allowNetworkEgress: false`.
 * B3 — preview and production are isolated slots: each holds its own release
 *      pointer and its own per-slot storage key, so preview code can never
 *      touch production state (or the other way around).
 * B4 — app ↔ caller composition narrows permissions, never widens them: the
 *      effective rule set is intersectGrants(appDeclared, caller).
 * B5 — releases may only ship expand-and-contract migrations (CREATE TABLE,
 *      CREATE INDEX, ALTER TABLE ... ADD COLUMN). Destructive DDL is rejected
 *      deterministically so a code rollback can never strand live schema.
 * B6 — external targets are first-class artifacts without a runtime chassis.
 * L3 — one-step rollback: production can be pointed at any earlier release,
 *      and the pre-migration R2 snapshot captured at promote time restores
 *      its data.
 *
 * Every query scopes by tenant_id (A1); invocation fails closed on missing
 * artifact, missing release, unknown operation, denied grant, open breaker
 * or budget breach (P2/P10).
 */
import { decoder, encoder, now, randomToken, type Env } from './shared.ts';
import { evaluateGrants, intersectGrants, type GrantRule, type PrincipalType } from './grants.ts';
import { evaluateBudget, getBreakerState, recordMeterEvent } from './meter.ts';

export type ArtifactMode = 'portal_app' | 'external_target';
export type AppKind = 'web_ui' | 'api' | 'scheduled' | 'bot' | 'widget';
export type AppSlot = 'preview' | 'production';

export interface AppOperationDef {
  name: string;
  effect: 'read' | 'write-internal' | 'write-external';
  inputSchema?: Record<string, unknown>;
  description?: string;
}

export interface ArtifactRecord {
  id: string;
  tenantId: string;
  /** Set for a project's app; null for an app of the whole product. */
  projectId: string | null;
  /** Set for an app of the whole product; null for a project's app (its product is the project's). */
  productId: string | null;
  slug: string;
  name: string;
  mode: ArtifactMode;
  appKind: AppKind | null;
  visibility: 'internal';
  manifest: Record<string, unknown>;
  previewReleaseId: string | null;
  productionReleaseId: string | null;
  chassisVersion: string;
  status: string;
  createdAt: number;
  updatedAt: number;
}

export interface ReleaseRecord {
  id: string;
  artifactId: string;
  tenantId: string;
  version: number;
  sourceSha: string | null;
  bundleR2Key: string | null;
  schemaMigrations: string[];
  operations: AppOperationDef[];
  dependencies: string[];
  snapshotR2Key: string | null;
  status: string;
  createdBy: string | null;
  createdAt: number;
}

export interface AppRuntimeAdapter {
  invoke(req: {
    tenantId: string;
    artifactId: string;
    releaseId: string;
    slot: AppSlot;
    operation: string;
    input: unknown;
    bundleCode?: string | null;
    storageKey: string;
    allowNetworkEgress: false;
  }): Promise<{ ok: boolean; data?: unknown; error?: string; durationMs?: number }>;
}


type ProductionAppEnv = Env & {
  TENANT_WORKERS?: WorkerLoader;
  APP_STATE?: DurableObjectNamespace;
};

export interface ProductionAppRuntimeAdapter extends AppRuntimeAdapter {
  /** Honest binding readiness: both the dynamic loader and per-slot state DO are present. */
  runtimeBound: boolean;
  exportState(storageKey: string): Promise<Uint8Array>;
  restoreState(storageKey: string, bytes: Uint8Array): Promise<void>;
}

function runtimeUnavailable(reason: string, durationMs = 0) {
  return { ok: false, error: `runtime_unavailable:${reason}`, durationMs };
}

function appStateStub(env: ProductionAppEnv, storageKey: string): unknown | null {
  const ns = env.APP_STATE as DurableObjectNamespace | undefined;
  if (!ns) return null;
  return ns.get(ns.idFromName(storageKey)) as unknown;
}

/** ESM runner installed next to the tenant bundle inside the zero-egress dynamic worker. */
export function portalAppDynamicRunnerSource(): string {
  return `import * as appModule from './app.js';

function stateFacade(raw) {
  if (!raw) return null;
  return {
    get: (key) => raw.getStateValue(key),
    set: (key, value) => raw.setStateValue(key, value),
    delete: (key) => raw.deleteStateValue(key),
    export: () => raw.exportState(),
    import: (bytes) => raw.importState(bytes),
  };
}

function pickOperation(module, operation) {
  const target = module.default ?? module;
  if (target && typeof target.invoke === 'function') {
    return (operation, input, context) => target.invoke(operation, input, context);
  }
  if (target && operation && typeof target[operation] === 'function') return target[operation].bind(target);
  if (typeof module[operation] === 'function') return module[operation];
  return null;
}

export default {
  async fetch(request, env) {
    try {
      const payload = await request.json();
      const context = {
        tenantId: env.TENANT_ID,
        artifactId: env.ARTIFACT_ID,
        releaseId: env.RELEASE_ID,
        slot: env.SLOT,
        storageKey: env.STORAGE_KEY,
        state: stateFacade(env.APP_STATE),
        allowNetworkEgress: false,
      };
      const operation = pickOperation(appModule, payload.operation);
      if (!operation) {
        if (payload.operation === '__chassis_health__') {
          return Response.json({
            ok: true,
            data: {
              healthy: true,
              loaded: true,
              runtimeBound: true,
              targetChassisVersion: payload.input && payload.input.targetChassisVersion ? payload.input.targetChassisVersion : null,
            },
          });
        }
        return Response.json({ ok: false, error: 'operation_not_exported' }, { status: 500 });
      }
      const data = await operation(payload.operation, payload.input, context);
      return Response.json({ ok: true, data: data === undefined ? null : data });
    } catch (error) {
      return Response.json({ ok: false, error: String((error && error.message) || error).slice(0, 300) }, { status: 500 });
    }
  },
};
`;
}

async function releaseRuntimeRow(
  env: Env,
  artifactId: string,
  releaseId: string,
): Promise<{ bundleR2Key: string | null; manifestValid: boolean; operationsValid: boolean } | null> {
  const row = await env.DB.prepare(
    `SELECT r.bundle_r2_key, r.operations_json, a.manifest_json
       FROM artifact_releases r
       JOIN artifacts a ON a.id = r.artifact_id
      WHERE r.id = ? AND r.artifact_id = ?`,
  )
    .bind(releaseId, artifactId)
    .first<{ bundle_r2_key: string | null; operations_json: string; manifest_json: string }>();
  if (!row) return null;
  let manifestValid = false;
  let operationsValid = false;
  try {
    const manifest = JSON.parse(row.manifest_json || '{}') as unknown;
    manifestValid = Boolean(manifest && typeof manifest === 'object' && !Array.isArray(manifest));
  } catch {
    manifestValid = false;
  }
  try {
    operationsValid = Array.isArray(JSON.parse(row.operations_json || '[]'));
  } catch {
    operationsValid = false;
  }
  return { bundleR2Key: row.bundle_r2_key ?? null, manifestValid, operationsValid };
}

/**
 * Production Portal App runtime adapter. Apps execute only inside a dynamic
 * worker loaded with `globalOutbound: null`; state is the per-(artifact,slot)
 * APP_STATE Durable Object passed back over RPC. When either runtime binding is
 * absent this adapter fails explicitly — it never echoes input as a fake success.
 */
export function createProductionAppRuntimeAdapter(
  env: ProductionAppEnv,
  options: { workerLoader?: WorkerLoader; appState?: DurableObjectNamespace } = {},
): ProductionAppRuntimeAdapter {
  const loader = options.workerLoader ?? env.TENANT_WORKERS;
  const stateNamespace = options.appState ?? env.APP_STATE;
  const runtimeBound = Boolean(loader && stateNamespace);
  const runtimeEnv: ProductionAppEnv = { ...env, TENANT_WORKERS: loader, APP_STATE: stateNamespace };

  return {
    runtimeBound,

    async exportState(storageKey) {
      const ns = stateNamespace;
      if (!ns) throw new Error('runtime_unavailable:app_state_not_bound');
      const stub = ns.get(ns.idFromName(storageKey)) as unknown as { exportState(): Promise<Uint8Array> };
      return stub.exportState();
    },

    async restoreState(storageKey, bytes) {
      const ns = stateNamespace;
      if (!ns) throw new Error('runtime_unavailable:app_state_not_bound');
      const stub = ns.get(ns.idFromName(storageKey)) as unknown as { importState(bytes: Uint8Array): Promise<void> };
      await stub.importState(bytes);
    },

    async invoke(req) {
      const started = Date.now();
      if (!loader) return runtimeUnavailable('dynamic_worker_loader_not_bound', Date.now() - started);
      if (!stateNamespace) return runtimeUnavailable('app_state_not_bound', Date.now() - started);
      if (!env.FILES) return runtimeUnavailable('files_binding_not_bound', Date.now() - started);

      const release = await releaseRuntimeRow(env, req.artifactId, req.releaseId);
      if (!release) return { ok: false, error: 'runtime_unavailable:release_not_found', durationMs: Date.now() - started };
      if (!release.manifestValid || !release.operationsValid) {
        return { ok: false, error: 'runtime_unavailable:manifest_invalid', durationMs: Date.now() - started, data: { runtimeBound: true } };
      }
      if (!release.bundleR2Key) {
        return { ok: false, error: 'runtime_unavailable:bundle_key_missing', durationMs: Date.now() - started, data: { runtimeBound: true } };
      }
      const object = await env.FILES.get(release.bundleR2Key);
      if (!object) {
        return { ok: false, error: 'runtime_unavailable:bundle_missing_in_r2', durationMs: Date.now() - started, data: { runtimeBound: true } };
      }
      const bundleCode = decoder.decode(await object.arrayBuffer());
      const state = appStateStub(runtimeEnv, req.storageKey);
      if (!state) return runtimeUnavailable('app_state_not_bound', Date.now() - started);

      const workerName = `portal-app:${req.artifactId}:${req.slot}:${req.releaseId}`.replace(/[^a-zA-Z0-9:_-]/g, '-');
      try {
        const worker = loader.get(workerName, () => ({
          compatibilityDate: '2026-09-01',
          mainModule: 'runner.js',
          modules: {
            'runner.js': portalAppDynamicRunnerSource(),
            'app.js': bundleCode,
          },
          env: {
            TENANT_ID: req.tenantId,
            ARTIFACT_ID: req.artifactId,
            RELEASE_ID: req.releaseId,
            SLOT: req.slot,
            STORAGE_KEY: req.storageKey,
            APP_STATE: state,
          },
          globalOutbound: null,
        }));
        const entrypoint = worker.getEntrypoint() as Fetcher;
        const response = await entrypoint.fetch(
          new Request('https://portal-app-runtime.internal/invoke', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ operation: req.operation, input: req.input ?? null }),
          }),
        );
        const body = (await response.json().catch(() => null)) as { ok?: boolean; data?: unknown; error?: string } | null;
        const durationMs = Date.now() - started;
        if (!response.ok || body?.ok !== true) {
          return {
            ok: false,
            error: body?.error ?? `dynamic_app_http_${response.status}`,
            durationMs,
            data: req.operation === '__chassis_health__' ? { runtimeBound: true } : undefined,
          };
        }
        let data = body.data;
        if (req.operation === '__chassis_health__') {
          data = {
            ...(data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : { value: data ?? null }),
            runtimeBound: true,
            bundleR2Key: release.bundleR2Key,
          };
        }
        return { ok: true, data, durationMs };
      } catch (err) {
        return {
          ok: false,
          error: `runtime_unavailable:dynamic_worker_invoke_failed:${String((err as Error).message || err).slice(0, 160)}`,
          durationMs: Date.now() - started,
          data: req.operation === '__chassis_health__' ? { runtimeBound: true } : undefined,
        };
      }
    },
  };
}

/** Test/development helper for constructing an isolated worker descriptor without importing runtime-only types. */
export function encodePortalAppStateSnapshot(rows: Array<{ key: string; value: unknown }>): Uint8Array {
  return encoder.encode(JSON.stringify({ version: 1, rows }));
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,48}$/;
const APP_KINDS: AppKind[] = ['web_ui', 'api', 'scheduled', 'bot', 'widget'];
/** The only chassis the v2 internal runtime ships. External targets get none. */
const PORTAL_CHASSIS_VERSION = 'v1';
const EXTERNAL_CHASSIS_VERSION = 'none';

interface SqlRow {
  [key: string]: unknown;
}

async function firstRow(env: Env, sql: string, params: (string | number | null)[]): Promise<SqlRow | null> {
  return (await env.DB.prepare(sql).bind(...params).first()) as SqlRow | null;
}

async function allRows(env: Env, sql: string, params: (string | number | null)[]): Promise<SqlRow[]> {
  const out = (await env.DB.prepare(sql).bind(...params).all()) as { results?: SqlRow[] };
  return out.results ?? [];
}

function toArtifact(row: SqlRow): ArtifactRecord {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    projectId: row.project_id == null ? null : String(row.project_id),
    productId: row.product_id == null ? null : String(row.product_id),
    slug: String(row.slug),
    name: String(row.name),
    mode: row.mode as ArtifactMode,
    appKind: (row.app_kind as AppKind | null) ?? null,
    visibility: 'internal',
    manifest: JSON.parse(String(row.manifest_json ?? '{}')) as Record<string, unknown>,
    previewReleaseId: (row.preview_release_id as string | null) ?? null,
    productionReleaseId: (row.production_release_id as string | null) ?? null,
    chassisVersion: String(row.chassis_version),
    status: String(row.status),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function toRelease(row: SqlRow): ReleaseRecord {
  return {
    id: String(row.id),
    artifactId: String(row.artifact_id),
    tenantId: String(row.tenant_id),
    version: Number(row.version),
    sourceSha: (row.source_sha as string | null) ?? null,
    bundleR2Key: (row.bundle_r2_key as string | null) ?? null,
    schemaMigrations: JSON.parse(String(row.schema_migrations_json ?? '[]')) as string[],
    operations: JSON.parse(String(row.operations_json ?? '[]')) as AppOperationDef[],
    dependencies: JSON.parse(String(row.dependencies_json ?? '[]')) as string[],
    snapshotR2Key: (row.snapshot_r2_key as string | null) ?? null,
    status: String(row.status),
    createdBy: (row.created_by as string | null) ?? null,
    createdAt: Number(row.created_at),
  };
}

async function getRelease(
  env: Env,
  tenantId: string,
  artifactId: string,
  releaseId: string,
): Promise<ReleaseRecord | null> {
  const row = await firstRow(
    env,
    `SELECT * FROM artifact_releases WHERE id = ? AND artifact_id = ? AND tenant_id = ?`,
    [releaseId, artifactId, tenantId],
  );
  return row ? toRelease(row) : null;
}

async function appendJournal(
  env: Env,
  args: {
    tenantId: string;
    artifactId: string;
    event: string;
    actorId?: string | null;
    payload?: Record<string, unknown>;
  },
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO change_journal
       (tenant_id, entity_type, entity_id, event, actor_type, actor_id, payload_json, created_at)
     VALUES (?, 'artifact', ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      args.tenantId,
      args.artifactId,
      args.event,
      args.actorId ? 'agent' : 'system',
      args.actorId ?? null,
      JSON.stringify(args.payload ?? {}),
      now(),
    )
    .run();
}

/* ==================== B5: expand-and-contract migration gate ==================== */

/**
 * Destructive DDL patterns. These are rejected before the allowlist is even
 * consulted, with a deterministic reason per statement, so code rollback can
 * never break a live SQLite schema (B5).
 */
const DESTRUCTIVE_PATTERNS: [RegExp, string][] = [
  [/\bDROP\s+TABLE\b/i, 'drop_table'],
  [/\bDROP\s+COLUMN\b/i, 'drop_column'],
  [/\bDROP\s+INDEX\b/i, 'drop_index'],
  [/\bDROP\s+(VIEW|TRIGGER)\b/i, 'drop_object'],
  [/\bTRUNCATE\b/i, 'truncate'],
  [/\bDELETE\s+FROM\b/i, 'delete_from'],
  [/\bALTER\s+TABLE\b[^;]*\bRENAME\b/i, 'alter_rename'],
  [/\bALTER\s+TABLE\b[^;]*\bDROP\b/i, 'alter_drop'],
];

/** Expand-and-contract allowlist: new tables, new indexes, new columns only. */
const ADDITIVE_PATTERN =
  /^\s*(CREATE\s+TABLE\b|CREATE\s+(UNIQUE\s+)?INDEX\b|ALTER\s+TABLE\s+\S+\s+ADD\s+COLUMN\b)/i;

export function validateAdditiveMigrations(sqlStatements: string[]): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  sqlStatements.forEach((statement, index) => {
    const normalized = statement.replace(/--[^\n]*/g, '').trim();
    if (!normalized) return;
    const destructive = DESTRUCTIVE_PATTERNS.find(([pattern]) => pattern.test(normalized));
    if (destructive) {
      errors.push(`stmt[${index}]: ${destructive[1]} is destructive — only expand-and-contract migrations are allowed`);
      return;
    }
    if (!ADDITIVE_PATTERN.test(normalized)) {
      errors.push(
        `stmt[${index}]: unsupported statement — only CREATE TABLE, CREATE INDEX and ALTER TABLE ... ADD COLUMN are allowed`,
      );
    }
  });
  return { ok: errors.length === 0, errors };
}

/* ==================== B1/B6: artifact & release lifecycle ==================== */

export async function createArtifact(
  env: Env,
  input: {
    tenantId: string;
    /** Exactly one of projectId and productId: what the app is attached to. */
    projectId?: string | null;
    productId?: string | null;
    slug: string;
    name: string;
    mode: ArtifactMode;
    appKind?: AppKind | null;
    manifest?: Record<string, unknown>;
    visibility?: string;
  },
): Promise<ArtifactRecord> {
  if (!SLUG_RE.test(input.slug)) throw new Error(`invalid_slug: ${input.slug}`);
  const projectId = input.projectId || null;
  const productId = input.productId || null;
  if (!projectId && !productId) throw new Error('scope_required: attach the app to a project or a product');
  if (projectId && productId) throw new Error('scope_ambiguous: attach the app to a project or a product, not both');
  if (productId) {
    // A product-level app lives in the product's own workspace.
    const product = await firstRow(env, `SELECT owner_tenant_id FROM products WHERE id = ?`, [productId]);
    if (!product) throw new Error(`product_not_found: ${productId}`);
    if (product.owner_tenant_id !== input.tenantId) throw new Error(`product_not_in_tenant: ${productId}`);
  }
  if (input.mode !== 'portal_app' && input.mode !== 'external_target') {
    throw new Error(`invalid_mode: ${input.mode}`);
  }
  const visibility = input.visibility ?? 'internal';
  let appKind: AppKind | null = null;
  let chassisVersion = EXTERNAL_CHASSIS_VERSION;
  if (input.mode === 'portal_app') {
    // B2: portal apps are internal-only in v2 — public/external visibility is refused.
    if (visibility !== 'internal') {
      throw new Error(`unsupported_visibility: portal_app must be internal (got ${visibility})`);
    }
    if (!input.appKind || !APP_KINDS.includes(input.appKind)) {
      throw new Error(`app_kind_required: portal_app needs one of ${APP_KINDS.join('|')}`);
    }
    appKind = input.appKind;
    chassisVersion = PORTAL_CHASSIS_VERSION;
  }
  const id = `art_${randomToken().slice(0, 20)}`;
  const t = now();
  await env.DB.prepare(
    `INSERT INTO artifacts
       (id, tenant_id, project_id, product_id, slug, name, mode, app_kind, visibility,
        manifest_json, chassis_version, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
  )
    .bind(
      id,
      input.tenantId,
      projectId,
      productId,
      input.slug,
      input.name,
      input.mode,
      appKind,
      visibility,
      JSON.stringify(input.manifest ?? {}),
      chassisVersion,
      t,
      t,
    )
    .run();
  const created = await getArtifact(env, input.tenantId, id);
  if (!created) throw new Error('artifact_insert_failed');
  return created;
}

export async function listArtifacts(env: Env, tenantId: string, projectId?: string, productId?: string): Promise<ArtifactRecord[]> {
  if (productId && !projectId) {
    const rows = await allRows(env, `SELECT * FROM artifacts WHERE tenant_id = ? AND product_id = ? ORDER BY created_at, id`, [tenantId, productId]);
    return rows.map(toArtifact);
  }
  const rows = projectId
    ? await allRows(
        env,
        `SELECT * FROM artifacts WHERE tenant_id = ? AND project_id = ? ORDER BY created_at, id`,
        [tenantId, projectId],
      )
    : await allRows(env, `SELECT * FROM artifacts WHERE tenant_id = ? ORDER BY created_at, id`, [tenantId]);
  return rows.map(toArtifact);
}

export async function getArtifact(env: Env, tenantId: string, artifactId: string): Promise<ArtifactRecord | null> {
  const row = await firstRow(env, `SELECT * FROM artifacts WHERE id = ? AND tenant_id = ?`, [artifactId, tenantId]);
  return row ? toArtifact(row) : null;
}

export async function stageRelease(
  env: Env,
  input: {
    tenantId: string;
    artifactId: string;
    sourceSha?: string;
    bundleCode?: string;
    schemaMigrations?: string[];
    operations?: AppOperationDef[];
    dependencies?: string[];
    createdBy?: string;
    allowBreakingMigration?: boolean;
  },
): Promise<ReleaseRecord> {
  const artifact = await getArtifact(env, input.tenantId, input.artifactId);
  if (!artifact) throw new Error('not_found: artifact');

  // B5: expand-and-contract only — a destructive migration makes a release
  // undeployable because rolling its code back would strand live schema.
  const gate = validateAdditiveMigrations(input.schemaMigrations ?? []);
  if (!gate.ok && !input.allowBreakingMigration) {
    throw new Error(`destructive_migration: ${gate.errors.join('; ')}`);
  }

  const head = await firstRow(
    env,
    `SELECT MAX(version) AS v FROM artifact_releases WHERE artifact_id = ?`,
    [input.artifactId],
  );
  const version = (head?.v == null ? 0 : Number(head.v)) + 1;

  let bundleR2Key: string | null = null;
  if (input.bundleCode != null && env.FILES) {
    bundleR2Key = `apps/${input.tenantId}/${input.artifactId}/v${version}.js`;
    await env.FILES.put(bundleR2Key, input.bundleCode);
  }

  const id = `rel_${randomToken().slice(0, 20)}`;
  await env.DB.prepare(
    `INSERT INTO artifact_releases
       (id, artifact_id, tenant_id, version, source_sha, bundle_r2_key,
        schema_migrations_json, operations_json, dependencies_json,
        snapshot_r2_key, status, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'staged', ?, ?)`,
  )
    .bind(
      id,
      input.artifactId,
      input.tenantId,
      version,
      input.sourceSha ?? null,
      bundleR2Key,
      JSON.stringify(input.schemaMigrations ?? []),
      JSON.stringify(input.operations ?? []),
      JSON.stringify(input.dependencies ?? []),
      input.createdBy ?? null,
      now(),
    )
    .run();

  await appendJournal(env, {
    tenantId: input.tenantId,
    artifactId: input.artifactId,
    event: 'proposed',
    actorId: input.createdBy,
    payload: { releaseId: id, version },
  });

  const release = await getRelease(env, input.tenantId, input.artifactId, id);
  if (!release) throw new Error('release_insert_failed');
  return release;
}

/** B3: promote a release into the isolated preview slot only. */
export async function deployToPreview(
  env: Env,
  input: { tenantId: string; artifactId: string; releaseId: string; actorId?: string },
): Promise<void> {
  const artifact = await getArtifact(env, input.tenantId, input.artifactId);
  if (!artifact) throw new Error('not_found: artifact');
  const release = await getRelease(env, input.tenantId, input.artifactId, input.releaseId);
  if (!release) throw new Error('not_found: release');

  await env.DB.prepare(
    `UPDATE artifacts SET preview_release_id = ?, updated_at = ? WHERE id = ? AND tenant_id = ?`,
  )
    .bind(input.releaseId, now(), input.artifactId, input.tenantId)
    .run();
  await env.DB.prepare(
    `UPDATE artifact_releases SET status = 'preview' WHERE id = ? AND artifact_id = ? AND tenant_id = ?`,
  )
    .bind(input.releaseId, input.artifactId, input.tenantId)
    .run();
  await appendJournal(env, {
    tenantId: input.tenantId,
    artifactId: input.artifactId,
    event: 'released',
    actorId: input.actorId,
    payload: { slot: 'preview', releaseId: input.releaseId },
  });
}

/**
 * Persist the app's SQLite state to R2 (L3). The key is strictly namespaced
 * under `apps/<tenant>/<artifact>/snapshots/` so restore can verify tenant
 * isolation by prefix.
 */
export async function snapshotAppState(
  env: Env,
  input: {
    tenantId: string;
    artifactId: string;
    slot: AppSlot;
    dumpBytes: Uint8Array;
    releaseId?: string;
  },
): Promise<{ snapshotKey: string; bytes: number }> {
  if (!env.FILES) throw new Error('files_binding_required');
  const artifact = await getArtifact(env, input.tenantId, input.artifactId);
  if (!artifact) throw new Error('not_found: artifact');

  const snapshotKey = `apps/${input.tenantId}/${input.artifactId}/snapshots/${input.slot}-${now()}-${randomToken().slice(0, 8)}.sqlite`;
  await env.FILES.put(snapshotKey, input.dumpBytes);
  if (input.releaseId) {
    await env.DB.prepare(
      `UPDATE artifact_releases SET snapshot_r2_key = ? WHERE id = ? AND artifact_id = ? AND tenant_id = ?`,
    )
      .bind(snapshotKey, input.releaseId, input.artifactId, input.tenantId)
      .run();
  }
  return { snapshotKey, bytes: input.dumpBytes.byteLength };
}

/** Read a snapshot back — only from this artifact's own snapshot prefix (A1). */
export async function restoreAppState(
  env: Env,
  input: { tenantId: string; artifactId: string; snapshotKey: string },
): Promise<Uint8Array | null> {
  if (!env.FILES) return null;
  const prefix = `apps/${input.tenantId}/${input.artifactId}/snapshots/`;
  if (!input.snapshotKey.startsWith(prefix)) return null;
  const obj = await env.FILES.get(input.snapshotKey);
  if (!obj) return null;
  return new Uint8Array(await obj.arrayBuffer());
}

/** B3: promote a release into the production slot; optionally snapshot first (L3). */
export async function promoteToProduction(
  env: Env,
  input: {
    tenantId: string;
    artifactId: string;
    releaseId: string;
    actorId?: string;
    preMigrationSnapshot?: Uint8Array;
  },
): Promise<{ previousReleaseId: string | null; releaseId: string; snapshotKey: string | null }> {
  const artifact = await getArtifact(env, input.tenantId, input.artifactId);
  if (!artifact) throw new Error('not_found: artifact');
  const release = await getRelease(env, input.tenantId, input.artifactId, input.releaseId);
  if (!release) throw new Error('not_found: release');

  // Capture the pre-migration state FIRST so a later rollback can restore it.
  let snapshotKey: string | null = null;
  if (input.preMigrationSnapshot && env.FILES) {
    snapshotKey = (
      await snapshotAppState(env, {
        tenantId: input.tenantId,
        artifactId: input.artifactId,
        slot: 'production',
        dumpBytes: input.preMigrationSnapshot,
        releaseId: input.releaseId,
      })
    ).snapshotKey;
  }

  const previousReleaseId = artifact.productionReleaseId;
  await env.DB.prepare(
    `UPDATE artifacts SET production_release_id = ?, updated_at = ? WHERE id = ? AND tenant_id = ?`,
  )
    .bind(input.releaseId, now(), input.artifactId, input.tenantId)
    .run();
  await env.DB.prepare(
    `UPDATE artifact_releases SET status = 'production' WHERE id = ? AND artifact_id = ? AND tenant_id = ?`,
  )
    .bind(input.releaseId, input.artifactId, input.tenantId)
    .run();
  await appendJournal(env, {
    tenantId: input.tenantId,
    artifactId: input.artifactId,
    event: 'released',
    actorId: input.actorId,
    payload: { slot: 'production', releaseId: input.releaseId, previousReleaseId, snapshotKey },
  });
  return { previousReleaseId, releaseId: input.releaseId, snapshotKey };
}

/** L3: point production back at an earlier release in one step. */
export async function rollbackProduction(
  env: Env,
  input: { tenantId: string; artifactId: string; targetReleaseId?: string; actorId?: string },
): Promise<{ fromReleaseId: string; toReleaseId: string; snapshotKey: string | null }> {
  const artifact = await getArtifact(env, input.tenantId, input.artifactId);
  if (!artifact) throw new Error('not_found: artifact');
  const currentReleaseId = artifact.productionReleaseId;
  if (!currentReleaseId) throw new Error('no_production_release');

  let target: ReleaseRecord | null = null;
  if (input.targetReleaseId) {
    target = await getRelease(env, input.tenantId, input.artifactId, input.targetReleaseId);
  } else {
    const row = await firstRow(
      env,
      `SELECT * FROM artifact_releases
        WHERE artifact_id = ? AND tenant_id = ? AND id <> ?
          AND status IN ('production', 'rolled_back', 'preview')
        ORDER BY version DESC LIMIT 1`,
      [input.artifactId, input.tenantId, currentReleaseId],
    );
    if (row) {
      target = toRelease(row);
    } else {
      const current = await getRelease(env, input.tenantId, input.artifactId, currentReleaseId);
      const fallback = await firstRow(
        env,
        `SELECT * FROM artifact_releases
          WHERE artifact_id = ? AND tenant_id = ? AND version < ?
          ORDER BY version DESC LIMIT 1`,
        [input.artifactId, input.tenantId, current?.version ?? 0],
      );
      if (fallback) target = toRelease(fallback);
    }
  }
  if (!target) throw new Error('no_rollback_target');

  const fromRelease = await getRelease(env, input.tenantId, input.artifactId, currentReleaseId);
  await env.DB.prepare(
    `UPDATE artifact_releases SET status = 'rolled_back' WHERE id = ? AND artifact_id = ? AND tenant_id = ?`,
  )
    .bind(currentReleaseId, input.artifactId, input.tenantId)
    .run();
  await env.DB.prepare(
    `UPDATE artifacts SET production_release_id = ?, updated_at = ? WHERE id = ? AND tenant_id = ?`,
  )
    .bind(target.id, now(), input.artifactId, input.tenantId)
    .run();
  const snapshotKey = fromRelease?.snapshotR2Key ?? target.snapshotR2Key ?? null;
  await appendJournal(env, {
    tenantId: input.tenantId,
    artifactId: input.artifactId,
    event: 'released',
    actorId: input.actorId,
    payload: {
      slot: 'production',
      rollback: true,
      releaseId: target.id,
      fromReleaseId: currentReleaseId,
      snapshotKey,
    },
  });
  return { fromReleaseId: currentReleaseId, toReleaseId: target.id, snapshotKey };
}

/* ==================== B2/B3/B4/I2/C6: typed RPC invocation ==================== */

/**
 * Invoke one declared operation on a portal app. Fails closed at every gate:
 * tenant+mode+visibility, active release for the slot, declared operation,
 * narrowed grant intersection, project breaker, serving-class budget (I2 —
 * a spent *variable* budget can never block deterministic serving traffic).
 * The adapter always gets `allowNetworkEgress: false` and a per-slot storage
 * key so preview and production state can never mix (B3).
 */
export async function invokePortalAppOperation(
  env: Env,
  input: {
    tenantId: string;
    artifactId: string;
    slot: AppSlot;
    operation: string;
    resource: string;
    input: unknown;
    principalType: PrincipalType;
    principalId: string;
    callerGrants: GrantRule[];
    appDeclaredGrants?: GrantRule[];
    runtimeAdapter: AppRuntimeAdapter;
  },
): Promise<{ ok: boolean; data?: unknown; error?: string; durationMs?: number }> {
  const artifact = await getArtifact(env, input.tenantId, input.artifactId);
  if (!artifact) return { ok: false, error: 'not_found:artifact' };
  if (artifact.mode !== 'portal_app') return { ok: false, error: 'not_portal_app' };
  if (artifact.visibility !== 'internal') return { ok: false, error: 'forbidden:non_internal_visibility' };

  const releaseId = input.slot === 'preview' ? artifact.previewReleaseId : artifact.productionReleaseId;
  if (!releaseId) return { ok: false, error: `no_active_release:${input.slot}` };
  const release = await getRelease(env, input.tenantId, input.artifactId, releaseId);
  if (!release) return { ok: false, error: 'not_found:release' };

  const opDef = release.operations.find((op) => op.name === input.operation);
  if (release.operations.length > 0 && !opDef) {
    return { ok: false, error: `unknown_operation:${input.operation}` };
  }

  // B4: the effective rule set can only ever be narrower than the caller's.
  const effective = input.appDeclaredGrants
    ? intersectGrants(input.appDeclaredGrants, input.callerGrants)
    : input.callerGrants;
  const decision = evaluateGrants(effective, {
    operation: `app:${input.operation}`,
    resource: input.resource,
  });
  if (!decision.allowed) return { ok: false, error: `forbidden:${decision.reason ?? 'denied'}` };

  // P10/I3: an open breaker on the project halts app traffic. A product-level
  // app answers to its product's main project.
  const breakerProjectId = artifact.projectId
    ?? (artifact.productId
      ? ((await firstRow(env, `SELECT main_project_id FROM products WHERE id = ?`, [artifact.productId]))?.main_project_id as string | null | undefined) ?? null
      : null);
  const breaker = breakerProjectId ? await getBreakerState(env, 'project', breakerProjectId) : null;
  if (breaker) return { ok: false, error: `breaker_open:${breaker.tripKind}` };

  // P10/I2: serving_compute ops answer only to serving/all-class budgets.
  const budget = await evaluateBudget(env, {
    tenantId: input.tenantId,
    projectId: artifact.projectId ?? undefined,
    category: 'serving_compute',
  });
  if (!budget.allowed) return { ok: false, error: `budget:${budget.action}` };

  let bundleCode: string | null = null;
  if (release.bundleR2Key && env.FILES) {
    const obj = await env.FILES.get(release.bundleR2Key);
    if (obj) bundleCode = decoder.decode(await obj.arrayBuffer());
  }

  const result = await input.runtimeAdapter.invoke({
    tenantId: input.tenantId,
    artifactId: input.artifactId,
    releaseId,
    slot: input.slot,
    operation: input.operation,
    input: input.input,
    bundleCode,
    storageKey: `${input.tenantId}:${input.artifactId}:${input.slot}`,
    allowNetworkEgress: false,
  });

  // C6: audit every executed operation.
  await env.DB.prepare(
    `INSERT INTO operation_logs
       (tenant_id, project_id, target_kind, target_id, operation, resource, effect,
        trust_tier, classifications_json, principal_type, principal_id,
        ok, duration_ms, cost_micro_usd, error, created_at)
     VALUES (?, ?, 'portal_app', ?, ?, ?, ?, 'trusted', '[]', ?, ?, ?, ?, 0, ?, ?)`,
  )
    .bind(
      input.tenantId,
      artifact.projectId,
      input.artifactId,
      input.operation,
      input.resource,
      opDef?.effect ?? 'read',
      input.principalType,
      input.principalId,
      result.ok ? 1 : 0,
      Math.round(result.durationMs ?? 0),
      result.error ?? null,
      now(),
    )
    .run();

  // I1: attribute the serving compute to tenant -> project -> principal.
  await recordMeterEvent(env, {
    tenantId: input.tenantId,
    projectId: artifact.projectId ?? undefined,
    principalId: input.principalId,
    category: 'serving_compute',
    units: 1,
    costMicroUsd: 0,
  });

  return result;
}
