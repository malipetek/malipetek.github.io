/*
 * Phase 4 — Full Connector Engine Extensions:
 * - C2: OpenAPI 3.x & GraphQL curated manifest + typed-client generators
 * - C2: Schema-pinned, tool-allowlisted MCP wrappers (sandboxed vs remote_third_party)
 * - C4: Pure-fetch Cloudflare Workers AuthBroker REST adapters (Nango Cloud / Pipedream Connect)
 * - C7: Shared cross-tenant connector catalog (strips tenant state/secrets)
 * - C8: Connector health & contract verifier feeding P6 Event Bus
 */
import { now, randomToken, sha256, type Env } from './shared.ts';
import {
  validateOutboundUrl,
  type AuthBroker,
  type BrokerId,
  type BrokerRegistry,
  type ConnectorDefinition,
  type ConnectorOperationDef,
} from './connectors.ts';
import { publishEvent } from './eventBus.ts';
import { appendJournal } from './changePolicy.ts';

/* ==================== C2: OpenAPI & GraphQL Generators ==================== */

export interface OpenApiSpecLike {
  servers?: Array<{ url?: string }>;
  paths?: Record<
    string,
    Record<
      string,
      {
        operationId?: string;
        summary?: string;
        parameters?: Array<{ name?: string; in?: string }>;
      }
    >
  >;
}

const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete']);

function sanitizeOpName(method: string, path: string, operationId?: string): string {
  if (operationId && /^[a-zA-Z0-9_-]{1,64}$/.test(operationId.trim())) {
    return operationId.trim();
  }
  const slug = path
    .replace(/\{([^}]+)\}/g, 'by_$1')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
  return `${method.toLowerCase()}_${slug || 'root'}`.slice(0, 64);
}

/**
 * Generate a curated ConnectorDefinition + typed client snippet from an OpenAPI 3.x spec.
 * Always curates via `allowOperations` or `maxOperations` so raw 500-endpoint specs
 * never flood agent context (C2).
 */
export function generateConnectorFromOpenApi(
  spec: OpenApiSpecLike,
  opts: {
    slug: string;
    name: string;
    allowOperations?: string[];
    maxOperations?: number;
    defaultClassifications?: string[];
  },
): {
  baseUrl: string;
  definition: ConnectorDefinition;
  typedClientSource: string;
  totalSpecOperations: number;
  curatedCount: number;
} {
  const baseUrl = (spec.servers?.[0]?.url ?? '').trim().replace(/\/+$/, '');
  if (!baseUrl) throw new Error('openapi_missing_server_url');
  const parsed = new URL(baseUrl);
  const host = parsed.hostname.toLowerCase();
  try {
    validateOutboundUrl(baseUrl, [host]);
  } catch (err) {
    throw new Error(`openapi_invalid_host:${String((err as Error).message || err)}`);
  }

  const allowSet = opts.allowOperations?.length ? new Set(opts.allowOperations) : null;
  const cap = Math.max(1, Math.min(50, opts.maxOperations ?? 20));
  const candidates: ConnectorOperationDef[] = [];
  let totalSpecOperations = 0;

  for (const [pathTemplate, methods] of Object.entries(spec.paths ?? {})) {
    if (!methods || typeof methods !== 'object') continue;
    for (const [rawMethod, op] of Object.entries(methods)) {
      const m = rawMethod.toLowerCase();
      if (!HTTP_METHODS.has(m)) continue;
      totalSpecOperations += 1;
      const name = sanitizeOpName(m, pathTemplate, op?.operationId);
      if (allowSet && !allowSet.has(name)) continue;
      if (candidates.length >= cap) continue;
      const method = m.toUpperCase() as ConnectorOperationDef['method'];
      candidates.push({
        name,
        method,
        pathTemplate,
        effect: method === 'GET' ? 'read' : 'write-external',
        trustTier: 'untrusted',
        classifications: opts.defaultClassifications ?? [],
      });
    }
  }
  if (candidates.length === 0) throw new Error('openapi_no_operations_selected');

  const definition: ConnectorDefinition = {
    allowedHosts: [host],
    operations: candidates,
  };

  const methodLines = candidates.map(
    (op) =>
      `  ${op.name}(params: Record<string, string>, body?: unknown): Promise<unknown>; // ${op.method} ${op.pathTemplate} (${op.effect})`,
  );
  const typedClientSource = [
    `// Generated typed client for connector "${opts.slug}" (${opts.name})`,
    `export interface ${opts.slug.replace(/[^a-zA-Z0-9]/g, '_')}Client {`,
    ...methodLines,
    `}`,
  ].join('\n');

  return {
    baseUrl,
    definition,
    typedClientSource,
    totalSpecOperations,
    curatedCount: candidates.length,
  };
}

