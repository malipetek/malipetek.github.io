import type { BotAgent } from "./agent";
import type { BotDirectory } from "./directory";

export interface Env {
  /** malipetek-portal D1: the `bots` row (manifest + channel pointers). */
  DB: D1Database;
  /** malipetek-sites R2 bucket: bots/<slug>/{deploys,blobs}/... (never sites/ keys). */
  SITES: R2Bucket;
  BotAgent: DurableObjectNamespace<BotAgent>;
  BotDirectory: DurableObjectNamespace<BotDirectory>;
  /** Workers AI binding — the demo model path for Poppy (B2). */
  AI: Ai;
  /** HMAC key for the signed visitor cookie (rotation does not move DOs). */
  SESSION_SECRET: string;
  /** Previous cookie-signing secret during a rotation window (optional). */
  SESSION_SECRET_PREVIOUS?: string;
  /** Global demo-inference budget per UTC day (default 500 in limits.ts). */
  BOT_DAILY_TURNS?: string;
  /** Set "1"/"true" to pause demo inference (kill switch). */
  BOT_DEMO_DISABLED?: string;
  /** Web Push (B3 seam). Optional in B2. */
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  /**
   * B4: Worker secret used to derive the AES-256-GCM key for per-bot gateway
   * tokens at rest. Never reuse SESSION_SECRET; never put it in a manifest.
   */
  BOT_SECRET_KEY?: string;
}
