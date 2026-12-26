/** B2R abuse/cost limits. Kept in one place so the Worker, UI and tests agree. */

export const LIMITS = {
  /** One user message. */
  maxMessageChars: 4000,
  /** Whole serde context the client posts with a turn. */
  maxContextMessages: 200,
  maxContextChars: 80_000,
  maxChatFrameBytes: 256 * 1024,
  /** Directory caps. */
  maxConversations: 25,
  maxSubscriptions: 8,
  maxEndpointChars: 1024,
  maxP256dhChars: 256,
  maxAuthChars: 64,
  /** Rate windows: limit requests per window (sliding bucket reset on expiry). */
  sessionPerIp: { limit: 20, windowMs: 10 * 60_000 },
  conversationCreate: { limit: 30, windowMs: 60 * 60_000 },
  conversationPerIp: { limit: 60, windowMs: 60 * 60_000 },
  turnPreflight: { limit: 20, windowMs: 60_000 },
  turnPerIp: { limit: 120, windowMs: 60_000 },
  turnBurst: { limit: 30, windowMs: 60_000 },
  turnVisitorDay: { limit: 300, windowMs: 24 * 60 * 60_000 },
  pushSubscribe: { limit: 20, windowMs: 60 * 60_000 },
  pushSubscribePerIp: { limit: 60, windowMs: 60 * 60_000 },
  pushTest: { limit: 10, windowMs: 60 * 60_000 },
  /** Global demo-inference budget per UTC day (env BOT_DAILY_TURNS overrides). */
  dailyTurnsDefault: 500,
} as const;

/** The shared turn buckets: quota preflight peeks these; BotAgent.onMessage consumes them. */
export const TURN_BUCKETS = {
  visitorMinute: "turn-preflight",
  visitorDay: "turn-visitor-day",
  ipMinute: "turn-preflight",
  wsBurst: "turn-ws-burst",
} as const;

/** Stable non-reversible client-IP key for the per-IP BotDirectory bucket. */
export async function ipDigest(ip: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`ip:${ip}`));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

export interface RateValue {
  windowStart: number;
  count: number;
}

/**
 * Pure counter step: first request (or a request past the window) opens a new
 * window; otherwise increments. A bucket's window starts at its first request,
 * which is bounded and easy to explain (no clock-aligned surprises).
 */
export function nextRateWindow(previous: RateValue | undefined | null, now: number, windowMs: number): RateValue {
  if (!previous || now < previous.windowStart || now - previous.windowStart >= windowMs) {
    return { windowStart: now, count: 1 };
  }
  return { windowStart: previous.windowStart, count: previous.count + 1 };
}

export function retryAfterSeconds(value: RateValue, now: number, windowMs: number): number {
  if (now >= value.windowStart + windowMs) return 0;
  return Math.max(1, Math.ceil((value.windowStart + windowMs - now) / 1000));
}

export function dailyTurnsLimit(env: { BOT_DAILY_TURNS?: string }): number {
  const n = Number(env.BOT_DAILY_TURNS);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : LIMITS.dailyTurnsDefault;
}

export function demoDisabled(env: { BOT_DEMO_DISABLED?: string }): boolean {
  return env.BOT_DEMO_DISABLED === "1" || env.BOT_DEMO_DISABLED === "true";
}

export const LIMIT_MESSAGES = {
  messageTooLong: "That message is too long. Keep it under 4,000 characters.",
  contextTooLarge: "This chat is getting long. Start a new chat to keep going.",
  turnRate: "You're sending messages very quickly. Wait a minute and try again.",
  dailyBudget: "Poppy has reached today's demo message limit. Please come back tomorrow.",
  demoDisabled: "Poppy is taking a break. Please try again later.",
} as const;

type Frame = { type?: unknown; id?: unknown; init?: { body?: unknown } };

/**
 * Server-side shape/size check for a Think `cf_agent_use_chat_request` frame:
 * the message cap, the context cap and the raw frame cap. Returns a
 * user-facing reason when the frame must not reach the model.
 */
export function chatFrameLimit(frame: Frame): string | null {
  if (frame.type !== "cf_agent_use_chat_request") return null;
  if (typeof frame.id !== "string" || !frame.id) return LIMIT_MESSAGES.contextTooLarge;
  let body = typeof frame.init?.body === "string" ? frame.init.body : "";
  if (new TextEncoder().encode(body).byteLength > LIMITS.maxChatFrameBytes) return LIMIT_MESSAGES.contextTooLarge;
  let parsed: { messages?: unknown };
  try {
    parsed = JSON.parse(body) as { messages?: unknown };
  } catch {
    return LIMIT_MESSAGES.contextTooLarge;
  }
  const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
  if (messages.length > LIMITS.maxContextMessages) return LIMIT_MESSAGES.contextTooLarge;
  let total = 0;
  for (const raw of messages) {
    if (!raw || typeof raw !== "object") continue;
    const message = raw as { role?: unknown; parts?: unknown };
    let chars = 0;
    if (Array.isArray(message.parts)) {
      for (const part of message.parts) {
        const p = part as { type?: unknown; text?: unknown };
        if (p?.type === "text" && typeof p.text === "string") chars += p.text.length;
      }
    }
    if (message.role === "user" && chars > LIMITS.maxMessageChars) return LIMIT_MESSAGES.messageTooLong;
    total += chars;
  }
  if (total > LIMITS.maxContextChars) return LIMIT_MESSAGES.contextTooLarge;
  return null;
}
