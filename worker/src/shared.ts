/*
 * Plumbing shared by the intercom routes (app.ts) and the client portal
 * (portal.ts): env shape, CORS, JSON responses, KV rate limiting, Turnstile.
 */

export interface Env {
  /** Service binding to the ptechsolutions site Worker, so the SEO audit reads it without a public fetch. */
  SITE?: Fetcher;
  /** Secret. Turnstile secret. If unset, verification is skipped (local dev). */
  TURNSTILE_SECRET_KEY?: string;
  /** Var/secret. Directus base URL. */
  DIRECTUS_URL?: string;
  /** Secret. Directus token. */
  DIRECTUS_TOKEN?: string;
  /** Var. From address for handoff emails (must be on an onboarded domain). */
  CONTACT_FROM_EMAIL?: string;
  /** Secret. Signs short-lived chat session tokens. */
  SESSION_SECRET?: string;
  /**
   * Secret. Versioned master key ring for project secrets and OAuth tokens,
   * decoupled from SESSION_SECRET so rotating session signing never bricks
   * stored client credentials. Format: "k2:<secret>,k1:<secret>" (first key
   * seals new values; all keys can decrypt) or a single raw secret ("default").
   */
  SECRETS_MASTER_KEY?: string;
  /** Cloudflare Email Service send binding. */
  EMAIL?: SendEmail;
  /** KV namespace for per-IP rate limiting. */
  RATE_LIMIT: KVNamespace;
  /** D1 — client portal: users, sessions, projects, tickets, messages. */
  DB: D1Database;
  /** D1 — public agentic coding knowledgebase (entries, FTS, api_keys). */
  KB_DB: D1Database;
  /** Unpinned Email Service binding: magic links and ticket updates to clients. */
  MAILER?: SendEmail;
  /** Var. From address for portal mail (must be on an onboarded domain). */
  PORTAL_FROM_EMAIL?: string;
  /**
   * Var. Legacy single admin address, still read for compatibility. Every
   * admin decision goes through `adminEmails(env)` / `isAdminEmail(env, …)`,
   * which merge this with ADMIN_EMAILS.
   */
  ADMIN_EMAIL?: string;
  /**
   * Var. Comma-separated portal admin addresses, trimmed and matched
   * case-insensitively. Everyone listed signs in with the admin role; a magic
   * link only ever raises an account to admin, never demotes it. Keep it in
   * sync with the human who reads the portal mail (ADMIN_EMAIL is the primary:
   * marketing test sends and invite names use the first address).
   */
  ADMIN_EMAILS?: string;
  /**
   * Var. Comma-separated addresses that may connect an assistant even though
   * they are not client accounts. For the owner's own account when recording a
   * demo: the role stays admin, and an agent token minted for one still reaches
   * only the client tools and that account's attached projects, never /admin.
   */
  ASSISTANT_EMAILS?: string;
  /** Secret. Reviewer demo sign-in: the only email /auth/demo accepts. */
  DEMO_EMAIL?: string;
  /** Secret. The code /auth/demo requires alongside DEMO_EMAIL. */
  DEMO_LOGIN_CODE?: string;
  /** Var. Public site origin, used for OAuth/KB links. malipetek.dev. */
  SITE_URL?: string;
  /** Var. Portal origin, used to build portal links. ptechsolutions.net. */
  PORTAL_URL?: string;
  /**
   * Var. Origin of the OAuth redirect_uri we send to Cloudflare: it must be a
   * callback the OAuth client has registered. ptechsolutions.net, on the PTech
   * OAuth client. The GitHub App keeps its callback on SITE_URL.
   */
  OAUTH_CALLBACK_BASE?: string;
  /** Var. Email Routing address (with subaddressing) that feeds src/inbound.ts. */
  REPLY_ADDRESS?: string;
  /** Unpinned Email Service binding for outreach (src/marketing.ts). Unbound = no sends. */
  MARKETING?: SendEmail;
  /** Var. From address for outreach mail (must be on an onboarded domain). */
  MARKETING_FROM_EMAIL?: string;
  /** Secret. Bearer for the local publisher poll (src/marketing.ts). Unset disables it. */
  MARKETING_TOKEN?: string;
  /** Secrets — Amazon SES (src/ses.ts), the volume sender for outreach. Unset = SES is not offered. */
  AWS_SES_ACCESS_KEY_ID?: string;
  AWS_SES_SECRET_ACCESS_KEY?: string;
  /** Var. SES region; us-east-1 is where the account has production access. */
  AWS_SES_REGION?: string;
  /** Var. Optional SES configuration set (event publishing, dedicated IPs). */
  AWS_SES_CONFIGURATION_SET?: string;
  /** Secret. Shared with the local runner on Ali's machine; unset disables /runner/*. */
  RUNNER_TOKEN?: string;
  /** Var. Set to "1" once all fleet nodes use per-node tokens to disable legacy RUNNER_TOKEN auth. */
  DISABLE_LEGACY_RUNNER_TOKEN?: string;
  /** Var. Set to "1" to enforce B7 credential isolation on GET /node/runs/:runId/credentials unless runner holds an explicit node:credentials:read grant. */
  DENY_UNTRUSTED_NODE_CREDENTIALS?: string;
  /** R2 — ticket attachments (src/files.ts). Unbound = uploads are refused. */
  FILES?: R2Bucket;
  /** R2 — hosted site deploys (src/sites.ts). Unbound = no site setup or deploys. */
  SITES?: R2Bucket;
  /** Secrets — the malipetek-dev GitHub App (src/github.ts). */
  GITHUB_APP_ID?: string;
  GITHUB_APP_CLIENT_ID?: string;
  GITHUB_APP_CLIENT_SECRET?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_WEBHOOK_SECRET?: string;
  /** Secrets — the `Ptech Solutions` Cloudflare OAuth client (src/cfconnect.ts). */
  CLOUDFLARE_OAUTH_CLIENT_ID?: string;
  CLOUDFLARE_OAUTH_CLIENT_SECRET?: string;
  /** Secrets — native OAuth provider clients (src/nativeOAuth.ts). */
  OAUTH_GOOGLE_CLIENT_ID?: string;
  OAUTH_GOOGLE_CLIENT_SECRET?: string;
  /** PTech's own Google service account (JSON): the identity clients invite into Play Console, GA4 and Search Console. */
  GOOGLE_SERVICE_ACCOUNT_JSON?: string;
  OAUTH_SLACK_CLIENT_ID?: string;
  OAUTH_SLACK_CLIENT_SECRET?: string;
  OAUTH_NOTION_CLIENT_ID?: string;
  OAUTH_NOTION_CLIENT_SECRET?: string;
  OAUTH_STRIPE_CLIENT_ID?: string;
  OAUTH_STRIPE_CLIENT_SECRET?: string;
  OAUTH_LINEAR_CLIENT_ID?: string;
  OAUTH_LINEAR_CLIENT_SECRET?: string;
  OAUTH_HUBSPOT_CLIENT_ID?: string;
  OAUTH_HUBSPOT_CLIENT_SECRET?: string;
  OAUTH_SHOPIFY_CLIENT_ID?: string;
  OAUTH_SHOPIFY_CLIENT_SECRET?: string;
  OAUTH_AIRTABLE_CLIENT_ID?: string;
  OAUTH_AIRTABLE_CLIENT_SECRET?: string;
  OAUTH_CALENDLY_CLIENT_ID?: string;
  OAUTH_CALENDLY_CLIENT_SECRET?: string;
  OAUTH_DISCORD_CLIENT_ID?: string;
  OAUTH_DISCORD_CLIENT_SECRET?: string;
  /** Var, tests only: where the Cloudflare OAuth and API calls go. */
  CLOUDFLARE_OAUTH_BASE?: string;
  CLOUDFLARE_API_BASE?: string;
  /**
   * Var, tests only: the same override under the shorter name. `CF_API_BASE`
   * wins over `CLOUDFLARE_API_BASE`; both default to the real API.
   */
  CF_API_BASE?: string;
  /**
   * Vars, tests only: where the GitHub REST calls go. `GH_API_BASE` wins over
   * `GITHUB_API_BASE`; both default to `GH_API` (src/ghapp.ts).
   */
  GH_API_BASE?: string;
  GITHUB_API_BASE?: string;
  /** Var, local dev only. "1" returns the magic link in the /auth/request response. */
  DEV_RETURN_LINK?: string;
  /** Secret. DeepSeek API key: the ticket translation bridge (src/translate.ts). */
  DEEPSEEK_API_KEY?: string;
  /** Var, optional. Workers AI decision model for catch-all email routing (default @cf/cloudflare/clef; also supports @cf/cloudflare/clef-flash or typesafe/jev). */
  EMAIL_TRIAGE_MODEL?: string;
  /** Var, optional. Verified Email Routing destination for technical/ops catch-all mail (defaults to ADMIN_EMAIL). */
  OPS_FORWARD_EMAIL?: string;
  /** Var, optional. Verified Email Routing destination for general catch-all fallback (defaults to mapetek@gmail.com). */
  CATCHALL_FORWARD_EMAIL?: string;
  /**
   * Secret. DataForSEO API key — base64 of `login:password`, sent as
   * `Authorization: Basic <key>` by the SEO desk's Google rank check
   * (src/seo.ts). Unset = rank tracking is skipped and the desk says so.
   */
  DATAFORSEO_API_KEY?: string;
  /** Only a session-secret fallback now that the intercom runs on DeepSeek. */
  OPENROUTER_API_KEY?: string;
  /** Var, optional. DeepSeek model for translation; default deepseek-chat. */
  DEEPSEEK_MODEL?: string;
  /** Var, tests only: where the DeepSeek calls go. */
  DEEPSEEK_API_BASE?: string;
  /** Secret. Optional dedicated API key for cross-family independent diff review (OpenAI-compatible endpoint). */
  REVIEW_API_KEY?: string;
  /** Var. Optional OpenAI-compatible base URL for REVIEW_API_KEY (defaults to https://openrouter.ai/api/v1 when using OPENROUTER_API_KEY). */
  REVIEW_API_BASE?: string;
  /** Var. Optional model id for REVIEW_API_KEY. */
  REVIEW_MODEL?: string;
  /** Var. Optional cross-family model id when routing independent review via OPENROUTER_API_KEY. */
  REVIEW_CROSS_MODEL?: string;
  /** Secret. OpenCode Go key: the cheap, flat-plan reviewer the fleet already runs on. */
  OPENCODE_GO_API_KEY?: string;
  /** Var, optional. OpenAI-compatible base for OpenCode Go review (default https://opencode.ai/inference/go/v1). */
  OPENCODE_GO_REVIEW_BASE?: string;
  /** Var, optional. OpenCode Go review model (default deepseek-v4.1-flash; glm-5.3-flash also works). */
  OPENCODE_GO_REVIEW_MODEL?: string;
  /** Workers AI model for the pre-review, overriding the cross-family default. */
  REVIEW_WORKERS_AI_MODEL?: string;
  /** AI Gateway id the Workers AI calls go through, when one is set up. */
  AI_GATEWAY_ID?: string;
  /** Workers AI: m2m100, the translation fallback (and the engine for 'cloudflare' clients). */
  AI?: Ai;
  /** Var, set by CI at deploy time: the commit this Worker was built from (health checks it). */
  BUILD_SHA?: string;
}

