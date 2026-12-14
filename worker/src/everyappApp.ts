/*
 * App-scoped EveryApp runtime — one artifact, one app on one Gateway.
 *
 * The project-scoped EveryApp flow (everyapp.ts) records the Gateway on the
 * project's `deploy_target`, which a website also uses. An app artifact
 * (mode `external_target`) instead binds its app in its own `manifest_json`:
 * `{gateway, appId, adopted, access, productionBranch, connectionId,
 * accountId, boundAt}` — the same shape the adopt route already writes, so
 * adopted rows read back without a migration.
 *
 * Everything else is reused, not copied: the status report and the tool-sync
 * check stay in `project_integration_checks` on the artifact's project (for a
 * product app, the product's main project), the connector stays one per
 * (tenant, gateway) from everyappConnector.ts, and the refresh ticket is the
 * same system task the admin refresh queues.
 *
 * Honesty rules:
 *   - state is one of ready | draft | unbound | needs_setup | unknown;
 *   - a URL is only ever derived from the validated binding or the report's
 *     public routes — never from unvalidated input;
 *   - a report that names a different gateway, is older than 24 h, or is
 *     missing can never claim `ready`;
 *   - operations are the synced connector's tools filtered to this app.
 */
import { appendJournal } from './changePolicy.ts';
import { grantedAccounts, projectGrantError, projectGrants } from './cfaccess.ts';
import {
  APP_SETTLING_FIXES,
  EVERYAPP_CHECK,
  EVERYAPP_MCP_CHECK,
  EVERYAPP_STALE_AFTER_SEC,
  LIVE_APP_STATUSES,
  reportFromCheck,
  type EveryAppAppStatus,
  type EveryAppReport,
} from './everyapp.ts';
import { everyAppConnectorSlug } from './everyappConnector.ts';
import { isGatewayDomain, readDeployTarget } from './hosting.ts';
import type { OnboardingCheckFacts } from './onboarding.ts';
import type { ArtifactRecord } from './portalApps.ts';
import { now, type Env } from './shared.ts';

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

const APP_ID = /^[a-z][a-z0-9-]{1,48}$/;
const BRANCH = /^[A-Za-z0-9._/-]{1,100}$/;
const ACCOUNT_ID = /^[0-9a-f]{32}$/;

/*
 * `everyapp status` app rows (docs/agent/status): live | live on first visit |
 * waiting for certificate | needs setup | never deployed | not bound |
 * Worker missing | switched off. `live` only means the registry and Cloudflare
 * agree — never that a request succeeded (registry-ready != HTTP healthy).
 */
const APP_SETTLING_STATUSES = new Set(['deploying', 'waiting for certificate']);
const APP_NOT_LIVE_STATUSES = new Set(['never deployed', 'not bound', 'worker missing', 'switched off']);
const APP_LIVE_STATUSES = new Set([...LIVE_APP_STATUSES, 'live on first visit']);

/* ——————————————————————— the binding ——————————————————————— */

export type EveryAppBinding = {
  gatewayDomain: string;
  appId: string;
  access: 'on' | 'off';
  productionBranch: string;
  adopted: boolean;
  /** The project owner's cloudflare_connections row and account (rule 2). */
  connectionId: number | null;
  accountId: string | null;
  boundAt: number | null;
};

/** The binding as callers see it: grant identifiers stay server-side. */
export function publicBinding(b: EveryAppBinding) {
  return {
    gatewayDomain: b.gatewayDomain,
    appId: b.appId,
    access: b.access,
    productionBranch: b.productionBranch,
    adopted: b.adopted,
    boundAt: b.boundAt,
  };
}

/**
 * A binding from a PUT /target body: strict like parseEveryAppTarget, but for
 * the app only. `provider` may be 'everyapp' or omitted; anything else is
 * 'bad_provider'. `gateway` is accepted as an alias of `gatewayDomain`.
 * `connectionId`/`accountId` may be left out — `bindEveryAppTarget` then
 * resolves them from the project's own grant context — but when present they
 * must be well-formed.
 */
