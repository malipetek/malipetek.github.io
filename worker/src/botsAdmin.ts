/**
 * B5 — Project → Apps → Bots: the admin API and the data behind it.
 *
 * One canonical BotDetail shape serves the workbench and Superagent. Every
 * route is under /admin/projects/:id/bots and is scoped by the project:
 * a slug belonging to another project is a 404, never a hint that it exists.
 * JSON bodies are size-limited and the response is always no-store.
 */
import type { Context, Hono } from 'hono';
import { cleanSlug } from '../../shared/slugs.ts';
import {
  decryptGatewayToken,
  gatewayFieldsError,
  gatewayRecordMatchesManifest,
  getGatewayCredential,
  encryptGatewayToken,
  GatewayCredentialError,
  isAccountId,
  isGatewayId,
  isGatewayModelId,
  isApiTokenRef,
  tokenError,
  type GatewayCredentialRecord,
} from '../../bots-worker/src/gateway.ts';
import {
  contentManifestOf,
  contentSha256,
  manifestFromText,
  sha256Hex,
  validateManifest,
  type BotManifest,
} from '../../bots-worker/src/manifest.ts';

const BOT_DOMAIN = 'ptechsolutions.dev';
const DEMO_MODEL = { provider: 'cloudflare-workers-ai', mode: 'demo', model: '@cf/zai-org/glm-4.7-flash' } as const;
const LOCK_BUILD = 'Wait for the preview build to finish.';
const SECRET_MISSING_MESSAGE = "This Worker can't store gateway credentials until BOT_SECRET_KEY is set. Ask the operator to configure it, then try again.";

export interface BotRowFull {
  slug: string;
  name: string;
  manifest: string;
  state: 'ready' | 'paused' | 'failed' | 'archived';
  preview_deploy: string | null;
  production_deploy: string | null;
  project_id: string;
  manifest_rev: number;
  manifest_updated_at: number | null;
  preview_manifest: string | null;
  production_manifest: string | null;
  created_at: number;
  updated_at: number;
}

interface BuildRow {
  id: string;
  slug: string;
  status: 'queued' | 'building' | 'ready' | 'failed';
  manifest: string;
  manifest_sha: string;
  deploy_id: string | null;
  error: string | null;
  requested_by: string | null;
  requested_at: number;
  started_at: number | null;
  finished_at: number | null;
}

interface DeployRow {
  id: string;
  slug: string;
  files: number;
  bytes: number;
  created_at: number;
  manifest: string | null;
  manifest_sha: string | null;
}

interface ProjectRow {
  id: string;
  name: string;
  slug: string;
}

export class BotAdminError extends Error {
  status: number;
  code: string;
  fields?: Record<string, string>;
  constructor(status: number, code: string, message: string, fields?: Record<string, string>) {
    super(message);
    this.name = 'BotAdminError';
    this.status = status;
    this.code = code;
    this.fields = fields;
  }
}

const noStore = (c: Context<any>, body: unknown, status = 200): Response => {
  const response = c.json(body as any, status as any);
  response.headers.set('cache-control', 'no-store');
  return response;
};

function fail(status: number, code: string, message: string, fields?: Record<string, string>): never {
  throw new BotAdminError(status, code, message, fields);
}

interface Actor {
  id: string | null;
  email: string | null;
  role: string | null;
  via: 'admin' | 'superagent';
}

function actorOf(c: Context<any>): Actor {
  const user = c.get?.('user') as { id?: string; email?: string; role?: string } | undefined;
  const via = c.req.header?.('x-dsh-admin-tool') === 'admin_bots' ? 'superagent' : 'admin';
  return { id: user?.id ?? null, email: user?.email ?? null, role: user?.role ?? null, via };
}

async function readJson(c: Context<any>, limit: number): Promise<Record<string, any>> {
  const raw = await c.req.text();
  if (new TextEncoder().encode(raw).length > limit) fail(413, 'too_large', 'The request body is too large.');
  if (!raw.trim()) return {};
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, 'bad_json', 'The request body must be a JSON object.');
    return value as Record<string, any>;
  } catch (error) {
    if (error instanceof BotAdminError) throw error;
    fail(400, 'bad_json', 'The request body is not valid JSON.');
  }
}

async function projectOf(env: any, id: string): Promise<ProjectRow> {
  const row = await env.DB.prepare('SELECT id, name, slug FROM projects WHERE id = ?').bind(id).first();
  if (!row) fail(404, 'not_found', 'Project not found.');
  return row;
}

async function botRowOf(env: any, projectId: string, slug: string): Promise<BotRowFull> {
  const row = await env.DB.prepare('SELECT * FROM bots WHERE slug = ? AND project_id = ?').bind(slug, projectId).first();
  if (!row) fail(404, 'not_found', 'Bot not found in this project.');
  return row;
}

async function activeBuildOf(env: any, slug: string): Promise<BuildRow | null> {
  return env.DB.prepare(
    "SELECT * FROM bot_builds WHERE slug = ? AND status IN ('queued','building') ORDER BY requested_at ASC, rowid ASC LIMIT 1",
  ).bind(slug).first();
}

async function latestBuildOf(env: any, slug: string): Promise<BuildRow | null> {
  return env.DB.prepare(
    'SELECT * FROM bot_builds WHERE slug = ? ORDER BY requested_at DESC, rowid DESC LIMIT 1',
  ).bind(slug).first();
}

async function deployRowsOf(env: any, slug: string): Promise<DeployRow[]> {
  const result = await env.DB.prepare(
    'SELECT id, slug, files, bytes, created_at, manifest, manifest_sha FROM bot_deploys WHERE slug = ? ORDER BY created_at DESC, id DESC',
  ).bind(slug).all();
  return result.results ?? [];
}

/** True only when the immutable deploy manifest AND every referenced blob exist. */
async function deployAvailability(env: any, slug: string, deploy: DeployRow): Promise<boolean> {
  if (!deploy.manifest) return false;
  if (!env.SITES) return true; // unit-test environment without R2: snapshot still present
  try {
    const manifestKey = `bots/${slug}/deploys/${deploy.id}/manifest.json`;
    const manifestObject = await env.SITES.get(manifestKey);
    if (!manifestObject) return false;
    const parsed = (await manifestObject.json()) as { files?: Record<string, { sha?: string }> };
    const files = Object.entries(parsed.files ?? {});
    if (!files.length) return false;
    const checks = await Promise.all(files.map(([, entry]) => entry.sha ? env.SITES.head(`bots/${slug}/blobs/${entry.sha}`) : null));
    return checks.every(Boolean);
  } catch {
    return false;
  }
}

function deployView(row: DeployRow, available: boolean) {
  return {
    id: row.id,
    builtAt: row.created_at,
    files: row.files,
    bytes: row.bytes,
    manifestSha: row.manifest_sha,
    available,
    legacy: !row.manifest,
  };
}

function derivedLifecycle(state: string, previewDeploy: string | null, productionDeploy: string | null): string {
  if (state === 'paused') return 'paused';
  if (state === 'archived') return 'archived';
  if (state === 'failed') return 'unavailable';
  const preview = previewDeploy ?? (productionDeploy ? productionDeploy : null);
  if (!preview && !productionDeploy) return 'draft';
  if (!productionDeploy) return 'preview_only';
  if (preview === productionDeploy) return 'live';
  return 'preview_ready';
}

function derivedDisplayState(lifecycle: string, state: string, latest: BuildRow | null): string {
  if (state === 'archived' || state === 'paused' || state === 'failed') return lifecycle;
  if (latest && (latest.status === 'queued' || latest.status === 'building')) return 'building';
  if (latest && latest.status === 'failed') return 'build_failed';
  return lifecycle;
}

export function modelProviderOf(manifest: BotManifest): 'demo' | 'cloudflare-ai-gateway' {
  return manifest.model.provider === 'cloudflare-workers-ai' ? 'demo' : 'cloudflare-ai-gateway';
}

function gatewayBinding(manifest: BotManifest) {
  if (manifest.model.provider !== 'cloudflare-ai-gateway') return null;
  return {
    accountId: manifest.model.accountId,
    gateway: manifest.model.gateway,
    model: manifest.model.model,
    apiTokenRef: manifest.model.apiTokenRef,
  };
}

function recordBinding(record: GatewayCredentialRecord) {
  return { accountId: record.accountId, gateway: record.gateway, model: record.model, apiTokenRef: record.apiTokenRef };
}

function lockReason(row: BotRowFull, active: boolean): string | null {
  if (active) return LOCK_BUILD;
  if (row.state === 'archived') return `Restore ${row.name} to paused to change its model connection.`;
  if (row.state === 'failed') return `Reactivate ${row.name} to change its model connection.`;
  return null;
}

