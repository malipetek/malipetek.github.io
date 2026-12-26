/** Same-origin / JSON-content checks for the bots Worker (B2R medium #3). */

export function isSameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (origin) {
    try {
      return new URL(origin).origin === new URL(request.url).origin;
    } catch {
      return false;
    }
  }
  // Browsers send Origin on cross-origin POSTs. Sec-Fetch-Site is the modern
  // second signal; non-browser clients send neither and are not a CSRF risk.
  const site = request.headers.get("sec-fetch-site");
  if (site) return site === "same-origin" || site === "none";
  return true;
}

export function isJsonContentType(request: Request): boolean {
  const type = request.headers.get("content-type") ?? "";
  return type.split(";")[0].trim().toLowerCase() === "application/json";
}

/** Mutating APIs: same-origin Origin/Sec-Fetch-Site and JSON content type. */
export function mutationError(request: Request): { status: number; error: string } | null {
  const method = request.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return null;
  if (!isSameOrigin(request)) return { status: 403, error: "cross-origin request refused" };
  if ((method === "POST" || method === "PATCH") && !isJsonContentType(request)) {
    return { status: 415, error: "content-type must be application/json" };
  }
  return null;
}

/** WebSockets are not CORS-protected: require the browser Origin to be ours. */
export function isSameOriginWebSocket(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return false;
  try {
    return new URL(origin).origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

export const MAX_BODY_BYTES = 64 * 1024;

export async function readJsonBody(
  request: Request,
  maxBytes = MAX_BODY_BYTES,
): Promise<{ ok: true; value: unknown } | { ok: false; status: number; error: string }> {
  const length = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(length) && length > maxBytes) return { ok: false, status: 413, error: "request body too large" };
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) {
    return { ok: false, status: 413, error: "request body too large" };
  }
  if (!text.trim()) return { ok: true, value: null };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, status: 400, error: "invalid JSON" };
  }
}