export function parseAppBinding(raw: unknown): EveryAppBinding | { error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'bad_target' };
  const body = raw as Record<string, unknown>;
  if (body.provider !== undefined && body.provider !== 'everyapp') return { error: 'bad_provider' };
  const gatewayRaw = body.gatewayDomain ?? body.gateway;
  const gatewayDomain = typeof gatewayRaw === 'string' ? gatewayRaw.trim().toLowerCase() : '';
  if (!isGatewayDomain(gatewayDomain)) return { error: 'bad_gateway_domain' };
  const appId = typeof body.appId === 'string' ? body.appId.trim() : '';
  if (!APP_ID.test(appId)) return { error: 'bad_app_id' };
  const connectionId = body.connectionId === undefined || body.connectionId === null ? null : Number(body.connectionId);
  if (connectionId !== null && (!Number.isInteger(connectionId) || connectionId <= 0)) return { error: 'bad_connection' };
  const accountId = typeof body.accountId === 'string' && body.accountId.trim() ? body.accountId.trim() : null;
  if (body.accountId !== undefined && body.accountId !== null && !accountId) return { error: 'bad_account' };
  if (accountId !== null && !ACCOUNT_ID.test(accountId)) return { error: 'bad_account' };
  const access = body.access === undefined ? 'on' : body.access;
  if (access !== 'on' && access !== 'off') return { error: 'bad_access' };
  const branch = body.productionBranch === undefined || body.productionBranch === '' ? 'main' : body.productionBranch;
  if (typeof branch !== 'string' || !BRANCH.test(branch)) return { error: 'bad_branch' };
  return {
    gatewayDomain,
    appId,
    access,
    productionBranch: branch,
    adopted: body.adopted === true,
    connectionId,
    accountId,
    boundAt: null,
  };
}

/**
 * The binding stored on the artifact. Accepts the nested `manifest.everyapp`
 * shape and the flat shape the adopt route writes (`gateway`, `appId`,
 * `adopted`); rows from before the grant fields existed still read back —
 * `connectionId`/`accountId` are then null and grant-scoped writes refuse.
 */
export function readAppBinding(manifest: Record<string, unknown>): EveryAppBinding | null {
  const nested = obj(manifest.everyapp);
  const pick = (key: string) => nested[key] ?? manifest[key];
  const gatewayDomain = String(pick('gatewayDomain') ?? pick('gateway') ?? '').trim().toLowerCase();
  const appId = String(pick('appId') ?? '').trim();
  if (!isGatewayDomain(gatewayDomain) || !APP_ID.test(appId)) return null;
  const connectionId = Number(pick('connectionId'));
  const accountId = typeof pick('accountId') === 'string' ? String(pick('accountId')).trim() : '';
  const access = pick('access');
  const branch = pick('productionBranch');
  const boundAt = Number(pick('boundAt'));
  return {
    gatewayDomain,
    appId,
    access: access === 'off' ? 'off' : 'on',
    productionBranch: typeof branch === 'string' && BRANCH.test(branch) ? branch : 'main',
    adopted: pick('adopted') === true,
    connectionId: Number.isInteger(connectionId) && connectionId > 0 ? connectionId : null,
    accountId: ACCOUNT_ID.test(accountId) ? accountId : null,
    boundAt: Number.isFinite(boundAt) && boundAt > 0 ? Math.floor(boundAt) : null,
  };
}

/** Merge a validated binding into the manifest (flat shape, adopt-compatible). */
export function manifestWithBinding(manifest: Record<string, unknown>, binding: EveryAppBinding): Record<string, unknown> {
  return {
    ...manifest,
    gateway: binding.gatewayDomain,
    appId: binding.appId,
    adopted: binding.adopted,
    access: binding.access,
    productionBranch: binding.productionBranch,
    connectionId: binding.connectionId,
    accountId: binding.accountId,
    boundAt: binding.boundAt,
    secrets: Array.isArray(manifest.secrets) ? manifest.secrets : [],
  };
}

/* ——————————————————————— scope ——————————————————————— */

/**
 * The project this app reports and is operated through: its own project, or
 * for a product-level app the product's main project. Null when a product app
 * has no main project — bind/refresh/sync then refuse with 'no_project'.
 */