async function modelConnectionView(env: any, row: BotRowFull, manifest: BotManifest, active: boolean) {
  const provider = modelProviderOf(manifest);
  const binding = gatewayBinding(manifest);
  let record: GatewayCredentialRecord | null = null;
  if (provider === 'cloudflare-ai-gateway') {
    try {
      record = (await getGatewayCredential(env.DB, row.slug)) ?? null;
    } catch {
      record = null;
    }
  }
  let decryptable = false;
  if (record) {
    try {
      await decryptGatewayToken(env.BOT_SECRET_KEY, row.slug, record.ciphertext, record.iv);
      decryptable = true;
    } catch {
      decryptable = false;
    }
  }
  let status: 'demo' | 'configured' | 'not_configured' | 'mismatch' | 'unavailable';
  if (provider === 'demo') status = 'demo';
  else if (!record) status = 'not_configured';
  else if (!gatewayRecordMatchesManifest(record, binding!)) status = 'mismatch';
  else if (!decryptable) status = 'unavailable';
  else status = 'configured';

  const locked = lockReason(row, active);
  const writable = (row.state === 'ready' || row.state === 'paused') && !active;
  const allowed = {
    save: writable,
    rotate: writable && status === 'configured',
    clear: writable && provider === 'cloudflare-ai-gateway' && !!record,
    switchToDemo: writable && provider === 'cloudflare-ai-gateway',
  };
  const disabledReasons: Record<string, string> = {};
  for (const key of ['save', 'rotate', 'clear', 'switchToDemo'] as const) {
    if (allowed[key]) continue;
    if (locked) disabledReasons[key] = locked;
    else if (key === 'rotate' && provider === 'demo') disabledReasons[key] = 'Connect a Cloudflare AI Gateway before rotating its token.';
    else if (key === 'clear' && provider === 'demo') disabledReasons[key] = 'Demo does not use a stored gateway credential.';
    else if (key === 'clear' && !record) disabledReasons[key] = 'There is no stored gateway credential to clear.';
    else if (key === 'switchToDemo' && provider === 'demo') disabledReasons[key] = 'This bot is already using Demo.';
    else if (key === 'rotate' && status !== 'configured') disabledReasons[key] = 'The stored gateway credential must be configured before it can be rotated.';
  }
  return {
    provider,
    status,
    binding,
    credential: record
      ? {
          version: record.version,
          createdAt: record.createdAt,
          updatedAt: record.updatedAt,
          decryptable,
          binding: recordBinding(record),
        }
      : null,
    allowed,
    disabledReasons,
  };
}

export interface BotDetailOptions {
  /** Skip the (many) R2 availability checks for summaries. */
  summary?: boolean;
}

/**
 * The one canonical BotDetail builder. `project` is optional for callers that
 * already looked it up; the route always supplies it.
 */
export async function botDetail(
  env: any,
  row: BotRowFull,
  project: ProjectRow,
  options: BotDetailOptions & { actor?: Actor } = {},
) {
  const manifest = manifestFromText(row.manifest);
  if (!manifest) fail(500, 'bot_corrupt', 'This bot’s saved manifest is not valid.');
  const active = await activeBuildOf(env, row.slug);
  const latest = active ?? (await latestBuildOf(env, row.slug));
  const deployRows = await deployRowsOf(env, row.slug);
  const availability = new Map<string, boolean>();
  if (!options.summary) {
    await Promise.all(deployRows.map(async (deploy) => availability.set(deploy.id, await deployAvailability(env, row.slug, deploy))));
  }
  const deployById = new Map(deployRows.map((d) => [d.id, d]));
  const previewId = row.preview_deploy ?? (row.production_deploy ? row.production_deploy : null);
  const previewRow = previewId ? deployById.get(previewId) ?? null : null;
  const productionRow = row.production_deploy ? deployById.get(row.production_deploy) ?? null : null;
  const previewAvailable = previewRow ? (options.summary ? true : (availability.get(previewRow.id) ?? false)) : false;
  const productionAvailable = productionRow ? (options.summary ? true : (availability.get(productionRow.id) ?? false)) : false;
  const deployViewOf = (r: DeployRow | null, available: boolean) => (r ? deployView(r, available) : null);

  const savedContent = contentManifestOf(manifest);
  const previewSnapshot = manifestFromText(row.preview_manifest ?? row.production_manifest);
  const hasUnbuiltChanges = Boolean(previewId && previewSnapshot && JSON.stringify(savedContent) !== JSON.stringify(contentManifestOf(previewSnapshot)));
  const lifecycle = derivedLifecycle(row.state, row.preview_deploy, row.production_deploy);
  const displayState = derivedDisplayState(lifecycle, row.state, latest);
  const modelConnection = await modelConnectionView(env, row, manifest, Boolean(active));
  const modelReady = modelConnection.status === 'demo' || modelConnection.status === 'configured';

  const anyOtherRollback = deployRows.some((d) => d.id !== row.production_deploy && d.manifest && (options.summary || availability.get(d.id) === true));
  const allowed = {
    editManifest: (row.state === 'ready' || row.state === 'paused') && !active,
    buildPreview: row.state === 'ready' && !active,
    buildLabel: latest?.status === 'failed' ? 'retry' : previewId && !hasUnbuiltChanges ? 'rebuild' : 'build',
    publish:
      row.state === 'ready' && !active && Boolean(previewId) && !hasUnbuiltChanges && latest?.status !== 'failed' && modelReady,
    discardPreview: row.state === 'ready' && !active && Boolean(previewId) && previewId !== row.production_deploy,
    rollback: row.state === 'ready' && !active && Boolean(row.production_deploy) && anyOtherRollback,
    pause: row.state === 'ready' && !active && Boolean(previewId || row.production_deploy),
    resume: row.state === 'paused' && !active,
    archive: (row.state === 'ready' || row.state === 'paused' || row.state === 'failed') && !active,
    reactivate: row.state === 'failed' && !active,
  };

  const disabledReasons: Record<string, string> = {};
  const reason = (key: string, text: string) => { if (!allowed[key as keyof typeof allowed]) disabledReasons[key] = text; };
  if (active) {
    for (const key of ['editManifest', 'buildPreview', 'publish', 'discardPreview', 'rollback', 'pause', 'resume', 'archive', 'reactivate']) {
      if (!allowed[key as keyof typeof allowed]) disabledReasons[key] = LOCK_BUILD;
    }
  } else {
    reason('editManifest', row.state === 'archived' ? `Restore ${row.name} to paused before editing.` : `Reactivate ${row.name} before editing.`);
    reason('buildPreview', row.state === 'paused' ? `Resume ${row.name} to build and test a preview.` : row.state === 'archived' ? `Restore ${row.name} to paused before building a preview.` : 'Reactivate this bot before building a preview.');
    if (!allowed.publish) {
      if (!previewId) disabledReasons.publish = 'Build a preview first.';
      else if (hasUnbuiltChanges) disabledReasons.publish = 'Build a preview with your saved changes first.';
      else if (latest?.status === 'failed') disabledReasons.publish = 'Fix the failed preview build first.';
      else if (!modelReady) disabledReasons.publish = 'Connect a working model credential before publishing.';
      else if (row.state !== 'ready') disabledReasons.publish = row.state === 'paused' ? 'Resume this bot before publishing.' : 'This bot is not available to publish.';
    }
    if (!allowed.discardPreview) disabledReasons.discardPreview = !previewId ? 'There is no preview to discard.' : previewId === row.production_deploy ? 'Preview is already what is live.' : 'Resume this bot before discarding a preview.';
    if (!allowed.rollback && row.state === 'ready') disabledReasons.rollback = !row.production_deploy ? 'This bot has no production deploy to roll back.' : 'There is no other available deploy with a manifest snapshot.';
    if (!allowed.pause && row.state === 'ready') disabledReasons.pause = !previewId && !row.production_deploy ? 'Build a preview before pausing.' : LOCK_BUILD;
    if (!allowed.resume && row.state !== 'paused') disabledReasons.resume = 'This bot is not paused.';
    if (!allowed.archive) disabledReasons.archive = LOCK_BUILD;
    if (!allowed.reactivate) disabledReasons.reactivate = row.state === 'failed' ? LOCK_BUILD : 'This bot is not unavailable.';
  }

  const host = `${row.slug}.${BOT_DOMAIN}`;
  const previewHost = `${row.slug}--preview.${BOT_DOMAIN}`;

  return {
    slug: row.slug,
    projectId: project.id,
    projectName: project.name,
    projectSlug: project.slug,
    name: manifest.name,
    role: manifest.role,
    state: row.state,
    lifecycle,
    displayState,
    manifest,
    manifestRev: row.manifest_rev,
    manifestUpdatedAt: row.manifest_updated_at,
    previewDeploy: deployViewOf(previewRow, previewAvailable),
    productionDeploy: deployViewOf(productionRow, productionAvailable),
    build: latest
      ? {
          id: latest.id,
          status: latest.status,
          requestedAt: latest.requested_at,
          startedAt: latest.started_at,
          finishedAt: latest.finished_at,
          error: latest.error,
          deployId: latest.deploy_id,
        }
      : null,
    deploys: deployRows.map((d) => deployView(d, options.summary ? true : (availability.get(d.id) ?? false))),
    hasUnbuiltChanges,
    modelConnection,
    allowed,
    disabledReasons,
    hosts: { live: host, preview: previewHost },
    urls: { live: `https://${host}`, preview: `https://${previewHost}` },
    updatedAt: row.updated_at,
  };
}

