/*
 * PTech as an MCP client of a client's EveryApp Gateway — OAuth, never a token.
 *
 *   1. GET  https://<gateway>/.well-known/oauth-authorization-server
 *   2. POST <registration_endpoint>   one Dynamic Client Registration per
 *      (tenant, gateway): a public client with PKCE S256, so there is no
 *      client secret to hold. `{authorization_endpoint, token_endpoint,
 *      registration: {client_id}}` lands in `connectors.definition_json.oauth`.
 *   3. `startNativeOAuth` resolves the provider from that definition
 *      (nativeOAuth.ts `providerFromDefinition`): state, PKCE, vault sealing,
 *      refresh and revocation are the existing ones.
 *   4. The project owner approves on the Gateway's own consent page and can
 *      revoke it there under Your connections → Agents.
 *
 * Tool sync turns `tools/list` into connector operations, one per tool, so
 * grants, the meter, the change policy and the queued-write inbox apply to an
 * app tool exactly as to any other connector: a `write` tool is
 * `write-external` and queues for approval; a `destructive` one never runs
 * without a person's approval.
 *
 * Stored: connector row (no secret), binding (vault-sealed OAuth tokens only),
 * operations. Never stored: an `epat_` token, an app setting, a provider key.
 */
import type { ConnectorOperationDef } from './connectors.ts';
import {
  getNativeOAuthAccessToken,
  nativeOAuthCallbackUrl,
  revokeNativeOAuthBinding,
  startNativeOAuth,
  type DefinitionOAuth,
  type NativeOAuthFetchImpl,
} from './nativeOAuth.ts';
import { now, randomToken, sha256, type Env } from './shared.ts';
import { isGatewayDomain } from './hosting.ts';
import { EVERYAPP_MCP_CHECK } from './everyapp.ts';

type Fetch = NativeOAuthFetchImpl;

const defaultFetch: Fetch = async (url, init) => {
  const res = await fetch(url, init);
  return { status: res.status, text: () => res.text() };
};

/** One connector per (tenant, gateway): `everyapp-<sha256(gatewayDomain)[0..12]>`. */
export async function everyAppConnectorSlug(gatewayDomain: string): Promise<string> {
  return `everyapp-${(await sha256(gatewayDomain.toLowerCase())).slice(0, 12)}`;
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

function sameHttpsHost(url: unknown, host: string): url is string {
  if (typeof url !== 'string') return false;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname.toLowerCase() === host;
  } catch {
    return false;
  }
}

async function getJson(fetchImpl: Fetch, url: string, init: { method: string; headers: Record<string, string>; body?: string }): Promise<{ status: number; body: unknown; text: string }> {
  let res;
  try {
    res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(10_000) });
  } catch {
    return { status: 0, body: null, text: '' };
  }
  const text = await res.text();
  let body: unknown = null;
  try { body = JSON.parse(text); } catch { body = null; }
  return { status: res.status, body, text };
}

export type GatewayOAuthMetadata = DefinitionOAuth & { registration_endpoint: string };

/**
 * The Gateway's authorization server metadata. Every endpoint must be https on
 * the gateway's own host: a metadata document cannot redirect a token away.
 */
export async function discoverGatewayOAuth(gatewayDomain: string, fetchImpl: Fetch = defaultFetch): Promise<Omit<GatewayOAuthMetadata, 'registration'>> {
  const host = gatewayDomain.toLowerCase();
  if (!isGatewayDomain(host)) throw new Error('bad_gateway_domain');
  const { status, body } = await getJson(fetchImpl, `https://${host}/.well-known/oauth-authorization-server`, { method: 'GET', headers: { accept: 'application/json' } });
  if (status !== 200) throw new Error('everyapp_oauth_discovery_failed');
  const meta = obj(body);
  const { authorization_endpoint, token_endpoint, registration_endpoint, revocation_endpoint } = meta;
  if (!sameHttpsHost(authorization_endpoint, host) || !sameHttpsHost(token_endpoint, host) || !sameHttpsHost(registration_endpoint, host)) {
    throw new Error('everyapp_oauth_metadata_untrusted');
  }
  return {
    authorization_endpoint,
    token_endpoint,
    registration_endpoint,
    ...(sameHttpsHost(revocation_endpoint, host) ? { revocation_endpoint } : {}),
  };
}

/**
 * RFC 7591 registration as a public client. A `client_secret` in the answer is
 * ignored and never stored: PKCE is the proof, and the Gateway keeps its keys.
 */
