/*
 * Phase 5 — Publishable Templates & Catalog (P11, J1–J4).
 *
 * Any tenant principal or operator can publish any combination of artifacts,
 * automations, required connector bindings, context slots and policies as a
 * versioned template (`private` | `shared` | `public`). Publishing strictly
 * strips all tenant data, secrets, tokens and history (`sanitizeTemplateSnapshot`).
 * Instantiation collects required bindings & context slots and executes cleanly
 * into a fresh tenant scope; upstream updates arrive as diffed proposals (`J3`).
 */
import { now, randomToken, type Env } from './shared.ts';
import { createArtifact, type AppKind, type ArtifactMode } from './portalApps.ts';
import { createAutomation, type AutomationDag } from './automations.ts';
import { proposeContext, type ContextKind } from './context.ts';
import { appendJournal } from './changePolicy.ts';

export type TemplateVisibility = 'private' | 'shared' | 'public';

export interface TemplateArtifactBlueprint {
  slug: string;
  name: string;
  mode: ArtifactMode;
  appKind?: AppKind | null;
  manifest?: Record<string, unknown>;
}

export interface TemplateAutomationBlueprint {
  slug: string;
  name: string;
  triggerSource: string;
  triggerEventType: string;
  scheduleCron?: string | null;
  dag: AutomationDag;
}

export interface TemplateContextSlot {
  key: string;
  kind: ContextKind;
  title: string;
  required?: boolean;
  defaultBody?: string;
}

export interface TemplateSnapshot {
  artifacts: TemplateArtifactBlueprint[];
  automations: TemplateAutomationBlueprint[];
  requiredConnectorSlugs: string[];
  contextSlots: TemplateContextSlot[];
  policies?: Array<{ name: string; priority: number; route: string; conditions: Record<string, unknown> }>;
}

export interface TemplateRecord {
  id: string;
  authorTenantId: string;
  slug: string;
  name: string;
  description: string;
  version: number;
  visibility: TemplateVisibility;
  sharedTenantIds: string[];
  snapshot: TemplateSnapshot;
  createdBy: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface TemplateMergeDiff {
  addedArtifacts: string[];
  addedAutomations: string[];
  addedConnectorSlugs: string[];
  addedContextSlots: string[];
  changedAutomations: string[];
}

interface TemplateRow {
  id: string;
  author_tenant_id: string;
  slug: string;
  name: string;
  description: string;
  version: number;
  visibility: TemplateVisibility;
  shared_tenant_ids_json: string;
  snapshot_json: string;
  created_by: string | null;
  created_at: number;
  updated_at: number;
}

interface InstanceRow {
  id: string;
  template_id: string;
  tenant_id: string;
  project_id: string;
  installed_version: number;
  installed_snapshot: string;
  bindings_json: string;
  context_slots_json: string;
  created_ids_json: string;
  follow_updates: number;
  created_by: string | null;
  created_at: number;
  updated_at: number;
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,48}$/;
const VALID_VIS = new Set<TemplateVisibility>(['private', 'shared', 'public']);

const FORBIDDEN_KEYS = new Set([
  'secret',
  'secrets',
  'secrets_json',
  'value_enc',
  'access_enc',
  'refresh_enc',
  'webhook_secret_enc',
  'token',
  'access_token',
  'refresh_token',
  'api_key',
  'apikey',
  'password',
  'private_key',
  'tenant_id',
  'tenantid',
  'owner_user_id',
  'history',
  'journal',
  'credentials',
]);

const SECRET_VALUE_RE = /(?:^|\b)(?:v1\.[A-Za-z0-9+/=]{12,}\.|v2\.[a-zA-Z0-9_-]{1,32}\.|(?:ntk|rtk|cat)_[A-Za-z0-9_-]{16,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/;

/**
 * Recursively strip forbidden tenant/secret/history keys and reject embedded
 * secret-shaped strings so published templates NEVER leak data or credentials (P11).
 */
export function sanitizeTemplateValue(value: unknown, path = 'snapshot'): unknown {
  if (typeof value === 'string') {
    if (SECRET_VALUE_RE.test(value)) {
      throw new Error(`template_secret_leak_blocked:${path}`);
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item, idx) => sanitizeTemplateValue(item, `${path}[${idx}]`));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(k.toLowerCase())) continue;
      out[k] = sanitizeTemplateValue(v, `${path}.${k}`);
    }
    return out;
  }
  return value;
}

