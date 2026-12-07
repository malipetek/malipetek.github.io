/*
 * Phase 3 Track 3A — Normalized Event Bus (P6, F1) and the Model-Agnostic
 * Gateway with optional pinning (H1, H2).
 *
 * P6/F1 — every trigger lands in `events` as one normalized envelope with a
 *         trust tier, an optional per-tenant idempotency key and a status
 *         lifecycle: pending -> dispatched -> completed | dead_letter.
 * H1    — with no pin, a typed model step routes to the first configured
 *         provider (deepseek -> openrouter -> review); the worker never
 *         hard-requires a single provider.
 * H2    — `model_pins` optionally pin (scope, step) -> provider/model, and the
 *         narrowest scope always wins: step > artifact > project > tenant.
 */

import { now, randomToken, type Env } from './shared.ts';
import { evaluateBudget, recordMeterEvent } from './meter.ts';
import { REVIEWER_FOR_CLAUDE } from './factory.ts';

interface SqlRow {
  [key: string]: unknown;
}

async function firstRow(env: Pick<Env, 'DB'>, sql: string, params: (string | number | null)[]): Promise<SqlRow | null> {
  return (await env.DB.prepare(sql).bind(...params).first()) as SqlRow | null;
}

async function allRows(env: Pick<Env, 'DB'>, sql: string, params: (string | number | null)[]): Promise<SqlRow[]> {
  const out = (await env.DB.prepare(sql).bind(...params).all()) as { results?: SqlRow[] };
  return out.results ?? [];
}

/* ============================ P6 / F1: event bus ============================ */

export type EventSource =
  | 'schedule'
  | 'webhook'
  | 'connector'
  | 'app'
  | 'telemetry'
  | 'feedback'
  | 'message'
  | 'file';
export type EventTrustTier = 'trusted' | 'untrusted';
export type EventStatus = 'pending' | 'dispatched' | 'completed' | 'dead_letter';

export interface EventEnvelope {
  id: string;
  tenantId: string;
  projectId: string | null;
  source: EventSource;
  eventType: string;
  trustTier: EventTrustTier;
  idempotencyKey: string | null;
  payload: Record<string, unknown>;
  status: EventStatus;
  attempts: number;
  lastError: string | null;
  createdAt: number;
  processedAt: number | null;
}

const EVENT_SOURCES: readonly string[] = [
  'schedule',
  'webhook',
  'connector',
  'app',
  'telemetry',
  'feedback',
  'message',
  'file',
];

/** F1: first-party sources are trusted; anything crossing a boundary is not. */
export function defaultTrustTier(source: EventSource): EventTrustTier {
  return source === 'schedule' || source === 'app' || source === 'telemetry' ? 'trusted' : 'untrusted';
}

function rowToEvent(row: SqlRow): EventEnvelope {
  let payload: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(String(row.payload_json ?? '{}'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>;
    }
  } catch {
    payload = {};
  }
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    projectId: row.project_id == null ? null : String(row.project_id),
    source: String(row.source) as EventSource,
    eventType: String(row.event_type),
    trustTier: String(row.trust_tier) as EventTrustTier,
    idempotencyKey: row.idempotency_key == null ? null : String(row.idempotency_key),
    payload,
    status: String(row.status) as EventStatus,
    attempts: Number(row.attempts ?? 0),
    lastError: row.last_error == null ? null : String(row.last_error),
    createdAt: Number(row.created_at ?? 0),
    processedAt: row.processed_at == null ? null : Number(row.processed_at),
  };
}

async function getEvent(env: Pick<Env, 'DB'>, eventId: string): Promise<EventEnvelope | null> {
  const row = await firstRow(env, `SELECT * FROM events WHERE id = ?`, [eventId]);
  return row ? rowToEvent(row) : null;
}

export interface PublishEventInput {
  tenantId: string;
  projectId?: string | null;
  source: EventSource;
  eventType: string;
  trustTier?: EventTrustTier;
  idempotencyKey?: string | null;
  payload?: Record<string, unknown>;
  /** Optional Cloudflare Queue-like binding; when given the envelope is pushed after insert. */
  queue?: { send(msg: unknown): Promise<void> };
}