export async function runtimeProjectIdFor(env: Env, artifact: ArtifactRecord): Promise<string | null> {
  if (artifact.projectId) return artifact.projectId;
  if (!artifact.productId) return null;
  const row = await env.DB.prepare('SELECT main_project_id FROM products WHERE id = ?')
    .bind(artifact.productId)
    .first<{ main_project_id: string | null }>();
  return row?.main_project_id ?? null;
}

/* ——————————————————————— operations ——————————————————————— */

export type AppOperationView = {
  name: string;
  effect: 'read' | 'write-external';
  destructive: boolean;
  inputSchema?: unknown;
};

/**
 * The app's own operations out of the synced gateway connector: an operation
 * belongs when its synced `app` is this appId, or — for rows synced before the
 * app field existed — when the tool name carries the `appId_` prefix. Meta
 * operations (everyapp_tools_list, the compact trio) belong to no app and are
 * never exposed as this app's actions.
 */
export function everyAppOperations(operations: unknown, appId: string): AppOperationView[] {
  const out: AppOperationView[] = [];
  for (const raw of arr(operations)) {
    const op = obj(raw);
    const name = typeof op.name === 'string' ? op.name : '';
    if (!name) continue;
    const app = typeof op.app === 'string' ? op.app : null;
    if (app !== appId && !(app === null && name.startsWith(`${appId}_`))) continue;
    out.push({
      name,
      effect: op.effect === 'read' ? 'read' : 'write-external',
      destructive: op.destructive === true,
      ...(op.inputSchema !== undefined ? { inputSchema: op.inputSchema } : {}),
    });
  }
  return out;
}

/* ——————————————————————— the runtime view ——————————————————————— */

export type ArtifactRuntimeState = 'ready' | 'draft' | 'unbound' | 'needs_setup' | 'unknown';

export type ArtifactRuntimeView = {
  artifact: {
    id: string;
    slug: string;
    name: string;
    mode: string;
    attachedTo: 'project' | 'product';
    projectId: string | null;
    productId: string | null;
    status: string;
    previewReleaseId: string | null;
    productionReleaseId: string | null;
  };
  runtime: 'portal' | 'everyapp' | 'external';
  state: ArtifactRuntimeState;
  stale: boolean;
  reasons: string[];
  /** Only ever from the validated binding or the report's publicRoutes. */
  url: string | null;
  binding: ReturnType<typeof publicBinding> | null;
  report: {
    probedAt: number;
    gatewayUrl: string | null;
    gatewayOwner: EveryAppReport['gatewayOwner'];
    release: EveryAppReport['release'];
    access: boolean | null;
    tls: EveryAppReport['tls'];
    health: boolean | null;
    app: {
      id: string;
      status: string;
      ready: boolean;
      publicRoutes: string[];
      unmet: { kind: string; id: string; label: string; names: string[]; blocking: boolean }[];
    } | null;
  } | null;
  mcp: {
    connected: boolean;
    revoked: boolean;
    toolCount: number;
    compact: boolean;
    syncedAt: number | null;
    connectorId: string | null;
  };
  operations: AppOperationView[];
  missingSecrets: string[];
};

function appMissingSecrets(app: EveryAppAppStatus | null): string[] {
  if (!app) return [];
  const names = new Set<string>();
  for (const s of [...app.setup.unmet, ...app.setup.settings]) {
    if (s.holder === 'gateway' && s.blocking && s.set !== true) for (const n of s.names.length ? s.names : [s.id]) names.add(n);
  }
  return [...names].sort();
}

async function checkRow(env: Env, projectId: string, integration: string): Promise<OnboardingCheckFacts | null> {
  return env.DB.prepare(
    'SELECT integration, ok, detail, checked_at FROM project_integration_checks WHERE project_id = ? AND integration = ?',
  ).bind(projectId, integration).first<OnboardingCheckFacts>();
}