export type HonoEnv = { Bindings: Env };

/**
 * Every portal admin address, in a stable order: ADMIN_EMAIL first (it is the
 * primary, and the address existing deployments already have), then the
 * comma-separated ADMIN_EMAILS, trimmed, lowercased and de-duplicated.
 *
 * This is the single source of truth for "is this person an admin?" — role
 * resolution on sign-in, invite guards, inbound replies and desk mail all call
 * it (or `isAdminEmail`) so a second admin never needs a code change.
 */
export function adminEmails(env: Env): string[] {
  const addresses = `${env.ADMIN_EMAIL ?? ''},${env.ADMIN_EMAILS ?? ''}`
    .split(',')
    .map((address) => address.trim().toLowerCase())
    .filter(Boolean);
  return [...new Set(addresses)];
}

/** Case-insensitive, trimmed membership test against ADMIN_EMAIL + ADMIN_EMAILS. */
export function isAdminEmail(env: Env, email: string | null | undefined): boolean {
  const address = (email ?? '').trim().toLowerCase();
  return address !== '' && adminEmails(env).includes(address);
}

/** The address that stands for "Ali" in mail and settings; the first configured admin. */
export function primaryAdminEmail(env: Env): string | null {
  return adminEmails(env)[0] ?? null;
}

/** Every address explicitly allowed to hold an assistant connection. */
export function assistantEmails(env: Env): string[] {
  const addresses = `${env.ASSISTANT_EMAILS ?? ''}`
    .split(',')
    .map((address) => address.trim().toLowerCase())
    .filter(Boolean);
  return [...new Set(addresses)];
}

