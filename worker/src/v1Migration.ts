import { now, sha256 } from './shared.ts';
import { BUILTIN_AUTOMATION_TEMPLATES, type AutomationDag } from './automations.ts';
import { appendJournal } from './changePolicy.ts';
import { parseWatchmenConfig } from './watchmen.ts';

type DbLike = Pick<D1Database, 'prepare'>;
export type MigrationDbInput = DbLike | { DB: DbLike };

export interface V1ProjectMigrationResult {
  projectId: string;
  tenantId: string | null;
  created: string[];
  updated: string[];
  alreadyPresent: string[];
  skippedNoTenant: boolean;
  missingProject: boolean;
}

export interface V1MigrationSummary extends Array<V1ProjectMigrationResult> {
  results: V1ProjectMigrationResult[];
  created: number;
  updated: number;
  alreadyPresent: number;
  skippedNoTenant: number;
  missingProjects: number;
}

function databaseOf(input: MigrationDbInput): DbLike {
  return 'DB' in input ? input.DB : input;
}

function emptyResult(projectId: string, tenantId: string | null = null): V1ProjectMigrationResult {
  return {
    projectId,
    tenantId,
    created: [],
    updated: [],
    alreadyPresent: [],
    skippedNoTenant: false,
    missingProject: false,
  };
}

async function migrationSlug(prefix: 'v1-watchmen' | 'v1-digest', projectId: string): Promise<string> {
  const clean = projectId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24) || 'project';
  const hash = (await sha256(projectId)).slice(0, 8);
  return `${prefix}-${clean}-${hash}`.slice(0, 48);
}

function configuredTemplateDag(
  templateSlug: 'reliability-monitor' | 'periodic-digest',
  configureStepId: string,
  config: Record<string, unknown>,
): AutomationDag {
  const template = BUILTIN_AUTOMATION_TEMPLATES[templateSlug];
  return {
    steps: template.dag.steps.map((step) =>
      step.id === configureStepId ? { ...step, config: { ...(step.config ?? {}), ...config } } : { ...step },
    ),
  };
}

interface AutomationSpec {
  id: string;
  tenantId: string;
  projectId: string;
  slug: string;
  name: string;
  triggerSource: string;
  triggerEventType: string;
  scheduleCron: string | null;
  dag: AutomationDag;
  templateSlug: string;
}

interface StoredAutomationRow {
  tenant_id: string;
  project_id: string | null;
  slug: string;
  name: string;
  trigger_source: string;
  trigger_event_type: string;
  schedule_cron: string | null;
  dag_json: string;
  grants_json: string;
  enabled: number;
  template_slug: string | null;
}

async function journalSafely(db: DbLike, spec: AutomationSpec, event: 'released' | 'updated'): Promise<void> {
  try {
    await appendJournal({ DB: db as D1Database }, {
      tenantId: spec.tenantId,
      entityType: 'automation',
      entityId: spec.id,
      event,
      actorType: 'system',
      actorId: 'v1-migration',
      payload: { slug: spec.slug, templateSlug: spec.templateSlug, source: 'v1-migration' },
    });
  } catch (error) {
    console.warn('v1_migration_journal_failed', spec.id, String(error));
  }
}

async function upsertV1Automation(db: DbLike, spec: AutomationSpec): Promise<'created' | 'updated' | 'present'> {
  const existing = await db.prepare(
    `SELECT tenant_id, project_id, slug, name, trigger_source, trigger_event_type, schedule_cron,
            dag_json, grants_json, enabled, template_slug
       FROM automations WHERE id = ?`,
  )
    .bind(spec.id)
    .first<StoredAutomationRow>();
  const dagJson = JSON.stringify(spec.dag);
  const t = now();

  if (!existing) {
    await db.prepare(
      `INSERT INTO automations
         (id, tenant_id, project_id, slug, name, trigger_source, trigger_event_type, schedule_cron,
          dag_json, grants_json, budget_cents, enabled, version, template_slug, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', NULL, 1, 1, ?, 'v1-migration', ?, ?)`,
    )
      .bind(
        spec.id,
        spec.tenantId,
        spec.projectId,
        spec.slug,
        spec.name,
        spec.triggerSource,
        spec.triggerEventType,
        spec.scheduleCron,
        dagJson,
        spec.templateSlug,
        t,
        t,
      )
      .run();
    await journalSafely(db, spec, 'released');
    return 'created';
  }

  const unchanged =
    existing.tenant_id === spec.tenantId &&
    existing.project_id === spec.projectId &&
    existing.slug === spec.slug &&
    existing.name === spec.name &&
    existing.trigger_source === spec.triggerSource &&
    existing.trigger_event_type === spec.triggerEventType &&
    existing.schedule_cron === spec.scheduleCron &&
    existing.dag_json === dagJson &&
    existing.enabled === 1 &&
    existing.template_slug === spec.templateSlug;
  if (unchanged) return 'present';

  await db.prepare(
    `UPDATE automations
        SET tenant_id = ?, project_id = ?, slug = ?, name = ?, trigger_source = ?, trigger_event_type = ?,
            schedule_cron = ?, dag_json = ?, enabled = 1, version = version + 1, template_slug = ?, updated_at = ?
      WHERE id = ?`,
  )
    .bind(
      spec.tenantId,
      spec.projectId,
      spec.slug,
      spec.name,
      spec.triggerSource,
      spec.triggerEventType,
      spec.scheduleCron,
      dagJson,
      spec.templateSlug,
      t,
      spec.id,
    )
    .run();
  await journalSafely(db, spec, 'updated');
  return 'updated';
}