export function botSummaryOf(detail: Awaited<ReturnType<typeof botDetail>>) {
  return {
    slug: detail.slug,
    name: detail.name,
    role: detail.role,
    state: detail.state,
    lifecycle: detail.lifecycle,
    displayState: detail.displayState,
    hasUnbuiltChanges: detail.hasUnbuiltChanges,
    previewDeployId: detail.previewDeploy?.id ?? null,
    productionDeployId: detail.productionDeploy?.id ?? null,
    updatedAt: detail.updatedAt,
    archived: detail.state === 'archived',
    modelMode: detail.modelConnection.provider,
    modelStatus: detail.modelConnection.status,
  };
}

/** Portal read model: only live/ready-preview bots, never model or credential data. */
export interface PortalBotView {
  slug: string; name: string; role: string; iconUrl: string; host: string; url: string; kind: 'live' | 'preview'; label: string;
}

export async function portalBotsFor(env: any, projectId: string): Promise<PortalBotView[]> {
  try {
    const result = await env.DB.prepare(
      "SELECT slug, state, preview_deploy, production_deploy, preview_manifest, production_manifest FROM bots WHERE project_id = ? AND state = 'ready'",
    ).bind(projectId).all();
    const rows = result.results ?? [];
    const bots: PortalBotView[] = [];
    for (const row of rows) {
      const live = Boolean(row.production_deploy);
      if (!live && !row.preview_deploy) continue;
      const manifest = manifestFromText(live ? row.production_manifest : row.preview_manifest);
      if (!manifest) continue;
      const host = live ? `${row.slug}.${BOT_DOMAIN}` : `${row.slug}--preview.${BOT_DOMAIN}`;
      bots.push({
        slug: row.slug,
        name: manifest.name,
        role: manifest.role,
        iconUrl: `https://${host}/icons/icon-192.png`,
        host,
        url: `https://${host}`,
        kind: live ? 'live' : 'preview',
        label: live ? 'Live' : 'Preview — not public yet',
      });
    }
    bots.sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) || a.slug.localeCompare(b.slug));
    return bots;
  } catch {
    return [];
  }
}

async function recordEvent(env: any, row: BotRowFull, action: string, actor: Actor, detail?: unknown) {
  await env.DB.prepare(
    'INSERT INTO bot_events (slug, project_id, action, actor, actor_role, via, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).bind(row.slug, row.project_id, action, actor.email ?? actor.id, actor.role, actor.via, detail === undefined ? null : JSON.stringify(detail), Date.now()).run();
}

/* —————————————————————— input validation + normalisation —————————————————————— */

function slugError(slug: unknown): string | null {
  if (typeof slug !== 'string' || slug.trim() === '') return 'Choose an address for the bot.';
  const value = slug;
  if (value.length > 53 || !/^[a-z0-9](?:[a-z0-9-]{0,51}[a-z0-9])?$/.test(value) || cleanSlug(value) !== value) {
    return 'Use lowercase letters, numbers and hyphens. Start and end with a letter or number. Up to 53 characters.';
  }
  return null;
}

function normalizeDraftManifest(raw: unknown, slug: string, previousModel: any | null, create: boolean) {
  const fields: Record<string, string> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { fields: { manifest: 'Provide the bot manifest.' } } as const;
  }
  const m = JSON.parse(JSON.stringify(raw)) as any;
  m.version = 1;
  m.slug = slug;
  m.access = 'link';
  m.features = { ...(m.features && typeof m.features === 'object' ? m.features : {}), attachments: false };

  if (typeof m.name === 'string') m.name = m.name.trim();
  if (typeof m.name !== 'string' || m.name.length === 0) fields.name = 'Add a name (1–12 characters).';
  else if (m.name.length > 12) fields.name = 'Name is too long. Use 12 characters or fewer — it is also the home-screen label.';
  if (typeof m.role === 'string') m.role = m.role.trim();
  if (typeof m.role !== 'string' || m.role.length === 0) fields.role = 'Add a role, such as \'Order assistant\'.';
  else if (m.role.length > 40) fields.role = 'Keep the role to 40 characters or fewer.';
  if (typeof m.description === 'string') m.description = m.description.trim();
  if (typeof m.description !== 'string' || m.description.length === 0) fields.description = 'Add a one-sentence description.';
  else if (m.description.length > 160) fields.description = 'Keep the description to 160 characters or fewer.';

  if (!m.icon || typeof m.icon !== 'object') m.icon = {};
  if (typeof m.icon.seed === 'string') m.icon.seed = m.icon.seed.trim();
  if (typeof m.icon.seed !== 'string' || m.icon.seed.length === 0) fields.seed = 'Add a seed (1–64 characters).';
  else if (m.icon.seed.length > 64) fields.seed = 'Keep the seed to 64 characters or fewer.';

  if (!m.persona || typeof m.persona !== 'object') m.persona = {};
  if (typeof m.persona.greeting === 'string') m.persona.greeting = m.persona.greeting.trim();
  if (typeof m.persona.greeting !== 'string' || m.persona.greeting.length === 0) fields.greeting = 'Add a greeting, such as “What can I get you?”.';
  else if (m.persona.greeting.length > 80) fields.greeting = 'Keep the greeting to 80 characters or fewer.';
  if (typeof m.persona.descriptor === 'string') m.persona.descriptor = m.persona.descriptor.trim();
  if (typeof m.persona.descriptor !== 'string' || m.persona.descriptor.length === 0) fields.descriptor = 'Add a one-line description for the empty chat.';
  else if (m.persona.descriptor.length > 160) fields.descriptor = 'Keep the descriptor to 160 characters or fewer.';
  if (typeof m.persona.systemPrompt === 'string') m.persona.systemPrompt = m.persona.systemPrompt.trim();
  if (typeof m.persona.systemPrompt !== 'string' || m.persona.systemPrompt.length === 0) fields.systemPrompt = 'Add a system prompt so the bot knows its job.';
  else if (m.persona.systemPrompt.length > 8000) fields.systemPrompt = 'Keep the system prompt to 8,000 characters or fewer.';

  if (!Array.isArray(m.starters)) {
    m.starters = [];
    fields.starters = 'Starters must be a list.';
  } else {
    if (m.starters.length > 6) fields.starters = 'You can add up to 6 starters. Remove one to add another.';
    const seen = new Set<string>();
    m.starters = m.starters.map((value: unknown, index: number) => {
      if (typeof value !== 'string') { fields[`starter${index + 1}`] = 'Type a starter or remove this row.'; return ''; }
      const text = value.trim();
      if (text.length === 0) fields[`starter${index + 1}`] = 'Type a starter or remove this row.';
      else if (text.length > 120) fields[`starter${index + 1}`] = `Keep each starter to 120 characters or fewer. This one is ${text.length}.`;
      const key = text.toLowerCase();
      if (text && seen.has(key)) fields[`starter${index + 1}`] = 'This starter is already listed.';
      if (text) seen.add(key);
      return text;
    });
  }

  if (create) {
    if (m.model !== undefined && canonicalModel(m.model) !== canonicalModel(DEMO_MODEL)) {
      fields.model = 'New bots start on Demo. Connect a gateway after creating the bot.';
    } else {
      m.model = { ...DEMO_MODEL };
    }
  } else {
    if (canonicalModel(m.model) !== canonicalModel(previousModel)) {
      fields.model = 'Change the model connection from Model connection, not in the manifest draft.';
    }
    m.model = previousModel;
  }

  if (!validateManifest(m)) {
    if (!fields.model && !isValidModelBinding(m.model)) fields.model = 'Model binding is invalid.';
    if (!fields.workflow && m.workflow !== undefined) fields.workflow = 'The workflow is invalid. Check its tools and knowledge limits.';
    if (Object.keys(fields).length === 0) fields.manifest = 'The manifest is not valid. Check its required fields.';
  }
  return { manifest: m as BotManifest, fields };
}

function canonicalModel(model: any): string {
  if (!model || typeof model !== 'object') return 'null';
  const ordered: Record<string, unknown> = {};
  for (const key of Object.keys(model).sort()) ordered[key] = model[key];
  return JSON.stringify(ordered);
}

function isValidModelBinding(model: any): boolean {
  if (!model || typeof model !== 'object') return false;
  if (model.provider === 'cloudflare-workers-ai') return model.mode === 'demo' && typeof model.model === 'string' && /^@cf\/[A-Za-z0-9._/-]+$/.test(model.model);
  return model.provider === 'cloudflare-ai-gateway' && isAccountId(model.accountId) && isGatewayId(model.gateway) && isGatewayModelId(model.model) && isApiTokenRef(model.apiTokenRef);
}