/**
 * Whether an account may connect an assistant and use agent tokens. Client
 * accounts may; an address in ASSISTANT_EMAILS may too, without changing its
 * role. Everything else, including other admins, still may not.
 */
export function canUseAssistant(env: Env, user: { email: string; role: string }): boolean {
  return user.role === 'client' || assistantEmails(env).includes(user.email.trim().toLowerCase());
}

export const ALLOWED_ORIGINS = [
  'https://malipetek.dev',
  // The portal lives on ptechsolutions.net; its pages call /api cross-origin.
  'https://ptechsolutions.net',
  'https://www.ptechsolutions.net',
  'http://localhost:4321',
  'http://127.0.0.1:4321',
];

/**
 * Workers Builds gives every non-master branch of the site a preview URL,
 * `<branch>-malipetek-site.malipetek.workers.dev`. Those builds call the
 * production API, so they are allowed by pattern instead of one entry per
 * branch. Only this account's Workers live on malipetek.workers.dev.
 */
const SITE_PREVIEW_ORIGIN = /^https:\/\/[a-z0-9-]+-malipetek-site\.malipetek\.workers\.dev$/;

export function isAllowedOrigin(origin: string): boolean {
  return ALLOWED_ORIGINS.includes(origin) || SITE_PREVIEW_ORIGIN.test(origin);
}

