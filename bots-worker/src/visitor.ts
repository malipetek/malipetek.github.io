/**
 * Signed visitor id — the only thing that picks a BotAgent Durable Object.
 *
 * The browser never names the object: the Worker reads this HttpOnly cookie,
 * verifies the HMAC, and derives the DO name itself (see doName below). A
 * guessed or tampered id fails the signature check, so a client cannot open
 * another visitor's object.
 *
 * B2R: the cookie is `__Host-pt_bot_vid` (host-only, Secure, Path=/), so a
 * sibling `*.ptechsolutions.dev` site cannot plant a Domain cookie under it.
 * The legacy `pt_bot_vid` name is ignored and expired by `/api/session`.
 */
export const VISITOR_COOKIE = "__Host-pt_bot_vid";
export const LEGACY_VISITOR_COOKIE = "pt_bot_vid";
export const VISITOR_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

const encoder = new TextEncoder();

export function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(value: string): Uint8Array {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function hmac(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(data));
  return base64url(new Uint8Array(signature));
}

async function sha256(value: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))));
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** The cookie value: `<random uuid>.<HMAC-SHA256(secret, "visitor:" + id)>`. */
export async function signVisitor(secret: string, visitorId: string): Promise<string> {
  return `${visitorId}.${await hmac(secret, `visitor:${visitorId}`)}`;
}

/** All values for one cookie name, in header order. Duplicates are meaningful. */
export function readCookieValues(header: string | null, name: string): string[] {
  if (!header) return [];
  const out: string[] = [];
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    if (part.slice(0, index).trim() === name) out.push(part.slice(index + 1).trim());
  }
  return out;
}

/**
 * A single, unambiguous cookie value. Two cookies with the same name are
 * rejected outright (null) rather than silently picking the first: a
 * sibling-domain shadow cookie would otherwise win the read.
 */
export function readCookie(header: string | null, name: string): string | null {
  const values = readCookieValues(header, name);
  return values.length === 1 ? values[0] : null;
}

export function visitorCookieCount(header: string | null): number {
  return readCookieValues(header, VISITOR_COOKIE).length;
}

async function verifyWith(secret: string, raw: string): Promise<string | null> {
  const dot = raw.lastIndexOf(".");
  if (dot <= 0) return null;
  const visitorId = raw.slice(0, dot);
  const signature = raw.slice(dot + 1);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(visitorId)) return null;
  const expected = await hmac(secret, `visitor:${visitorId}`);
  return constantTimeEqual(signature, expected) ? visitorId : null;
}

/**
 * The visitor id in a valid signed cookie, or null. Never trusts a bare id.
 * `previousSecret` lets an in-progress rotation (SESSION_SECRET_PREVIOUS)
 * validate cookies minted with the old secret.
 */
export async function visitorFromRequest(
  secret: string,
  cookieHeader: string | null,
  previousSecret?: string | null,
): Promise<string | null> {
  const raw = readCookie(cookieHeader, VISITOR_COOKIE);
  if (!raw) return null;
  const current = await verifyWith(secret, raw);
  if (current) return current;
  if (previousSecret) return verifyWith(previousSecret, raw);
  return null;
}

/**
 * Set the host-only __Host cookie. `__Host-` requires Secure, Path=/ and no
 * Domain — every attribute here is required, not a preference.
 */
export function visitorCookie(value: string): string {
  return [
    `${VISITOR_COOKIE}=${value}`,
    "Path=/",
    `Max-Age=${VISITOR_COOKIE_MAX_AGE}`,
    "HttpOnly",
    "SameSite=Lax",
    "Secure",
  ].join("; ");
}

/** Expire the pre-B2R cookie (host-scoped and sibling-domain variants). */
export function expireLegacyVisitorCookies(): string[] {
  return [
    `${LEGACY_VISITOR_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`,
    `${LEGACY_VISITOR_COOKIE}=; Path=/; Domain=ptechsolutions.dev; Max-Age=0; HttpOnly; SameSite=Lax; Secure`,
  ];
}

/**
 * The DO name. It includes the bot + channel (preview has its own state) and
 * a SHA-256 of the visitor id. This is deliberately independent of
 * SESSION_SECRET: rotating the cookie-signing secret must not lose history.
 * The visitor id is a 122-bit random UUID (never client-chosen), so the name
 * is unpredictable; the hash keeps the id out of the object name.
 */
export async function doName(
  bot: string,
  channel: "preview" | "production",
  visitorId: string,
): Promise<string> {
  return `v2:${channel}:${bot}:${(await sha256(`do:${bot}:${channel}:${visitorId}`)).slice(0, 32)}`;
}

export { fromBase64url };
