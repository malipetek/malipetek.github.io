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
  /** HMAC key for the signed visitor cookie and the DO name. */
  SESSION_SECRET: string;
  /** Web Push (B3 seam). Optional in B2. */
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  /** Optional B4 groom: a PTech-owned gateway secret for the demo path. */
  BYO_API_TOKEN?: string;
}
