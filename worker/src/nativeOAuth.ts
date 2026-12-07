/*
 * Generic native OAuth2 hub for the declarative connector engine.
 *
 * The provider catalog is data-only. Flow state and tokens are vault-sealed:
 * state is self-contained and authenticated across Worker isolates, while D1
 * connector bindings only ever carry ciphertext. Provider client secrets stay
 * in Worker secrets and are never returned by the control-plane API.
 */
import {
  encoder,
  now,
  oauthCallbackBase,
  randomToken,
  toBase64Url,
  type Env,
} from './shared.ts';
import { openSecret, sealSecret } from './vault.ts';
import { appendJournal } from './changePolicy.ts';

export type NativeOAuthEnvKey =
  | 'OAUTH_GOOGLE_CLIENT_ID'
  | 'OAUTH_GOOGLE_CLIENT_SECRET'
  | 'OAUTH_SLACK_CLIENT_ID'
  | 'OAUTH_SLACK_CLIENT_SECRET'
  | 'OAUTH_NOTION_CLIENT_ID'
  | 'OAUTH_NOTION_CLIENT_SECRET'
  | 'OAUTH_STRIPE_CLIENT_ID'
  | 'OAUTH_STRIPE_CLIENT_SECRET'
  | 'OAUTH_LINEAR_CLIENT_ID'
  | 'OAUTH_LINEAR_CLIENT_SECRET'
  | 'OAUTH_HUBSPOT_CLIENT_ID'
  | 'OAUTH_HUBSPOT_CLIENT_SECRET'
  | 'OAUTH_SHOPIFY_CLIENT_ID'
  | 'OAUTH_SHOPIFY_CLIENT_SECRET'
  | 'OAUTH_AIRTABLE_CLIENT_ID'
  | 'OAUTH_AIRTABLE_CLIENT_SECRET'
  | 'OAUTH_CALENDLY_CLIENT_ID'
  | 'OAUTH_CALENDLY_CLIENT_SECRET'
  | 'OAUTH_DISCORD_CLIENT_ID'
  | 'OAUTH_DISCORD_CLIENT_SECRET';

export interface NativeOAuthProvider {
  slug: string;
  name: string;
  tier: 1 | 2;
  authorizeUrl: string;
  tokenUrl: string;
  revokeUrl?: string;
  defaultScopes: string[];
  scopeSeparator: ' ' | ',';
  pkce: boolean;
  /** 'none' is a public client (RFC 7591 DCR + PKCE): only client_id is sent. */
  tokenAuthMethod: 'body' | 'basic' | 'none';
  extraAuthorizeParams?: Record<string, string>;
  requiresShopDomain?: boolean;
  allowedHosts: string[];
  baseUrl: string;
  clientIdEnv: NativeOAuthEnvKey;
  clientSecretEnv: NativeOAuthEnvKey;
  /** Token endpoint payload encoding. Almost every provider uses form encoding. */
  tokenBodyFormat?: 'form' | 'json';
  /** OAuth2's response_type=code is default; Shopify's admin authorize endpoint does not use it. */
  includeResponseType?: boolean;
  /** Standard code exchanges send grant_type and redirect_uri; Shopify's admin token endpoint does not. */
  includeGrantType?: boolean;
  includeRedirectUri?: boolean;
}

