/*
 * Phase 2 Track 2B — the declarative connector engine.
 *
 * C1 — a connector is a data-only definition: an allow-listed set of HTTPS
 *      hosts plus named operations (method, path template, effect, trust
 *      tier). Bindings attach tenant/project credentials to a connector;
 *      secrets never touch D1 in plaintext — every value is sealed through
 *      vault.ts before it is written.
 * C3 — generic ingress: HMAC-signed webhooks and email drops normalize
 *      inbound events into untrusted envelopes routed at artifacts or
 *      operations.
 * C4 — pluggable AuthBroker: OAuth-style connectors go through a broker
 *      registry (vault, native providers, hosted brokers) so token custody
 *      can be swapped without touching the engine.
 * C5 — safe external writes: `write-external` operations never fire
 *      unmediated. They dry-run to a preview or land in `queued_writes`
 *      (deferred outbox / pause-resume) until a human releases them.
 * C6 — every executed call is journaled to `operation_logs` and metered as
 *      a `connector_call` (P10 variable budget checked before the wire).
 *
 * SSRF guard: outbound URLs are https-only, raw IP literals and local hosts
 * are rejected outright, and the host must match `allowedHosts` exactly.
 * Vault plaintext is scrubbed from every error string that can reach a log.
 */

import { encoder, now, randomToken, type Env } from './shared.ts';
import { sealSecret, openSecret } from './vault.ts';
import { evaluateGrants, type GrantRule, type PrincipalType } from './grants.ts';
import { evaluateBudget, recordMeterEvent } from './meter.ts';
import { appendJournal, type JournalActorType } from './changePolicy.ts';
import { evaluateClassificationPolicy, evaluateOutboundJudge } from './governance.ts';
import { getNativeOAuthAccessToken } from './nativeOAuth.ts';

/* ================================ C4: brokers ================================ */

export type BrokerId = 'vault' | 'native-github' | 'native-cloudflare' | 'nango' | 'pipedream';

export interface AuthBroker {
  id: BrokerId;
  connectUrl(input: { tenantId: string; provider: string; scopes?: string[] }): Promise<string>;
  handleCallback(input: { state: string; code: string }): Promise<{ grantId: string; provider: string }>;
  getAccessToken(input: {
    tenantId: string;
    grantId: string;
    forceRefresh?: boolean;
  }): Promise<{ accessToken: string; expiresAt: number }>;
  revoke(input: { tenantId: string; grantId: string }): Promise<void>;
  health(input: {
    tenantId: string;
    grantId: string;
  }): Promise<{ ok: boolean; scopes: string[]; expiresAt: number }>;
}

/** Registry of live brokers, keyed by broker id. */
export type BrokerRegistry = ReadonlyMap<BrokerId, AuthBroker>;

/* ============================== C1: definitions ============================== */

export const CONNECTOR_AUTH_KINDS = [
  'none',
  'api_key',
  'bearer',
  'basic',
  'oauth_native',
  'oauth_broker',
  'hmac_webhook',
  'email_drop',
] as const;
export type ConnectorAuthKind = (typeof CONNECTOR_AUTH_KINDS)[number];
export type OperationEffect = 'read' | 'write-internal' | 'write-external';
export type TrustTier = 'trusted' | 'untrusted';
export type ConnectorMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export type WriteMode = 'dry_run' | 'pause_resume' | 'deferred_outbox';
export type IngressKind = 'webhook' | 'email_drop' | 'file_drop';

export interface ConnectorOperationDef {
  name: string;
  method: ConnectorMethod;
  pathTemplate: string; // e.g. '/v1/records/{id}'
  effect: OperationEffect;
  trustTier?: TrustTier; // default 'trusted'
  classifications?: string[]; // tenant data labels e.g. ['restricted']
  authHeader?: string; // e.g. 'Authorization' or 'X-API-Key'
  authPrefix?: string; // e.g. 'Bearer '
  /** A write that cannot be undone: it never runs without a person's approval, whatever the caller holds. */
  destructive?: boolean;
}

