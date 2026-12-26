/**
 * ptechsolutions-bots — the bot runtime Worker.
 *
 * malipetek-sites owns *.ptechsolutions.dev and forwards a bot host (in
 * production and preview, all methods incl. the WebSocket upgrade) over the
 * BOTS service binding, overwriting x-ptech-bot / x-ptech-bot-channel first.
 * This Worker has no route of its own and is not reachable on workers.dev.
 *
 * It reads the `bots` row from the portal D1 (manifest + channel pointers),
 * serves the active channel's immutable deploy from R2 under
 * bots/<slug>/{deploys,blobs}, and routes the chat WebSocket to a BotAgent
 * Durable Object named from the signed visitor cookie — never from a name the
 * client sends.
 */
import { BotAgent } from "./agent";
import { BotDirectory } from "./directory";
import type { ConversationMeta, PushSubscriptionRecord } from "./directory";
import type { Env } from "./env";
import type { BotManifest, BotRow, PublicBotConfig } from "./manifest";
import { publicConfig, validateManifest } from "./manifest";
import { deliverPush, testPushPayload } from "./push";
import { doName, expireLegacyVisitorCookies, LEGACY_VISITOR_COOKIE, readCookieValues, signVisitor, visitorCookie, visitorCookieCount, visitorFromRequest } from "./visitor";
import { cleanSlug } from "../../shared/slugs.ts";
import { mutationError, isSameOriginWebSocket, readJsonBody } from "./csrf";
import { LIMITS, LIMIT_MESSAGES, TURN_BUCKETS, dailyTurnsLimit, demoDisabled, ipDigest } from "./limits";
import { GATEWAY_ERRORS, gatewayRecordMatchesManifest, getGatewayCredential, decryptGatewayToken, type GatewayCredentialRecord } from "./gateway";

export { BotAgent, BotDirectory };

const DOMAIN = "ptechsolutions.dev";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Channel = "preview" | "production";

interface BotRef {
  slug: string;
  channel: Channel;
}

const CSP = [
  "default-src 'self'",
  // Cloudflare's zone-level Web Analytics beacon is auto-injected on this zone.
  "script-src 'self' https://static.cloudflareinsights.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self' https://cloudflareinsights.com",
  "manifest-src 'self'",
  "worker-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

function text(body: string, status: number, extra: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...extra },
  });
}

function stripPort(host: string): string {
  return host.toLowerCase().replace(/:\d+$/, "");
}

/**
 * The sites Worker sets these two headers after validating the host. Falling
 * back to the Host header keeps a one-config `wrangler dev` run possible.
 */
export function resolveBot(request: Request): BotRef | null {
  const headerSlug = request.headers.get("x-ptech-bot");
  if (headerSlug) {
    if (!cleanSlug(headerSlug)) return null;
    return { slug: headerSlug, channel: request.headers.get("x-ptech-bot-channel") === "preview" ? "preview" : "production" };
  }
  const host = stripPort(request.headers.get("host") ?? new URL(request.url).hostname);
  if (!host.endsWith(`.${DOMAIN}`)) return null;
  const sub = host.slice(0, -(DOMAIN.length + 1));
  const preview = sub.endsWith("--preview");
  const slug = preview ? sub.slice(0, -"--preview".length) : sub;
  return cleanSlug(slug) ? { slug, channel: preview ? "preview" : "production" } : null;
}