export const NATIVE_OAUTH_PROVIDERS: readonly NativeOAuthProvider[] = [
  {
    slug: 'google',
    name: 'Google',
    tier: 1,
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    revokeUrl: 'https://oauth2.googleapis.com/revoke',
    defaultScopes: [
      'openid',
      'email',
      'https://www.googleapis.com/auth/spreadsheets',
      'https://www.googleapis.com/auth/calendar.events',
      'https://www.googleapis.com/auth/drive.file',
      'https://www.googleapis.com/auth/analytics.readonly',
      'https://www.googleapis.com/auth/webmasters.readonly',
    ],
    scopeSeparator: ' ',
    pkce: true,
    tokenAuthMethod: 'body',
    extraAuthorizeParams: { access_type: 'offline', prompt: 'consent' },
    allowedHosts: ['www.googleapis.com'],
    baseUrl: 'https://www.googleapis.com',
    clientIdEnv: 'OAUTH_GOOGLE_CLIENT_ID',
    clientSecretEnv: 'OAUTH_GOOGLE_CLIENT_SECRET',
  },
  {
    slug: 'slack',
    name: 'Slack',
    tier: 1,
    authorizeUrl: 'https://slack.com/oauth/v2/authorize',
    tokenUrl: 'https://slack.com/api/oauth.v2.access',
    revokeUrl: 'https://slack.com/api/auth.revoke',
    defaultScopes: ['channels:read', 'chat:write'],
    scopeSeparator: ',',
    pkce: false,
    tokenAuthMethod: 'body',
    allowedHosts: ['slack.com'],
    baseUrl: 'https://slack.com/api',
    clientIdEnv: 'OAUTH_SLACK_CLIENT_ID',
    clientSecretEnv: 'OAUTH_SLACK_CLIENT_SECRET',
  },
  {
    slug: 'notion',
    name: 'Notion',
    tier: 1,
    authorizeUrl: 'https://api.notion.com/v1/oauth/authorize',
    tokenUrl: 'https://api.notion.com/v1/oauth/token',
    defaultScopes: [],
    scopeSeparator: ' ',
    pkce: false,
    tokenAuthMethod: 'basic',
    tokenBodyFormat: 'json',
    extraAuthorizeParams: { owner: 'user' },
    allowedHosts: ['api.notion.com'],
    baseUrl: 'https://api.notion.com/v1',
    clientIdEnv: 'OAUTH_NOTION_CLIENT_ID',
    clientSecretEnv: 'OAUTH_NOTION_CLIENT_SECRET',
  },
  {
    slug: 'stripe',
    name: 'Stripe',
    tier: 1,
    authorizeUrl: 'https://connect.stripe.com/oauth/authorize',
    tokenUrl: 'https://connect.stripe.com/oauth/token',
    revokeUrl: 'https://connect.stripe.com/oauth/deauthorize',
    defaultScopes: ['read_only'],
    scopeSeparator: ' ',
    pkce: false,
    tokenAuthMethod: 'body',
    allowedHosts: ['api.stripe.com'],
    baseUrl: 'https://api.stripe.com',
    clientIdEnv: 'OAUTH_STRIPE_CLIENT_ID',
    clientSecretEnv: 'OAUTH_STRIPE_CLIENT_SECRET',
  },
  {
    slug: 'linear',
    name: 'Linear',
    tier: 1,
    authorizeUrl: 'https://linear.app/oauth/authorize',
    tokenUrl: 'https://api.linear.app/oauth/token',
    revokeUrl: 'https://api.linear.app/oauth/revoke',
    defaultScopes: ['read', 'write'],
    scopeSeparator: ',',
    pkce: true,
    tokenAuthMethod: 'body',
    allowedHosts: ['api.linear.app'],
    baseUrl: 'https://api.linear.app',
    clientIdEnv: 'OAUTH_LINEAR_CLIENT_ID',
    clientSecretEnv: 'OAUTH_LINEAR_CLIENT_SECRET',
  },
  {
    slug: 'hubspot',
    name: 'HubSpot',
    tier: 2,
    authorizeUrl: 'https://app.hubspot.com/oauth/authorize',
    tokenUrl: 'https://api.hubapi.com/oauth/v3/token',
    defaultScopes: ['crm.objects.contacts.read', 'crm.objects.companies.read'],
    scopeSeparator: ' ',
    pkce: false,
    tokenAuthMethod: 'body',
    allowedHosts: ['api.hubapi.com'],
    baseUrl: 'https://api.hubapi.com',
    clientIdEnv: 'OAUTH_HUBSPOT_CLIENT_ID',
    clientSecretEnv: 'OAUTH_HUBSPOT_CLIENT_SECRET',
  },
  {
    slug: 'shopify',
    name: 'Shopify',
    tier: 2,
    authorizeUrl: 'https://{shop}/admin/oauth/authorize',
    tokenUrl: 'https://{shop}/admin/oauth/access_token',
    defaultScopes: ['read_products', 'write_products'],
    scopeSeparator: ',',
    pkce: false,
    tokenAuthMethod: 'body',
    tokenBodyFormat: 'json',
    includeResponseType: false,
    includeGrantType: false,
    includeRedirectUri: false,
    requiresShopDomain: true,
    allowedHosts: ['{shop}'],
    baseUrl: 'https://{shop}/admin/api/2026-01',
    clientIdEnv: 'OAUTH_SHOPIFY_CLIENT_ID',
    clientSecretEnv: 'OAUTH_SHOPIFY_CLIENT_SECRET',
  },
  {
    slug: 'airtable',
    name: 'Airtable',
    tier: 2,
    authorizeUrl: 'https://airtable.com/oauth2/v1/authorize',
    tokenUrl: 'https://airtable.com/oauth2/v1/token',
    defaultScopes: ['data.records:read', 'data.records:write', 'schema.bases:read'],
    scopeSeparator: ' ',
    pkce: true,
    tokenAuthMethod: 'basic',
    allowedHosts: ['api.airtable.com'],
    baseUrl: 'https://api.airtable.com/v0',
    clientIdEnv: 'OAUTH_AIRTABLE_CLIENT_ID',
    clientSecretEnv: 'OAUTH_AIRTABLE_CLIENT_SECRET',
  },
  {
    slug: 'calendly',
    name: 'Calendly',
    tier: 2,
    authorizeUrl: 'https://auth.calendly.com/oauth/authorize',
    tokenUrl: 'https://auth.calendly.com/oauth/token',
    defaultScopes: [],
    scopeSeparator: ' ',
    pkce: true,
    tokenAuthMethod: 'basic',
    allowedHosts: ['api.calendly.com'],
    baseUrl: 'https://api.calendly.com',
    clientIdEnv: 'OAUTH_CALENDLY_CLIENT_ID',
    clientSecretEnv: 'OAUTH_CALENDLY_CLIENT_SECRET',
  },
  {
    slug: 'discord',
    name: 'Discord',
    tier: 2,
    authorizeUrl: 'https://discord.com/oauth2/authorize',
    tokenUrl: 'https://discord.com/api/oauth2/token',
    revokeUrl: 'https://discord.com/api/oauth2/token/revoke',
    defaultScopes: ['identify', 'guilds'],
    scopeSeparator: ' ',
    pkce: false,
    tokenAuthMethod: 'body',
    allowedHosts: ['discord.com'],
    baseUrl: 'https://discord.com/api',
    clientIdEnv: 'OAUTH_DISCORD_CLIENT_ID',
    clientSecretEnv: 'OAUTH_DISCORD_CLIENT_SECRET',
  },
] as const;