export interface ConnectorDefinition {
  allowedHosts: string[];
  operations: ConnectorOperationDef[];
  rateLimitPerMin?: number;
}

/* ============================== result shapes =============================== */

export type InvokeResult =
  | { status: 'executed'; httpStatus: number; data: unknown; trustTier: TrustTier; classifications: string[] }
  | { status: 'dry_run'; preview: { method: ConnectorMethod; url: string; body: unknown } }
  | { status: 'queued'; queuedWriteId: string }
  | { status: 'blocked'; reason: string };

export interface QueuedWriteDecision {
  status: 'executed' | 'failed' | 'rejected';
  result?: InvokeResult;
  error?: string;
}

export interface IngressEndpoint {
  id: string;
  tenantId: string;
  projectId: string | null;
  kind: IngressKind;
  slug: string;
  targetArtifactId: string | null;
  targetOperation: string | null;
}

export interface NormalizedIngressEvent {
  trustTier: 'untrusted';
  kind: IngressKind;
  endpointId: string;
  tenantId: string;
  projectId: string | null;
  targetArtifactId: string | null;
  targetOperation: string | null;
  payload: Record<string, unknown>;
}

export interface ConnectorFetchResponse {
  status: number;
  text(): Promise<string>;
}

export type ConnectorFetchImpl = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<ConnectorFetchResponse>;

/* ================================ row types ================================= */

interface ConnectorRow {
  id: string;
  tenant_id: string | null;
  slug: string;
  name: string;
  auth_kind: string;
  base_url: string | null;
  definition_json: string;
  status: string;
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
  webhook_secret_enc: string | null;
  status: string;
}

interface QueuedWriteRow {
  id: string;
  tenant_id: string;
  project_id: string | null;
  binding_id: string;
  operation: string;
  resource: string;
  payload_json: string;
  mode: string;
  workflow_instance_id: string | null;
  principal_type: string;
  principal_id: string;
  status: string;
}

interface IngressRow {
  id: string;
  tenant_id: string;
  project_id: string | null;
  kind: string;
  slug: string;
  secret_enc: string | null;
  target_artifact_id: string | null;
  target_operation: string | null;
  enabled: number;
}

/* =============================== db helpers ================================= */

async function firstRow(
  env: Env,
  sql: string,
  params: (string | number | null)[],
): Promise<Record<string, unknown> | null> {
  return (await env.DB.prepare(sql).bind(...params).first()) as Record<string, unknown> | null;
}

function jsonObject(raw: string | null | undefined): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw ?? '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

function actorTypeFor(principalType: string): JournalActorType {
  if (principalType === 'human') return 'human';
  if (principalType === 'automation') return 'automation';
  return 'agent';
}

/* ============================= SSRF guard (pure) ============================ */

const IPV4_LITERAL = /^(\d{1,3}\.){3}\d{1,3}$/;

function ipv4Octets(host: string): number[] | null {
  if (!IPV4_LITERAL.test(host)) return null;
  const parts = host.split('.').map(Number);
  return parts.every((n) => n >= 0 && n <= 255) ? parts : null;
}

/** Raw IP literal or a local/private destination — never a legal connector host. */
function isForbiddenHost(host: string): boolean {
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  // Raw IPv6 literal (URL keeps the brackets) or anything containing ':'.
  if (host.includes(':') || host.startsWith('[') || host.endsWith(']')) return true;
  const octets = ipv4Octets(host);
  if (!octets) return false;
  const [a, b] = octets;
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 10) return true; // 10.0.0.0/8 private
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / metadata
  if (a === 0) return true; // 0.0.0.0/8
  return true; // any other raw IPv4 literal is rejected outright
}

/**
 * Validate an outbound connector URL. HTTPS only; no raw IP literals, no
 * loopback/private/link-local targets; the hostname must exactly match one of
 * `allowedHosts` (case-insensitive). Returns the parsed URL on success.
 */