/** Generate a curated ConnectorDefinition from a GraphQL SDL schema (`type Query` / `type Mutation`). */
export function generateConnectorFromGraphQL(
  schemaSdl: string,
  opts: { slug: string; name: string; baseUrl: string; allowFields?: string[]; maxOperations?: number },
): { baseUrl: string; definition: ConnectorDefinition } {
  const baseUrl = opts.baseUrl.trim().replace(/\/+$/, '');
  const host = new URL(baseUrl).hostname.toLowerCase();
  try {
    validateOutboundUrl(baseUrl, [host]);
  } catch (err) {
    throw new Error(`graphql_invalid_host:${String((err as Error).message || err)}`);
  }

  const allowSet = opts.allowFields?.length ? new Set(opts.allowFields) : null;
  const cap = Math.max(1, Math.min(50, opts.maxOperations ?? 20));
  const operations: ConnectorOperationDef[] = [];

  const extractBlock = (typeName: 'Query' | 'Mutation', effect: 'read' | 'write-external') => {
    const match = schemaSdl.match(new RegExp(`type\\s+${typeName}\\s*\\{([\\s\\S]*?)\\}`, 'm'));
    if (!match) return;
    for (const rawLine of match[1].split('\n')) {
      const line = rawLine.replace(/#.*$/, '').trim();
      const fieldMatch = line.match(/^([a-zA-Z_][a-zA-Z0-9_]*)\s*(?:\([^)]*\))?\s*:/);
      if (!fieldMatch) continue;
      const fieldName = fieldMatch[1];
      if (allowSet && !allowSet.has(fieldName)) continue;
      if (operations.length >= cap) continue;
      operations.push({
        name: `${typeName.toLowerCase()}_${fieldName}`,
        method: 'POST',
        pathTemplate: `/graphql?op=${fieldName}`,
        effect,
        trustTier: 'untrusted',
      });
    }
  };

  extractBlock('Query', 'read');
  extractBlock('Mutation', 'write-external');
  if (operations.length === 0) throw new Error('graphql_no_operations_selected');

  return { baseUrl, definition: { allowedHosts: [host], operations } };
}

/* ==================== C2: Schema-Pinned MCP Wrappers ==================== */

export type McpHostingMode = 'sandboxed' | 'remote_third_party';

export interface McpWrapperRecord {
  id: string;
  tenantId: string;
  connectorId: string | null;
  slug: string;
  hostingMode: McpHostingMode;
  endpointUrl: string | null;
  allowedTools: string[];
  pinnedSchemaHash: string;
  egressConsentBy: string | null;
  egressConsentAt: number | null;
  createdAt: number;
}

/**
 * Register a schema-pinned, tool-allowlisted MCP wrapper.
 * Remote third-party MCP servers REQUIRE explicit tenant egress consent and an HTTPS URL
 * because tenant data/credentials cross to a third party (C2).
 */