const SHOP_DOMAIN = /^[a-z0-9][a-z0-9-]{0,61}\.myshopify\.com$/i;
const STATE_TTL_SECONDS = 900;
const REFRESH_SKEW_SECONDS = 60;

export interface NativeOAuthFetchResponse {
  status: number;
  text(): Promise<string>;
}

export type NativeOAuthFetchImpl = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<NativeOAuthFetchResponse>;

interface ProviderCredentials {
  clientId: string;
  clientSecret: string;
}

interface OAuthState {
  tenantId: string;
  projectId?: string;
  userId: string;
  provider: string;
  label?: string;
  shop?: string;
  scopes: string[];
  codeVerifier?: string;
  returnTo?: string;
  exp: number;
  nonce: string;
}

interface TokenPayload {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number | null;
  scopes: string[];
  accountLabel?: string;
  raw: Record<string, unknown>;
}

interface BindingRow {
  id: string;
  tenant_id: string;
  project_id: string | null;
  connector_id: string;
  label: string;
  auth_broker: string;
  broker_grant_id: string | null;
  secrets_json: string;
  config_json: string;
  status: string;
}

function providerBySlug(slug: string): NativeOAuthProvider | null {
  return NATIVE_OAUTH_PROVIDERS.find((provider) => provider.slug === slug) ?? null;
}

function requireProvider(slug: string): NativeOAuthProvider {
  const provider = providerBySlug(slug);
  if (!provider) throw new Error('unknown_oauth_provider');
  return provider;
}