export async function registerGatewayClient(
  registrationEndpoint: string,
  redirectUri: string,
  fetchImpl: Fetch = defaultFetch,
): Promise<{ client_id: string }> {
  const { status, body } = await getJson(fetchImpl, registrationEndpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      client_name: 'PTech Solutions',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  });
  const clientId = obj(body).client_id;
  if (status < 200 || status >= 300 || typeof clientId !== 'string' || !clientId) throw new Error('everyapp_dcr_failed');
  return { client_id: clientId };
}

type ConnectorRow = { id: string; slug: string; base_url: string | null; definition_json: string };

/** The tenant's connector for this gateway, created (with DCR) on first use. */
export async function ensureGatewayConnector(
  env: Env,
  input: { tenantId: string; userId: string; gatewayDomain: string; fetchImpl?: Fetch },
): Promise<{ connectorId: string; slug: string }> {
  const host = input.gatewayDomain.toLowerCase();
  if (!isGatewayDomain(host)) throw new Error('bad_gateway_domain');
  const slug = await everyAppConnectorSlug(host);
  const existing = await env.DB.prepare('SELECT id, slug, base_url, definition_json FROM connectors WHERE tenant_id = ? AND slug = ?')
    .bind(input.tenantId, slug)
    .first<ConnectorRow>();
  let definition: Record<string, unknown> = {};
  try { definition = obj(JSON.parse(existing?.definition_json ?? '{}')); } catch { definition = {}; }
  const registered = typeof obj(obj(definition.oauth).registration).client_id === 'string';
  if (existing && registered) return { connectorId: existing.id, slug };

  const fetchImpl = input.fetchImpl ?? defaultFetch;
  const meta = await discoverGatewayOAuth(host, fetchImpl);
  const registration = await registerGatewayClient(meta.registration_endpoint, nativeOAuthCallbackUrl(env, slug), fetchImpl);
  const operations: ConnectorOperationDef[] = Array.isArray(definition.operations) && definition.operations.length
    ? (definition.operations as ConnectorOperationDef[])
    : [{ name: 'everyapp_tools_list', method: 'POST', pathTemplate: '/mcp', effect: 'read' }];
  const next = {
    ...definition,
    allowedHosts: [host],
    operations,
    everyapp: { gatewayDomain: host },
    oauth: {
      authorization_endpoint: meta.authorization_endpoint,
      token_endpoint: meta.token_endpoint,
      ...(meta.revocation_endpoint ? { revocation_endpoint: meta.revocation_endpoint } : {}),
      registration: { client_id: registration.client_id },
    } satisfies DefinitionOAuth,
  };
  const t = now();
  if (existing) {
    await env.DB.prepare(`UPDATE connectors SET auth_kind = 'oauth_native', base_url = ?, definition_json = ?, status = 'active', updated_at = ? WHERE id = ?`)
      .bind(`https://${host}`, JSON.stringify(next), t, existing.id)
      .run();
    return { connectorId: existing.id, slug };
  }
  const id = randomToken();
  await env.DB.prepare(
    `INSERT INTO connectors (id, tenant_id, slug, name, auth_kind, base_url, definition_json, status, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'oauth_native', ?, ?, 'active', ?, ?, ?)`,
  )
    .bind(id, input.tenantId, slug, `EveryApp gateway ${host}`, `https://${host}`, JSON.stringify(next), input.userId, t, t)
    .run();
  return { connectorId: id, slug };
}

/**
 * Start the consent the project owner gives on the Gateway's own page. One
 * consent per client: the connector is per (tenant, gateway), so every
 * project on that Gateway shares it.
 */
export async function connectGateway(
  env: Env,
  input: { tenantId: string; projectId?: string; userId: string; gatewayDomain: string; returnTo?: string; fetchImpl?: Fetch },
): Promise<{ authorizeUrl: string; connectorId: string; slug: string }> {
  const { connectorId, slug } = await ensureGatewayConnector(env, input);
  const started = await startNativeOAuth(env, {
    tenantId: input.tenantId,
    projectId: input.projectId,
    userId: input.userId,
    provider: slug,
    label: `EveryApp ${input.gatewayDomain}`,
    returnTo: input.returnTo,
  });
  return { authorizeUrl: started.authorizeUrl, connectorId, slug };
}

/** Revoke PTech's grant (locally always; at the Gateway when it lists a revocation endpoint). */
export async function disconnectGateway(env: Env, input: { tenantId: string; bindingId: string; actorId?: string; fetchImpl?: Fetch }) {
  return revokeNativeOAuthBinding(env, input);
}

/* ——————————————————————— tools ——————————————————————— */

export type McpTool = {
  name: string;
  description?: string;
  inputSchema?: unknown;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
  risk?: 'read' | 'write';
  destructive?: boolean;
  app?: string;
  _meta?: Record<string, unknown>;
};