function tokenFieldError(token: unknown): string | null {
  if (typeof token !== 'string' || token.trim() === '') return 'Enter the gateway API token.';
  const trimmed = token.trim();
  if (trimmed.length < 8) return 'That token looks too short. Paste the full gateway token (at least 8 characters).';
  if (trimmed.length > 4096) return 'That token is too long (4,096 characters at most). Paste only the token.';
  if (/\s/.test(trimmed)) return 'The token must not contain spaces or line breaks. Paste only the token.';
  const error = tokenError(trimmed);
  if (error) return 'That token is not valid. Paste the full gateway token.';
  return null;
}

function gatewayInputErrors(input: { accountId: unknown; gateway: unknown; model: unknown }, accountId: string, gateway: string, model: string) {
  const fields: Record<string, string> = {};
  if (!isAccountId(accountId)) fields.accountId = 'Enter the 32-character Cloudflare account ID (numbers and letters a–f).';
  if (!isGatewayId(gateway)) fields.gateway = 'Use 1–64 letters, numbers, dots, underscores or hyphens; start with a letter or number.';
  if (!isGatewayModelId(model)) fields.model = 'Use a Workers AI @cf/… id or an AI Gateway catalog id (for example anthropic/claude-opus-5.6).';
  return fields;
}

async function apiTokenRefFor(slug: string, previous: any): Promise<string> {
  if (previous && previous.provider === 'cloudflare-ai-gateway' && typeof previous.apiTokenRef === 'string' && isApiTokenRef(previous.apiTokenRef)) {
    return previous.apiTokenRef;
  }
  const candidate = `${slug}-gateway-token`;
  if (candidate.length <= 64 && isApiTokenRef(candidate)) return candidate;
  return `gw-${(await sha256Hex(slug)).slice(0, 24)}`;
}

function credVersionOf(record: GatewayCredentialRecord | null): number | null {
  return record ? record.version : null;
}

function modelWriteLock(row: BotRowFull, active: BuildRow | null): never | null {
  if (active) fail(409, 'build_active', LOCK_BUILD);
  if (row.state === 'archived') fail(409, 'state_not_editable', `Restore ${row.name} to paused to change its model connection.`);
  if (row.state === 'failed') fail(409, 'state_not_editable', `Reactivate ${row.name} to change its model connection.`);
  return null;
}

/* B5R — every optimistic route batch ends/guards with a CHECK-constrained row.
   An UPDATE/DELETE that matched zero rows leaves changes()===0, the guard INSERT
   violates b5_write_guard_changed, and D1 rolls the whole batch back. */
function writeGuard(db: any) {
  return db.prepare('INSERT INTO _b5_write_guards (ok) SELECT CASE WHEN changes() = 1 THEN 1 ELSE 0 END');
}
function clearWriteGuards(db: any) {
  return db.prepare('DELETE FROM _b5_write_guards');
}
function isWriteGuardAbort(error: unknown): boolean {
  return /b5_write_guard_changed/i.test(String((error as { message?: string })?.message ?? error));
}

/** After a guarded D1 batch rolled back, re-read the row and return the real 409. */
async function failGuardedConflict(env: any, projectId: string, slug: string, baseRev: number, expectedCredentialVersion: number | null): Promise<never> {
  const fresh = await botRowOf(env, projectId, slug);
  if (await activeBuildOf(env, slug)) fail(409, 'build_active', LOCK_BUILD);
  if (fresh.manifest_rev !== baseRev) fail(409, 'revision_conflict', 'This bot changed while you were editing. Reload and try again.');
  const credential = await getGatewayCredential(env.DB, slug);
  if ((credential?.version ?? null) !== expectedCredentialVersion) {
    fail(409, 'credential_changed', 'The stored credential changed while this dialog was open. Close it, reload, and check the current version.');
  }
  if (fresh.state === 'archived') fail(409, 'state_not_editable', `Restore ${fresh.name} to paused to change its model connection.`);
  if (fresh.state === 'failed') fail(409, 'state_not_editable', `Reactivate ${fresh.name} to change its model connection.`);
  fail(409, 'state_changed', 'This bot changed while this dialog was open. Close it, reload, and check the current connection.');
}

/* —————————————————————————————— routes —————————————————————————————— */

const BOT_JSON_LIMIT = 40 * 1024;
const GATEWAY_JSON_LIMIT = 16 * 1024;
const MANIFEST_BYTES_LIMIT = 32 * 1024;

/** One UTF-8 byte cap for create and save (not UTF-16 code units). */
function manifestBytesError(value: unknown): string | null {
  return new TextEncoder().encode(JSON.stringify(value ?? null)).length > MANIFEST_BYTES_LIMIT
    ? 'Keep the manifest to 32 KB or less.'
    : null;
}

type RouteHandler = (c: Context<any>) => Promise<Response>;
const route = (fn: RouteHandler) => async (c: Context<any>) => {
  try {
    return await fn(c);
  } catch (error) {
    if (error instanceof BotAdminError) {
      return noStore(c, { error: error.code, message: error.message, ...(error.fields ? { fields: error.fields } : {}) }, error.status);
    }
    // Do not log an arbitrary error body: a bad DB/error path must never leak
    // a submitted token. The code is enough for the operator's log search.
    console.error('bots_admin_error', (error as { name?: string })?.name ?? 'Error');
    return noStore(c, { error: 'server_error', message: 'The server didn’t answer. Try again.' }, 500);
  }
};

async function detailResponse(c: Context<any>, env: any, project: ProjectRow, slug: string, status = 200) {
  const row = await botRowOf(env, project.id, slug);
  return noStore(c, { bot: await botDetail(env, row, project) }, status);
}