function credentials(env: Env, provider: NativeOAuthProvider): ProviderCredentials | null {
  const clientId = env[provider.clientIdEnv]?.trim();
  const clientSecret = env[provider.clientSecretEnv]?.trim();
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

function requireCredentials(env: Env, provider: NativeOAuthProvider): ProviderCredentials {
  const configured = credentials(env, provider);
  if (!configured) throw new Error('oauth_provider_not_configured');
  return configured;
}

/**
 * OAuth metadata a tenant connector carries in `definition_json.oauth`: an
 * authorization server it registered with by Dynamic Client Registration
 * (an EveryApp Gateway's `/oauth/register`). A public client: there is no
 * client secret to keep, so none is stored.
 */
export interface DefinitionOAuth {
  authorization_endpoint: string;
  token_endpoint: string;
  revocation_endpoint?: string;
  registration: { client_id: string };
  scopes?: string[];
}

const isHttps = (value: unknown): value is string => {
  if (typeof value !== 'string') return false;
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
};

/**
 * The provider a connector's own definition describes, or null when it holds
 * no usable OAuth block. Every endpoint must be https and on one of the
 * connector's `allowedHosts`, so a definition cannot send a token elsewhere.
 */
export function providerFromDefinition(
  slug: string,
  name: string,
  baseUrl: string,
  definition: Record<string, unknown>,
): { provider: NativeOAuthProvider; creds: ProviderCredentials } | null {
  const oauth = definition.oauth as Partial<DefinitionOAuth> | undefined;
  const hosts = Array.isArray(definition.allowedHosts)
    ? definition.allowedHosts.filter((h): h is string => typeof h === 'string').map((h) => h.toLowerCase())
    : [];
  const clientId = oauth?.registration?.client_id;
  if (!oauth || typeof clientId !== 'string' || !clientId || !hosts.length) return null;
  const endpoints = [oauth.authorization_endpoint, oauth.token_endpoint, ...(oauth.revocation_endpoint ? [oauth.revocation_endpoint] : [])];
  if (!endpoints.every((url) => isHttps(url) && hosts.includes(new URL(url).hostname.toLowerCase()))) return null;
  return {
    provider: {
      slug,
      name,
      tier: 2,
      authorizeUrl: oauth.authorization_endpoint!,
      tokenUrl: oauth.token_endpoint!,
      ...(oauth.revocation_endpoint ? { revokeUrl: oauth.revocation_endpoint } : {}),
      defaultScopes: Array.isArray(oauth.scopes) ? oauth.scopes.filter((x): x is string => typeof x === 'string') : [],
      scopeSeparator: ' ',
      pkce: true,
      tokenAuthMethod: 'none',
      allowedHosts: hosts,
      baseUrl,
      clientIdEnv: 'OAUTH_GOOGLE_CLIENT_ID', // unused for a definition provider
      clientSecretEnv: 'OAUTH_GOOGLE_CLIENT_SECRET', // unused for a definition provider
    },
    creds: { clientId, clientSecret: '' },
  };
}

/**
 * A provider by slug: the static catalog first, else a tenant connector whose
 * definition carries OAuth metadata (`providerFromDefinition`). One OAuth
 * implementation either way: state, PKCE, vault sealing, refresh, revocation.
 */
async function resolveProvider(
  env: Env,
  slug: string,
  scope: { tenantId?: string; connectorId?: string },
): Promise<{ provider: NativeOAuthProvider; creds: ProviderCredentials }> {
  const fixed = providerBySlug(slug);
  if (fixed) return { provider: fixed, creds: requireCredentials(env, fixed) };
  const row = scope.connectorId
    ? await firstRow(env, `SELECT slug, name, base_url, definition_json FROM connectors WHERE id = ?`, [scope.connectorId])
    : scope.tenantId
      ? await firstRow(env, `SELECT slug, name, base_url, definition_json FROM connectors WHERE tenant_id = ? AND slug = ?`, [scope.tenantId, slug])
      : null;
  if (!row || row.slug !== slug) throw new Error('unknown_oauth_provider');
  const resolved = providerFromDefinition(slug, String(row.name ?? slug), String(row.base_url ?? ''), jsonObject(String(row.definition_json ?? '{}')));
  if (!resolved) throw new Error('unknown_oauth_provider');
  return resolved;
}

export function nativeOAuthCallbackUrl(env: Env, provider: NativeOAuthProvider | string): string {
  const slug = typeof provider === 'string' ? provider : provider.slug;
  return `${oauthCallbackBase(env)}/api/factory/oauth/${slug}/callback`;
}

function normalizeShop(provider: NativeOAuthProvider, shop: string | undefined): string | undefined {
  if (!provider.requiresShopDomain) return shop?.trim() || undefined;
  const normalized = (shop ?? '').trim().toLowerCase();
  if (!SHOP_DOMAIN.test(normalized)) throw new Error('invalid_shop_domain');
  return normalized;
}

function interpolate(template: string, shop: string | undefined): string {
  return template.replaceAll('{shop}', shop ?? '');
}

function resolvedUrl(template: string, shop: string | undefined): string {
  const url = interpolate(template, shop);
  try {
    return new URL(url).toString().replace(/\/+$/, '');
  } catch {
    throw new Error('invalid_oauth_provider_url');
  }
}

function resolvedAllowedHosts(provider: NativeOAuthProvider, shop: string | undefined): string[] {
  return provider.allowedHosts.map((host) => interpolate(host, shop).toLowerCase()).filter(Boolean);
}

function jsonObject(raw: string | null | undefined): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw ?? '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

async function firstRow(
  env: Env,
  sql: string,
  params: (string | number | null)[],
): Promise<Record<string, unknown> | null> {
  return (await env.DB.prepare(sql).bind(...params).first()) as Record<string, unknown> | null;
}

async function pkceChallenge(): Promise<{ verifier: string; challenge: string }> {
  const verifier = randomToken();
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(verifier));
  return { verifier, challenge: toBase64Url(new Uint8Array(digest)) };
}

/** Public provider catalog for the control plane. Client secrets are deliberately absent. */
export function listNativeOAuthProviders(env: Env): Array<{
  slug: string;
  name: string;
  tier: 1 | 2;
  configured: boolean;
  callbackUrl: string;
  defaultScopes: string[];
  requiresShopDomain: boolean;
}> {
  return NATIVE_OAUTH_PROVIDERS.map((provider) => ({
    slug: provider.slug,
    name: provider.name,
    tier: provider.tier,
    configured: credentials(env, provider) !== null,
    callbackUrl: nativeOAuthCallbackUrl(env, provider),
    defaultScopes: [...provider.defaultScopes],
    requiresShopDomain: provider.requiresShopDomain === true,
  }));
}