export async function registerMcpWrapper(
  env: Pick<Env, 'DB'>,
  input: {
    tenantId: string;
    connectorId?: string | null;
    slug: string;
    hostingMode: McpHostingMode;
    endpointUrl?: string | null;
    allowedTools: string[];
    schemaObject: unknown;
    egressConsentBy?: string | null;
  },
): Promise<McpWrapperRecord> {
  if (!/^[a-z0-9][a-z0-9-]{1,48}$/.test(input.slug)) throw new Error('invalid_mcp_slug');
  if (!Array.isArray(input.allowedTools) || input.allowedTools.length === 0) {
    throw new Error('allowed_tools_required');
  }
  if (input.hostingMode === 'remote_third_party') {
    if (!input.egressConsentBy?.trim()) throw new Error('remote_mcp_requires_egress_consent');
    if (!input.endpointUrl) throw new Error('remote_mcp_requires_endpoint_url');
    const host = new URL(input.endpointUrl).hostname.toLowerCase();
    try {
      validateOutboundUrl(input.endpointUrl, [host]);
    } catch (err) {
      throw new Error(`remote_mcp_invalid_url:${String((err as Error).message || err)}`);
    }
  }

  const pinnedSchemaHash = await sha256(JSON.stringify(input.schemaObject ?? {}));
  const id = `mcpw_${randomToken().slice(0, 20)}`;
  const t = now();
  const consentAt = input.hostingMode === 'remote_third_party' ? t : null;

  await env.DB.prepare(
    `INSERT INTO mcp_wrappers
       (id, tenant_id, connector_id, slug, hosting_mode, endpoint_url, allowed_tools_json,
        pinned_schema_hash, egress_consent_by, egress_consent_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      input.tenantId,
      input.connectorId ?? null,
      input.slug,
      input.hostingMode,
      input.endpointUrl ?? null,
      JSON.stringify([...new Set(input.allowedTools)]),
      pinnedSchemaHash,
      input.egressConsentBy ?? null,
      consentAt,
      t,
    )
    .run();

  return {
    id,
    tenantId: input.tenantId,
    connectorId: input.connectorId ?? null,
    slug: input.slug,
    hostingMode: input.hostingMode,
    endpointUrl: input.endpointUrl ?? null,
    allowedTools: [...new Set(input.allowedTools)],
    pinnedSchemaHash,
    egressConsentBy: input.egressConsentBy ?? null,
    egressConsentAt: consentAt,
    createdAt: t,
  };
}

/** Deterministic gate before forwarding a tool call to a wrapped MCP server (rejects drift & unlisted tools). */
export async function verifyMcpWrapperCall(
  env: Pick<Env, 'DB'>,
  input: { tenantId: string; wrapperId: string; toolName: string; currentSchemaObject: unknown },
): Promise<{ ok: boolean; reason?: string; hostingMode?: McpHostingMode }> {
  const row = await env.DB.prepare(
    `SELECT hosting_mode, allowed_tools_json, pinned_schema_hash, egress_consent_at
       FROM mcp_wrappers WHERE id = ? AND tenant_id = ?`,
  )
    .bind(input.wrapperId, input.tenantId)
    .first<{
      hosting_mode: McpHostingMode;
      allowed_tools_json: string;
      pinned_schema_hash: string;
      egress_consent_at: number | null;
    }>();
  if (!row) return { ok: false, reason: 'wrapper_not_found' };
  if (row.hosting_mode === 'remote_third_party' && !row.egress_consent_at) {
    return { ok: false, reason: 'missing_egress_consent' };
  }
  const allowed: string[] = JSON.parse(row.allowed_tools_json || '[]');
  if (!allowed.includes(input.toolName)) return { ok: false, reason: 'tool_not_allowlisted' };
  const currentHash = await sha256(JSON.stringify(input.currentSchemaObject ?? {}));
  if (currentHash !== row.pinned_schema_hash) return { ok: false, reason: 'schema_drift_detected' };
  return { ok: true, hostingMode: row.hosting_mode };
}

/* ==================== C7: Shared Connector Catalog ==================== */

/** Publish a tenant-authored connector into the shared cross-tenant catalog (strips tenant ID & secrets). */
export async function publishConnectorToCatalog(
  env: Pick<Env, 'DB'>,
  input: { tenantId: string; connectorId: string; catalogSlug?: string; actorId: string },
): Promise<{ catalogConnectorId: string; slug: string }> {
  const src = await env.DB.prepare(
    `SELECT slug, name, auth_kind, base_url, definition_json FROM connectors WHERE id = ? AND tenant_id = ? AND status = 'active'`,
  )
    .bind(input.connectorId, input.tenantId)
    .first<{ slug: string; name: string; auth_kind: string; base_url: string | null; definition_json: string }>();
  if (!src) throw new Error('connector_not_found');

  const slug = input.catalogSlug?.trim() || src.slug;
  const id = `cat_${randomToken().slice(0, 20)}`;
  const t = now();
  await env.DB.prepare(
    `INSERT INTO connectors (id, tenant_id, slug, name, auth_kind, base_url, definition_json, status, created_by, created_at, updated_at)
     VALUES (?, NULL, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
  )
    .bind(id, slug, src.name, src.auth_kind, src.base_url, src.definition_json, input.actorId, t, t)
    .run();

  await appendJournal(env, {
    tenantId: input.tenantId,
    entityType: 'connector',
    entityId: id,
    event: 'released',
    actorType: 'human',
    actorId: input.actorId,
    payload: { publishedToSharedCatalog: true, sourceConnectorId: input.connectorId, slug },
  });
  return { catalogConnectorId: id, slug };
}

/** List connectors visible to a tenant: shared catalog entries (`tenant_id IS NULL`) plus tenant's own. */
export async function listConnectorCatalog(
  env: Pick<Env, 'DB'>,
  tenantId: string,
): Promise<Array<{ id: string; slug: string; name: string; authKind: string; shared: boolean }>> {
  const res = await env.DB.prepare(
    `SELECT id, tenant_id, slug, name, auth_kind FROM connectors
      WHERE status = 'active' AND (tenant_id IS NULL OR tenant_id = ?)
      ORDER BY tenant_id IS NOT NULL ASC, slug ASC`,
  )
    .bind(tenantId)
    .all<{ id: string; tenant_id: string | null; slug: string; name: string; auth_kind: string }>();
  return (res.results ?? []).map((r) => ({
    id: r.id,
    slug: r.slug,
    name: r.name,
    authKind: r.auth_kind,
    shared: r.tenant_id === null,
  }));
}

/* ==================== C4: Pluggable OAuth Broker REST Adapters ==================== */

/**
 * Pure fetch-only Cloudflare Workers AuthBroker adapter for commercial OAuth brokers
 * (Nango Cloud or Pipedream Connect). Returns raw refreshed access tokens so PTech's
 * P4 connector engine keeps full custody of grants, audit logs, and taint checks.
 */
export function createHttpOAuthBrokerAdapter(config: {
  id: 'nango' | 'pipedream';
  apiBase: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
}): AuthBroker {
  const base = config.apiBase.replace(/\/+$/, '');
  const doFetch = config.fetchImpl ?? fetch;
  const authHeaders = () => ({
    authorization: `Bearer ${config.apiKey}`,
    'content-type': 'application/json',
    accept: 'application/json',
  });

  return {
    id: config.id,
    async connectUrl({ tenantId, provider, scopes }) {
      const path = config.id === 'nango' ? '/connect/sessions' : '/connect/tokens';
      const res = await doFetch(`${base}${path}`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          end_user: { id: tenantId },
          allowed_integrations: [provider],
          scopes: scopes ?? [],
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`broker_connect_failed:${res.status}`);
      const data = (await res.json()) as { data?: { connect_link?: string }; connect_link_url?: string };
      const url = data.data?.connect_link ?? data.connect_link_url;
      if (!url) throw new Error('broker_missing_connect_url');
      return url;
    },
    async handleCallback({ state, code }) {
      const res = await doFetch(`${base}/connect/callback`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ state, code }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`broker_callback_failed:${res.status}`);
      const data = (await res.json()) as { grant_id?: string; connection_id?: string; provider?: string };
      const grantId = data.grant_id ?? data.connection_id;
      if (!grantId) throw new Error('broker_missing_grant_id');
      return { grantId, provider: data.provider ?? 'unknown' };
    },
    async getAccessToken({ tenantId, grantId, forceRefresh }) {
      const path =
        config.id === 'nango'
          ? `/connection/${encodeURIComponent(grantId)}?force_refresh=${forceRefresh ? 'true' : 'false'}`
          : `/accounts/${encodeURIComponent(grantId)}?include_credentials=1`;
      const res = await doFetch(`${base}${path}`, {
        method: 'GET',
        headers: { ...authHeaders(), 'x-tenant-id': tenantId },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`broker_token_failed:${res.status}`);
      const data = (await res.json()) as {
        credentials?: { access_token?: string; oauth_access_token?: string; expires_at?: string | number };
      };
      const accessToken = data.credentials?.access_token ?? data.credentials?.oauth_access_token;
      if (!accessToken) throw new Error('broker_missing_access_token');
      const rawExp = data.credentials?.expires_at;
      const expiresAt =
        typeof rawExp === 'number'
          ? rawExp
          : typeof rawExp === 'string' && !Number.isNaN(Date.parse(rawExp))
            ? Math.floor(Date.parse(rawExp) / 1000)
            : now() + 3600;
      return { accessToken, expiresAt };
    },
    async revoke({ grantId }) {
      const path = config.id === 'nango' ? `/connection/${encodeURIComponent(grantId)}` : `/accounts/${encodeURIComponent(grantId)}`;
      const res = await doFetch(`${base}${path}`, {
        method: 'DELETE',
        headers: authHeaders(),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok && res.status !== 404) throw new Error(`broker_revoke_failed:${res.status}`);
    },
    async health({ tenantId, grantId }) {
      try {
        const tok = await this.getAccessToken({ tenantId, grantId, forceRefresh: false });
        return { ok: true, scopes: [], expiresAt: tok.expiresAt };
      } catch {
        return { ok: false, scopes: [], expiresAt: 0 };
      }
    },
  };
}


/* ==================== C4: production broker registry ==================== */

type ProductionBrokerEnv = Pick<Env, 'DB'> & {
  NANGO_SECRET_KEY?: string;
  NANGO_BASE_URL?: string;
  PIPEDREAM_CLIENT_ID?: string;
  PIPEDREAM_CLIENT_SECRET?: string;
  PIPEDREAM_PROJECT_ID?: string;
  PIPEDREAM_PROJECT_ENVIRONMENT?: string;
  PIPEDREAM_API_BASE?: string;
};

/** Pipedream Connect broker using workspace client-credentials OAuth and project-scoped connected accounts. */
export function createPipedreamAuthBrokerAdapter(config: {
  clientId: string;
  clientSecret: string;
  projectId: string;
  environment?: string;
  apiBase?: string;
  fetchImpl?: typeof fetch;
}): AuthBroker {
  const base = (config.apiBase ?? 'https://api.pipedream.com').replace(/\/+$/, '');
  const projectPath = `${base}/v1/connect/${encodeURIComponent(config.projectId)}`;
  const doFetch = config.fetchImpl ?? fetch;
  const environment = config.environment ?? 'production';
  let serverToken: { token: string; expiresAt: number } | null = null;

  async function serverAccessToken(forceRefresh = false): Promise<{ token: string; expiresAt: number }> {
    if (!forceRefresh && serverToken && serverToken.expiresAt - 60 > now()) return serverToken;
    const res = await doFetch(`${base}/v1/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        grant_type: 'client_credentials',
        client_id: config.clientId,
        client_secret: config.clientSecret,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`pipedream_oauth_failed:${res.status}`);
    const data = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!data.access_token) throw new Error('pipedream_missing_server_token');
    serverToken = { token: data.access_token, expiresAt: now() + Math.max(60, Number(data.expires_in ?? 3600)) };
    return serverToken;
  }

  async function authorizedFetch(path: string, init: RequestInit = {}): Promise<Response> {
    const token = await serverAccessToken();
    return doFetch(path, {
      ...init,
      headers: {
        ...(init.headers as Record<string, string> | undefined),
        authorization: `Bearer ${token.token}`,
        'x-pd-environment': environment,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      signal: init.signal ?? AbortSignal.timeout(10_000),
    });
  }

  return {
    id: 'pipedream',
    async connectUrl({ tenantId, provider, scopes }) {
      const res = await authorizedFetch(`${projectPath}/tokens`, {
        method: 'POST',
        body: JSON.stringify({
          external_user_id: tenantId,
          scopes: scopes ?? [],
        }),
      });
      if (!res.ok) throw new Error(`pipedream_connect_token_failed:${res.status}`);
      const data = (await res.json()) as { connect_link_url?: string };
      if (!data.connect_link_url) throw new Error('pipedream_missing_connect_link');
      const url = new URL(data.connect_link_url);
      if (provider && !url.searchParams.has('app')) url.searchParams.set('app', provider);
      return url.toString();
    },
    async handleCallback() {
      throw new Error('pipedream_connect_callback_requires_connect_webhook');
    },
    async getAccessToken({ grantId }) {
      const res = await authorizedFetch(
        `${projectPath}/accounts/${encodeURIComponent(grantId)}?include_credentials=true`,
        { method: 'GET' },
      );
      if (!res.ok) throw new Error(`pipedream_account_read_failed:${res.status}`);
      const payload = (await res.json()) as {
        data?: { credentials?: Record<string, unknown> };
        credentials?: Record<string, unknown>;
      };
      const credentials = payload.data?.credentials ?? payload.credentials ?? {};
      const token =
        (credentials.oauth_access_token as string | undefined) ??
        (credentials.access_token as string | undefined) ??
        ((credentials.oauth as Record<string, unknown> | undefined)?.access_token as string | undefined);
      if (!token) throw new Error('pipedream_missing_account_access_token');
      const rawExpiry = credentials.expires_at ?? credentials.expires_in;
      const expiresAt =
        typeof rawExpiry === 'number'
          ? rawExpiry > 10_000_000_000
            ? Math.floor(rawExpiry / 1000)
            : rawExpiry > now()
              ? rawExpiry
              : now() + rawExpiry
          : typeof rawExpiry === 'string' && !Number.isNaN(Date.parse(rawExpiry))
            ? Math.floor(Date.parse(rawExpiry) / 1000)
            : now() + 3600;
      return { accessToken: token, expiresAt };
    },
    async revoke({ grantId }) {
      const res = await authorizedFetch(`${projectPath}/accounts/${encodeURIComponent(grantId)}`, { method: 'DELETE' });
      if (!res.ok && res.status !== 404) throw new Error(`pipedream_revoke_failed:${res.status}`);
    },
    async health({ tenantId, grantId }) {
      try {
        const token = await this.getAccessToken({ tenantId, grantId, forceRefresh: false });
        return { ok: true, scopes: [], expiresAt: token.expiresAt };
      } catch {
        return { ok: false, scopes: [], expiresAt: 0 };
      }
    },
  };
}

/**
 * Production AuthBroker registry assembled strictly from configured env secrets.
 * Missing provider credentials mean no broker entry — connector invocation then
 * fails explicitly instead of falling back to a pretend auth path.
 */
export function createProductionAuthBrokerRegistry(
  env: ProductionBrokerEnv,
  options: { fetchImpl?: typeof fetch } = {},
): BrokerRegistry {
  const registry = new Map<BrokerId, AuthBroker>();
  if (env.NANGO_SECRET_KEY) {
    registry.set(
      'nango',
      createHttpOAuthBrokerAdapter({
        id: 'nango',
        apiBase: env.NANGO_BASE_URL ?? 'https://api.nango.dev',
        apiKey: env.NANGO_SECRET_KEY,
        fetchImpl: options.fetchImpl,
      }),
    );
  }
  if (env.PIPEDREAM_CLIENT_ID && env.PIPEDREAM_CLIENT_SECRET && env.PIPEDREAM_PROJECT_ID) {
    registry.set(
      'pipedream',
      createPipedreamAuthBrokerAdapter({
        clientId: env.PIPEDREAM_CLIENT_ID,
        clientSecret: env.PIPEDREAM_CLIENT_SECRET,
        projectId: env.PIPEDREAM_PROJECT_ID,
        environment: env.PIPEDREAM_PROJECT_ENVIRONMENT,
        apiBase: env.PIPEDREAM_API_BASE,
        fetchImpl: options.fetchImpl,
      }),
    );
  }
  return registry;
}

/* ==================== C8: Connector Health -> P6 Events ==================== */

export type ConnectorHealthStatus = 'healthy' | 'degraded' | 'auth_expired' | 'quota_exceeded' | 'unknown';

export async function recordConnectorHealthCheck(
  env: Pick<Env, 'DB'>,
  input: {
    tenantId: string;
    projectId?: string | null;
    bindingId: string;
    ok: boolean;
    authExpired?: boolean;
    quotaExceeded?: boolean;
    errorRate?: number;
    error?: string | null;
  },
): Promise<{ status: ConnectorHealthStatus; eventId: string | null }> {
  let status: ConnectorHealthStatus = 'healthy';
  if (!input.ok) {
    if (input.authExpired) status = 'auth_expired';
    else if (input.quotaExceeded) status = 'quota_exceeded';
    else status = 'degraded';
  }
  const t = now();
  await env.DB.prepare(
    `INSERT INTO connector_health (binding_id, tenant_id, status, error_rate, last_error, last_checked_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(binding_id) DO UPDATE SET
       status = excluded.status, error_rate = excluded.error_rate,
       last_error = excluded.last_error, last_checked_at = excluded.last_checked_at`,
  )
    .bind(input.bindingId, input.tenantId, status, input.errorRate ?? 0, input.error ?? null, t)
    .run();

  let eventId: string | null = null;
  if (status !== 'healthy') {
    const pub = await publishEvent(env, {
      tenantId: input.tenantId,
      projectId: input.projectId ?? undefined,
      source: 'connector',
      eventType: `connector.${status}`,
      trustTier: 'trusted',
      payload: {
        bindingId: input.bindingId,
        status,
        errorRate: input.errorRate ?? 0,
        error: input.error ?? null,
      },
    });
    eventId = pub.event.id;
  }
  return { status, eventId };
}