export const encoder = new TextEncoder();
export const decoder = new TextDecoder();

/**
 * Seconds since the epoch — the unit every portal table stores. It lives here
 * rather than in portal.ts so the run-tracking module can use it without
 * importing the portal, which imports the run-tracking module.
 */
export const now = () => Math.floor(Date.now() / 1000);

export function corsHeaders(origin: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'content-type, x-session, authorization',
    'Access-Control-Expose-Headers': 'x-intercom-session',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
  if (origin && isAllowedOrigin(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

export function json(data: unknown, status: number, origin: string | null): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders(origin), 'content-type': 'application/json; charset=utf-8' },
  });
}

export function clientIp(request: Request): string {
  return request.headers.get('cf-connecting-ip') ?? '0.0.0.0';
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(value: string): Uint8Array {
  const pad = value.length % 4 === 0 ? '' : '='.repeat(4 - (value.length % 4));
  const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

/** An opaque, URL-safe random token (32 bytes of entropy). Never stored raw. */
export function randomToken(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

/** Lowercase hex SHA-256 — the only form portal secrets are stored in. */
export async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
}

/** Fixed-window counter in KV. Good enough; not a Durable Object. */
export async function isRateLimited(
  env: Env,
  ip: string,
  bucket: string,
  limit: number,
  windowSeconds: number,
): Promise<boolean> {
  const window = Math.floor(Date.now() / 1000 / windowSeconds);
  const key = `rl:${bucket}:${ip}:${window}`;
  const current = Number((await env.RATE_LIMIT.get(key)) ?? 0);
  if (current >= limit) return true;
  await env.RATE_LIMIT.put(key, String(current + 1), { expirationTtl: windowSeconds + 10 });
  return false;
}

export async function verifyTurnstile(env: Env, token: string | undefined, ip: string): Promise<boolean> {
  // Without a configured secret (local dev), do not block.
  if (!env.TURNSTILE_SECRET_KEY) return true;
  if (!token) return false;

  const form = new FormData();
  form.append('secret', env.TURNSTILE_SECRET_KEY);
  form.append('response', token);
  if (ip && ip !== '0.0.0.0') form.append('remoteip', ip);

  try {
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: form,
    });
    const result = (await response.json()) as { success?: boolean };
    return result.success === true;
  } catch {
    return false;
  }
}

/**
 * Where third-party OAuth sends the browser back to. A redirect_uri the OAuth
 * client has not registered fails before the user sees a consent screen, so
 * this follows OAUTH_CALLBACK_BASE (a registered host), not PORTAL_URL. The
 * callback then hands the browser on to the portal (siteUrl).
 */
export function oauthCallbackBase(env: Env): string {
  return (env.OAUTH_CALLBACK_BASE || env.SITE_URL || 'https://malipetek.dev').replace(/\/+$/, '');
}
