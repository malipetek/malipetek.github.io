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
import { doName, signVisitor, visitorCookie, visitorFromRequest } from "./visitor";

export { BotAgent, BotDirectory };

const DOMAIN = "ptechsolutions.dev";
const SLUG = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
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
    if (!SLUG.test(headerSlug)) return null;
    return { slug: headerSlug, channel: request.headers.get("x-ptech-bot-channel") === "preview" ? "preview" : "production" };
  }
  const host = stripPort(request.headers.get("host") ?? new URL(request.url).hostname);
  if (!host.endsWith(`.${DOMAIN}`)) return null;
  const sub = host.slice(0, -(DOMAIN.length + 1));
  const preview = sub.endsWith("--preview");
  const slug = preview ? sub.slice(0, -"--preview".length) : sub;
  return SLUG.test(slug) ? { slug, channel: preview ? "preview" : "production" } : null;
}

function isSecure(request: Request): boolean {
  return new URL(request.url).protocol === "https:" || request.headers.get("x-forwarded-proto") === "https";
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

function headersFor(path: string, preview: boolean): Record<string, string> {
  return {
    "content-security-policy": CSP,
    "x-content-type-options": "nosniff",
    "referrer-policy": "strict-origin-when-cross-origin",
    ...(preview ? { "x-robots-tag": "noindex" } : {}),
    "cache-control": path === "index.html" || path === "sw.js" || path === "manifest.webmanifest" || path === "accent.css"
      ? "no-cache"
      : "public, max-age=3600",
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
    v.endpoint.length < 2048 &&
    typeof v.keys?.p256dh === "string" &&
    typeof v.keys?.auth === "string"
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

async function handleRequest(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const bot = resolveBot(request);
    if (!bot) return text("not found", 404);

    const row = await env.DB.prepare(
      "SELECT slug, name, manifest, state, preview_deploy, production_deploy FROM bots WHERE slug = ?",
    )
      .bind(bot.slug)
      .first<BotRow>();
    if (!row || row.state !== "ready") return text("This bot is not available.", 404);

    const manifest = manifestOf(row);
    if (!manifest) return text("This bot is not packaged correctly.", 500);

    const deploy = bot.channel === "preview" ? row.preview_deploy : row.production_deploy;

    // ——— API —————————————————————————————————————————————————————
    if (url.pathname.startsWith("/api/")) {
      if (url.pathname === "/api/config") {
        return json(publicConfig(manifest), 200, { "cache-control": "no-store" });
      }

      if (url.pathname === "/api/session") {
        if (request.method !== "GET" && request.method !== "POST") return json({ error: "method not allowed" }, 405);
        const existing = await visitorFromRequest(env.SESSION_SECRET, request.headers.get("cookie"));
        const visitorId = existing ?? crypto.randomUUID();
        const value = await signVisitor(env.SESSION_SECRET, visitorId);
        const headers: Record<string, string> = {};
        if (!existing) headers["set-cookie"] = visitorCookie(value, isSecure(request));
        return json({ ok: true, visitor: existing ? "existing" : "new" }, 200, headers);
      }

      if (url.pathname === "/api/push/key") {
        if (!env.VAPID_PUBLIC_KEY) return json({ error: "not configured" }, 503);
        return json({ publicKey: env.VAPID_PUBLIC_KEY });
      }

      // Everything below needs the signed visitor cookie.
      const visitorId = await visitorFromRequest(env.SESSION_SECRET, request.headers.get("cookie"));
      if (!visitorId) return json({ error: "missing or invalid visitor cookie" }, 401);

      const base = await doName(env.SESSION_SECRET, bot.slug, bot.channel, visitorId);
      const dirStub = env.BotDirectory.getByName(`${base}:dir`);

      if (url.pathname === "/api/conversations") {
        if (request.method === "GET") return json({ conversations: await dirStub.list() });
        if (request.method === "POST") {
          const body = (await request.json().catch(() => ({}))) as { title?: unknown };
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
          const body = (await request.json().catch(() => ({}))) as { title?: unknown };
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
        const stub = env.BotAgent.getByName(`${base}:c:${id}`);
        if (rest === "/get-messages") return json([]);
        await stub.setManifest(manifest, { directoryName: `${base}:dir`, conversationId: id });
        return stub.fetch(request);
      }

      if (url.pathname === "/api/push/subscribe") {
        if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
        const subscription = await request.json().catch(() => null);
        if (!validSubscription(subscription)) return json({ error: "bad subscription" }, 400);
        return json(await dirStub.addPushSubscription(subscription));
      }

      if (url.pathname === "/api/push/unsubscribe") {
        if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
        const body = (await request.json().catch(() => null)) as { endpoint?: string } | null;
        if (!body?.endpoint) return json({ error: "endpoint required" }, 400);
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
        const subscriptions = await dirStub.listPushSubscriptions();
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
    if (!deploy) return text("This bot is not live yet.", 404, bot.channel === "preview" ? { "x-robots-tag": "noindex" } : {});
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