export function validateOutboundUrl(urlStr: string, allowedHosts: string[]): URL {
  let url: URL;
  try {
    url = new URL(urlStr);
  } catch {
    throw new Error(`Invalid connector URL: ${urlStr}`);
  }
  if (url.protocol !== 'https:') throw new Error('Connector URLs must use https:');
  const host = url.hostname.toLowerCase();
  if (isForbiddenHost(host)) throw new Error(`Forbidden connector host: ${host}`);
  const allowed = allowedHosts.map((h) => h.trim().toLowerCase());
  if (!allowed.includes(host)) throw new Error(`Host not in connector allow-list: ${host}`);
  return url;
}

/* ============================ secret scrubbing ============================== */

/**
 * Replace every occurrence of each secret value in `text` with `[redacted]`.
 * Longest values first so overlapping secrets scrub cleanly. Empty values are
 * skipped — the point is that vault plaintext can never reach a log.
 */
export function scrubSecrets(text: string, secretValues: Iterable<string>): string {
  const values = [...new Set(secretValues)].filter((v) => v.length > 0).sort((a, b) => b.length - a.length);
  let out = text;
  for (const value of values) out = out.split(value).join('[redacted]');
  return out;
}

/* ========================= registration & binding =========================== */

export async function registerConnector(
  env: Env,
  input: {
    tenantId?: string;
    slug: string;
    name: string;
    authKind: ConnectorAuthKind;
    baseUrl?: string;
    definition: ConnectorDefinition;
    createdBy?: string;
  },
): Promise<string> {
  if (!SLUG.test(input.slug)) throw new Error(`Invalid connector slug: ${input.slug}`);
  if (!CONNECTOR_AUTH_KINDS.includes(input.authKind)) {
    throw new Error(`Invalid connector authKind: ${String(input.authKind)}. Expected one of: ${CONNECTOR_AUTH_KINDS.join(', ')}`);
  }
  if (input.tenantId == null) {
    const existing = await firstRow(env, `SELECT id FROM connectors WHERE tenant_id IS NULL AND slug = ?`, [input.slug]);
    if (existing) throw new Error(`Shared catalog connector slug already exists: ${input.slug}`);
  }
  const definition = input.definition;
  if (!Array.isArray(definition.operations) || definition.operations.length === 0) {
    throw new Error('Connector definition must declare at least one operation');
  }
  if (input.baseUrl !== undefined) {
    if (!definition.allowedHosts?.length) {
      throw new Error('HTTP connectors must declare a non-empty allowedHosts list');
    }
    validateOutboundUrl(input.baseUrl, definition.allowedHosts);
  }
  const id = randomToken();
  const t = now();
  await env.DB.prepare(
    `INSERT INTO connectors (id, tenant_id, slug, name, auth_kind, base_url, definition_json, status, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
  )
    .bind(
      id,
      input.tenantId ?? null,
      input.slug,
      input.name,
      input.authKind,
      input.baseUrl ?? null,
      JSON.stringify(definition),
      input.createdBy ?? null,
      t,
      t,
    )
    .run();
  return id;
}

export async function bindConnector(
  env: Env,
  input: {
    tenantId: string;
    projectId?: string;
    connectorId: string;
    label: string;
    authBroker?: BrokerId;
    brokerGrantId?: string;
    secrets?: Record<string, string>;
    config?: Record<string, unknown>;
    webhookSecret?: string;
    createdBy?: string;
  },
): Promise<string> {
  const id = randomToken();
  // Seal every plaintext value before it can touch D1 — D1 stores ciphertext only.
  const sealed: Record<string, string> = {};
  for (const [fieldName, value] of Object.entries(input.secrets ?? {})) {
    sealed[fieldName] = await sealSecret(env, 'oauth-token', input.tenantId, `${input.connectorId}:${fieldName}`, value);
  }
  const webhookEnc = input.webhookSecret
    ? await sealSecret(env, 'oauth-token', input.tenantId, `${id}:webhook`, input.webhookSecret)
    : null;
  const t = now();
  await env.DB.prepare(
    `INSERT INTO connector_bindings
       (id, tenant_id, project_id, connector_id, label, auth_broker, broker_grant_id,
        secrets_json, config_json, webhook_secret_enc, status, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
  )
    .bind(
      id,
      input.tenantId,
      input.projectId ?? null,
      input.connectorId,
      input.label,
      input.authBroker ?? 'vault',
      input.brokerGrantId ?? null,
      JSON.stringify(sealed),
      JSON.stringify(input.config ?? {}),
      webhookEnc,
      input.createdBy ?? null,
      t,
      t,
    )
    .run();
  return id;
}

/* ============================ invocation (C5/C6) ============================ */

const SECRET_FIELD_PREFERENCE: Record<string, string[]> = {
  bearer: ['access_token', 'token', 'api_key', 'key'],
  api_key: ['api_key', 'key', 'token', 'access_token'],
  basic: ['basic', 'credentials', 'access_token', 'token'],
};

function pickSecretField(secrets: Record<string, string>, authKind: string): string | null {
  for (const name of SECRET_FIELD_PREFERENCE[authKind] ?? []) {
    if (secrets[name]) return name;
  }
  return Object.keys(secrets)[0] ?? null;
}

const defaultFetch: ConnectorFetchImpl = async (url, init) => {
  const res = await fetch(url, init);
  return { status: res.status, text: () => res.text() };
};

export async function invokeConnectorOperation(
  env: Env,
  input: {
    tenantId: string;
    projectId?: string;
    bindingId: string;
    operation: string;
    resource: string;
    params?: Record<string, unknown>;
    body?: unknown;
    principalType: PrincipalType;
    principalId: string;
    callerGrants: GrantRule[];
    preApproved?: boolean;
    approvedByHuman?: boolean;
    writeMode?: WriteMode;
    observedClassifications?: string[];
    outboundJudgeBlockedPatterns?: string[];
    outboundModelJudge?: (ctx: {
      operation: string;
      resource: string;
      serialized: string;
    }) => Promise<{ pass: boolean; reason?: string; costCents?: number }>;
    disableOutboundJudge?: boolean;
    workflowInstanceId?: string;
    fetchImpl?: ConnectorFetchImpl;
    brokerRegistry?: BrokerRegistry;
  },
): Promise<InvokeResult> {
  const binding = (await firstRow(
    env,
    `SELECT * FROM connector_bindings WHERE id = ? AND tenant_id = ?`,
    [input.bindingId, input.tenantId],
  )) as BindingRow | null;
  if (!binding || binding.status !== 'active') throw new Error('Connector binding not found or inactive');

  const connector = (await firstRow(env, `SELECT * FROM connectors WHERE id = ?`, [binding.connector_id])) as
    | ConnectorRow
    | null;
  if (!connector || connector.status !== 'active') throw new Error('Connector not found or inactive');
  if (connector.tenant_id !== null && connector.tenant_id !== input.tenantId) {
    throw new Error('Connector does not belong to this tenant');
  }

  const definition = JSON.parse(connector.definition_json) as ConnectorDefinition;
  const op = definition.operations.find((o) => o.name === input.operation);
  if (!op) throw new Error(`Unknown connector operation: ${input.operation}`);

  // P2 — grants decide whether this principal may call this connector op at all.
  const grants = evaluateGrants(input.callerGrants, {
    operation: `connector:${connector.slug}:${op.name}`,
    resource: input.resource,
  });
  if (!grants.allowed) return { status: 'blocked', reason: `grant_denied: ${grants.reason ?? 'denied'}` };

  // P10 — connector calls are variable-class spend; an exhausted budget pauses them.
  const projectId = input.projectId ?? binding.project_id ?? undefined;
  const budget = await evaluateBudget(env, { tenantId: input.tenantId, projectId, category: 'connector_call' });
  if (!budget.allowed) return { status: 'blocked', reason: `budget:${budget.action}` };

  // Declarative per-minute rate cap, counted over this binding's own audit rows.
  if (definition.rateLimitPerMin && definition.rateLimitPerMin > 0) {
    const recent = await firstRow(
      env,
      `SELECT COUNT(*) AS c FROM operation_logs
        WHERE tenant_id = ? AND target_kind = 'connector' AND target_id = ? AND created_at >= ?`,
      [input.tenantId, binding.id, now() - 60],
    );
    if (Number(recent?.c ?? 0) >= definition.rateLimitPerMin) {
      return { status: 'blocked', reason: 'rate_limited' };
    }
  }

  const baseUrl = connector.base_url?.trim();
  if (!baseUrl) throw new Error(`Connector '${connector.slug}' has no base_url`);
  const path = op.pathTemplate.replace(/\{([A-Za-z0-9_]+)\}/g, (_match, key: string) => {
    const value = input.params?.[key];
    if (value === undefined || value === null) throw new Error(`Missing path parameter: ${key}`);
    return encodeURIComponent(String(value));
  });
  const url = validateOutboundUrl(baseUrl.replace(/\/+$/, '') + (path.startsWith('/') ? path : `/${path}`), definition.allowedHosts ?? []);

  // D6 — outbound judge verifier runs by default on external writes to block
  // leaked secrets, unresolved template placeholders, and policy violations.
  if (op.effect === 'write-external' && !input.disableOutboundJudge) {
    const verdict = await evaluateOutboundJudge({
      operation: `${connector.slug}:${op.name}`,
      resource: input.resource,
      payload: input.body ?? input.params ?? {},
      blockedPatterns: input.outboundJudgeBlockedPatterns,
      modelJudge: input.outboundModelJudge,
    });
    if (!verdict.pass) {
      return { status: 'blocked', reason: `outbound_judge:${verdict.reasons.join(',')}` };
    }
  }

  // D3 — deterministic data classification policy enforcement at egress boundary.
  // A destructive write never auto-executes: only a person's approval releases it.
  let effectivePreApproved = Boolean(input.preApproved) && !(op.destructive === true && !input.approvedByHuman);
  if (op.effect === 'write-external') {
    const labels = [...(op.classifications ?? []), ...(input.observedClassifications ?? [])];
    if (labels.length > 0) {
      const cls = await evaluateClassificationPolicy(env, {
        tenantId: input.tenantId,
        labels,
        effect: 'write-external',
        hasApproval: Boolean(input.approvedByHuman),
      });
      if (!cls.allowed) {
        if (cls.reason?.startsWith('classification_blocked:')) {
          return { status: 'blocked', reason: cls.reason };
        }
        // classification_requires_approval downgrades preApproved into queued approval.
        effectivePreApproved = false;
      }
    }
  }

  // C5 — external writes are mediated: preview, queue, or execute post-approval.
  if (op.effect === 'write-external' && !effectivePreApproved) {
    if (input.writeMode === 'dry_run') {
      return { status: 'dry_run', preview: { method: op.method, url: url.toString(), body: input.body ?? null } };
    }
    const queuedWriteId = randomToken();
    const mode = input.writeMode === 'pause_resume' ? 'pause_resume' : 'deferred_outbox';
    await env.DB.prepare(
      `INSERT INTO queued_writes
         (id, tenant_id, project_id, binding_id, operation, resource, payload_json, mode,
          workflow_instance_id, principal_type, principal_id, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
    )
      .bind(
        queuedWriteId,
        input.tenantId,
        projectId ?? null,
        binding.id,
        op.name,
        input.resource,
        JSON.stringify({ params: input.params ?? {}, body: input.body ?? null, callerGrants: input.callerGrants }),
        mode,
        input.workflowInstanceId ?? null,
        input.principalType,
        input.principalId,
        now(),
      )
      .run();
    await appendJournal(env, {
      tenantId: input.tenantId,
      entityType: 'connector',
      entityId: queuedWriteId,
      event: 'proposed',
      actorType: actorTypeFor(input.principalType),
      actorId: input.principalId,
      payload: { bindingId: binding.id, connectorId: connector.id, operation: op.name, resource: input.resource, mode },
    });
    return { status: 'queued', queuedWriteId };
  }

  // Auth material is opened/fetched strictly inside this boundary.
  const secretValues: string[] = [];
  const headers: Record<string, string> = {};
  const secrets = jsonObject(binding.secrets_json) as Record<string, string>;
  if (connector.auth_kind === 'oauth_native') {
    const token = await getNativeOAuthAccessToken(env, {
      tenantId: input.tenantId,
      bindingId: binding.id,
      connectorId: connector.id,
      fetchImpl: input.fetchImpl,
    });
    secretValues.push(token.accessToken);
    headers[op.authHeader ?? 'Authorization'] = `${op.authPrefix ?? 'Bearer '}${token.accessToken}`;
  } else if (connector.auth_kind === 'oauth_broker') {
    const broker = input.brokerRegistry?.get(binding.auth_broker as BrokerId);
    if (!broker) throw new Error(`No auth broker registered for '${binding.auth_broker}'`);
    const token = await broker.getAccessToken({
      tenantId: input.tenantId,
      grantId: binding.broker_grant_id ?? '',
      forceRefresh: false,
    });
    secretValues.push(token.accessToken);
    headers[op.authHeader ?? 'Authorization'] = `${op.authPrefix ?? 'Bearer '}${token.accessToken}`;
  } else if (
    connector.auth_kind === 'api_key' ||
    connector.auth_kind === 'bearer' ||
    connector.auth_kind === 'basic'
  ) {
    const fieldName = pickSecretField(secrets, connector.auth_kind);
    if (!fieldName) throw new Error(`Binding has no secret for auth kind '${connector.auth_kind}'`);
    const opened = await openSecret(env, 'oauth-token', input.tenantId, `${binding.connector_id}:${fieldName}`, secrets[fieldName]);
    const plaintext = opened.plaintext;
    secretValues.push(plaintext);
    if (connector.auth_kind === 'api_key') {
      headers[op.authHeader ?? 'X-API-Key'] = `${op.authPrefix ?? ''}${plaintext}`;
    } else if (connector.auth_kind === 'bearer') {
      headers[op.authHeader ?? 'Authorization'] = `${op.authPrefix ?? 'Bearer '}${plaintext}`;
    } else {
      headers[op.authHeader ?? 'Authorization'] = op.authPrefix
        ? `${op.authPrefix}${plaintext}`
        : `Basic ${btoa(plaintext)}`;
    }
  }

  const bodyText =
    input.body === undefined || input.body === null
      ? undefined
      : typeof input.body === 'string'
        ? input.body
        : JSON.stringify(input.body);
  if (bodyText !== undefined) headers['Content-Type'] ??= 'application/json';

  const started = Date.now();
  let httpStatus = 0;
  let data: unknown = null;
  let ok = false;
  let errorText: string | null = null;
  try {
    const impl = input.fetchImpl ?? defaultFetch;
    const res = await impl(url.toString(), {
      method: op.method,
      headers,
      body: bodyText,
      signal: AbortSignal.timeout(10_000),
    });
    httpStatus = res.status;
    const raw = scrubSecrets(await res.text(), secretValues);
    try {
      data = JSON.parse(raw);
    } catch {
      data = raw;
    }
    ok = httpStatus < 400;
    if (!ok) errorText = `HTTP ${httpStatus}`;
  } catch (err) {
    errorText = scrubSecrets(err instanceof Error ? err.message : String(err), secretValues);
  }

  const durationMs = Date.now() - started;
  // C6 — audit every attempted call; error text is already scrubbed.
  await env.DB.prepare(
    `INSERT INTO operation_logs
       (tenant_id, project_id, target_kind, target_id, operation, resource, effect, trust_tier,
        classifications_json, principal_type, principal_id, ok, duration_ms, cost_micro_usd, error, created_at)
     VALUES (?, ?, 'connector', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
  )
    .bind(
      input.tenantId,
      projectId ?? null,
      binding.id,
      op.name,
      input.resource,
      op.effect,
      op.trustTier ?? 'trusted',
      JSON.stringify(op.classifications ?? []),
      input.principalType,
      input.principalId,
      ok ? 1 : 0,
      durationMs,
      errorText,
      now(),
    )
    .run();
  await recordMeterEvent(env, {
    tenantId: input.tenantId,
    projectId,
    principalId: input.principalId,
    category: 'connector_call',
    units: 1,
  });

  if (errorText !== null && httpStatus === 0) throw new Error(errorText);
  return {
    status: 'executed',
    httpStatus,
    data,
    trustTier: op.trustTier ?? 'trusted',
    classifications: op.classifications ?? [],
  };
}

/* ========================== queued write decisions ========================== */

export async function approveAndExecuteQueuedWrite(
  env: Env,
  input: {
    tenantId: string;
    queuedWriteId: string;
    actorId: string;
    fetchImpl?: ConnectorFetchImpl;
    brokerRegistry?: BrokerRegistry;
  },
): Promise<QueuedWriteDecision> {
  const row = (await firstRow(env, `SELECT * FROM queued_writes WHERE id = ? AND tenant_id = ?`, [
    input.queuedWriteId,
    input.tenantId,
  ])) as QueuedWriteRow | null;
  if (!row || row.status !== 'pending') throw new Error('Queued write not found or already decided');

  await env.DB.prepare(`UPDATE queued_writes SET status = 'approved', decided_by = ?, decided_at = ? WHERE id = ?`)
    .bind(input.actorId, now(), row.id)
    .run();

  const payload = jsonObject(row.payload_json);
  let result: InvokeResult;
  try {
    result = await invokeConnectorOperation(env, {
      tenantId: input.tenantId,
      projectId: row.project_id ?? undefined,
      bindingId: row.binding_id,
      operation: row.operation,
      resource: row.resource,
      params: (payload.params as Record<string, unknown>) ?? {},
      body: payload.body ?? null,
      principalType: row.principal_type as PrincipalType,
      principalId: row.principal_id,
      callerGrants: (payload.callerGrants as GrantRule[]) ?? [],
      preApproved: true,
      approvedByHuman: true,
      workflowInstanceId: row.workflow_instance_id ?? undefined,
      fetchImpl: input.fetchImpl,
      brokerRegistry: input.brokerRegistry,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await env.DB.prepare(`UPDATE queued_writes SET status = 'failed', error = ? WHERE id = ?`)
      .bind(message, row.id)
      .run();
    await appendJournal(env, {
      tenantId: input.tenantId,
      entityType: 'connector',
      entityId: row.id,
      event: 'halted',
      actorType: 'human',
      actorId: input.actorId,
      payload: { error: message },
    });
    return { status: 'failed', error: message };
  }

  if (result.status === 'executed' && result.httpStatus < 400) {
    await env.DB.prepare(`UPDATE queued_writes SET status = 'executed', result_json = ? WHERE id = ?`)
      .bind(JSON.stringify(result), row.id)
      .run();
    await appendJournal(env, {
      tenantId: input.tenantId,
      entityType: 'connector',
      entityId: row.id,
      event: 'released',
      actorType: 'human',
      actorId: input.actorId,
      payload: { httpStatus: result.httpStatus },
    });
    return { status: 'executed', result };
  }

  const failure =
    result.status === 'executed' ? `HTTP ${result.httpStatus}` : `${result.status}: ${'reason' in result ? result.reason : ''}`;
  await env.DB.prepare(`UPDATE queued_writes SET status = 'failed', error = ? WHERE id = ?`)
    .bind(failure, row.id)
    .run();
  await appendJournal(env, {
    tenantId: input.tenantId,
    entityType: 'connector',
    entityId: row.id,
    event: 'halted',
    actorType: 'human',
    actorId: input.actorId,
    payload: { error: failure },
  });
  return { status: 'failed', error: failure };
}

export async function rejectQueuedWrite(
  env: Env,
  input: { tenantId: string; queuedWriteId: string; actorId: string; reason?: string },
): Promise<{ status: 'rejected'; queuedWriteId: string }> {
  const row = await firstRow(env, `SELECT id, status FROM queued_writes WHERE id = ? AND tenant_id = ?`, [
    input.queuedWriteId,
    input.tenantId,
  ]);
  if (!row || row.status !== 'pending') throw new Error('Queued write not found or already decided');
  await env.DB.prepare(
    `UPDATE queued_writes SET status = 'rejected', decided_by = ?, decided_at = ?, error = ? WHERE id = ?`,
  )
    .bind(input.actorId, now(), input.reason ?? null, row.id as string)
    .run();
  await appendJournal(env, {
    tenantId: input.tenantId,
    entityType: 'connector',
    entityId: input.queuedWriteId,
    event: 'halted',
    actorType: 'human',
    actorId: input.actorId,
    payload: { rejected: true, reason: input.reason ?? null },
  });
  return { status: 'rejected', queuedWriteId: input.queuedWriteId };
}

/* ================================ C3: ingress ================================ */

export async function registerIngressEndpoint(
  env: Env,
  input: {
    tenantId: string;
    projectId?: string;
    kind: IngressKind;
    slug: string;
    secret?: string;
    targetArtifactId?: string;
    targetOperation?: string;
  },
): Promise<string> {
  if (!SLUG.test(input.slug)) throw new Error(`Invalid ingress slug: ${input.slug}`);
  const id = randomToken();
  const secretEnc = input.secret
    ? await sealSecret(env, 'oauth-token', input.tenantId, `ingress:${input.slug}`, input.secret)
    : null;
  await env.DB.prepare(
    `INSERT INTO ingress_endpoints
       (id, tenant_id, project_id, kind, slug, secret_enc, target_artifact_id, target_operation, enabled, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
  )
    .bind(
      id,
      input.tenantId,
      input.projectId ?? null,
      input.kind,
      input.slug,
      secretEnc,
      input.targetArtifactId ?? null,
      input.targetOperation ?? null,
      now(),
    )
    .run();
  return id;
}

function toEndpoint(row: IngressRow): IngressEndpoint {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    projectId: row.project_id,
    kind: row.kind as IngressKind,
    slug: row.slug,
    targetArtifactId: row.target_artifact_id,
    targetOperation: row.target_operation,
  };
}

/** Constant-time string equality — compares over max length so early exit can't leak position. */
export function timingSafeEqual(a: string, b: string): boolean {
  const x = encoder.encode(a);
  const y = encoder.encode(b);
  let diff = x.length ^ y.length;
  const len = Math.max(x.length, y.length);
  for (let i = 0; i < len; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

function toHex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function verifyWebhookIngress(
  env: Env,
  input: { slug: string; rawBody: string | Uint8Array; signatureHeader: string | null | undefined },
): Promise<{ ok: boolean; endpoint?: IngressEndpoint }> {
  const row = (await firstRow(
    env,
    `SELECT * FROM ingress_endpoints WHERE slug = ? AND kind = 'webhook' AND enabled = 1`,
    [input.slug],
  )) as IngressRow | null;
  if (!row?.secret_enc || !input.signatureHeader) return { ok: false };

  const opened = await openSecret(env, 'oauth-token', row.tenant_id, `ingress:${input.slug}`, row.secret_enc);
  const secret = opened.plaintext;
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const body = typeof input.rawBody === 'string' ? encoder.encode(input.rawBody) : input.rawBody;
  const expected = `sha256=${toHex(await crypto.subtle.sign('HMAC', key, body as BufferSource))}`;
  if (!timingSafeEqual(expected, input.signatureHeader.trim())) return { ok: false };
  return { ok: true, endpoint: toEndpoint(row) };
}

export async function normalizeEmailDrop(
  env: Env,
  input: { slug: string; from: string; subject: string; text: string; attachmentNames?: string[] },
): Promise<NormalizedIngressEvent> {
  const row = (await firstRow(
    env,
    `SELECT * FROM ingress_endpoints WHERE slug = ? AND kind = 'email_drop' AND enabled = 1`,
    [input.slug],
  )) as IngressRow | null;
  if (!row) throw new Error('Ingress endpoint not found or disabled');
  return {
    trustTier: 'untrusted',
    kind: 'email_drop',
    endpointId: row.id,
    tenantId: row.tenant_id,
    projectId: row.project_id,
    targetArtifactId: row.target_artifact_id,
    targetOperation: row.target_operation,
    payload: {
      from: input.from,
      subject: input.subject,
      text: input.text,
      attachmentNames: input.attachmentNames ?? [],
    },
  };
}