export function sanitizeTemplateSnapshot(snapshot: TemplateSnapshot): TemplateSnapshot {
  const clean = sanitizeTemplateValue(snapshot, 'snapshot') as Partial<TemplateSnapshot>;
  return {
    artifacts: Array.isArray(clean.artifacts) ? clean.artifacts : [],
    automations: Array.isArray(clean.automations) ? clean.automations : [],
    requiredConnectorSlugs: Array.isArray(clean.requiredConnectorSlugs)
      ? [...new Set(clean.requiredConnectorSlugs.map((s) => String(s).trim()).filter(Boolean))]
      : [],
    contextSlots: Array.isArray(clean.contextSlots) ? clean.contextSlots : [],
    policies: Array.isArray(clean.policies) ? clean.policies : [],
  };
}

function toTemplate(row: TemplateRow): TemplateRecord {
  return {
    id: row.id,
    authorTenantId: row.author_tenant_id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    version: row.version,
    visibility: row.visibility,
    sharedTenantIds: JSON.parse(row.shared_tenant_ids_json || '[]') as string[],
    snapshot: JSON.parse(row.snapshot_json || '{}') as TemplateSnapshot,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Publish a new template or bump the version of an existing one authored by this tenant (J1/J4). */
export async function publishTemplate(
  env: Pick<Env, 'DB'>,
  input: {
    authorTenantId: string;
    slug: string;
    name: string;
    description?: string;
    visibility?: TemplateVisibility;
    sharedTenantIds?: string[];
    snapshot: TemplateSnapshot;
    createdBy?: string | null;
  },
): Promise<TemplateRecord> {
  if (!SLUG_RE.test(input.slug)) throw new Error(`invalid_template_slug:${input.slug}`);
  const visibility: TemplateVisibility = input.visibility ?? 'private';
  if (!VALID_VIS.has(visibility)) throw new Error(`invalid_visibility:${visibility}`);
  const cleanSnapshot = sanitizeTemplateSnapshot(input.snapshot);
  const sharedIds = visibility === 'shared' ? [...new Set(input.sharedTenantIds ?? [])] : [];
  const t = now();

  const existing = await env.DB.prepare(
    `SELECT * FROM templates WHERE author_tenant_id = ? AND slug = ?`,
  )
    .bind(input.authorTenantId, input.slug)
    .first<TemplateRow>();

  if (existing) {
    const nextVersion = existing.version + 1;
    await env.DB.prepare(
      `UPDATE templates
          SET name = ?, description = ?, version = ?, visibility = ?,
              shared_tenant_ids_json = ?, snapshot_json = ?, updated_at = ?
        WHERE id = ?`,
    )
      .bind(
        input.name.trim(),
        (input.description ?? existing.description).trim(),
        nextVersion,
        visibility,
        JSON.stringify(sharedIds),
        JSON.stringify(cleanSnapshot),
        t,
        existing.id,
      )
      .run();
    const updated = await env.DB.prepare(`SELECT * FROM templates WHERE id = ?`).bind(existing.id).first<TemplateRow>();
    return toTemplate(updated!);
  }

  const id = `tpl_${randomToken().slice(0, 20)}`;
  await env.DB.prepare(
    `INSERT INTO templates
       (id, author_tenant_id, slug, name, description, version, visibility,
        shared_tenant_ids_json, snapshot_json, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      input.authorTenantId,
      input.slug,
      input.name.trim(),
      (input.description ?? '').trim(),
      visibility,
      JSON.stringify(sharedIds),
      JSON.stringify(cleanSnapshot),
      input.createdBy ?? null,
      t,
      t,
    )
    .run();

  const created = await env.DB.prepare(`SELECT * FROM templates WHERE id = ?`).bind(id).first<TemplateRow>();
  return toTemplate(created!);
}

export function isTemplateVisibleTo(tpl: TemplateRecord, tenantId: string): boolean {
  if (tpl.visibility === 'public') return true;
  if (tpl.authorTenantId === tenantId) return true;
  if (tpl.visibility === 'shared' && tpl.sharedTenantIds.includes(tenantId)) return true;
  return false;
}

/** List all templates visible to `tenantId`: own private, shared-with-me, and public catalog (J4). */
export async function listVisibleTemplates(env: Pick<Env, 'DB'>, tenantId: string): Promise<TemplateRecord[]> {
  const res = await env.DB.prepare(`SELECT * FROM templates ORDER BY updated_at DESC`).all<TemplateRow>();
  return (res.results ?? []).map(toTemplate).filter((tpl) => isTemplateVisibleTo(tpl, tenantId));
}

/**
 * Instantiate a visible template into a fresh tenant/project scope (J2).
 * Enforces all required connector bindings and context slots before creating resources.
 */
export async function instantiateTemplate(
  env: Env,
  input: {
    tenantId: string;
    projectId: string;
    templateId: string;
    connectorBindingsMap?: Record<string, string>;
    contextSlotValues?: Record<string, string>;
    followUpdates?: boolean;
    actorId: string;
  },
): Promise<{
  instanceId: string;
  templateVersion: number;
  artifactIds: string[];
  automationIds: string[];
  contextIds: string[];
}> {
  const row = await env.DB.prepare(`SELECT * FROM templates WHERE id = ?`).bind(input.templateId).first<TemplateRow>();
  if (!row) throw new Error('template_not_found');
  const tpl = toTemplate(row);
  if (!isTemplateVisibleTo(tpl, input.tenantId)) throw new Error('template_forbidden');

  const bindingsMap = input.connectorBindingsMap ?? {};
  const missingBindings = tpl.snapshot.requiredConnectorSlugs.filter((slug) => !bindingsMap[slug]);
  if (missingBindings.length > 0) {
    throw new Error(`missing_bindings:${missingBindings.join(',')}`);
  }

  const slotValues = input.contextSlotValues ?? {};
  const missingSlots = tpl.snapshot.contextSlots
    .filter((s) => s.required !== false && !slotValues[s.key] && !s.defaultBody)
    .map((s) => s.key);
  if (missingSlots.length > 0) {
    throw new Error(`missing_context_slots:${missingSlots.join(',')}`);
  }

  const artifactIds: string[] = [];
  for (const art of tpl.snapshot.artifacts) {
    const created = await createArtifact(env, {
      tenantId: input.tenantId,
      projectId: input.projectId,
      slug: art.slug,
      name: art.name,
      mode: art.mode,
      appKind: art.appKind ?? undefined,
      manifest: art.manifest,
    });
    artifactIds.push(created.id);
  }

  const automationIds: string[] = [];
  for (const auto of tpl.snapshot.automations) {
    const created = await createAutomation(env, {
      tenantId: input.tenantId,
      projectId: input.projectId,
      slug: auto.slug,
      name: auto.name,
      triggerSource: auto.triggerSource,
      triggerEventType: auto.triggerEventType,
      scheduleCron: auto.scheduleCron ?? null,
      dag: auto.dag,
      templateSlug: tpl.slug,
      createdBy: input.actorId,
    });
    automationIds.push(created.id);
  }

  const contextIds: string[] = [];
  for (const slot of tpl.snapshot.contextSlots) {
    const body = (slotValues[slot.key] ?? slot.defaultBody ?? '').trim();
    if (!body) continue;
    const item = await proposeContext(env, {
      tenantId: input.tenantId,
      projectId: input.projectId,
      kind: slot.kind,
      title: slot.title,
      body,
      source: 'template',
      createdBy: input.actorId,
    });
    contextIds.push(item.id);
  }

  const instanceId = `tinst_${randomToken().slice(0, 18)}`;
  const t = now();
  await env.DB.prepare(
    `INSERT INTO template_instances
       (id, template_id, tenant_id, project_id, installed_version, installed_snapshot,
        bindings_json, context_slots_json, created_ids_json, follow_updates, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      instanceId,
      tpl.id,
      input.tenantId,
      input.projectId,
      tpl.version,
      JSON.stringify(tpl.snapshot),
      JSON.stringify(bindingsMap),
      JSON.stringify(slotValues),
      JSON.stringify({ artifactIds, automationIds, contextIds }),
      input.followUpdates !== false ? 1 : 0,
      input.actorId,
      t,
      t,
    )
    .run();

  await appendJournal(env, {
    tenantId: input.tenantId,
    entityType: 'artifact',
    entityId: instanceId,
    event: 'proposed',
    actorType: 'human',
    actorId: input.actorId,
    payload: { templateId: tpl.id, templateSlug: tpl.slug, version: tpl.version, artifactIds, automationIds, contextIds },
  });

  return { instanceId, templateVersion: tpl.version, artifactIds, automationIds, contextIds };
}

/** Pure diff between an installed snapshot and an upstream template snapshot (J3). */
export function computeTemplateMergeDiff(installed: TemplateSnapshot, upstream: TemplateSnapshot): TemplateMergeDiff {
  const oldArts = new Set(installed.artifacts.map((a) => a.slug));
  const oldAutos = new Map(installed.automations.map((a) => [a.slug, JSON.stringify(a.dag)]));
  const oldConns = new Set(installed.requiredConnectorSlugs);
  const oldSlots = new Set(installed.contextSlots.map((s) => s.key));

  const addedArtifacts = upstream.artifacts.filter((a) => !oldArts.has(a.slug)).map((a) => a.slug);
  const addedAutomations = upstream.automations.filter((a) => !oldAutos.has(a.slug)).map((a) => a.slug);
  const changedAutomations = upstream.automations
    .filter((a) => oldAutos.has(a.slug) && oldAutos.get(a.slug) !== JSON.stringify(a.dag))
    .map((a) => a.slug);
  const addedConnectorSlugs = upstream.requiredConnectorSlugs.filter((s) => !oldConns.has(s));
  const addedContextSlots = upstream.contextSlots.filter((s) => !oldSlots.has(s.key)).map((s) => s.key);

  return { addedArtifacts, addedAutomations, addedConnectorSlugs, addedContextSlots, changedAutomations };
}

/** Queue a proposed merge update when an upstream template has a newer version (J3). */
export async function proposeTemplateUpdate(
  env: Pick<Env, 'DB'>,
  input: { tenantId: string; instanceId: string; actorId?: string },
): Promise<{ updateId: string; fromVersion: number; toVersion: number; diff: TemplateMergeDiff } | null> {
  const inst = await env.DB.prepare(`SELECT * FROM template_instances WHERE id = ? AND tenant_id = ?`)
    .bind(input.instanceId, input.tenantId)
    .first<InstanceRow>();
  if (!inst) throw new Error('instance_not_found');
  const tplRow = await env.DB.prepare(`SELECT * FROM templates WHERE id = ?`).bind(inst.template_id).first<TemplateRow>();
  if (!tplRow) throw new Error('template_not_found');
  const tpl = toTemplate(tplRow);
  if (tpl.version <= inst.installed_version) return null;

  const installedSnap = JSON.parse(inst.installed_snapshot || '{}') as TemplateSnapshot;
  const diff = computeTemplateMergeDiff(installedSnap, tpl.snapshot);
  const updateId = `tupd_${randomToken().slice(0, 18)}`;
  const t = now();
  await env.DB.prepare(
    `INSERT INTO template_updates (id, instance_id, tenant_id, from_version, to_version, diff_json, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
  )
    .bind(updateId, inst.id, input.tenantId, inst.installed_version, tpl.version, JSON.stringify(diff), t)
    .run();

  await appendJournal(env, {
    tenantId: input.tenantId,
    entityType: 'artifact',
    entityId: inst.id,
    event: 'proposed',
    actorType: input.actorId ? 'human' : 'system',
    actorId: input.actorId ?? 'template-tracker',
    payload: { updateId, fromVersion: inst.installed_version, toVersion: tpl.version, diff },
  });
  return { updateId, fromVersion: inst.installed_version, toVersion: tpl.version, diff };
}

/** Apply or reject a pending template update proposal (J3). */
export async function decideTemplateUpdate(
  env: Pick<Env, 'DB'>,
  input: { tenantId: string; updateId: string; approve: boolean; actorId: string },
): Promise<{ status: 'applied' | 'rejected'; toVersion: number }> {
  const upd = await env.DB.prepare(
    `SELECT * FROM template_updates WHERE id = ? AND tenant_id = ? AND status = 'pending'`,
  )
    .bind(input.updateId, input.tenantId)
    .first<{ id: string; instance_id: string; to_version: number }>();
  if (!upd) throw new Error('template_update_not_found');

  const t = now();
  if (!input.approve) {
    await env.DB.prepare(
      `UPDATE template_updates SET status = 'rejected', decided_by = ?, decided_at = ? WHERE id = ?`,
    )
      .bind(input.actorId, t, upd.id)
      .run();
    return { status: 'rejected', toVersion: upd.to_version };
  }

  const inst = await env.DB.prepare(`SELECT template_id FROM template_instances WHERE id = ?`)
    .bind(upd.instance_id)
    .first<{ template_id: string }>();
  const tplRow = inst
    ? await env.DB.prepare(`SELECT snapshot_json, version FROM templates WHERE id = ?`)
        .bind(inst.template_id)
        .first<{ snapshot_json: string; version: number }>()
    : null;
  if (!tplRow) throw new Error('template_not_found');

  await env.DB.batch([
    env.DB.prepare(
      `UPDATE template_instances SET installed_version = ?, installed_snapshot = ?, updated_at = ? WHERE id = ?`,
    ).bind(upd.to_version, tplRow.snapshot_json, t, upd.instance_id),
    env.DB.prepare(
      `UPDATE template_updates SET status = 'applied', decided_by = ?, decided_at = ? WHERE id = ?`,
    ).bind(input.actorId, t, upd.id),
  ]);
  return { status: 'applied', toVersion: upd.to_version };
}
