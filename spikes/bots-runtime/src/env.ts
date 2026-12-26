export interface Env {
  ASSETS: Fetcher;
  BotAgent: DurableObjectNamespace<import("./agent").BotAgent>;

  /** Secret: HMAC key for the signed visitor cookie and the derived DO name. */
  SESSION_SECRET: string;

  /** "mock" (local, no model call) or "gateway" (createAI with the BYO config). */
  SPIKE_MODEL?: string;

  /** BYO AI Gateway config — a per-bot secret in production, .dev.vars locally. */
  BYO_ACCOUNT_ID?: string;
  BYO_API_TOKEN?: string;
  BYO_GATEWAY?: string;
  BYO_MODEL?: string;

  /** Web Push (VAPID). Public key is served to the page; private key stays a secret. */
  VAPID_PUBLIC_KEY: string;
  VAPID_PRIVATE_KEY: string;
  VAPID_SUBJECT: string;
}