export async function publishEvent(
  env: Pick<Env, 'DB'>,
  input: PublishEventInput,
): Promise<{ event: EventEnvelope; duplicate: boolean }> {
  if (!EVENT_SOURCES.includes(input.source)) {
    throw new Error(`unknown event source: ${String(input.source)}`);
  }
  const eventType = input.eventType.trim();
  if (!eventType) {
    throw new Error('eventType must be a non-empty string');
  }

  // Per-tenant idempotency: a repeat publish returns the original envelope and
  // never inserts or enqueues a second copy.
  const idempotencyKey = input.idempotencyKey ?? null;
  if (idempotencyKey) {
    const existing = await firstRow(
      env,
      `SELECT * FROM events WHERE tenant_id = ? AND idempotency_key = ?`,
      [input.tenantId, idempotencyKey],
    );
    if (existing) return { event: rowToEvent(existing), duplicate: true };
  }

  const event: EventEnvelope = {
    id: `evt_${randomToken()}`,
    tenantId: input.tenantId,
    projectId: input.projectId ?? null,
    source: input.source,
    eventType,
    trustTier: input.trustTier ?? defaultTrustTier(input.source),
    idempotencyKey,
    payload: input.payload ?? {},
    status: 'pending',
    attempts: 0,
    lastError: null,
    createdAt: now(),
    processedAt: null,
  };

  await env.DB.prepare(
    `INSERT INTO events
       (id, tenant_id, project_id, source, event_type, trust_tier,
        idempotency_key, payload_json, status, attempts, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?)`,
  )
    .bind(
      event.id,
      event.tenantId,
      event.projectId,
      event.source,
      event.eventType,
      event.trustTier,
      event.idempotencyKey,
      JSON.stringify(event.payload),
      event.createdAt,
    )
    .run();

  if (input.queue) await input.queue.send(event);
  return { event, duplicate: false };
}

/** P6: pending envelopes, oldest first. */
export async function listPendingEvents(
  env: Pick<Env, 'DB'>,
  opts: { tenantId?: string | null; limit?: number } = {},
): Promise<EventEnvelope[]> {
  const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 50)));
  const rows = opts.tenantId
    ? await allRows(
        env,
        `SELECT * FROM events WHERE status = 'pending' AND tenant_id = ?
         ORDER BY created_at ASC, id ASC LIMIT ?`,
        [opts.tenantId, limit],
      )
    : await allRows(
        env,
        `SELECT * FROM events WHERE status = 'pending'
         ORDER BY created_at ASC, id ASC LIMIT ?`,
        [limit],
      );
  return rows.map(rowToEvent);
}

export async function markEventDispatched(env: Pick<Env, 'DB'>, eventId: string): Promise<EventEnvelope | null> {
  await env.DB.prepare(`UPDATE events SET status = 'dispatched', processed_at = ? WHERE id = ?`)
    .bind(now(), eventId)
    .run();
  return getEvent(env, eventId);
}

export async function markEventCompleted(env: Pick<Env, 'DB'>, eventId: string): Promise<EventEnvelope | null> {
  await env.DB.prepare(`UPDATE events SET status = 'completed', processed_at = ? WHERE id = ?`)
    .bind(now(), eventId)
    .run();
  return getEvent(env, eventId);
}

/**
 * P6: one failed handling attempt. Below `maxAttempts` the envelope stays
 * `pending` for a retry; at `maxAttempts` it goes to `dead_letter` and is
 * never dispatched again.
 */
export async function recordEventFailure(
  env: Pick<Env, 'DB'>,
  eventId: string,
  error: string,
  maxAttempts = 3,
): Promise<EventEnvelope | null> {
  const t = now();
  await env.DB.prepare(
    `UPDATE events
        SET attempts = attempts + 1,
            last_error = ?,
            status = CASE WHEN attempts + 1 >= ? THEN 'dead_letter' ELSE 'pending' END,
            processed_at = CASE WHEN attempts + 1 >= ? THEN ? ELSE processed_at END
      WHERE id = ?`,
  )
    .bind(error, maxAttempts, maxAttempts, t, eventId)
    .run();
  return getEvent(env, eventId);
}

/* ======================= H1 / H2: model-agnostic gateway ======================= */

export type ModelStepType = 'extract' | 'classify' | 'generate' | 'judge';
export type PinScopeType = 'tenant' | 'project' | 'artifact' | 'step';
export type PinStepType = ModelStepType | '*';

export interface ModelRoute {
  provider: string;
  model: string;
  base: string;
  apiKey: string;
  pinned: boolean;
}

export interface ModelPin {
  id: string;
  scopeType: PinScopeType;
  scopeId: string;
  stepType: string;
  provider: string;
  model: string;
  createdBy: string | null;
  createdAt: number;
  updatedAt: number;
}