/** An operation for one Gateway tool: the connector engine's shape plus the MCP call it makes. */
export type EveryAppOperation = ConnectorOperationDef & {
  method: 'POST';
  pathTemplate: '/mcp';
  mcpTool: string;
  app: string | null;
  inputSchema?: unknown;
};

/** Above this many tools the Gateway answers in `compact` mode, and so do we. */
export const COMPACT_TOOL_THRESHOLD = 200;

const TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/** A tool's risk: its own word, else the MCP hint; unknown is a write (the safe side). */
export function toolRisk(tool: McpTool): { effect: 'read' | 'write-external'; destructive: boolean } {
  const meta = obj(tool._meta);
  const risk = tool.risk ?? (meta.risk === 'read' || meta.risk === 'write' ? meta.risk : undefined) ?? (tool.annotations?.readOnlyHint === true ? 'read' : 'write');
  const destructive = tool.destructive === true || meta.destructive === true || tool.annotations?.destructiveHint === true;
  return { effect: risk === 'read' && !destructive ? 'read' : 'write-external', destructive };
}

/** Gateway tools → connector operations, one per tool (or the three compact ones above 200). */
export function toolsToOperations(tools: McpTool[]): { operations: EveryAppOperation[]; apps: string[]; compact: boolean } {
  const valid = tools.filter((t) => t && typeof t.name === 'string' && TOOL_NAME.test(t.name));
  const appOf = (t: McpTool): string | null => {
    const fromMeta = obj(t._meta).app;
    if (typeof t.app === 'string') return t.app;
    if (typeof fromMeta === 'string') return fromMeta;
    const i = t.name.indexOf('_');
    return i > 0 ? t.name.slice(0, i) : null;
  };
  const apps = [...new Set(valid.map(appOf).filter((a): a is string => Boolean(a)))].sort();
  if (valid.length > COMPACT_TOOL_THRESHOLD) {
    const op = (name: string, effect: 'read' | 'write-external', destructive = false): EveryAppOperation =>
      ({ name, method: 'POST', pathTemplate: '/mcp', effect, destructive, mcpTool: name, app: null });
    return {
      operations: [op('everyapp_search_tools', 'read'), op('everyapp_call_read', 'read'), op('everyapp_call_write', 'write-external')],
      apps,
      compact: true,
    };
  }
  const seen = new Set<string>();
  const operations: EveryAppOperation[] = [];
  for (const tool of valid) {
    if (seen.has(tool.name)) continue;
    seen.add(tool.name);
    const { effect, destructive } = toolRisk(tool);
    operations.push({
      name: tool.name,
      method: 'POST',
      pathTemplate: '/mcp',
      effect,
      destructive,
      mcpTool: tool.name,
      app: appOf(tool),
      ...(tool.inputSchema !== undefined ? { inputSchema: tool.inputSchema } : {}),
    });
  }
  return { operations, apps, compact: false };
}

/** The JSON-RPC body that calls one Gateway tool through `invokeConnectorOperation`. */
export function everyAppToolCallBody(toolName: string, args: Record<string, unknown> = {}, id: string | number = 1) {
  return { jsonrpc: '2.0', id, method: 'tools/call', params: { name: toolName, arguments: args } };
}

/** A JSON-RPC answer from a plain JSON body or an SSE stream (`data:` lines). */
function rpcResult(text: string): Record<string, unknown> | null {
  const candidates = text.trim().startsWith('{')
    ? [text]
    : text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
  for (const c of candidates.reverse()) {
    try {
      const parsed = obj(JSON.parse(c));
      if (parsed.result || parsed.error) return parsed;
    } catch { /* next */ }
  }
  return null;
}