function reportView(report: EveryAppReport, app: EveryAppAppStatus | null): ArtifactRuntimeView['report'] {
  return {
    probedAt: report.probedAt,
    gatewayUrl: report.gatewayUrl,
    gatewayOwner: report.gatewayOwner,
    release: report.release,
    access: report.access,
    tls: report.tls,
    health: report.health ?? null,
    app: app
      ? {
          id: app.id,
          status: app.status,
          ready: app.setup.ready,
          publicRoutes: app.publicRoutes.filter((r) => /^https:\/\//i.test(r)),
          unmet: app.setup.unmet.map((s) => ({ kind: s.kind, id: s.id, label: s.label, names: s.names, blocking: s.blocking })),
        }
      : null,
  };
}

/**
 * The runtime card for one artifact. Pure reads only — it never probes the
 * Gateway itself; `report` comes from the stored check row and `operations`
 * from the last tool sync.
 */
export async function artifactRuntimeView(env: Env, artifact: ArtifactRecord): Promise<ArtifactRuntimeView> {
  const nowSec = now();
  const view: ArtifactRuntimeView = {
    artifact: {
      id: artifact.id,
      slug: artifact.slug,
      name: artifact.name,
      mode: artifact.mode,
      attachedTo: artifact.projectId ? 'project' : 'product',
      projectId: artifact.projectId,
      productId: artifact.productId,
      status: artifact.status,
      previewReleaseId: artifact.previewReleaseId,
      productionReleaseId: artifact.productionReleaseId,
    },
    runtime: artifact.mode === 'portal_app' ? 'portal' : 'external',
    state: 'unbound',
    stale: false,
    reasons: [],
    url: null,
    binding: null,
    report: null,
    mcp: { connected: false, revoked: false, toolCount: 0, compact: false, syncedAt: null, connectorId: null },
    operations: [],
    missingSecrets: [],
  };

  if (artifact.mode === 'portal_app') {
    view.state = artifact.productionReleaseId ? 'ready' : 'draft';
    return view;
  }

  const binding = readAppBinding(artifact.manifest);
  if (!binding) return view; // unbound
  view.runtime = 'everyapp';
  view.binding = publicBinding(binding);
  // The app's own address: `<app>.<app base domain>` — the Gateway's domain is
  // the app base domain (docs/agent/setup). publicRoutes are tracking or
  // collector endpoints (CRM's `GET /t/*`, analytics' `POST /collect`) and are
  // never the launch URL.
  view.url = `https://${binding.appId}.${binding.gatewayDomain}`;

  const runtimeProjectId = await runtimeProjectIdFor(env, artifact);
  const check = runtimeProjectId ? await checkRow(env, runtimeProjectId, EVERYAPP_CHECK) : null;
  const report = reportFromCheck(check);
  // A report only describes this app when it names the bound gateway.
  const reportMatches = Boolean(
    report?.gatewayUrl && report.gatewayUrl.replace(/^https:\/\//i, '').replace(/\/+$/, '').toLowerCase() === binding.gatewayDomain,
  );
  const effectiveReport = reportMatches ? report : null;
  const app = effectiveReport?.apps.find((a) => a.id === binding.appId) ?? null;
  const stale = effectiveReport ? nowSec - effectiveReport.probedAt > EVERYAPP_STALE_AFTER_SEC : false;
  view.stale = stale;
  if (effectiveReport) view.report = reportView(effectiveReport, app);
  view.missingSecrets = appMissingSecrets(app);

  if (!runtimeProjectId) {
    view.state = 'unknown';
    view.reasons.push('no_project');
  } else if (!report) {
    view.state = 'unknown';
    view.reasons.push('everyapp_status_unknown');
  } else if (!effectiveReport) {
    view.state = 'unknown';
    view.reasons.push('everyapp_report_other_gateway');
  } else if (!app) {
    view.state = 'draft';
    view.reasons.push('everyapp_app_not_on_gateway');
  } else if (effectiveReport.health === false) {
    view.state = 'unknown';
    view.reasons.push('everyapp_unreachable');
  } else {
    // Same ladder as the project-scoped 'everyapp:app' step, with the full
    // `everyapp status` vocabulary: settling → needs_setup → live → not-live
    // rows stay drafts → anything else unknown.
    const fixCodes = new Set(effectiveReport.fixes.map((f) => f.code));
    const status = app.status.toLowerCase();
    if ([...APP_SETTLING_FIXES].some((code) => fixCodes.has(code)) || APP_SETTLING_STATUSES.has(status)) {
      view.state = 'draft';
      view.reasons.push('everyapp_app_settling');
    } else if (!app.setup.ready || status === 'needs setup' || status === 'needs_setup') {
      view.state = 'needs_setup';
      view.reasons.push('everyapp_app_needs_setup');
    } else if (APP_LIVE_STATUSES.has(status)) {
      view.state = stale ? 'unknown' : 'ready';
      if (stale) view.reasons.push('everyapp_status_stale');
    } else if (APP_NOT_LIVE_STATUSES.has(status)) {
      view.state = 'draft';
      view.reasons.push(`everyapp_app_${status.replace(/ /g, '_')}`);
    } else {
      view.state = 'unknown';
      view.reasons.push('everyapp_app_status_unknown');
    }
  }

  // The (tenant, gateway) connector: connected when an active binding exists.
  const slug = await everyAppConnectorSlug(binding.gatewayDomain);
  const connector = await env.DB.prepare('SELECT id, definition_json FROM connectors WHERE tenant_id = ? AND slug = ?')
    .bind(artifact.tenantId, slug)
    .first<{ id: string; definition_json: string }>();
  if (connector) {
    const active = await env.DB.prepare(
      `SELECT id FROM connector_bindings WHERE tenant_id = ? AND connector_id = ? AND status = 'active'
        ORDER BY (project_id = ?) DESC, created_at DESC LIMIT 1`,
    ).bind(artifact.tenantId, connector.id, runtimeProjectId ?? '').first<{ id: string }>();
    const mcpCheck = runtimeProjectId ? await checkRow(env, runtimeProjectId, EVERYAPP_MCP_CHECK) : null;
    let detail: Record<string, unknown> = {};
    let definition: Record<string, unknown> = {};
    try { detail = obj(JSON.parse(mcpCheck?.detail ?? '{}')); } catch { detail = {}; }
    try { definition = obj(JSON.parse(connector.definition_json || '{}')); } catch { definition = {}; }
    view.mcp = {
      connected: Boolean(active) && detail.revoked !== true,
      revoked: detail.revoked === true,
      toolCount: Number(detail.toolCount) || 0,
      compact: detail.compact === true,
      syncedAt: mcpCheck?.checked_at ?? null,
      connectorId: connector.id,
    };
    view.operations = everyAppOperations(definition.operations, binding.appId);
  }
  return view;
}

/* ——————————————————————— discovery ——————————————————————— */

export type AppGatewayCandidate = {
  domain: string;
  /** Where the tenant already knows this gateway (claimed ones included). */
  via: ('project' | 'connector' | 'artifact' | 'report')[];
  /** An active OAuth binding exists on the tenant's connector for it. */
  connected: boolean;
  /** The report's `gatewayOwner` — `claimed` means people already sign in. */
  claimed: boolean | null;
  /** Apps already on it (bound artifacts + apps the report lists). */
  apps: string[];
  /**
   * The Cloudflare grant this gateway already runs under, when a source names
   * it (the project's deploy_target, an artifact binding, the connector
   * definition). Null when no source recorded it yet.
   */
  connectionId: number | null;
  accountId: string | null;
  lastReportAt: number | null;
};

export type AppGatewayDiscovery = {
  /** The project reports and refreshes resolve through — null when a product app has no main project. */
  runtimeProjectId: string | null;
  gateways: AppGatewayCandidate[];
  /** The Cloudflare grants the runtime project may use: owner's first (rule 2). */
  connections: { id: number; email: string; owner: boolean; accounts: { id: string; name: string | null }[] }[];
};

/**
 * Every Gateway the artifact may bind to — the owner's already-used ones
 * included, so an app shares the Gateway that serves the website instead of
 * needing an "unclaimed" one — plus the grants `PUT /target` accepts, so the
 * frontend never asks a person to type connection or account ids.
 *
 * A domain is collected (never verified over the wire) from: the runtime
 * project's `deploy_target`, the tenant's `everyapp-*` connectors, other
 * artifacts' manifest bindings, and the project's last status report.
 */
export async function discoverAppGateways(env: Env, artifact: ArtifactRecord): Promise<AppGatewayDiscovery> {
  const runtimeProjectId = await runtimeProjectIdFor(env, artifact);
  const found = new Map<string, AppGatewayCandidate>();
  const add = (domain: string, via: AppGatewayCandidate['via'][number]): AppGatewayCandidate | null => {
    if (!isGatewayDomain(domain)) return null;
    let g = found.get(domain);
    if (!g) {
      g = { domain, via: [], connected: false, claimed: null, apps: [], connectionId: null, accountId: null, lastReportAt: null };
      found.set(domain, g);
    }
    if (!g.via.includes(via)) g.via.push(via);
    return g;
  };

  if (runtimeProjectId) {
    // The website's own target: a claimed gateway still hosts apps.
    const project = await env.DB.prepare('SELECT deploy_target FROM projects WHERE id = ?').bind(runtimeProjectId).first<{ deploy_target: string | null }>();
    const target = readDeployTarget(project?.deploy_target ?? null);
    if (target?.provider === 'everyapp') {
      const g = add(target.gatewayDomain, 'project');
      if (g) {
        if (target.appId && !g.apps.includes(target.appId)) g.apps.push(target.appId);
        g.connectionId ??= target.connectionId;
        g.accountId ??= target.accountId;
      }
    }
    // The last probe the project recorded.
    const check = await checkRow(env, runtimeProjectId, EVERYAPP_CHECK);
    const report = reportFromCheck(check);
    const gw = report?.gatewayUrl ? report.gatewayUrl.replace(/^https:\/\//i, '').replace(/\/+$/, '').toLowerCase() : '';
    if (gw) {
      const g = add(gw, 'report');
      if (g && report) {
        g.claimed = report.gatewayOwner === 'claimed' ? true : report.gatewayOwner === 'none' ? false : g.claimed;
        g.lastReportAt = report.probedAt;
        for (const a of report.apps) if (!g.apps.includes(a.id)) g.apps.push(a.id);
      }
    }
  }

  // The tenant's everyapp connectors: already-connected gateways.
  const { results: connectors } = await env.DB.prepare(
    `SELECT id, definition_json FROM connectors WHERE tenant_id = ? AND slug LIKE 'everyapp-%'`,
  ).bind(artifact.tenantId).all<{ id: string; definition_json: string }>();
  for (const row of connectors ?? []) {
    let everyapp: Record<string, unknown> = {};
    try { everyapp = obj(obj(JSON.parse(row.definition_json)).everyapp); } catch { continue; }
    const g = add(String(everyapp.gatewayDomain ?? '').toLowerCase(), 'connector');
    if (!g) continue;
    const defAccount = String(everyapp.accountId ?? '').trim();
    if (ACCOUNT_ID.test(defAccount)) g.accountId ??= defAccount;
    const active = await env.DB.prepare(
      `SELECT id FROM connector_bindings WHERE tenant_id = ? AND connector_id = ? AND status = 'active'
        ORDER BY (project_id = ?) DESC, created_at DESC LIMIT 1`,
    ).bind(artifact.tenantId, row.id, runtimeProjectId ?? '').first<{ id: string }>();
    if (active) g.connected = true;
  }

  // Other artifacts bound to a gateway: many apps share one.
  const { results: artifacts } = await env.DB.prepare(
    `SELECT id, manifest_json FROM artifacts WHERE tenant_id = ? AND mode = 'external_target'`,
  ).bind(artifact.tenantId).all<{ id: string; manifest_json: string }>();
  for (const row of artifacts ?? []) {
    let manifest: Record<string, unknown> = {};
    try { manifest = obj(JSON.parse(row.manifest_json)); } catch { continue; }
    const b = readAppBinding(manifest);
    if (!b) continue;
    const g = add(b.gatewayDomain, 'artifact');
    if (g) {
      if (!g.apps.includes(b.appId)) g.apps.push(b.appId);
      g.connectionId ??= b.connectionId;
      g.accountId ??= b.accountId;
    }
  }

  const gateways = [...found.values()].sort((a, b) => Number(b.connected) - Number(a.connected) || a.domain.localeCompare(b.domain));
  for (const g of gateways) g.apps.sort();

  const connections: AppGatewayDiscovery['connections'] = [];
  if (runtimeProjectId) {
    for (const g of await projectGrants(env, runtimeProjectId)) {
      let parsed: unknown[] = [];
      try { parsed = arr(JSON.parse(g.accounts || '[]')); } catch { parsed = []; }
      const accounts = parsed
        .map((a) => obj(a))
        .map((a) => ({ id: String(a.id ?? ''), name: typeof a.name === 'string' ? a.name : null }))
        .filter((a) => ACCOUNT_ID.test(a.id));
      connections.push({ id: g.id, email: g.email, owner: g.is_owner === 1, accounts });
    }
  }
  return { runtimeProjectId, gateways, connections };
}

/* ——————————————————————— writes ——————————————————————— */

/**
 * The grant ids a binding needs when the caller left them out: the project's
 * own everyapp `deploy_target` first (an app shares the website's grant), then
 * the owner's grant when it reaches exactly one account. Still unresolved is
 * 'account_required' with the candidate accounts — never a guessed account.
 */
async function resolveBindingGrant(
  env: Env,
  projectId: string,
  parsed: EveryAppBinding,
): Promise<{ connectionId: number; accountId: string } | { error: 'account_required'; accounts: { id: string; name: string; connectionId: number }[] }> {
  let connectionId = parsed.connectionId;
  let accountId = parsed.accountId;
  if (!connectionId || !accountId) {
    const project = await env.DB.prepare('SELECT deploy_target FROM projects WHERE id = ?')
      .bind(projectId)
      .first<{ deploy_target: string | null }>();
    const target = readDeployTarget(project?.deploy_target ?? null);
    if (target?.provider === 'everyapp') {
      connectionId ??= target.connectionId;
      accountId ??= target.accountId;
    }
  }
  if (connectionId && accountId) return { connectionId, accountId };
  const grants = await projectGrants(env, projectId);
  const owner = grants.find((g) => g.is_owner === 1);
  const ownerAccounts = owner ? grantedAccounts(owner) : [];
  if (owner && ownerAccounts.length === 1) {
    connectionId ??= owner.id;
    accountId ??= ownerAccounts[0].id;
  }
  if (!connectionId || !accountId) {
    const seen = new Set<string>();
    const accounts: { id: string; name: string; connectionId: number }[] = [];
    for (const g of grants) {
      for (const a of grantedAccounts(g)) {
        if (seen.has(a.id)) continue;
        seen.add(a.id);
        accounts.push({ id: a.id, name: a.name, connectionId: g.id });
      }
    }
    return { error: 'account_required', accounts };
  }
  return { connectionId, accountId };
}

/**
 * Bind an `external_target` artifact to `gateway + appId`: manifest only —
 * the project's deploy_target is never touched and nothing is sent to
 * Cloudflare or the Gateway (rule 4). Returns an error key on refusal.
 */
export async function bindEveryAppTarget(
  env: Env,
  input: { artifact: ArtifactRecord; body: unknown; actorId: string },
): Promise<
  { ok: true; binding: EveryAppBinding } | { ok: false; error: string; accounts?: { id: string; name: string; connectionId: number }[] }
> {
  const { artifact } = input;
  if (artifact.mode !== 'external_target') return { ok: false, error: 'not_external_target' };
  const parsed = parseAppBinding(input.body);
  if ('error' in parsed) return { ok: false, error: parsed.error };
  const projectId = await runtimeProjectIdFor(env, artifact);
  if (!projectId) return { ok: false, error: 'no_project' };
  const resolved = await resolveBindingGrant(env, projectId, parsed);
  if ('error' in resolved) return { ok: false, error: resolved.error, accounts: resolved.accounts };
  const grantError = await projectGrantError(env, projectId, resolved.connectionId, resolved.accountId);
  if (grantError) return { ok: false, error: grantError };
  const binding: EveryAppBinding = { ...parsed, connectionId: resolved.connectionId, accountId: resolved.accountId, boundAt: now() };
  await env.DB.prepare('UPDATE artifacts SET manifest_json = ?, updated_at = ? WHERE id = ? AND tenant_id = ?')
    .bind(JSON.stringify(manifestWithBinding(artifact.manifest, binding)), now(), artifact.id, artifact.tenantId)
    .run();
  await appendJournal(env, {
    tenantId: artifact.tenantId,
    entityType: 'artifact',
    entityId: artifact.id,
    event: 'approved',
    actorType: 'human',
    actorId: input.actorId,
    payload: { action: 'everyapp_bound', gateway: binding.gatewayDomain, appId: binding.appId, cloudflareWrites: 0 },
  });
  return { ok: true, binding };
}