export async function startNativeOAuth(
  env: Env,
  input: {
    tenantId: string;
    projectId?: string;
    userId: string;
    provider: string;
    label?: string;
    shop?: string;
    scopes?: string[];
    returnTo?: string;
  },
): Promise<{ authorizeUrl: string; callbackUrl: string; provider: string }> {
  const { provider, creds } = await resolveProvider(env, input.provider, { tenantId: input.tenantId });
  const shop = normalizeShop(provider, input.shop);
  const scopes = (input.scopes?.length ? input.scopes : provider.defaultScopes).map((scope) => scope.trim()).filter(Boolean);
  const pkce = provider.pkce ? await pkceChallenge() : null;
  const state: OAuthState = {
    tenantId: input.tenantId,
    projectId: input.projectId,
    userId: input.userId,
    provider: provider.slug,
    label: input.label,
    shop,
    scopes,
    codeVerifier: pkce?.verifier,
    returnTo: input.returnTo,
    exp: now() + STATE_TTL_SECONDS,
    nonce: randomToken(),
  };
  const sealedState = await sealSecret(env, 'oauth-token', 'oauth-state', provider.slug, JSON.stringify(state));
  const callbackUrl = nativeOAuthCallbackUrl(env, provider);
  const authorize = new URL(resolvedUrl(provider.authorizeUrl, shop));
  for (const [key, value] of Object.entries(provider.extraAuthorizeParams ?? {})) {
    authorize.searchParams.set(key, value);
  }
  if (provider.includeResponseType !== false) authorize.searchParams.set('response_type', 'code');
  authorize.searchParams.set('client_id', creds.clientId);
  authorize.searchParams.set('redirect_uri', callbackUrl);
  if (scopes.length > 0) authorize.searchParams.set('scope', scopes.join(provider.scopeSeparator));
  authorize.searchParams.set('state', sealedState);
  if (pkce) {
    authorize.searchParams.set('code_challenge', pkce.challenge);
    authorize.searchParams.set('code_challenge_method', 'S256');
  }
  return { authorizeUrl: authorize.toString(), callbackUrl, provider: provider.slug };
}

const defaultFetch: NativeOAuthFetchImpl = async (url, init) => {
  const response = await fetch(url, init);
  return { status: response.status, text: () => response.text() };
};

function formBody(values: Record<string, string | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) params.set(key, value);
  }
  return params.toString();
}

function authHeaders(provider: NativeOAuthProvider, creds: ProviderCredentials): Record<string, string> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (provider.tokenAuthMethod === 'basic') {
    headers.authorization = `Basic ${btoa(`${creds.clientId}:${creds.clientSecret}`)}`;
  }
  return headers;
}

function tokenAuthFields(
  provider: NativeOAuthProvider,
  creds: ProviderCredentials,
): Record<string, string | undefined> {
  return provider.tokenAuthMethod === 'body'
    ? { client_id: creds.clientId, client_secret: creds.clientSecret }
    : { client_id: creds.clientId };
  // 'basic' sends the secret in the header; 'none' (a public client) has no secret.
}