function rowToPin(row: SqlRow): ModelPin {
  return {
    id: String(row.id),
    scopeType: String(row.scope_type) as PinScopeType,
    scopeId: String(row.scope_id),
    stepType: String(row.step_type),
    provider: String(row.provider),
    model: String(row.model),
    createdBy: row.created_by == null ? null : String(row.created_by),
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
  };
}

/** Map a provider name to its configured credentials; null when unconfigured. */
function providerCredentials(env: Env, provider: string): { base: string; apiKey: string } | null {
  const p = provider.toLowerCase();
  if (p === 'deepseek') {
    if (!env.DEEPSEEK_API_KEY) return null;
    return {
      apiKey: env.DEEPSEEK_API_KEY,
      base: (env.DEEPSEEK_API_BASE || 'https://api.deepseek.com/v1').replace(/\/+$/, ''),
    };
  }
  if (p === 'openrouter') {
    if (!env.OPENROUTER_API_KEY) return null;
    return { apiKey: env.OPENROUTER_API_KEY, base: 'https://openrouter.ai/api/v1' };
  }
  // 'review' and any custom provider share the dedicated OpenAI-compatible credentials.
  if (!env.REVIEW_API_KEY) return null;
  return {
    apiKey: env.REVIEW_API_KEY,
    base: (env.REVIEW_API_BASE || 'https://api.openai.com/v1').replace(/\/+$/, ''),
  };
}

/** H1: unpinned fallback — first configured provider wins. */
function defaultModelRoute(env: Env): ModelRoute | null {
  const deepseek = providerCredentials(env, 'deepseek');
  if (deepseek) {
    return {
      provider: 'deepseek',
      model: env.DEEPSEEK_MODEL || 'deepseek-chat',
      base: deepseek.base,
      apiKey: deepseek.apiKey,
      pinned: false,
    };
  }
  const openrouter = providerCredentials(env, 'openrouter');
  if (openrouter) {
    return {
      provider: 'openrouter',
      model: env.REVIEW_CROSS_MODEL || REVIEWER_FOR_CLAUDE,
      base: openrouter.base,
      apiKey: openrouter.apiKey,
      pinned: false,
    };
  }
  const review = providerCredentials(env, 'review');
  if (review) {
    return {
      provider: 'review',
      model: env.REVIEW_MODEL || REVIEWER_FOR_CLAUDE,
      base: review.base,
      apiKey: review.apiKey,
      pinned: false,
    };
  }
  return null;
}

/** H2: upsert a pin — one row per (scope_type, scope_id, step_type). */
export async function pinModel(
  env: Pick<Env, 'DB'>,
  input: {
    scopeType: PinScopeType;
    scopeId: string;
    stepType?: PinStepType;
    provider: string;
    model: string;
    createdBy?: string | null;
  },
): Promise<ModelPin> {
  const stepType = input.stepType ?? '*';
  const provider = input.provider.trim().toLowerCase();
  const model = input.model.trim();
  if (!input.scopeId.trim() || !provider || !model) {
    throw new Error('invalid pin: scopeId, provider and model are required');
  }
  const t = now();
  await env.DB.prepare(
    `INSERT INTO model_pins
       (id, scope_type, scope_id, step_type, provider, model, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(scope_type, scope_id, step_type)
     DO UPDATE SET provider = excluded.provider,
                   model = excluded.model,
                   created_by = COALESCE(excluded.created_by, model_pins.created_by),
                   updated_at = excluded.updated_at`,
  )
    .bind(
      `pin_${randomToken()}`,
      input.scopeType,
      input.scopeId,
      stepType,
      provider,
      model,
      input.createdBy ?? null,
      t,
      t,
    )
    .run();
  const row = await firstRow(
    env,
    `SELECT * FROM model_pins WHERE scope_type = ? AND scope_id = ? AND step_type = ?`,
    [input.scopeType, input.scopeId, stepType],
  );
  if (!row) throw new Error('model pin upsert failed');
  return rowToPin(row);
}

export async function unpinModel(
  env: Pick<Env, 'DB'>,
  input: { scopeType: PinScopeType; scopeId: string; stepType?: PinStepType },
): Promise<void> {
  await env.DB.prepare(
    `DELETE FROM model_pins WHERE scope_type = ? AND scope_id = ? AND step_type = ?`,
  )
    .bind(input.scopeType, input.scopeId, input.stepType ?? '*')
    .run();
}

