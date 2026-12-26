import type { BotManifest } from "./manifest";
/**
 * B4 — per-bot Cloudflare AI Gateway credentials.
 *
 * A credential row is keyed by the bot slug and carries the non-secret binding
 * fields plus an AES-256-GCM ciphertext of the gateway-scoped token. The
 * encryption key is derived from the dedicated Worker secret `BOT_SECRET_KEY`
 * (never from SESSION_SECRET, manifest or a repo file). Every write gets a
 * fresh random 96-bit IV and the AES-GCM AAD binds the payload to its slug.
 *
 * Only server code opens this module. The token plaintext is returned solely by
 * `loadGatewayCredential()` for the model call and is never put in a response,
 * client config, manifest, log line, built asset or D1 plaintext column.
 */
export const GATEWAY_SECRET_NAME = "BOT_SECRET_KEY";
export const GATEWAY_TOKEN_MAX_CHARS = 4096;
export const GATEWAY_TOKEN_MIN_CHARS = 8;
const GATEWAY_AAD = new TextEncoder().encode("ptech:bot-gateway:v1");

const ACCOUNT_ID = /^[0-9a-f]{32}$/i;
const GATEWAY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MODEL_ID = /^[A-Za-z0-9@][A-Za-z0-9@._/:+-]{0,199}$/;
const TOKEN_REF = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export interface GatewayFields {
  accountId: string;
  /** Gateway id passed to createAI({ gateway }). */
  gateway: string;
  model: string;
  apiTokenRef: string;
}

export interface GatewayCredentialRecord extends GatewayFields {
  slug: string;
  /** base64 AES-GCM ciphertext (never the token). */
  ciphertext: string;
  /** base64 random 96-bit IV. */
  iv: string;
  version: number;
  createdAt: number;
  updatedAt: number;
}

export interface GatewayStatus {
  slug: string;
  configured: boolean;
  accountId?: string;
  gateway?: string;
  model?: string;
  apiTokenRef?: string;
  version?: number;
  updatedAt?: number;
}

export interface GatewayCredentialInput extends GatewayFields {
  token: string;
}

export function isAccountId(value: unknown): value is string {
  return typeof value === "string" && ACCOUNT_ID.test(value);
}
export function isGatewayId(value: unknown): value is string {
  return typeof value === "string" && GATEWAY_ID.test(value);
}
export function isGatewayModelId(value: unknown): value is string {
  return typeof value === "string" && MODEL_ID.test(value);
}
export function isApiTokenRef(value: unknown): value is string {
  return typeof value === "string" && TOKEN_REF.test(value);
}

export function gatewayFieldsError(input: Partial<GatewayFields>): string | null {
  if (!isAccountId(input.accountId)) return "accountId must be a 32-character Cloudflare account id";
  if (!isGatewayId(input.gateway)) return "gateway must be 1..64 characters of letters, digits, dot, underscore or hyphen";
  if (!isGatewayModelId(input.model)) return "model must be a valid Workers AI (@cf/...) or AI Gateway catalog id (max 200 chars)";
  if (!isApiTokenRef(input.apiTokenRef)) return "apiTokenRef must be 1..64 lowercase letters, digits, dot, underscore or hyphen";
  return null;
}

export function tokenError(token: unknown): string | null {
  if (typeof token !== "string") return "token must be provided by environment or stdin";
  const trimmed = token.trim();
  if (trimmed.length < GATEWAY_TOKEN_MIN_CHARS) return "token is too short";
  if (trimmed.length > GATEWAY_TOKEN_MAX_CHARS) return "token is too long";
  if (/\s/.test(trimmed)) return "token must not contain whitespace";
  return null;
}

export class GatewayCredentialError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "GatewayCredentialError";
    this.code = code;
  }
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

async function encryptionKey(secret: string | undefined): Promise<CryptoKey> {
  if (typeof secret !== "string" || secret.length < 32) {
    throw new GatewayCredentialError("secret_missing", "BOT_SECRET_KEY is not configured for this Worker (needs a random value of at least 32 characters).");
  }
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function encryptGatewayToken(secret: string | undefined, slug: string, token: string): Promise<{ ciphertext: string; iv: string }> {
  const key = await encryptionKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aad = new Uint8Array([...GATEWAY_AAD, ...new TextEncoder().encode(`:${slug}`)]);
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, key, new TextEncoder().encode(token));
  return { ciphertext: toBase64(new Uint8Array(ciphertext)), iv: toBase64(iv) };
}

