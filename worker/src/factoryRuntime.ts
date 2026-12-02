/*
 * Software Factory Platform v3 — Non-HTTP Runtime Wiring (F1, C3).
 *
 * Connects the P6 Event Bus and P5 Automation Runner to Cloudflare's
 * non-HTTP Worker entrypoints (`scheduled`, `queue`, and `email` in
 * `cloudflare.ts`) with strict idempotency, untrusted-input labeling,
 * and per-automation error isolation.
 */
import PostalMime from 'postal-mime';
import { now, type Env } from './shared.ts';
import {
  listPendingEvents,
  markEventCompleted,
  markEventDispatched,
  publishEvent,
  recordEventFailure,
  type EventEnvelope,
} from './eventBus.ts';
import { createProductionAutomationAdapters, executeAutomationRun, findMatchingAutomations } from './automations.ts';

function matchCronField(expr: string, value: number, min: number, max: number): boolean {
  const raw = expr.trim();
  if (raw === '*') return true;
  for (const part of raw.split(',')) {
    const seg = part.trim();
    if (!seg) continue;
    if (seg.startsWith('*/')) {
      const step = Number(seg.slice(2));
      if (Number.isInteger(step) && step > 0 && (value - min) % step === 0) return true;
      continue;
    }
    if (seg.includes('-')) {
      const [aStr, bStr] = seg.split('-');
      const a = Number(aStr);
      const b = Number(bStr);
      if (Number.isInteger(a) && Number.isInteger(b) && a >= min && b <= max && value >= a && value <= b) return true;
      continue;
    }
    const n = Number(seg);
    if (Number.isInteger(n) && n === value) return true;
  }
  return false;
}

/**
 * Evaluate a 5-field UTC cron expression (`min hour dom month dow`) against `nowSec`.
 * Aligns minute matching to 5-minute Worker cron ticks when minute is a fixed value
 * within `[tickMin, tickMin + 4]`, returning a deterministic UTC slot key on match.
 */