/**
 * H1+H2 route resolution. Narrowest scope wins outright — a step pin beats an
 * artifact pin, which beats a project pin, which beats a tenant pin; inside
 * one scope an exact step_type match beats the `*` catch-all. A pin pointing
 * at an unconfigured provider resolves to null rather than silently falling
 * back, and only when no pin matches at all does the H1 default chain apply.
 */
export async function resolveModelRoute(
  env: Env,
  args: {
    tenantId: string;
    projectId?: string | null;
    artifactId?: string | null;
    stepId?: string | null;
    stepType: ModelStepType;
  },
): Promise<ModelRoute | null> {
  const scopes: [PinScopeType, string | undefined][] = [
    ['step', args.stepId ?? undefined],
    ['artifact', args.artifactId ?? undefined],
    ['project', args.projectId ?? undefined],
    ['tenant', args.tenantId],
  ];
  for (const [scopeType, scopeId] of scopes) {
    if (!scopeId) continue;
    for (const stepType of [args.stepType, '*']) {
      const pin = await firstRow(
        env,
        `SELECT provider, model FROM model_pins
          WHERE scope_type = ? AND scope_id = ? AND step_type = ?`,
        [scopeType, scopeId, stepType],
      );
      if (!pin) continue;
      const creds = providerCredentials(env, String(pin.provider));
      if (!creds) return null;
      return {
        provider: String(pin.provider),
        model: String(pin.model),
        base: creds.base,
        apiKey: creds.apiKey,
        pinned: true,
      };
    }
  }
  return defaultModelRoute(env);
}

function parseModelJson(content: string): unknown {
  const trimmed = content
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const match = trimmed.match(/[{[][\s\S]*[\]}]/);
    if (match) return JSON.parse(match[0]);
    throw new Error('invalid_model_json');
  }
}

export interface TypedModelStepInput {
  tenantId: string;
  projectId?: string | null;
  artifactId?: string | null;
  stepId?: string | null;
  stepType: ModelStepType;
  systemPrompt: string;
  input: unknown;
  /** Injectable for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
}

export type ModelStepResult =
  | {
      ok: true;
      output: unknown;
      model: string;
      provider: string;
      pinned: boolean;
      costMicroUsd: number;
    }
  | { ok: false; error: string };

/**
 * One typed model step through the gateway: P10 budget gate first, then H1/H2
 * routing, an OpenAI-compatible JSON-mode call, and I1 metering of the spend.
 */
export async function runTypedModelStep(env: Env, args: TypedModelStepInput): Promise<ModelStepResult> {
  const budget = await evaluateBudget(env, {
    tenantId: args.tenantId,
    projectId: args.projectId ?? undefined,
    category: 'model_tokens',
  });
  if (!budget.allowed) return { ok: false, error: `budget:${budget.action}` };

  const route = await resolveModelRoute(env, args);
  if (!route) return { ok: false, error: 'no_model_configured' };

  const doFetch = args.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await doFetch(`${route.base}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${route.apiKey}`,
      },
      body: JSON.stringify({
        model: route.model,
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: args.systemPrompt },
          {
            role: 'user',
            content: typeof args.input === 'string' ? args.input : JSON.stringify(args.input),
          },
        ],
      }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    return { ok: false, error: 'model_request_failed' };
  }
  if (!response.ok) return { ok: false, error: `model_http_${response.status}` };

  const data = (await response.json()) as {
    choices?: { message?: { content?: string } }[];
    usage?: { total_tokens?: number; prompt_tokens?: number; completion_tokens?: number };
  };
  const content = data?.choices?.[0]?.message?.content ?? '';
  const usage = data?.usage;
  const totalTokens =
    Number(usage?.total_tokens ?? 0) ||
    Number(usage?.prompt_tokens ?? 0) + Number(usage?.completion_tokens ?? 0);
  const costMicroUsd = totalTokens > 0 ? Math.max(1, totalTokens * 2) : 500;

  await recordMeterEvent(env, {
    tenantId: args.tenantId,
    projectId: args.projectId ?? undefined,
    category: 'model_tokens',
    units: totalTokens || 1,
    costMicroUsd,
  });

  try {
    const output = parseModelJson(content);
    return {
      ok: true,
      output,
      model: route.model,
      provider: route.provider,
      pinned: route.pinned,
      costMicroUsd,
    };
  } catch {
    return { ok: false, error: 'invalid_model_json' };
  }
}
