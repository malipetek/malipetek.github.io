/**
 * Signed visitor id — the only thing that picks a BotAgent Durable Object.
 *
 * The browser never names the object: the Worker reads this HttpOnly cookie,
 * verifies the HMAC, and derives the DO name itself (see doName below). A
 * guessed or tampered id fails the signature check, so a client cannot open
 * another visitor's object.
 */
export const VISITOR_COOKIE = "pt_bot_vid";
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

export function readCookie(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return null;
}

/** The visitor id in a valid signed cookie, or null. Never trusts a bare id. */
export async function visitorFromRequest(
  secret: string,
  cookieHeader: string | null,
): Promise<string | null> {
  const raw = readCookie(cookieHeader, VISITOR_COOKIE);
  if (!raw) return null;
  const dot = raw.lastIndexOf(".");
  if (dot <= 0) return null;
  const visitorId = raw.slice(0, dot);
  const signature = raw.slice(dot + 1);
  if (!/^[0-9a-f-]{36}$/.test(visitorId)) return null;
  const expected = await hmac(secret, `visitor:${visitorId}`);
  return constantTimeEqual(signature, expected) ? visitorId : null;
}

export function visitorCookie(value: string, secure: boolean): string {
  return [
    `${VISITOR_COOKIE}=${value}`,
    "Path=/",
    `Max-Age=${VISITOR_COOKIE_MAX_AGE}`,
    "HttpOnly",
    "SameSite=Lax",
    ...(secure ? ["Secure"] : []),
  ].join("; ");
}

/**
 * The DO name. It includes the bot + channel (preview has its own state) and an
 * HMAC of the visitor id, so the identity frame a client receives does not
 * reveal the visitor id itself.
 */
export async function doName(
  secret: string,
  bot: string,
  channel: "preview" | "production",
  visitorId: string,
): Promise<string> {
  return `v1:${channel}:${bot}:${await hmac(secret, `do:${bot}:${channel}:${visitorId}`).then((s) => s.slice(0, 32))}`;
}

export { fromBase64url };