function assetPath(urlPath: string): string | null {
  let path: string;
  try {
    path = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (!path.startsWith("/")) return null;
  const clean = path.split("/").filter((s) => s && s !== ".").join("/");
  if (clean.split("/").includes("..")) return null;
  if (clean === "") return "index.html";
  return clean.endsWith("/") ? `${clean}index.html` : clean;
}

function contentTypeFor(path: string): string {
  if (path.endsWith(".html")) return "text/html; charset=utf-8";
  if (path.endsWith(".js") || path.endsWith(".mjs")) return "text/javascript; charset=utf-8";
  if (path.endsWith(".css")) return "text/css; charset=utf-8";
  if (path.endsWith(".webmanifest")) return "application/manifest+json; charset=utf-8";
  if (path === "manifest.webmanifest") return "application/manifest+json; charset=utf-8";
  if (path.endsWith(".woff2")) return "font/woff2";
  if (path.endsWith(".svg")) return "image/svg+xml";
  if (path.endsWith(".png")) return "image/png";
  if (path.endsWith(".ico")) return "image/x-icon";
  if (path.endsWith(".json")) return "application/json; charset=utf-8";
  return "application/octet-stream";
}

interface DeployManifest {
  files: Record<string, { sha: string; size: number; type?: string }>;
}

const HASHED_ASSET = /^(?:app|accent)\.[0-9a-f]{8,}\.(?:js|css)$/;

function headersFor(path: string, preview: boolean): Record<string, string> {
  // B2R: app.<hash>.js / app.<hash>.css / accent.<hash>.css are immutable.
  // The shell, SW and manifest are always revalidated so a pointer move is
  // picked up on the next navigation.
  const cacheControl = HASHED_ASSET.test(path)
    ? "public, max-age=31536000, immutable"
    : path === "index.html" || path === "sw.js" || path === "manifest.webmanifest" || path === "build.json"
      ? "no-cache"
      : "public, max-age=3600";
  return {
    "content-security-policy": CSP,
    "x-content-type-options": "nosniff",
    "referrer-policy": "strict-origin-when-cross-origin",
    ...(preview ? { "x-robots-tag": "noindex" } : {}),
    "cache-control": cacheControl,
  };
}

async function loadDeploy(env: Env, slug: string, deploy: string): Promise<DeployManifest | null> {
  const object = await env.SITES.get(`bots/${slug}/deploys/${deploy}/manifest.json`);
  if (!object) return null;
  try {
    return (await object.json()) as DeployManifest;
  } catch {
    return null;
  }
}

async function serveAsset(env: Env, slug: string, deploy: string, path: string, preview: boolean, request: Request): Promise<Response | null> {
  const manifest = await loadDeploy(env, slug, deploy);
  if (!manifest) return null;
  const entry = manifest.files[path];
  if (!entry) return null;
  const object = await env.SITES.get(`bots/${slug}/blobs/${entry.sha}`);
  if (!object) return null;
  const type = entry.type ?? contentTypeFor(path);
  const headers = new Headers({
    ...headersFor(path, preview),
    "content-type": type,
    "content-length": String(entry.size),
  });
  if (object.httpEtag) headers.set("etag", object.httpEtag);
  if (request.headers.get("if-none-match") && object.httpEtag && request.headers.get("if-none-match") === object.httpEtag) {
    return new Response(null, { status: 304, headers });
  }
  if (request.method === "HEAD") return new Response(null, { status: 200, headers });
  return new Response(object.body, { status: 200, headers });
}

function validSubscription(value: unknown): value is PushSubscriptionRecord {
  if (!value || typeof value !== "object") return false;
  const v = value as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
  return (
    typeof v.endpoint === "string" &&
    /^https:\/\//.test(v.endpoint) &&
    v.endpoint.length <= LIMITS.maxEndpointChars &&
    typeof v.keys?.p256dh === "string" &&
    v.keys.p256dh.length > 0 &&
    v.keys.p256dh.length <= LIMITS.maxP256dhChars &&
    typeof v.keys?.auth === "string" &&
    v.keys.auth.length > 0 &&
    v.keys.auth.length <= LIMITS.maxAuthChars
  );
}

function manifestOf(row: BotRow): BotManifest | null {
  try {
    const parsed = JSON.parse(row.manifest) as unknown;
    return validateManifest(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

type GatewayLookup =
  | { ok: true; record: GatewayCredentialRecord }
  | { ok: false; code: string; message: string };

/**
 * B4: load the per-bot credential for a chat request. This validates the
 * non-secret binding against the manifest and proves the stored ciphertext
 * decrypts (server-side only) before the quota preflight says yes. It never
 * logs or returns ciphertext or token.
 */
async function gatewayForChat(env: Env, manifest: BotManifest): Promise<GatewayLookup | null> {
  if (manifest.model.provider !== "cloudflare-ai-gateway") return null;
  let record: GatewayCredentialRecord | null;
  try {
    record = await getGatewayCredential(env.DB, manifest.slug);
  } catch {
    return { ok: false, code: "gateway_unavailable", message: GATEWAY_ERRORS.unavailable };
  }
  if (!record) return { ok: false, code: "gateway_not_configured", message: GATEWAY_ERRORS.notConfigured };
  if (record.slug !== manifest.slug || !gatewayRecordMatchesManifest(record, manifest.model)) {
    return { ok: false, code: "gateway_mismatch", message: GATEWAY_ERRORS.mismatch };
  }
  if (!env.BOT_SECRET_KEY) return { ok: false, code: "gateway_unavailable", message: GATEWAY_ERRORS.unavailable };
  try {
    await decryptGatewayToken(env.BOT_SECRET_KEY, manifest.slug, record.ciphertext, record.iv);
  } catch {
    return { ok: false, code: "gateway_unavailable", message: GATEWAY_ERRORS.unavailable };
  }
  return { ok: true, record };
}

async function requestIpDigest(request: Request): Promise<string> {
  const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
  return ipDigest(ip);
}

async function takeIpRate(
  env: Env,
  request: Request,
  bucket: string,
  limit: number,
  windowMs: number,
): Promise<{ allowed: boolean; retryAfter: number }> {
  const digest = await requestIpDigest(request);
  return env.BotDirectory.getByName(`v1:ratelimit:${digest}`).takeRate(bucket, limit, windowMs);
}

/** Non-consuming IP check for the quota preflight (BotAgent consumes at message time). */
async function peekIpRate(
  env: Env,
  request: Request,
  bucket: string,
  limit: number,
  windowMs: number,
): Promise<{ allowed: boolean; retryAfter: number }> {
  const digest = await requestIpDigest(request);
  return env.BotDirectory.getByName(`v1:ratelimit:${digest}`).peekRate(bucket, limit, Date.now(), windowMs);
}

async function handleRequest(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const bot = resolveBot(request);
    if (!bot) return text("not found", 404);

    const row = await env.DB.prepare(
      "SELECT slug, name, manifest, state, preview_deploy, production_deploy FROM bots WHERE slug = ?",
    )
      .bind(bot.slug)
      .first<BotRow>();
    if (!row || row.state !== "ready") return text("This bot is not live yet.", 404);

    const manifest = manifestOf(row);
    if (!manifest) return text("This bot is not packaged correctly.", 500);

    const deploy = bot.channel === "preview" ? row.preview_deploy : row.production_deploy;
    // State is not enough: seeded rows have no deploy yet. Gate the API and
    // chat on the same ready state + channel pointer as the static shell.
    if (!deploy) return text("This bot is not live yet.", 404);

    // ——— API —————————————————————————————————————————————————————
    if (url.pathname.startsWith("/api/")) {
      const mutation = mutationError(request);
      if (mutation) return json({ error: mutation.error }, mutation.status);

      if (url.pathname === "/api/config") {
        return json(publicConfig(manifest), 200, { "cache-control": "no-store" });
      }

      if (url.pathname === "/api/session") {
        if (request.method !== "GET" && request.method !== "POST") return json({ error: "method not allowed" }, 405);
        if (visitorCookieCount(request.headers.get("cookie")) > 1) {
          return json({ error: "ambiguous visitor cookie" }, 400);
        }
        const existing = await visitorFromRequest(env.SESSION_SECRET, request.headers.get("cookie"), env.SESSION_SECRET_PREVIOUS);
        if (!existing) {
          // Minting a visitor creates DOs: bound it per client IP.
          const gate = await takeIpRate(env, request, "session-create", LIMITS.sessionPerIp.limit, LIMITS.sessionPerIp.windowMs);
          if (!gate.allowed) {
            return json({ error: "rate_limited", message: "Too many new visitors from this address. Try again later." }, 429, {
              "retry-after": String(gate.retryAfter),
            });
          }
        }
        const visitorId = existing ?? crypto.randomUUID();
        const value = await signVisitor(env.SESSION_SECRET, visitorId);
        const response = json({ ok: true, visitor: existing ? "existing" : "new" });
        // Always refresh the cookie: this also moves a rotation (old secret
        // via SESSION_SECRET_PREVIOUS) onto the current signature.
        response.headers.append("set-cookie", visitorCookie(value));
        if (readCookieValues(request.headers.get("cookie"), LEGACY_VISITOR_COOKIE).length > 0) {
          for (const header of expireLegacyVisitorCookies()) response.headers.append("set-cookie", header);
        }
        return response;
      }

      if (url.pathname === "/api/push/key") {
        if (!env.VAPID_PUBLIC_KEY) return json({ error: "not configured" }, 503);
        return json({ publicKey: env.VAPID_PUBLIC_KEY });
      }

      // Everything below needs the signed visitor cookie.
      const visitorId = await visitorFromRequest(env.SESSION_SECRET, request.headers.get("cookie"), env.SESSION_SECRET_PREVIOUS);
      if (!visitorId) return json({ error: "missing or invalid visitor cookie" }, 401);

      const base = await doName(bot.slug, bot.channel, visitorId);
      const dirStub = env.BotDirectory.getByName(`${base}:dir`);

      if (url.pathname === "/api/conversations") {
        if (request.method === "GET") return json({ conversations: await dirStub.list() });
        if (request.method === "POST") {
          if ((await dirStub.list()).length >= LIMITS.maxConversations) {
            return json({ error: "conversation_limit", message: "You've reached the chat limit. Delete an old chat to start a new one." }, 429);
          }
          const gate = await dirStub.takeRate("conversation-create", LIMITS.conversationCreate.limit, LIMITS.conversationCreate.windowMs);
          if (!gate.allowed) {
            return json({ error: "rate_limited", message: "You're creating chats too quickly. Try again in a few minutes." }, 429, {
              "retry-after": String(gate.retryAfter),
            });
          }
          const ipGate = await takeIpRate(env, request, "conversation-create", LIMITS.conversationPerIp.limit, LIMITS.conversationPerIp.windowMs);
          if (!ipGate.allowed) {
            return json({ error: "rate_limited", message: "You're creating chats too quickly. Try again in a few minutes." }, 429, {
              "retry-after": String(ipGate.retryAfter),
            });
          }
          const parsed = await readJsonBody(request);
          if (!parsed.ok) return json({ error: parsed.error }, parsed.status);
          const body = (parsed.value ?? {}) as { title?: unknown };
          const title = typeof body.title === "string" ? body.title.slice(0, 200) : undefined;
          const id = crypto.randomUUID();
          return json(await dirStub.create(id, title), 201);
        }
        return json({ error: "method not allowed" }, 405);
      }

      const convMatch = url.pathname.match(/^\/api\/conversations\/([^/]+)(?:\/(touch))?$/);
      if (convMatch) {
        const id = convMatch[1];
        if (!UUID.test(id)) return json({ error: "not found" }, 404);
        const isTouch = convMatch[2] === "touch";
        if (isTouch) {
          if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
          if (!(await dirStub.touch(id))) return json({ error: "not found" }, 404);
          return json({ ok: true });
        }
        if (request.method === "PATCH") {
          const parsed = await readJsonBody(request);
          if (!parsed.ok) return json({ error: parsed.error }, parsed.status);
          const body = (parsed.value ?? {}) as { title?: unknown };
          if (typeof body.title !== "string") return json({ error: "title required" }, 400);
          const meta = await dirStub.rename(id, body.title);
          return meta ? json(meta) : json({ error: "not found" }, 404);
        }
        if (request.method === "DELETE") {
          const existed = await dirStub.remove(id);
          if (!existed) return json({ error: "not found" }, 404);
          await env.BotAgent.getByName(`${base}:c:${id}`).wipe();
          return json({ ok: true });
        }
        return json({ error: "method not allowed" }, 405);
      }

      const chatMatch = url.pathname.match(/^\/api\/chat\/([^/]+)(\/.*)?$/);
      if (chatMatch) {
        const id = chatMatch[1];
        const rest = chatMatch[2] ?? "";
        if (!UUID.test(id)) return json({ error: "not found" }, 404);
        if (!(await dirStub.get(id))) return json({ error: "not found" }, 404);
        if (request.headers.get("upgrade")?.toLowerCase() === "websocket" && !isSameOriginWebSocket(request)) {
          return json({ error: "cross-origin websocket refused" }, 403);
        }
        const isDemo = manifest.model.provider === "cloudflare-workers-ai";
        if (isDemo && demoDisabled(env)) return json({ error: "demo_disabled", message: LIMIT_MESSAGES.demoDisabled }, 503);
        const gateway = await gatewayForChat(env, manifest);
        const isUpgrade = request.headers.get("upgrade")?.toLowerCase() === "websocket";
        if (gateway && !gateway.ok && (rest === "/quota" || isUpgrade)) {
          return json({ error: gateway.code, message: gateway.message }, 503);
        }
        if (rest === "/quota") {
          if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
          // Preflight is a non-consuming check now: BotAgent.onMessage consumes
          // the same buckets for the actual turn so a direct socket cannot skip
          // them and a normal UI send is charged exactly once.
          const minute = await dirStub.peekRate(TURN_BUCKETS.visitorMinute, LIMITS.turnPreflight.limit, Date.now(), LIMITS.turnPreflight.windowMs);
          if (!minute.allowed) {
            return json({ error: "rate_limited", message: LIMIT_MESSAGES.turnRate, retryAfter: minute.retryAfter }, 429, {
              "retry-after": String(minute.retryAfter),
            });
          }
          const minuteIp = await peekIpRate(env, request, TURN_BUCKETS.ipMinute, LIMITS.turnPerIp.limit, LIMITS.turnPerIp.windowMs);
          if (!minuteIp.allowed) {
            return json({ error: "rate_limited", message: LIMIT_MESSAGES.turnRate, retryAfter: minuteIp.retryAfter }, 429, {
              "retry-after": String(minuteIp.retryAfter),
            });
          }
          const day = await dirStub.peekRate(TURN_BUCKETS.visitorDay, LIMITS.turnVisitorDay.limit, Date.now(), LIMITS.turnVisitorDay.windowMs);
          if (!day.allowed) {
            return json({ error: "rate_limited", message: LIMIT_MESSAGES.turnRate, retryAfter: day.retryAfter }, 429, {
              "retry-after": String(day.retryAfter),
            });
          }
          if (isDemo) {
            // B2R's global free-demo budget is for PTech-paid inference only.
            const globalBucket = `turn:${new Date().toISOString().slice(0, 10)}`;
            const globalGate = await env.BotDirectory.getByName("v1:global:usage").peekRate(globalBucket, dailyTurnsLimit(env));
            if (!globalGate.allowed) return json({ error: "daily_budget", message: LIMIT_MESSAGES.dailyBudget }, 429);
          }
          return json({ ok: true });
        }
        const stub = env.BotAgent.getByName(`${base}:c:${id}`);
        await stub.setManifest(manifest, {
          directoryName: `${base}:dir`,
          conversationId: id,
          gateway: gateway?.ok ? gateway.record : null,
          // B2R's preflight buckets also live in the DO's WS path. Pass only
          // the hashed IP (never the raw address or cookie) so it can charge
          // the same per-visitor + per-IP buckets on every actual frame.
          ipDigest: await requestIpDigest(request),
        });
        return stub.fetch(request);
      }

      if (url.pathname === "/api/push/subscribe") {
        if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
        const parsed = await readJsonBody(request);
        if (!parsed.ok) return json({ error: parsed.error }, parsed.status);
        const subscription = parsed.value;
        if (!validSubscription(subscription)) return json({ error: "bad subscription" }, 400);
        const already = await dirStub.hasPushSubscription(subscription.endpoint);
        if (!already && (await dirStub.countPushSubscriptions()) >= LIMITS.maxSubscriptions) {
          return json({ error: "subscription_limit", message: "This visitor has too many notification devices." }, 429);
        }
        const gate = await dirStub.takeRate("push-subscribe", LIMITS.pushSubscribe.limit, LIMITS.pushSubscribe.windowMs);
        if (!gate.allowed) {
          return json({ error: "rate_limited", message: "Too many notification changes. Try again later." }, 429, {
            "retry-after": String(gate.retryAfter),
          });
        }
        const ipGate = await takeIpRate(env, request, "push-subscribe", LIMITS.pushSubscribePerIp.limit, LIMITS.pushSubscribePerIp.windowMs);
        if (!ipGate.allowed) {
          return json({ error: "rate_limited", message: "Too many notification changes. Try again later." }, 429, {
            "retry-after": String(ipGate.retryAfter),
          });
        }
        return json(await dirStub.addPushSubscription(subscription));
      }

      if (url.pathname === "/api/push/unsubscribe") {
        if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
        const parsed = await readJsonBody(request);
        if (!parsed.ok) return json({ error: parsed.error }, parsed.status);
        const body = (parsed.value ?? null) as { endpoint?: unknown } | null;
        if (typeof body?.endpoint !== "string" || !body.endpoint || body.endpoint.length > LIMITS.maxEndpointChars) {
          return json({ error: "endpoint required" }, 400);
        }
        return json(await dirStub.removePushSubscription(body.endpoint));
      }

      if (url.pathname === "/api/push/status") {
        const endpoint = url.searchParams.get("endpoint");
        const subscriptions = await dirStub.countPushSubscriptions();
        if (endpoint) return json({ subscriptions, subscribed: await dirStub.hasPushSubscription(endpoint) });
        return json({ subscriptions });
      }

      if (url.pathname === "/api/push/test") {
        if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
        const gate = await dirStub.takeRate("push-test", LIMITS.pushTest.limit, LIMITS.pushTest.windowMs);
        if (!gate.allowed) {
          return json({ error: "rate_limited", message: "Too many test notifications. Try again later." }, 429, {
            "retry-after": String(gate.retryAfter),
          });
        }
        const parsed = await readJsonBody(request);
        if (!parsed.ok) return json({ error: parsed.error }, parsed.status);
        const wanted = (parsed.value ?? null) as { endpoint?: unknown } | null;
        let subscriptions: PushSubscriptionRecord[] = await dirStub.listPushSubscriptions();
        if (typeof wanted?.endpoint === "string") {
          // "this device": the client sends its own PushManager endpoint.
          subscriptions = subscriptions.filter((s) => s.endpoint === wanted.endpoint);
        }
        if (subscriptions.length === 0) return json({ error: "no subscription on this device" }, 409);
        const outcome = await deliverPush(env, subscriptions, testPushPayload(manifest.name));
        for (const endpoint of outcome.gone) await dirStub.removePushSubscription(endpoint);
        if (outcome.sent === 0) return json({ error: "push service rejected the test", failed: outcome.failed }, 502);
        return json({ ok: true, sent: outcome.sent, pruned: outcome.gone.length });
      }

      return json({ error: "not found" }, 404);
    }

    if (url.pathname.startsWith("/agents")) return text("not found", 404);

    // ——— static PWA assets from the active channel's immutable deploy ———
    if (request.method !== "GET" && request.method !== "HEAD") return text("method not allowed", 405);

    const path = assetPath(url.pathname);
    if (!path) return text("bad request", 400);
    const hit = await serveAsset(env, bot.slug, deploy, path, bot.channel === "preview", request);
    if (hit) return hit;

    // A navigation path (no file extension) gets the shell; assets 404.
    if (!path.includes(".") || (request.headers.get("accept") ?? "").includes("text/html")) {
      const shell = await serveAsset(env, bot.slug, deploy, "index.html", bot.channel === "preview", request);
      if (shell) return shell;
    }
    return text("not found", 404);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const bot = resolveBot(request);
    const response = await handleRequest(request, env);
    // Every preview response is noindex — including API JSON and 404 text.
    // (A 101 WebSocket upgrade response cannot be re-wrapped.)
    if (bot?.channel === "preview" && response.status !== 101 && !response.headers.has("x-robots-tag")) {
      const headers = new Headers(response.headers);
      headers.set("x-robots-tag", "noindex");
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    }
    return response;
  },
} satisfies ExportedHandler<Env>;