export async function migrateProjectV1ToAutomations(
  dbInput: MigrationDbInput,
  projectId: string,
): Promise<V1ProjectMigrationResult> {
  const db = databaseOf(dbInput);
  const project = await db.prepare(
    `SELECT id, tenant_id, watchmen_config, digest_enabled FROM projects WHERE id = ?`,
  )
    .bind(projectId)
    .first<{ id: string; tenant_id: string | null; watchmen_config: string | null; digest_enabled: number | null }>();

  if (!project) {
    return { ...emptyResult(projectId), missingProject: true };
  }
  const result = emptyResult(projectId, project.tenant_id);
  if (!project.tenant_id) {
    result.skippedNoTenant = true;
    return result;
  }

  const record = async (spec: AutomationSpec) => {
    const outcome = await upsertV1Automation(db, spec);
    if (outcome === 'created') result.created.push(spec.id);
    else if (outcome === 'updated') result.updated.push(spec.id);
    else result.alreadyPresent.push(spec.id);
  };

  const watchmen = parseWatchmenConfig(project.watchmen_config);
  const watchmenTargets = (['reliability', 'conversion', 'operations'] as const).filter((area) => watchmen[area]);
  if (watchmen.enabled && watchmenTargets.length > 0) {
    const template = BUILTIN_AUTOMATION_TEMPLATES['reliability-monitor'];
    const config = {
      targets: watchmenTargets,
      areas: watchmenTargets,
      dailyProposalCap: watchmen.dailyProposalCap,
      dedupeOpenProposals: true,
      runOncePerUtcDay: true,
      legacyConfig: {
        conversion: watchmen.conversion,
        reliability: watchmen.reliability,
        operations: watchmen.operations,
      },
    };
    await record({
      id: `auto_v1_watchmen_${projectId}`,
      tenantId: project.tenant_id,
      projectId,
      slug: await migrationSlug('v1-watchmen', projectId),
      name: `${template.name} (migrated)`,
      triggerSource: template.triggerSource,
      triggerEventType: template.triggerEventType,
      scheduleCron: template.defaultCron,
      dag: configuredTemplateDag('reliability-monitor', 'check_target', config),
      templateSlug: template.slug,
    });
  }

  if (Number(project.digest_enabled) === 1) {
    const template = BUILTIN_AUTOMATION_TEMPLATES['periodic-digest'];
    await record({
      id: `auto_v1_digest_${projectId}`,
      tenantId: project.tenant_id,
      projectId,
      slug: await migrationSlug('v1-digest', projectId),
      name: `${template.name} (migrated)`,
      triggerSource: template.triggerSource,
      triggerEventType: template.triggerEventType,
      scheduleCron: template.defaultCron,
      dag: configuredTemplateDag('periodic-digest', 'aggregate_metrics', {
        legacyDigestEnabled: true,
        oncePerIsoWeek: true,
      }),
      templateSlug: template.slug,
    });
  }

  return result;
}

export async function migrateAllProjectsV1ToAutomations(dbInput: MigrationDbInput): Promise<V1MigrationSummary> {
  const db = databaseOf(dbInput);
  const rows = await db.prepare(`SELECT id FROM projects ORDER BY id ASC`).all<{ id: string }>();
  const results: V1ProjectMigrationResult[] = [];
  for (const row of rows.results ?? []) {
    results.push(await migrateProjectV1ToAutomations(db, row.id));
  }
  const summary = results as V1MigrationSummary;
  summary.results = results;
  summary.created = results.reduce((sum, row) => sum + row.created.length, 0);
  summary.updated = results.reduce((sum, row) => sum + row.updated.length, 0);
  summary.alreadyPresent = results.reduce((sum, row) => sum + row.alreadyPresent.length, 0);
  summary.skippedNoTenant = results.filter((row) => row.skippedNoTenant).length;
  summary.missingProjects = results.filter((row) => row.missingProject).length;
  return summary;
}