export async function decryptGatewayToken(secret: string | undefined, slug: string, ciphertext: string, iv: string): Promise<string> {
  const key = await encryptionKey(secret);
  try {
    const aad = new Uint8Array([...GATEWAY_AAD, ...new TextEncoder().encode(`:${slug}`)]);
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64(iv), additionalData: aad as BufferSource },
      key,
      fromBase64(ciphertext),
    );
    return new TextDecoder().decode(plain);
  } catch {
    // A wrong key, wrong bot/slug or tampered ciphertext all land here. Never
    // include ciphertext, IV, secret or token in this error.
    throw new GatewayCredentialError("decrypt_failed", "The gateway credential could not be decrypted. Check BOT_SECRET_KEY or set the credential again.");
  }
}

/** Server-only decrypt for the model call. Do not put the result in a response. */
export async function loadGatewayCredential(
  db: D1Database,
  slug: string,
  secret: string | undefined,
): Promise<{ accountId: string; gateway: string; model: string; apiTokenRef: string; apiToken: string } | null> {
  const record = await getGatewayCredential(db, slug);
  if (!record) return null;
  const apiToken = await decryptGatewayToken(secret, slug, record.ciphertext, record.iv);
  return {
    accountId: record.accountId,
    gateway: record.gateway,
    model: record.model,
    apiTokenRef: record.apiTokenRef,
    apiToken,
  };
}