/** `tools/list` with the binding's OAuth token, following `nextCursor` (at most 20 pages). */
export async function listGatewayTools(env: Env, input: { tenantId: string; bindingId: string; connectorId: string; gatewayDomain: string; fetchImpl?: Fetch }): Promise<McpTool[]> {
  const { accessToken } = await getNativeOAuthAccessToken(env, {
    tenantId: input.tenantId,
    bindingId: input.bindingId,
    connectorId: input.connectorId,
    fetchImpl: input.fetchImpl,
  });
  const fetchImpl = input.fetchImpl ?? defaultFetch;
  const tools: McpTool[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page += 1) {
    const res = await fetchImpl(`https://${input.gatewayDomain}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: `list-${page}`, method: 'tools/list', params: cursor ? { cursor } : {} }),
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null);
    if (!res) throw new Error('everyapp_mcp_unreachable');
    if (res.status === 401 || res.status === 403) throw new Error('everyapp_mcp_reconnect');
    if (res.status >= 400) throw new Error('everyapp_mcp_failed');
    const rpc = rpcResult((await res.text()).replaceAll(accessToken, '[token]'));
    const result = obj(rpc?.result);
    if (!rpc || rpc.error) throw new Error('everyapp_mcp_failed');
    for (const t of Array.isArray(result.tools) ? result.tools : []) tools.push(t as McpTool);
    cursor = typeof result.nextCursor === 'string' && result.nextCursor ? result.nextCursor : undefined;
    if (!cursor) break;
  }
  return tools;
}

export type ToolSyncResult = { connectorId: string; toolCount: number; apps: string[]; compact: boolean; operations: EveryAppOperation[] };

/**
 * Re-read the Gateway's tools into the connector's operations, and record the
 * count as the project's `everyapp-mcp` check. A revoked or expired grant is
 * recorded too, so onboarding says "reconnect" instead of guessing.
 */
export async function syncEveryAppTools(
  env: Env,
  input: { tenantId: string; connectorId: string; bindingId: string; projectId?: string | null; fetchImpl?: Fetch },
): Promise<ToolSyncResult> {
  const connector = await env.DB.prepare('SELECT id, slug, base_url, definition_json FROM connectors WHERE id = ? AND tenant_id = ?')
    .bind(input.connectorId, input.tenantId)
    .first<ConnectorRow>();
  if (!connector) throw new Error('connector_not_found');
  const definition = obj(JSON.parse(connector.definition_json || '{}'));
  const gatewayDomain = String(obj(definition.everyapp).gatewayDomain ?? '');
  if (!isGatewayDomain(gatewayDomain)) throw new Error('not_everyapp_connector');
  const record = async (ok: 0 | 1, detail: Record<string, unknown>) => {
    if (!input.projectId) return;
    await env.DB.prepare(
      `INSERT INTO project_integration_checks (project_id, integration, ok, detail, checked_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(project_id, integration) DO UPDATE SET ok = excluded.ok, detail = excluded.detail, checked_at = excluded.checked_at`,
    ).bind(input.projectId, EVERYAPP_MCP_CHECK, ok, JSON.stringify(detail), now()).run();
  };
  let tools: McpTool[];
  try {
    tools = await listGatewayTools(env, { ...input, gatewayDomain });
  } catch (err) {
    const code = err instanceof Error ? err.message : 'everyapp_mcp_failed';
    const revoked = code === 'everyapp_mcp_reconnect' || /oauth_binding_not_active|oauth_token_exchange_failed/.test(code);
    await record(0, { revoked, error: revoked ? 'everyapp_mcp_reconnect' : 'everyapp_mcp_failed' });
    throw new Error(revoked ? 'everyapp_mcp_reconnect' : code);
  }
  const { operations, apps, compact } = toolsToOperations(tools);
  const next = { ...definition, operations: operations.length ? operations : [{ name: 'everyapp_tools_list', method: 'POST', pathTemplate: '/mcp', effect: 'read' }] };
  await env.DB.prepare('UPDATE connectors SET definition_json = ?, updated_at = ? WHERE id = ?').bind(JSON.stringify(next), now(), connector.id).run();
  await record(1, { toolCount: compact ? tools.length : operations.length, apps, compact, gatewayDomain });
  return { connectorId: connector.id, toolCount: compact ? tools.length : operations.length, apps, compact, operations };
}

/** Sync for one project: its tenant's connector for the project's gateway and the newest active binding. */
export async function syncEveryAppToolsForProject(
  env: Env,
  input: { tenantId: string; projectId: string; gatewayDomain: string; fetchImpl?: Fetch },
): Promise<ToolSyncResult> {
  const slug = await everyAppConnectorSlug(input.gatewayDomain);
  const connector = await env.DB.prepare('SELECT id FROM connectors WHERE tenant_id = ? AND slug = ?').bind(input.tenantId, slug).first<{ id: string }>();
  if (!connector) throw new Error('everyapp_not_connected');
  const binding = await env.DB.prepare(
    `SELECT id FROM connector_bindings WHERE tenant_id = ? AND connector_id = ? AND status = 'active'
      ORDER BY (project_id = ?) DESC, created_at DESC LIMIT 1`,
  ).bind(input.tenantId, connector.id, input.projectId).first<{ id: string }>();
  if (!binding) throw new Error('everyapp_not_connected');
  return syncEveryAppTools(env, { tenantId: input.tenantId, connectorId: connector.id, bindingId: binding.id, projectId: input.projectId, fetchImpl: input.fetchImpl });
}