export function registerBotAdminRoutes(app: Hono<any>) {
  app.get('/admin/projects/:id/bots/availability', route(async (c) => {
    const project = await projectOf(c.env, (c.req.param('id') ?? ''));
    const raw = c.req.query('slug') ?? '';
    const error = slugError(raw);
    if (error) return noStore(c, { slug: raw, available: false, reason: 'invalid' });
    const [bot, site] = await Promise.all([
      c.env.DB.prepare('SELECT 1 AS one FROM bots WHERE slug = ?').bind(raw).first(),
      c.env.DB.prepare('SELECT 1 AS one FROM sites WHERE slug = ?').bind(raw).first(),
    ]);
    if (bot || site) return noStore(c, { slug: raw, available: false, reason: 'taken' });
    return noStore(c, { slug: raw, available: true });
  }));

  app.get('/admin/projects/:id/bots', route(async (c) => {
    const project = await projectOf(c.env, (c.req.param('id') ?? ''));
    const includeArchived = c.req.query('includeArchived') === '1';
    const result = await c.env.DB.prepare(
      `SELECT * FROM bots WHERE project_id = ? ${includeArchived ? '' : "AND state != 'archived'"}`,
    ).bind(project.id).all();
    const details = await Promise.all((result.results ?? []).map((row: BotRowFull) => botDetail(c.env, row, project, { summary: true })));
    const bots = details.map(botSummaryOf).sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) || a.slug.localeCompare(b.slug));
    return noStore(c, { bots });
  }));

  app.post('/admin/projects/:id/bots', route(async (c) => {
    const project = await projectOf(c.env, (c.req.param('id') ?? ''));
    const body = await readJson(c, BOT_JSON_LIMIT);
    const slug = typeof body.slug === 'string' ? body.slug.trim() : body.slug;
    const slugMessage = slugError(slug);
    if (slugMessage) fail(422, 'validation_failed', 'Check the fields and try again.', { slug: slugMessage });
    const postSizeError = manifestBytesError(body.manifest);
    if (postSizeError) fail(422, 'validation_failed', 'Manifest is too large.', { manifest: postSizeError });
    const normalized = normalizeDraftManifest(body.manifest, slug as string, null, true);
    if (Object.keys(normalized.fields).length) fail(422, 'validation_failed', 'Check the fields and try again.', normalized.fields);
    const taken = await c.env.DB.prepare('SELECT 1 AS one FROM bots WHERE slug = ? UNION ALL SELECT 1 AS one FROM sites WHERE slug = ? LIMIT 1').bind(slug, slug).first();
    if (taken) fail(409, 'slug_taken', 'That address is already used by a site or bot. Try another slug.', { slug: 'That address is already used by a site or bot. Try another slug.' });
    const now = Date.now();
    const manifest = normalized.manifest as BotManifest;
    const text = JSON.stringify(manifest);
    const actor = actorOf(c);
    try {
      await c.env.DB.batch([
        c.env.DB.prepare(
          `INSERT INTO bots (slug, name, manifest, state, preview_deploy, production_deploy, project_id, manifest_rev, manifest_updated_at, preview_manifest, production_manifest, created_at, updated_at)
           VALUES (?, ?, ?, 'ready', NULL, NULL, ?, 1, ?, NULL, NULL, ?, ?)`,
        ).bind(slug, manifest.name, text, project.id, now, now, now),
        c.env.DB.prepare(
          'INSERT INTO bot_events (slug, project_id, action, actor, actor_role, via, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        ).bind(slug, project.id, 'create', actor.email ?? actor.id, actor.role, actor.via, JSON.stringify({ manifestRev: 1 }), now),
      ]);
    } catch (error) {
      if (/slug|UNIQUE/i.test(String((error as Error)?.message ?? ''))) {
        fail(409, 'slug_taken', 'That address is already used by a site or bot. Try another slug.', { slug: 'That address is already used by a site or bot. Try another slug.' });
      }
      throw error;
    }
    return detailResponse(c, c.env, project, slug as string, 201);
  }));

  app.get('/admin/projects/:id/bots/:slug', route(async (c) => detailResponse(c, c.env, await projectOf(c.env, (c.req.param('id') ?? '')), (c.req.param('slug') ?? ''))));

  app.put('/admin/projects/:id/bots/:slug/manifest', route(async (c) => {
    const project = await projectOf(c.env, (c.req.param('id') ?? ''));
    const row = await botRowOf(c.env, project.id, (c.req.param('slug') ?? ''));
    const active = await activeBuildOf(c.env, row.slug);
    if (active) fail(409, 'build_active', LOCK_BUILD);
    if (row.state === 'archived' || row.state === 'failed') fail(409, 'state_not_editable', row.state === 'archived' ? `Restore ${row.name} to paused before editing.` : `Reactivate ${row.name} before editing.`);
    const body = await readJson(c, BOT_JSON_LIMIT);
    const putSizeError = manifestBytesError(body.manifest);
    if (putSizeError) fail(422, 'validation_failed', 'Manifest is too large.', { manifest: putSizeError });
    if (typeof body.baseRev !== 'number' || !Number.isInteger(body.baseRev)) fail(422, 'validation_failed', 'Check the fields and try again.', { baseRev: 'Reload the bot and try again.' });
    if (body.baseRev !== row.manifest_rev) fail(409, 'revision_conflict', 'This bot changed while you were editing. Reload and try again.');
    const old = manifestFromText(row.manifest);
    if (!old) fail(500, 'bot_corrupt', 'This bot’s saved manifest is not valid.');
    const normalized = normalizeDraftManifest(body.manifest, row.slug, old.model, false);
    if (Object.keys(normalized.fields).length) fail(422, 'validation_failed', 'Check the fields and try again.', normalized.fields);
    const now = Date.now();
    const text = JSON.stringify(normalized.manifest);
    const update = await c.env.DB.prepare(
      `UPDATE bots SET manifest = ?, name = ?, manifest_rev = manifest_rev + 1, manifest_updated_at = ?, updated_at = ?
        WHERE slug = ? AND project_id = ? AND manifest_rev = ? AND state IN ('ready', 'paused')
          AND NOT EXISTS (SELECT 1 FROM bot_builds WHERE slug = ? AND status IN ('queued', 'building'))`,
    ).bind(text, (normalized.manifest as BotManifest).name, now, now, row.slug, project.id, body.baseRev, row.slug).run();
    if (!update.meta.changes) {
      if (await activeBuildOf(c.env, row.slug)) fail(409, 'build_active', LOCK_BUILD);
      fail(409, 'revision_conflict', 'This bot changed while you were editing. Reload and try again.');
    }
    await recordEvent(c.env, row, 'save_manifest', actorOf(c), { manifestRev: row.manifest_rev + 1 });
    return detailResponse(c, c.env, project, row.slug);
  }));

  app.post('/admin/projects/:id/bots/:slug/builds', route(async (c) => {
    const project = await projectOf(c.env, (c.req.param('id') ?? ''));
    const row = await botRowOf(c.env, project.id, (c.req.param('slug') ?? ''));
    await readJson(c, GATEWAY_JSON_LIMIT);
    const active = await activeBuildOf(c.env, row.slug);
    if (active) fail(409, 'build_active', LOCK_BUILD);
    if (row.state !== 'ready') fail(409, 'bot_not_ready', row.state === 'paused' ? `Resume ${row.name} to build and test a preview.` : row.state === 'archived' ? `Restore ${row.name} to paused before building a preview.` : 'This bot is not ready to build.');
    const manifest = manifestFromText(row.manifest);
    if (!manifest) fail(422, 'manifest_invalid', 'The saved manifest is not valid. Fix it before building.', { manifest: 'The saved manifest is not valid.' });
    const now = Date.now();
    const actor = actorOf(c);
    const id = crypto.randomUUID();
    const manifestSha = await sha256Hex(row.manifest);
    let batchResults: any[] = [];
    try {
      batchResults = await c.env.DB.batch([
        c.env.DB.prepare(
          `INSERT INTO bot_builds (id, slug, status, manifest, manifest_sha, deploy_id, error, requested_by, requested_at, started_at, finished_at)
           SELECT ?, ?, 'queued', ?, ?, NULL, NULL, ?, ?, NULL, NULL
            WHERE EXISTS (SELECT 1 FROM bots WHERE slug = ? AND project_id = ? AND state = 'ready')
              AND NOT EXISTS (SELECT 1 FROM bot_builds WHERE slug = ? AND status IN ('queued', 'building'))`,
        ).bind(id, row.slug, row.manifest, manifestSha, actor.email ?? actor.id, now, row.slug, project.id, row.slug),
        c.env.DB.prepare(
          `INSERT INTO bot_events (slug, project_id, action, actor, actor_role, via, detail, created_at)
           SELECT ?, ?, 'build_requested', ?, ?, ?, ?, ?
            WHERE changes() = 1`,
        ).bind(row.slug, project.id, actor.email ?? actor.id, actor.role, actor.via, JSON.stringify({ buildId: id, manifestSha }), now),
      ]);
    } catch (error) {
      if (/UNIQUE|bot_builds_one_active/i.test(String((error as Error)?.message ?? ''))) fail(409, 'build_active', LOCK_BUILD);
      throw error;
    }
    if (!batchResults[0]?.meta?.changes) {
      if (await activeBuildOf(c.env, row.slug)) fail(409, 'build_active', LOCK_BUILD);
      const fresh = await botRowOf(c.env, project.id, row.slug);
      if (fresh.state !== 'ready') {
        fail(409, 'bot_not_ready', fresh.state === 'paused' ? `Resume ${fresh.name} to build and test a preview.` : fresh.state === 'archived' ? `Restore ${fresh.name} to paused before building a preview.` : 'This bot is not ready to build.');
      }
      fail(409, 'build_active', LOCK_BUILD);
    }
    return detailResponse(c, c.env, project, row.slug, 202);
  }));

  app.post('/admin/projects/:id/bots/:slug/preview/discard', route(async (c) => {
    const project = await projectOf(c.env, (c.req.param('id') ?? ''));
    const row = await botRowOf(c.env, project.id, (c.req.param('slug') ?? ''));
    const body = await readJson(c, GATEWAY_JSON_LIMIT);
    if (!('expectedPreviewDeployId' in body)) fail(422, 'validation_failed', 'Reload the bot and try again.', { expectedPreviewDeployId: 'Reload the bot and try again.' });
    if (typeof body.expectState !== 'string') fail(422, 'validation_failed', 'Reload the bot and try again.', { expectState: 'Reload the bot and try again.' });
    if (await activeBuildOf(c.env, row.slug)) fail(409, 'build_active', LOCK_BUILD);
    if (body.expectState !== row.state) fail(409, 'state_changed', 'This bot changed while you were looking at it. Reload to see its current state.');
    if (row.state !== 'ready') fail(409, 'state_changed', 'This bot changed while you were looking at it. Reload to see its current state.');
    if (!row.preview_deploy) fail(409, 'preview_missing', 'There is no preview to discard.');
    if (row.preview_deploy !== body.expectedPreviewDeployId) fail(409, 'preview_changed', 'The preview changed while you were looking at it. Reload and try again.');
    const nextPreview = row.production_deploy;
    const nextManifest = nextPreview ? row.production_manifest : null;
    const result = await c.env.DB.prepare(
      `UPDATE bots SET preview_deploy = ?, preview_manifest = ?, updated_at = ? WHERE slug = ? AND project_id = ? AND preview_deploy = ? AND state = 'ready'
         AND NOT EXISTS (SELECT 1 FROM bot_builds WHERE slug = ? AND status IN ('queued', 'building'))`,
    ).bind(nextPreview, nextManifest, Date.now(), row.slug, project.id, row.preview_deploy, row.slug).run();
    if (!result.meta.changes) {
      if (await activeBuildOf(c.env, row.slug)) fail(409, 'build_active', LOCK_BUILD);
      fail(409, 'preview_changed', 'The preview changed while you were looking at it. Reload and try again.');
    }
    await recordEvent(c.env, row, 'discard_preview', actorOf(c), { from: row.preview_deploy, to: nextPreview });
    return detailResponse(c, c.env, project, row.slug);
  }));

  app.post('/admin/projects/:id/bots/:slug/publish', route(async (c) => {
    const project = await projectOf(c.env, (c.req.param('id') ?? ''));
    const row = await botRowOf(c.env, project.id, (c.req.param('slug') ?? ''));
    const body = await readJson(c, GATEWAY_JSON_LIMIT);
    if (typeof body.deployId !== 'string' || !body.deployId) fail(422, 'validation_failed', 'Reload the bot and try again.', { deployId: 'Reload the bot and try again.' });
    if (await activeBuildOf(c.env, row.slug)) fail(409, 'build_active', LOCK_BUILD);
    if (row.state !== 'ready') fail(409, 'state_changed', 'This bot changed while you were looking at it. Reload to see its current state.');
    if (!row.preview_deploy || body.deployId !== row.preview_deploy) fail(409, 'preview_changed', 'The preview changed while you were looking at it. Reload and try again.');
    const latest = await latestBuildOf(c.env, row.slug);
    if (latest?.status === 'failed') fail(409, 'build_failed', 'The latest preview build failed. Fix it before publishing.');
    const saved = manifestFromText(row.manifest);
    const previewSnapshot = manifestFromText(row.preview_manifest);
    if (!saved || !previewSnapshot) fail(409, 'deploy_missing', 'This deploy has no manifest snapshot to publish. Build a new preview first.');
    if (JSON.stringify(contentManifestOf(saved)) !== JSON.stringify(contentManifestOf(previewSnapshot))) fail(409, 'unbuilt_changes', 'Saved changes are not built yet. Build a preview first.');
    const mc = await modelConnectionView(c.env, row, saved, false);
    if (mc.status !== 'demo' && mc.status !== 'configured') fail(409, 'model_not_ready', 'The model connection is not ready. Fix it before publishing.');
    const deploy = await c.env.DB.prepare('SELECT * FROM bot_deploys WHERE id = ? AND slug = ?').bind(body.deployId, row.slug).first();
    if (!deploy || !deploy.manifest || !(await deployAvailability(c.env, row.slug, deploy))) fail(409, 'deploy_missing', 'This deploy’s files or manifest snapshot are missing from storage.');
    const now = Date.now();
    const result = await c.env.DB.prepare(
      `UPDATE bots SET production_deploy = preview_deploy, production_manifest = preview_manifest, updated_at = ?
        WHERE slug = ? AND project_id = ? AND state = 'ready' AND preview_deploy = ?
          AND NOT EXISTS (SELECT 1 FROM bot_builds WHERE slug = ? AND status IN ('queued', 'building'))`,
    ).bind(now, row.slug, project.id, body.deployId, row.slug).run();
    if (!result.meta.changes) {
      if (await activeBuildOf(c.env, row.slug)) fail(409, 'build_active', LOCK_BUILD);
      fail(409, 'state_changed', 'This bot changed while you were looking at it. Reload to see its current state.');
    }
    await recordEvent(c.env, row, 'publish', actorOf(c), { from: row.production_deploy, to: row.preview_deploy });
    return detailResponse(c, c.env, project, row.slug);
  }));

  app.post('/admin/projects/:id/bots/:slug/rollback', route(async (c) => {
    const project = await projectOf(c.env, (c.req.param('id') ?? ''));
    const row = await botRowOf(c.env, project.id, (c.req.param('slug') ?? ''));
    const body = await readJson(c, GATEWAY_JSON_LIMIT);
    if (typeof body.deployId !== 'string' || !body.deployId) fail(422, 'validation_failed', 'Reload the bot and try again.', { deployId: 'Reload the bot and try again.' });
    if (await activeBuildOf(c.env, row.slug)) fail(409, 'build_active', LOCK_BUILD);
    if (row.state !== 'ready') fail(409, 'state_changed', 'This bot changed while you were looking at it. Reload to see its current state.');
    if (!row.production_deploy) fail(409, 'no_production', 'This bot has no production deploy to roll back.');
    const deploy = await c.env.DB.prepare('SELECT * FROM bot_deploys WHERE id = ? AND slug = ?').bind(body.deployId, row.slug).first();
    if (!deploy) fail(409, 'deploy_not_found', 'That deploy doesn’t exist for this bot.');
    if (!deploy.manifest || !(await deployAvailability(c.env, row.slug, deploy))) fail(409, 'deploy_unavailable', 'This deploy can’t be rolled back safely because its manifest snapshot or files are missing.');
    const now = Date.now();
    const result = await c.env.DB.prepare(
      `UPDATE bots SET production_deploy = ?, production_manifest = ?, updated_at = ? WHERE slug = ? AND project_id = ? AND state = 'ready'
         AND NOT EXISTS (SELECT 1 FROM bot_builds WHERE slug = ? AND status IN ('queued', 'building'))`,
    ).bind(deploy.id, deploy.manifest, now, row.slug, project.id, row.slug).run();
    if (!result.meta.changes) {
      if (await activeBuildOf(c.env, row.slug)) fail(409, 'build_active', LOCK_BUILD);
      fail(409, 'state_changed', 'This bot changed while you were looking at it. Reload to see its current state.');
    }
    await recordEvent(c.env, row, 'rollback', actorOf(c), { from: row.production_deploy, to: deploy.id });
    return detailResponse(c, c.env, project, row.slug);
  }));

  app.post('/admin/projects/:id/bots/:slug/pause', route(async (c) => {
    const project = await projectOf(c.env, (c.req.param('id') ?? ''));
    const row = await botRowOf(c.env, project.id, (c.req.param('slug') ?? ''));
    const body = await readJson(c, GATEWAY_JSON_LIMIT);
    if (typeof body.expectState !== 'string') fail(422, 'validation_failed', 'Reload the bot and try again.', { expectState: 'Reload the bot and try again.' });
    if (await activeBuildOf(c.env, row.slug)) fail(409, 'build_active', LOCK_BUILD);
    if (body.expectState !== row.state) fail(409, 'state_changed', 'This bot changed while you were looking at it. Reload to see its current state.');
    if (row.state !== 'ready') fail(409, 'state_invalid', 'Only a ready bot with a deploy can be paused.');
    if (!row.preview_deploy && !row.production_deploy) fail(409, 'state_invalid', 'Build a preview before pausing this bot.');
    const result = await c.env.DB.prepare(`UPDATE bots SET state = 'paused', updated_at = ? WHERE slug = ? AND project_id = ? AND state = 'ready'
      AND NOT EXISTS (SELECT 1 FROM bot_builds WHERE slug = ? AND status IN ('queued', 'building'))`).bind(Date.now(), row.slug, project.id, row.slug).run();
    if (!result.meta.changes) {
      if (await activeBuildOf(c.env, row.slug)) fail(409, 'build_active', LOCK_BUILD);
      fail(409, 'state_changed', 'This bot changed while you were looking at it. Reload to see its current state.');
    }
    await recordEvent(c.env, row, 'pause', actorOf(c));
    return detailResponse(c, c.env, project, row.slug);
  }));

  app.post('/admin/projects/:id/bots/:slug/resume', route(async (c) => {
    const project = await projectOf(c.env, (c.req.param('id') ?? ''));
    const row = await botRowOf(c.env, project.id, (c.req.param('slug') ?? ''));
    const body = await readJson(c, GATEWAY_JSON_LIMIT);
    if (typeof body.expectState !== 'string') fail(422, 'validation_failed', 'Reload the bot and try again.', { expectState: 'Reload the bot and try again.' });
    if (await activeBuildOf(c.env, row.slug)) fail(409, 'build_active', LOCK_BUILD);
    if (body.expectState !== row.state) fail(409, 'state_changed', 'This bot changed while you were looking at it. Reload to see its current state.');
    if (row.state !== 'paused' && row.state !== 'failed') fail(409, 'state_invalid', 'Only a paused or unavailable bot can be resumed.');
    const result = await c.env.DB.prepare(`UPDATE bots SET state = 'ready', updated_at = ? WHERE slug = ? AND project_id = ? AND state = ?
      AND NOT EXISTS (SELECT 1 FROM bot_builds WHERE slug = ? AND status IN ('queued', 'building'))`).bind(Date.now(), row.slug, project.id, row.state, row.slug).run();
    if (!result.meta.changes) {
      if (await activeBuildOf(c.env, row.slug)) fail(409, 'build_active', LOCK_BUILD);
      fail(409, 'state_changed', 'This bot changed while you were looking at it. Reload to see its current state.');
    }
    await recordEvent(c.env, row, 'resume', actorOf(c));
    return detailResponse(c, c.env, project, row.slug);
  }));

  app.post('/admin/projects/:id/bots/:slug/archive', route(async (c) => {
    const project = await projectOf(c.env, (c.req.param('id') ?? ''));
    const row = await botRowOf(c.env, project.id, (c.req.param('slug') ?? ''));
    const body = await readJson(c, GATEWAY_JSON_LIMIT);
    if (typeof body.expectState !== 'string') fail(422, 'validation_failed', 'Reload the bot and try again.', { expectState: 'Reload the bot and try again.' });
    if (await activeBuildOf(c.env, row.slug)) fail(409, 'build_active', LOCK_BUILD);
    if (body.expectState !== row.state) fail(409, 'state_changed', 'This bot changed while you were looking at it. Reload to see its current state.');
    if (row.state === 'archived') fail(409, 'state_invalid', 'This bot is already archived.');
    if (!['ready', 'paused', 'failed'].includes(row.state)) fail(409, 'state_invalid', 'This bot cannot be archived.');
    const result = await c.env.DB.prepare(`UPDATE bots SET state = 'archived', updated_at = ? WHERE slug = ? AND project_id = ? AND state = ?
      AND NOT EXISTS (SELECT 1 FROM bot_builds WHERE slug = ? AND status IN ('queued', 'building'))`).bind(Date.now(), row.slug, project.id, row.state, row.slug).run();
    if (!result.meta.changes) {
      if (await activeBuildOf(c.env, row.slug)) fail(409, 'build_active', LOCK_BUILD);
      fail(409, 'state_changed', 'This bot changed while you were looking at it. Reload to see its current state.');
    }
    await recordEvent(c.env, row, 'archive', actorOf(c));
    return detailResponse(c, c.env, project, row.slug);
  }));

  app.post('/admin/projects/:id/bots/:slug/restore', route(async (c) => {
    const project = await projectOf(c.env, (c.req.param('id') ?? ''));
    const row = await botRowOf(c.env, project.id, (c.req.param('slug') ?? ''));
    const body = await readJson(c, GATEWAY_JSON_LIMIT);
    if (typeof body.expectState !== 'string') fail(422, 'validation_failed', 'Reload the bot and try again.', { expectState: 'Reload the bot and try again.' });
    if (body.expectState !== row.state) fail(409, 'state_changed', 'This bot changed while you were looking at it. Reload to see its current state.');
    if (row.state !== 'archived') fail(409, 'state_invalid', 'Only an archived bot can be restored.');
    const result = await c.env.DB.prepare(`UPDATE bots SET state = 'paused', updated_at = ? WHERE slug = ? AND project_id = ? AND state = 'archived'
      AND NOT EXISTS (SELECT 1 FROM bot_builds WHERE slug = ? AND status IN ('queued', 'building'))`).bind(Date.now(), row.slug, project.id, row.slug).run();
    if (!result.meta.changes) {
      if (await activeBuildOf(c.env, row.slug)) fail(409, 'build_active', LOCK_BUILD);
      fail(409, 'state_changed', 'This bot changed while you were looking at it. Reload to see its current state.');
    }
    await recordEvent(c.env, row, 'restore', actorOf(c));
    return detailResponse(c, c.env, project, row.slug);
  }));

  app.put('/admin/projects/:id/bots/:slug/model-connection', route(async (c) => {
    const project = await projectOf(c.env, (c.req.param('id') ?? ''));
    const row = await botRowOf(c.env, project.id, (c.req.param('slug') ?? ''));
    const body = await readJson(c, GATEWAY_JSON_LIMIT);
    modelWriteLock(row, await activeBuildOf(c.env, row.slug));
    const manifest = manifestFromText(row.manifest);
    if (!manifest) fail(500, 'bot_corrupt', 'This bot’s saved manifest is not valid.');
    const fields: Record<string, string> = {};
    if (body.provider !== 'cloudflare-ai-gateway') fields.provider = 'Choose Demo or Customer Cloudflare AI Gateway.';
    const accountId = typeof body.accountId === 'string' ? body.accountId.trim().toLowerCase() : '';
    const gateway = typeof body.gateway === 'string' ? body.gateway.trim() : '';
    const model = typeof body.model === 'string' ? body.model.trim() : '';
    Object.assign(fields, gatewayInputErrors({ accountId: body.accountId, gateway: body.gateway, model: body.model }, accountId, gateway, model));
    const tokenMessage = tokenFieldError(body.token);
    if (tokenMessage) fields.token = tokenMessage;
    if (typeof body.baseRev !== 'number' || !Number.isInteger(body.baseRev)) fields.baseRev = 'Reload the bot and try again.';
    if (Object.keys(fields).length) fail(422, 'validation_failed', 'Check the fields and try again.', fields);
    if (body.baseRev !== row.manifest_rev) fail(409, 'revision_conflict', 'This bot changed while you edited. Reload the bot and try again.');
    if (!('expectedCredentialVersion' in body)) fail(422, 'validation_failed', 'Check the fields and try again.', { expectedCredentialVersion: 'Reload the bot and try again.' });
    const existing = await getGatewayCredential(c.env.DB, row.slug);
    if (body.expectedCredentialVersion !== (existing?.version ?? null)) {
      fail(409, 'credential_changed', 'The stored credential changed while this dialog was open. Close it, reload, and check the current version.');
    }
    const apiTokenRef = await apiTokenRefFor(row.slug, manifest.model);
    if (!isApiTokenRef(apiTokenRef)) fail(500, 'server_error', 'The server didn’t answer. Try again.');
    const gateError = gatewayFieldsError({ accountId, gateway, model, apiTokenRef });
    if (gateError) fail(422, 'validation_failed', 'Check the fields and try again.', { binding: gateError });
    const next: BotManifest = { ...manifest, model: { provider: 'cloudflare-ai-gateway', accountId, gateway, model, apiTokenRef } };
    if (!validateManifest(next)) fail(422, 'validation_failed', 'Check the fields and try again.', { model: 'That model binding is not valid.' });
    const token = String(body.token).trim();
    let encrypted: { ciphertext: string; iv: string };
    try {
      encrypted = await encryptGatewayToken(c.env.BOT_SECRET_KEY, row.slug, token);
    } catch (error) {
      if (error instanceof GatewayCredentialError && error.code === 'secret_missing') fail(503, 'secret_missing', SECRET_MISSING_MESSAGE);
      const tError = tokenFieldError(token);
      if (tError) fail(422, 'validation_failed', 'Check the fields and try again.', { token: tError });
      throw error;
    }
    const now = Date.now();
    const nextRev = row.manifest_rev + 1;
    const nextVersion = existing ? existing.version + 1 : 1;
    const actor = actorOf(c);
    const statements = [
      c.env.DB.prepare(
        `UPDATE bots SET manifest = ?, name = ?, manifest_rev = ?, manifest_updated_at = ?, updated_at = ?
          WHERE slug = ? AND project_id = ? AND manifest_rev = ? AND state IN ('ready', 'paused')
            AND NOT EXISTS (SELECT 1 FROM bot_builds WHERE slug = ? AND status IN ('queued', 'building'))`,
      ).bind(JSON.stringify(next), next.name, nextRev, now, now, row.slug, project.id, body.baseRev, row.slug),
      writeGuard(c.env.DB),
    ];
    if (existing) {
      statements.push(c.env.DB.prepare(
        `UPDATE bot_gateway_credentials SET account_id = ?, gateway_id = ?, model_id = ?, token_ref = ?, token_ciphertext = ?, token_iv = ?, version = version + 1, updated_at = ?
          WHERE slug = ? AND version = ?`,
      ).bind(accountId, gateway, model, apiTokenRef, encrypted.ciphertext, encrypted.iv, now, row.slug, existing.version));
    } else {
      statements.push(c.env.DB.prepare(
        `INSERT INTO bot_gateway_credentials (slug, account_id, gateway_id, model_id, token_ref, token_ciphertext, token_iv, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      ).bind(row.slug, accountId, gateway, model, apiTokenRef, encrypted.ciphertext, encrypted.iv, now, now));
    }
    statements.push(writeGuard(c.env.DB));
    statements.push(c.env.DB.prepare(
      'INSERT INTO bot_events (slug, project_id, action, actor, actor_role, via, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind(row.slug, project.id, 'gateway_saved', actor.email ?? actor.id, actor.role, actor.via, JSON.stringify({ accountId, gateway, model, apiTokenRef, version: nextVersion }), now));
    statements.push(clearWriteGuards(c.env.DB));
    try {
      await c.env.DB.batch(statements);
    } catch (error) {
      if (!isWriteGuardAbort(error)) throw error;
      return await failGuardedConflict(c.env, project.id, row.slug, body.baseRev, body.expectedCredentialVersion);
    }
    return detailResponse(c, c.env, project, row.slug);
  }));

  app.post('/admin/projects/:id/bots/:slug/model-connection/rotate', route(async (c) => {
    const project = await projectOf(c.env, (c.req.param('id') ?? ''));
    const row = await botRowOf(c.env, project.id, (c.req.param('slug') ?? ''));
    const body = await readJson(c, GATEWAY_JSON_LIMIT);
    modelWriteLock(row, await activeBuildOf(c.env, row.slug));
    const manifest = manifestFromText(row.manifest);
    if (!manifest) fail(500, 'bot_corrupt', 'This bot’s saved manifest is not valid.');
    if (typeof body.expectedVersion !== 'number' || !Number.isInteger(body.expectedVersion)) fail(422, 'validation_failed', 'Check the fields and try again.', { expectedVersion: 'Reload the bot and try again.' });
    const mc = await modelConnectionView(c.env, row, manifest, false);
    if (mc.provider === 'demo' || mc.status === 'not_configured') fail(409, 'not_configured', 'There is no stored gateway credential to rotate. Reload the bot to see its current connection.');
    if (mc.status === 'mismatch' || mc.status === 'unavailable') fail(409, 'credential_not_rotatable', 'The stored credential doesn’t match this model binding. Use Change connection and enter a new API token instead.');
    const record = await getGatewayCredential(c.env.DB, row.slug);
    if (!record) fail(409, 'not_configured', 'There is no stored gateway credential to rotate. Reload the bot to see its current connection.');
    if (record.version !== body.expectedVersion) fail(409, 'credential_changed', 'The stored credential changed while this dialog was open. Close it, reload, and check the current version.');
    const tokenMessage = tokenFieldError(body.token);
    if (tokenMessage) fail(422, 'validation_failed', 'Check the fields and try again.', { token: tokenMessage });
    let encrypted: { ciphertext: string; iv: string };
    try {
      encrypted = await encryptGatewayToken(c.env.BOT_SECRET_KEY, row.slug, String(body.token).trim());
    } catch (error) {
      if (error instanceof GatewayCredentialError && error.code === 'secret_missing') fail(503, 'secret_missing', SECRET_MISSING_MESSAGE);
      throw error;
    }
    const now = Date.now();
    const result = await c.env.DB.prepare(
      `UPDATE bot_gateway_credentials SET token_ciphertext = ?, token_iv = ?, version = version + 1, updated_at = ?
        WHERE slug = ? AND version = ? AND account_id = ? AND gateway_id = ? AND model_id = ? AND token_ref = ?
          AND NOT EXISTS (SELECT 1 FROM bot_builds WHERE slug = ? AND status IN ('queued', 'building'))`,
    ).bind(encrypted.ciphertext, encrypted.iv, now, row.slug, body.expectedVersion, record.accountId, record.gateway, record.model, record.apiTokenRef, row.slug).run();
    if (!result.meta.changes) {
      if (await activeBuildOf(c.env, row.slug)) fail(409, 'build_active', LOCK_BUILD);
      fail(409, 'credential_changed', 'The stored credential changed while this dialog was open. Close it, reload, and check the current version.');
    }
    const actor = actorOf(c);
    await recordEvent(c.env, row, 'gateway_token_rotated', actor, {
      accountId: record.accountId, gateway: record.gateway, model: record.model, apiTokenRef: record.apiTokenRef, version: body.expectedVersion + 1,
    });
    return detailResponse(c, c.env, project, row.slug);
  }));

  app.post('/admin/projects/:id/bots/:slug/model-connection/clear', route(async (c) => {
    const project = await projectOf(c.env, (c.req.param('id') ?? ''));
    const row = await botRowOf(c.env, project.id, (c.req.param('slug') ?? ''));
    const body = await readJson(c, GATEWAY_JSON_LIMIT);
    modelWriteLock(row, await activeBuildOf(c.env, row.slug));
    if (typeof body.expectState !== 'string') fail(422, 'validation_failed', 'Check the fields and try again.', { expectState: 'Reload the bot and try again.' });
    if (body.expectState !== row.state) fail(409, 'state_changed', 'This bot changed while this dialog was open. Close it, reload, and check the current connection.');
    if (typeof body.expectedVersion !== 'number' || !Number.isInteger(body.expectedVersion)) fail(422, 'validation_failed', 'Check the fields and try again.', { expectedVersion: 'Reload the bot and try again.' });
    const manifest = manifestFromText(row.manifest);
    if (!manifest) fail(500, 'bot_corrupt', 'This bot’s saved manifest is not valid.');
    if (modelProviderOf(manifest) === 'demo') fail(409, 'not_configured', 'There is no stored gateway credential to clear. Reload the bot to see its current connection.');
    const record = await getGatewayCredential(c.env.DB, row.slug);
    if (!record) fail(409, 'not_configured', 'There is no stored gateway credential to clear. Reload the bot to see its current connection.');
    if (record.version !== body.expectedVersion) fail(409, 'credential_changed', 'The stored credential changed while this dialog was open. Close it, reload, and check the current version.');
    const result = await c.env.DB.prepare('DELETE FROM bot_gateway_credentials WHERE slug = ? AND version = ? AND NOT EXISTS (SELECT 1 FROM bot_builds WHERE slug = ? AND status IN (\'queued\', \'building\'))').bind(row.slug, body.expectedVersion, row.slug).run();
    if (!result.meta.changes) {
      if (await activeBuildOf(c.env, row.slug)) fail(409, 'build_active', LOCK_BUILD);
      fail(409, 'credential_changed', 'The stored credential changed while this dialog was open. Close it, reload, and check the current version.');
    }
    await recordEvent(c.env, row, 'gateway_credential_cleared', actorOf(c), {
      accountId: record.accountId, gateway: record.gateway, model: record.model, apiTokenRef: record.apiTokenRef, version: record.version,
    });
    return detailResponse(c, c.env, project, row.slug);
  }));

  app.post('/admin/projects/:id/bots/:slug/model-connection/demo', route(async (c) => {
    const project = await projectOf(c.env, (c.req.param('id') ?? ''));
    const row = await botRowOf(c.env, project.id, (c.req.param('slug') ?? ''));
    const body = await readJson(c, GATEWAY_JSON_LIMIT);
    modelWriteLock(row, await activeBuildOf(c.env, row.slug));
    if (typeof body.expectState !== 'string') fail(422, 'validation_failed', 'Check the fields and try again.', { expectState: 'Reload the bot and try again.' });
    if (body.expectState !== row.state) fail(409, 'state_changed', 'This bot changed while this dialog was open. Close it, reload, and check the current connection.');
    const manifest = manifestFromText(row.manifest);
    if (!manifest) fail(500, 'bot_corrupt', 'This bot’s saved manifest is not valid.');
    if (modelProviderOf(manifest) === 'demo') fail(409, 'already_demo', `${row.name} is already using Demo. Reload to see its current connection.`);
    if (typeof body.baseRev !== 'number' || !Number.isInteger(body.baseRev)) fail(422, 'validation_failed', 'Check the fields and try again.', { baseRev: 'Reload the bot and try again.' });
    if (body.baseRev !== row.manifest_rev) fail(409, 'revision_conflict', 'This bot changed while you were editing. Reload and try again.');
    const existing = await getGatewayCredential(c.env.DB, row.slug);
    if (!('expectedCredentialVersion' in body)) fail(422, 'validation_failed', 'Check the fields and try again.', { expectedCredentialVersion: 'Reload the bot and try again.' });
    if (body.expectedCredentialVersion !== (existing?.version ?? null)) fail(409, 'credential_changed', 'The stored credential changed while this dialog was open. Close it, reload, and check the current version.');
    const next: BotManifest = { ...manifest, model: { ...DEMO_MODEL } };
    if (!validateManifest(next)) fail(422, 'validation_failed', 'Check the fields and try again.', { model: 'That model binding is not valid.' });
    const now = Date.now();
    const actor = actorOf(c);
    const statements = [
      c.env.DB.prepare(
        `UPDATE bots SET manifest = ?, name = ?, manifest_rev = manifest_rev + 1, manifest_updated_at = ?, updated_at = ?
          WHERE slug = ? AND project_id = ? AND manifest_rev = ? AND state IN ('ready', 'paused')
            AND NOT EXISTS (SELECT 1 FROM bot_builds WHERE slug = ? AND status IN ('queued', 'building'))`,
      ).bind(JSON.stringify(next), next.name, now, now, row.slug, project.id, body.baseRev, row.slug),
      writeGuard(c.env.DB),
      existing
        ? c.env.DB.prepare('DELETE FROM bot_gateway_credentials WHERE slug = ? AND version = ?').bind(row.slug, existing.version)
        : c.env.DB.prepare('DELETE FROM bot_gateway_credentials WHERE slug = ?').bind(row.slug),
      c.env.DB.prepare('INSERT INTO _b5_write_guards (ok) SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM bot_gateway_credentials WHERE slug = ?) THEN 1 ELSE 0 END').bind(row.slug),
      c.env.DB.prepare(
        'INSERT INTO bot_events (slug, project_id, action, actor, actor_role, via, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).bind(row.slug, project.id, 'model_switched_demo', actor.email ?? actor.id, actor.role, actor.via, JSON.stringify({ provider: 'demo', model: DEMO_MODEL.model }), now),
      clearWriteGuards(c.env.DB),
    ];
    try {
      await c.env.DB.batch(statements);
    } catch (error) {
      if (!isWriteGuardAbort(error)) throw error;
      return await failGuardedConflict(c.env, project.id, row.slug, body.baseRev, body.expectedCredentialVersion);
    }
    return detailResponse(c, c.env, project, row.slug);
  }));
}