export async function getGatewayCredential(db: D1Database, slug: string): Promise<GatewayCredentialRecord | null> {
  const row = await db
    .prepare(
      "SELECT slug, account_id, gateway_id, model_id, token_ref, token_ciphertext, token_iv, version, created_at, updated_at FROM bot_gateway_credentials WHERE slug = ?",
    )
    .bind(slug)
    .first<{
      slug: string;
      account_id: string;
      gateway_id: string;
      model_id: string;
      token_ref: string;
      token_ciphertext: string;
      token_iv: string;
      version: number;
      created_at: number;
      updated_at: number;
    }>();
  if (!row) return null;
  return {
    slug: row.slug,
    accountId: row.account_id,
    gateway: row.gateway_id,
    model: row.model_id,
    apiTokenRef: row.token_ref,
    ciphertext: row.token_ciphertext,
    iv: row.token_iv,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function gatewayStatusOf(record: GatewayCredentialRecord | null, slug = record?.slug ?? ""): GatewayStatus {
  if (!record) return { slug, configured: false };
  return {
    slug: record.slug,
    configured: true,
    accountId: record.accountId,
    gateway: record.gateway,
    model: record.model,
    apiTokenRef: record.apiTokenRef,
    version: record.version,
    updatedAt: record.updatedAt,
  };
}

export async function gatewayStatus(db: D1Database, slug: string): Promise<GatewayStatus> {
  return gatewayStatusOf(await getGatewayCredential(db, slug), slug);
}

/** Validate + encrypt + upsert. The version increments on every set (rotation). */
export async function setGatewayCredential(
  db: D1Database,
  slug: string,
  input: GatewayCredentialInput,
  secret: string | undefined,
): Promise<GatewayStatus> {
  const fieldError = gatewayFieldsError(input);
  if (fieldError) throw new GatewayCredentialError("bad_fields", fieldError);
  const tError = tokenError(input.token);
  if (tError) throw new GatewayCredentialError("bad_token", tError);
  const bot = await db.prepare("SELECT slug FROM bots WHERE slug = ?").bind(slug).first<{ slug: string }>();
  if (!bot) throw new GatewayCredentialError("no_bot", `no bots row for "${slug}" — seed it first`);
  const token = input.token.trim();
  const { ciphertext, iv } = await encryptGatewayToken(secret, slug, token);
  const now = Date.now();
  await db
    .prepare(
      `INSERT INTO bot_gateway_credentials
        (slug, account_id, gateway_id, model_id, token_ref, token_ciphertext, token_iv, version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT(slug) DO UPDATE SET
         account_id = excluded.account_id,
         gateway_id = excluded.gateway_id,
         model_id = excluded.model_id,
         token_ref = excluded.token_ref,
         token_ciphertext = excluded.token_ciphertext,
         token_iv = excluded.token_iv,
         version = bot_gateway_credentials.version + 1,
         updated_at = excluded.updated_at`,
    )
    .bind(slug, input.accountId, input.gateway, input.model, input.apiTokenRef, ciphertext, iv, now, now)
    .run();
  return gatewayStatus(db, slug);
}

export async function rotateGatewayCredential(
  db: D1Database,
  slug: string,
  input: GatewayCredentialInput,
  secret: string | undefined,
): Promise<GatewayStatus> {
  const existing = await getGatewayCredential(db, slug);
  if (!existing) throw new GatewayCredentialError("not_configured", `no gateway credential for "${slug}" — use set first`);
  return setGatewayCredential(db, slug, input, secret);
}

export async function deleteGatewayCredential(db: D1Database, slug: string): Promise<GatewayStatus> {
  await db.prepare("DELETE FROM bot_gateway_credentials WHERE slug = ?").bind(slug).run();
  return gatewayStatus(db, slug);
}

/** Does the sealed record match the non-secret fields the manifest declares? */
export function gatewayRecordMatchesManifest(
  record: GatewayCredentialRecord,
  model: { accountId?: string; gateway?: string; model?: string; apiTokenRef?: string },
): boolean {
  return (
    record.accountId === model.accountId &&
    record.gateway === model.gateway &&
    record.model === model.model &&
    record.apiTokenRef === model.apiTokenRef
  );
}

/** Fixed, safe copy. It must never echo a token, ciphertext or upstream body. */
export const GATEWAY_ERRORS = {
  notConfigured: "This bot's AI gateway credential is not configured yet. The owner needs to add it before this chat can answer.",
  mismatch: "This bot's AI gateway credential does not match its manifest. The owner needs to set the credential again.",
  unavailable: "This bot's AI gateway connection didn't work. Check the gateway, model and token with the bot owner.",
  badGateway: "The AI gateway rejected the request. Check that the gateway token is scoped to this gateway and model.",
} as const;


export type GatewayManifestCheck =
  | { ok: true; record: GatewayCredentialRecord }
  | { ok: false; code: string; message: string };

/**
 * B4R/P1: validate the manifest's gateway binding against the current D1
 * credential and prove the sealed token decrypts. The Worker uses this on
 * every chat request; BotAgent uses it again from onMessage so an already
 * open WebSocket cannot keep using a rotated/cleared credential or a stale
 * manifest. The caller gets only the sealed record; decryption stays in
 * server memory and the token never enters an error or a response.
 */
export async function gatewayForManifest(
  db: D1Database,
  secret: string | undefined,
  manifest: Pick<BotManifest, "slug" | "model">,
): Promise<GatewayManifestCheck | null> {
  if (manifest.model.provider !== "cloudflare-ai-gateway") return null;
  let record: GatewayCredentialRecord | null;
  try {
    record = await getGatewayCredential(db, manifest.slug);
  } catch {
    return { ok: false, code: "gateway_unavailable", message: GATEWAY_ERRORS.unavailable };
  }
  if (!record) return { ok: false, code: "gateway_not_configured", message: GATEWAY_ERRORS.notConfigured };
  if (record.slug !== manifest.slug || !gatewayRecordMatchesManifest(record, manifest.model)) {
    return { ok: false, code: "gateway_mismatch", message: GATEWAY_ERRORS.mismatch };
  }
  if (!secret) return { ok: false, code: "gateway_unavailable", message: GATEWAY_ERRORS.unavailable };
  try {
    await decryptGatewayToken(secret, manifest.slug, record.ciphertext, record.iv);
  } catch {
    return { ok: false, code: "gateway_unavailable", message: GATEWAY_ERRORS.unavailable };
  }
  return { ok: true, record };
}