async function tokenRequest(
  provider: NativeOAuthProvider,
  creds: ProviderCredentials,
  shop: string | undefined,
  fields: Record<string, string | undefined>,
  fetchImpl?: NativeOAuthFetchImpl,
): Promise<Record<string, unknown>> {
  const url = resolvedUrl(provider.tokenUrl, shop);
  const headers = authHeaders(provider, creds);
  const merged = { ...tokenAuthFields(provider, creds), ...fields };
  let body: string;
  if (provider.tokenBodyFormat === 'json') {
    headers['content-type'] = 'application/json';
    const obj: Record<string, string> = {};
    for (const [key, value] of Object.entries(merged)) if (value !== undefined) obj[key] = value;
    body = JSON.stringify(obj);
  } else {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    body = formBody(merged);
  }
  const impl = fetchImpl ?? defaultFetch;
  let response: NativeOAuthFetchResponse;
  try {
    response = await impl(url, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new Error('oauth_token_exchange_failed');
  }
  const text = await response.text();
  if (response.status >= 400) throw new Error('oauth_token_exchange_failed');
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error('oauth_token_exchange_failed');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('oauth_token_exchange_failed');
  }
  return payload as Record<string, unknown>;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

function parseTokenPayload(provider: NativeOAuthProvider, payload: Record<string, unknown>, fallbackScopes: string[]): TokenPayload {
  if (provider.slug === 'slack' && payload.ok === false) throw new Error('oauth_token_exchange_failed');
  const authedUser = payload.authed_user && typeof payload.authed_user === 'object' && !Array.isArray(payload.authed_user)
    ? (payload.authed_user as Record<string, unknown>)
    : null;
  const accessToken = (authedUser ? stringValue(authedUser.access_token) : undefined) ?? stringValue(payload.access_token);
  if (!accessToken) throw new Error('oauth_token_exchange_failed');
  const refreshToken = stringValue(payload.refresh_token);
  const expiresIn = numberValue(payload.expires_in);
  const scopeText = (authedUser ? stringValue(authedUser.scope) : undefined) ?? stringValue(payload.scope);
  const scopes = scopeText
    ? scopeText.split(/[,\s]+/).map((scope) => scope.trim()).filter(Boolean)
    : fallbackScopes;
  const team = payload.team && typeof payload.team === 'object' && !Array.isArray(payload.team)
    ? (payload.team as Record<string, unknown>)
    : null;
  const accountLabel =
    stringValue(payload.account_label) ??
    stringValue(payload.workspace_name) ??
    stringValue(payload.stripe_user_id) ??
    (team ? stringValue(team.name) : undefined) ??
    stringValue(payload.enterprise_id);
  return {
    accessToken,
    refreshToken,
    expiresAt: expiresIn !== undefined ? now() + Math.max(0, Math.floor(expiresIn)) : null,
    scopes,
    accountLabel,
    raw: payload,
  };
}

async function openOAuthState(env: Env, providerSlug: string, sealedState: string): Promise<OAuthState> {
  let plaintext: string;
  try {
    plaintext = (await openSecret(env, 'oauth-token', 'oauth-state', providerSlug, sealedState)).plaintext;
  } catch {
    throw new Error('invalid_oauth_state');
  }
  let state: OAuthState;
  try {
    state = JSON.parse(plaintext) as OAuthState;
  } catch {
    throw new Error('invalid_oauth_state');
  }
  if (
    typeof state.tenantId !== 'string' ||
    typeof state.userId !== 'string' ||
    typeof state.provider !== 'string' ||
    !Array.isArray(state.scopes) ||
    typeof state.exp !== 'number' ||
    typeof state.nonce !== 'string'
  ) {
    throw new Error('invalid_oauth_state');
  }
  if (state.provider !== providerSlug) throw new Error('oauth_state_provider_mismatch');
  if (state.exp < now()) throw new Error('expired_oauth_state');
  if (state.shop) {
    const provider = requireProvider(providerSlug);
    normalizeShop(provider, state.shop);
  }
  return state;
}

function nativeConnectorDefinition(provider: NativeOAuthProvider, shop: string | undefined): {
  allowedHosts: string[];
  operations: Array<{ name: string; method: 'GET'; pathTemplate: string; effect: 'read' }>;
} {
  return {
    allowedHosts: resolvedAllowedHosts(provider, shop),
    operations: [{ name: 'request', method: 'GET', pathTemplate: '/', effect: 'read' }],
  };
}

async function ensureNativeConnector(
  env: Env,
  provider: NativeOAuthProvider,
  tenantId: string,
  shop: string | undefined,
  userId: string,
): Promise<string> {
  const existing = await firstRow(
    env,
    `SELECT id, auth_kind, base_url, definition_json FROM connectors WHERE tenant_id = ? AND slug = ?`,
    [tenantId, provider.slug],
  );
  const baseUrl = resolvedUrl(provider.baseUrl, shop);
  const t = now();
  if (existing?.id) {
    const connectorId = String(existing.id);
    const definition = jsonObject(String(existing.definition_json ?? '{}'));
    const existingHosts = Array.isArray(definition.allowedHosts)
      ? definition.allowedHosts.filter((host): host is string => typeof host === 'string')
      : [];
    const allowedHosts = [...new Set([...existingHosts, ...resolvedAllowedHosts(provider, shop)])];
    let existingBaseHost = '';
    try {
      existingBaseHost = new URL(String(existing.base_url ?? '')).hostname.toLowerCase();
    } catch {
      existingBaseHost = '';
    }
    const needsRepair =
      existing.auth_kind !== 'oauth_native' ||
      !existing.base_url ||
      !allowedHosts.includes(existingBaseHost) ||
      allowedHosts.length !== existingHosts.length;
    if (needsRepair) {
      await env.DB.prepare(
        `UPDATE connectors
            SET auth_kind = 'oauth_native', base_url = ?, definition_json = ?, status = 'active', updated_at = ?
          WHERE id = ? AND tenant_id = ?`,
      )
        .bind(
          allowedHosts.includes(existingBaseHost) ? String(existing.base_url) : baseUrl,
          JSON.stringify({ ...definition, allowedHosts }),
          t,
          connectorId,
          tenantId,
        )
        .run();
    }
    return connectorId;
  }
  const id = randomToken();
  await env.DB.prepare(
    `INSERT INTO connectors (id, tenant_id, slug, name, auth_kind, base_url, definition_json, status, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'oauth_native', ?, ?, 'active', ?, ?, ?)`,
  )
    .bind(
      id,
      tenantId,
      provider.slug,
      provider.name,
      baseUrl,
      JSON.stringify(nativeConnectorDefinition(provider, shop)),
      userId,
      t,
      t,
    )
    .run();
  return id;
}

async function sealBindingSecrets(
  env: Env,
  tenantId: string,
  connectorId: string,
  token: TokenPayload,
): Promise<Record<string, string>> {
  const secrets: Record<string, string> = {
    access_token: await sealSecret(env, 'oauth-token', tenantId, `${connectorId}:access_token`, token.accessToken),
  };
  if (token.refreshToken) {
    secrets.refresh_token = await sealSecret(env, 'oauth-token', tenantId, `${connectorId}:refresh_token`, token.refreshToken);
  }
  return secrets;
}

function bindingConfig(
  provider: NativeOAuthProvider,
  state: OAuthState,
  token: TokenPayload,
): Record<string, unknown> {
  return {
    provider: provider.slug,
    scopes: token.scopes,
    expiresAt: token.expiresAt,
    shop: state.shop ?? null,
    accountLabel: token.accountLabel ?? state.label ?? null,
  };
}

export async function completeNativeOAuthCallback(
  env: Env,
  input: { provider: string; code: string; state: string; fetchImpl?: NativeOAuthFetchImpl },
): Promise<{ tenantId: string; connectorId: string; bindingId: string; provider: string; returnTo?: string }> {
  if (!input.code) throw new Error('missing_oauth_code');
  const state = await openOAuthState(env, input.provider, input.state);
  const { provider, creds } = await resolveProvider(env, input.provider, { tenantId: state.tenantId });
  const callbackUrl = nativeOAuthCallbackUrl(env, provider);
  const exchangeFields: Record<string, string | undefined> = {
    grant_type: provider.includeGrantType === false ? undefined : 'authorization_code',
    code: input.code,
    redirect_uri: provider.includeRedirectUri === false ? undefined : callbackUrl,
    code_verifier: state.codeVerifier,
  };
  const payload = await tokenRequest(
    provider,
    creds,
    state.shop,
    exchangeFields,
    input.fetchImpl,
  );
  const token = parseTokenPayload(provider, payload, state.scopes);
  const connectorId = await ensureNativeConnector(env, provider, state.tenantId, state.shop, state.userId);
  const secrets = await sealBindingSecrets(env, state.tenantId, connectorId, token);
  const config = bindingConfig(provider, state, token);
  const t = now();

  const existing = (await firstRow(
    env,
    `SELECT * FROM connector_bindings
      WHERE tenant_id = ? AND connector_id = ? AND COALESCE(project_id, '') = COALESCE(?, '')
      ORDER BY created_at DESC LIMIT 1`,
    [state.tenantId, connectorId, state.projectId ?? null],
  )) as BindingRow | null;

  let bindingId: string;
  if (existing) {
    bindingId = existing.id;
    await env.DB.prepare(
      `UPDATE connector_bindings
          SET label = ?, auth_broker = 'vault', secrets_json = ?, config_json = ?, status = 'active', updated_at = ?
        WHERE id = ? AND tenant_id = ?`,
    )
      .bind(state.label ?? existing.label, JSON.stringify(secrets), JSON.stringify(config), t, bindingId, state.tenantId)
      .run();
  } else {
    bindingId = randomToken();
    await env.DB.prepare(
      `INSERT INTO connector_bindings
         (id, tenant_id, project_id, connector_id, label, auth_broker, broker_grant_id,
          secrets_json, config_json, webhook_secret_enc, status, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'vault', NULL, ?, ?, NULL, 'active', ?, ?, ?)`,
    )
      .bind(
        bindingId,
        state.tenantId,
        state.projectId ?? null,
        connectorId,
        state.label ?? `${provider.name} connection`,
        JSON.stringify(secrets),
        JSON.stringify(config),
        state.userId,
        t,
        t,
      )
      .run();
  }

  await appendJournal(env, {
    tenantId: state.tenantId,
    entityType: 'connector',
    entityId: bindingId,
    event: 'approved',
    actorType: 'human',
    actorId: state.userId,
    payload: {
      action: 'oauth_connected',
      provider: provider.slug,
      connectorId,
      scopes: token.scopes,
      shop: state.shop ?? null,
      accountLabel: config.accountLabel ?? null,
    },
  });

  return {
    tenantId: state.tenantId,
    connectorId,
    bindingId,
    provider: provider.slug,
    returnTo: state.returnTo,
  };
}

async function loadBinding(env: Env, tenantId: string, bindingId: string): Promise<BindingRow> {
  const row = (await firstRow(
    env,
    `SELECT * FROM connector_bindings WHERE id = ? AND tenant_id = ?`,
    [bindingId, tenantId],
  )) as BindingRow | null;
  if (!row) throw new Error('oauth_binding_not_found');
  return row;
}

async function openBindingToken(
  env: Env,
  row: BindingRow,
  field: 'access_token' | 'refresh_token',
): Promise<string | null> {
  const secrets = jsonObject(row.secrets_json) as Record<string, string>;
  const sealed = secrets[field];
  if (!sealed) return null;
  return (await openSecret(env, 'oauth-token', row.tenant_id, `${row.connector_id}:${field}`, sealed)).plaintext;
}

async function persistRefreshedToken(
  env: Env,
  row: BindingRow,
  token: TokenPayload,
  existingConfig: Record<string, unknown>,
  keepRefreshToken: boolean,
): Promise<void> {
  const connectorId = row.connector_id;
  const oldSecrets = jsonObject(row.secrets_json) as Record<string, string>;
  const secrets: Record<string, string> = {
    ...oldSecrets,
    access_token: await sealSecret(env, 'oauth-token', row.tenant_id, `${connectorId}:access_token`, token.accessToken),
  };
  if (token.refreshToken) {
    secrets.refresh_token = await sealSecret(env, 'oauth-token', row.tenant_id, `${connectorId}:refresh_token`, token.refreshToken);
  } else if (!keepRefreshToken) {
    delete secrets.refresh_token;
  }
  const config = {
    ...existingConfig,
    scopes: token.scopes,
    expiresAt: token.expiresAt,
    accountLabel: token.accountLabel ?? existingConfig.accountLabel,
  };
  await env.DB.prepare(
    `UPDATE connector_bindings SET secrets_json = ?, config_json = ?, updated_at = ? WHERE id = ? AND tenant_id = ?`,
  )
    .bind(JSON.stringify(secrets), JSON.stringify(config), now(), row.id, row.tenant_id)
    .run();
}

export async function getNativeOAuthAccessToken(
  env: Env,
  input: {
    tenantId: string;
    bindingId: string;
    connectorId?: string;
    forceRefresh?: boolean;
    fetchImpl?: NativeOAuthFetchImpl;
  },
): Promise<{ accessToken: string; expiresAt: number | null }> {
  const row = await loadBinding(env, input.tenantId, input.bindingId);
  if (row.status !== 'active') throw new Error('oauth_binding_not_active');
  if (input.connectorId && input.connectorId !== row.connector_id) throw new Error('oauth_connector_mismatch');
  const config = jsonObject(row.config_json);
  const { provider, creds } = await resolveProvider(env, String(config.provider ?? ''), { connectorId: row.connector_id });
  const accessToken = await openBindingToken(env, row, 'access_token');
  if (!accessToken) throw new Error('oauth_access_token_missing');
  const expiresAt = typeof config.expiresAt === 'number' ? config.expiresAt : null;
  const shouldRefresh = input.forceRefresh === true || (expiresAt !== null && expiresAt <= now() + REFRESH_SKEW_SECONDS);
  if (!shouldRefresh) return { accessToken, expiresAt };

  const refreshToken = await openBindingToken(env, row, 'refresh_token');
  if (!refreshToken) return { accessToken, expiresAt };
  const shop = typeof config.shop === 'string' ? config.shop : undefined;
  const payload = await tokenRequest(
    provider,
    creds,
    shop,
    { grant_type: 'refresh_token', refresh_token: refreshToken },
    input.fetchImpl,
  );
  const fallbackScopes = Array.isArray(config.scopes) ? config.scopes.filter((s): s is string => typeof s === 'string') : [];
  const refreshed = parseTokenPayload(provider, payload, fallbackScopes);
  await persistRefreshedToken(env, row, refreshed, config, true);
  return { accessToken: refreshed.accessToken, expiresAt: refreshed.expiresAt };
}

export async function revokeNativeOAuthBinding(
  env: Env,
  input: { tenantId: string; bindingId: string; actorId?: string; fetchImpl?: NativeOAuthFetchImpl },
): Promise<{ ok: true; bindingId: string }> {
  const row = await loadBinding(env, input.tenantId, input.bindingId);
  const config = jsonObject(row.config_json);
  let provider: NativeOAuthProvider | null = null;
  let creds: ProviderCredentials | null = null;
  try {
    const fixed = providerBySlug(String(config.provider ?? ''));
    if (fixed) {
      provider = fixed;
      creds = credentials(env, fixed);
    } else {
      ({ provider, creds } = await resolveProvider(env, String(config.provider ?? ''), { connectorId: row.connector_id }));
    }
  } catch {
    provider = null;
  }

  if (provider?.revokeUrl && row.status === 'active') {
    try {
      const token = (await openBindingToken(env, row, 'refresh_token')) ?? (await openBindingToken(env, row, 'access_token'));
      if (creds && token) {
        const shop = typeof config.shop === 'string' ? config.shop : undefined;
        const headers: Record<string, string> = {
          accept: 'application/json',
          'content-type': 'application/x-www-form-urlencoded',
        };
        if (provider.tokenAuthMethod === 'basic') {
          headers.authorization = `Basic ${btoa(`${creds.clientId}:${creds.clientSecret}`)}`;
        }
        const impl = input.fetchImpl ?? defaultFetch;
        await impl(resolvedUrl(provider.revokeUrl, shop), {
          method: 'POST',
          headers,
          body: formBody({
            token,
            client_id: provider.tokenAuthMethod !== 'basic' ? creds.clientId : undefined,
            client_secret: provider.tokenAuthMethod === 'body' ? creds.clientSecret : undefined,
          }),
          signal: AbortSignal.timeout(10_000),
        });
      }
    } catch {
      // Revocation is best-effort: local revocation still cuts every future engine call.
    }
  }

  await env.DB.prepare(
    `UPDATE connector_bindings SET status = 'revoked', secrets_json = '{}', updated_at = ? WHERE id = ? AND tenant_id = ?`,
  )
    .bind(now(), input.bindingId, input.tenantId)
    .run();
  await appendJournal(env, {
    tenantId: input.tenantId,
    entityType: 'connector',
    entityId: input.bindingId,
    event: 'revoked',
    actorType: input.actorId ? 'human' : 'system',
    actorId: input.actorId ?? null,
    payload: { action: 'oauth_revoked', provider: provider?.slug ?? config.provider ?? null },
  });
  return { ok: true, bindingId: input.bindingId };
}