export function matchCronSlot(cronExpr: string, nowSec: number): string | null {
  const parts = cronExpr.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const [minExpr, hourExpr, domExpr, monthExpr, dowExpr] = parts;
  const d = new Date(nowSec * 1000);
  const minute = d.getUTCMinutes();
  const hour = d.getUTCHours();
  const dom = d.getUTCDate();
  const month = d.getUTCMonth() + 1;
  const dow = d.getUTCDay(); // 0 = Sun .. 6 = Sat

  if (!matchCronField(hourExpr, hour, 0, 23)) return null;
  if (!matchCronField(domExpr, dom, 1, 31)) return null;
  if (!matchCronField(monthExpr, month, 1, 12)) return null;
  if (!matchCronField(dowExpr, dow, 0, 6)) return null;

  // Match either the exact minute or a fixed minute inside the current 5-min window.
  const bucketStart = Math.floor(minute / 5) * 5;
  let matchedMin: number | null = null;
  for (let m = bucketStart; m < bucketStart + 5; m++) {
    if (matchCronField(minExpr, m, 0, 59)) {
      matchedMin = m;
      break;
    }
  }
  if (matchedMin === null) return null;

  const yyyy = d.getUTCFullYear();
  const mm = String(month).padStart(2, '0');
  const dd = String(dom).padStart(2, '0');
  const hh = String(hour).padStart(2, '0');
  const mi = String(matchedMin).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}T${hh}:${mi}Z`;
}

type FactoryRuntimeEnv = Env & {
  FACTORY_EVENTS_QUEUE?: { send(msg: unknown): Promise<void> };
};

function factoryEventsQueue(env: Env): { send(msg: unknown): Promise<void> } | undefined {
  return (env as FactoryRuntimeEnv).FACTORY_EVENTS_QUEUE;
}

/** Dispatch one normalized P6 event envelope to every matching enabled P5 automation. */
export async function dispatchEventEnvelope(
  env: Env,
  event: EventEnvelope,
): Promise<{ eventId: string; runs: Array<{ automationId: string; runId: string; status: string }> }> {
  await markEventDispatched(env, event.id);
  try {
    const matched = await findMatchingAutomations(env, event.tenantId, event.source, event.eventType);
    const runs: Array<{ automationId: string; runId: string; status: string }> = [];
    for (const auto of matched) {
      const out = await executeAutomationRun(env, {
        tenantId: event.tenantId,
        automationId: auto.id,
        event: {
          id: event.id,
          tenantId: event.tenantId,
          projectId: event.projectId,
          source: event.source,
          eventType: event.eventType,
          trustTier: event.trustTier,
          payload: event.payload,
        },
        adapters: createProductionAutomationAdapters(env),
      });
      runs.push({ automationId: auto.id, runId: out.runId, status: out.status });
    }
    await markEventCompleted(env, event.id);
    return { eventId: event.id, runs };
  } catch (err) {
    await recordEventFailure(env, event.id, String((err as Error).message || err));
    throw err;
  }
}

/**
 * Scheduled tick for P5 automations + pending P6 event drain (F1).
 * Uses deterministic per-slot idempotency keys so repeat ticks never double-fire.
 */
export async function runScheduledAutomations(
  env: Env,
  opts?: { nowSec?: number; pendingLimit?: number },
): Promise<{ triggered: number; drained: number; errors: number }> {
  const t = opts?.nowSec ?? now();
  let triggered = 0;
  let drained = 0;
  let errors = 0;

  const { results } = await env.DB.prepare(
    `SELECT id, tenant_id, project_id, trigger_event_type, schedule_cron
       FROM automations
      WHERE enabled = 1 AND schedule_cron IS NOT NULL AND trim(schedule_cron) <> ''`,
  ).all<{
    id: string;
    tenant_id: string;
    project_id: string | null;
    trigger_event_type: string;
    schedule_cron: string;
  }>();

  for (const auto of results ?? []) {
    const slotKey = matchCronSlot(auto.schedule_cron, t);
    if (!slotKey) continue;
    try {
      const pub = await publishEvent(env, {
        tenantId: auto.tenant_id,
        projectId: auto.project_id ?? undefined,
        source: 'schedule',
        eventType: auto.trigger_event_type,
        trustTier: 'trusted',
        idempotencyKey: `sched:${auto.id}:${slotKey}`,
        payload: { automationId: auto.id, slotKey, triggeredAt: t },
        queue: factoryEventsQueue(env),
      });
      if (!pub.duplicate) {
        if (!factoryEventsQueue(env)) await dispatchEventEnvelope(env, pub.event);
        triggered++;
      }
    } catch (err) {
      errors++;
      console.error('scheduled_automation_failed', auto.id, err);
    }
  }

  if (!factoryEventsQueue(env)) {
    const pending = await listPendingEvents(env, { limit: opts?.pendingLimit ?? 25 });
    for (const event of pending) {
      try {
        await dispatchEventEnvelope(env, event);
        drained++;
      } catch (err) {
        errors++;
        console.error('pending_event_dispatch_failed', event.id, err);
      }
    }
  }

  return { triggered, drained, errors };
}

export interface FactoryQueueMessage {
  body: EventEnvelope;
  ack(): void;
  retry(): void;
}

/** Cloudflare Queues consumer for P6 Event Bus batches (F1). */
export async function handleFactoryEventQueue(
  batch: { messages: readonly FactoryQueueMessage[] },
  env: Env,
): Promise<{ acked: number; retried: number; deadLettered: number }> {
  let acked = 0;
  let retried = 0;
  let deadLettered = 0;

  for (const msg of batch.messages) {
    const envelope = msg.body;
    if (!envelope || !envelope.id || !envelope.tenantId) {
      msg.ack();
      acked++;
      continue;
    }
    try {
      await dispatchEventEnvelope(env, envelope);
      msg.ack();
      acked++;
    } catch {
      const row = await env.DB.prepare(`SELECT status FROM events WHERE id = ?`)
        .bind(envelope.id)
        .first<{ status: string }>();
      if (row?.status === 'dead_letter') {
        msg.ack();
        deadLettered++;
      } else {
        msg.retry();
        retried++;
      }
    }
  }

  return { acked, retried, deadLettered };
}

/**
 * C3 Generic Inbound Email Drop: matches `drop+<slug>@...` or `<slug>@...`
 * against active `ingress_endpoints` (`kind = 'email_drop'`). Returns
 * `{ handled: false }` when no tenant ingress endpoint matches so legacy
 * portal/marketing mail handlers continue uninterrupted.
 */
export async function handleFactoryEmailIngress(
  message: { to: string; from: string; raw: ReadableStream<Uint8Array> | ArrayBuffer | string },
  env: Env,
): Promise<{ handled: boolean; eventId?: string; runs?: number }> {
  const local = (message.to ?? '').split('@')[0]?.trim().toLowerCase() ?? '';
  if (!local) return { handled: false };
  const candidateSlug = local.startsWith('drop+') ? local.slice(5) : local;
  if (!candidateSlug) return { handled: false };

  const ep = await env.DB.prepare(
    `SELECT id, tenant_id, project_id, target_artifact_id, target_operation
       FROM ingress_endpoints
      WHERE kind = 'email_drop' AND slug = ? AND enabled = 1`,
  )
    .bind(candidateSlug)
    .first<{
      id: string;
      tenant_id: string;
      project_id: string | null;
      target_artifact_id: string | null;
      target_operation: string | null;
    }>();
  if (!ep) return { handled: false };

  let subject = '';
  let text = '';
  let messageId: string | null = null;
  try {
    const parsed = await new PostalMime().parse(message.raw as any);
    subject = (parsed.subject ?? '').slice(0, 500);
    text = (parsed.text ?? parsed.html ?? '').slice(0, 16_000);
    messageId = parsed.messageId ?? null;
  } catch {
    text = typeof message.raw === 'string' ? message.raw.slice(0, 16_000) : '';
  }

  const pub = await publishEvent(env, {
    tenantId: ep.tenant_id,
    projectId: ep.project_id ?? undefined,
    source: 'message',
    eventType: ep.target_operation || 'email.received',
    trustTier: 'untrusted',
    idempotencyKey: messageId ? `mail:${ep.id}:${messageId}` : undefined,
    payload: {
      endpointId: ep.id,
      slug: candidateSlug,
      from: message.from,
      to: message.to,
      subject,
      text,
      targetArtifactId: ep.target_artifact_id,
    },
    queue: factoryEventsQueue(env),
  });

  if (pub.duplicate) return { handled: true, eventId: pub.event.id, runs: 0 };
  if (factoryEventsQueue(env)) return { handled: true, eventId: pub.event.id, runs: 0 };
  const dispatched = await dispatchEventEnvelope(env, pub.event);
  return { handled: true, eventId: pub.event.id, runs: dispatched.runs.length };
}
