/**
 * ptechsolutions-bots (spike) — the bot runtime Worker.
 *
 * Production topology the spike tests: malipetek-sites owns *.ptechsolutions.dev
 * and forwards a bot host to this Worker over a service binding. This Worker has
 * no public route of its own; it trusts the x-ptech-bot-* headers that the sites
 * Worker overwrites after parsing the host.
 *
 * Visitor isolation: the client never names the Durable Object. The Worker reads
 * the signed, HttpOnly visitor cookie, verifies its HMAC, and calls
 * env.BotAgent.getByName(doName(...)) itself. routeAgentRequest() is not mounted,
 * so /agents/BotAgent/<name> cannot reach an object at all.
 */
import { BotAgent } from "./agent";
import type { Env } from "./env";
import {
  doName,
  readCookie,
  signVisitor,
  visitorCookie,
  visitorFromRequest,
  VISITOR_COOKIE,
} from "./visitor";

export { BotAgent };

const DOMAIN = "ptechsolutions.dev";
const SLUG = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

type Channel = "preview" | "production";

interface BotRef {
  slug: string;
  channel: Channel;
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

function stripPort(host: string): string {
  return host.toLowerCase().replace(/:\d+$/, "");
}

/**
 * The sites Worker sets x-ptech-bot / x-ptech-bot-channel after it has parsed
 * and validated the host (overwriting anything the client sent). Falling back
 * to the Host header keeps a direct wrangler dev run working.
 */
export function resolveBot(request: Request): BotRef | null {
  const headerSlug = request.headers.get("x-ptech-bot");
  if (headerSlug) {
    const channel = request.headers.get("x-ptech-bot-channel") === "preview" ? "preview" : "production";
    return SLUG.test(headerSlug) ? { slug: headerSlug, channel } : null;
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

async function issueSession(request: Request, env: Env): Promise<Response> {
  const existing = await visitorFromRequest(env.SESSION_SECRET, request.headers.get("cookie"));
  const visitorId = existing ?? crypto.randomUUID();
  const value = await signVisitor(env.SESSION_SECRET, visitorId);
  const headers: Record<string, string> = {};
  if (!existing) headers["set-cookie"] = visitorCookie(value, isSecure(request));
  return json({ ok: true, visitor: existing ? "existing" : "new" }, 200, headers);
}

function validSubscription(value: unknown): value is {
  endpoint: string;
  expirationTime?: number | null;
  keys: { p256dh: string; auth: string };
} {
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

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const bot = resolveBot(request);
    if (!bot) return json({ error: "unknown bot host" }, 404);

    if (url.pathname === "/api/session") {
      if (request.method !== "GET" && request.method !== "POST") return json({ error: "method not allowed" }, 405);
      return issueSession(request, env);
    }

    if (url.pathname === "/api/push/key") {
      return json({ publicKey: env.VAPID_PUBLIC_KEY });
    }

    // Routing proof: this is the bot Worker's own response to a POST that came
    // through malipetek-sites → service binding.
    if (url.pathname === "/api/bot/echo") {
      return json({
        ok: true,
        method: request.method,
        bot,
        host: request.headers.get("host") ?? null,
        body: await request.text(),
      });
    }

    const visitorRoutes = new Set([
      "/api/bot/chat",
      "/api/push/subscribe",
      "/api/push/unsubscribe",
      "/api/push/test",
      "/api/push/status",
    ]);

    const isChat = url.pathname === "/api/bot/chat" || url.pathname.startsWith("/api/bot/chat/");
    if (visitorRoutes.has(url.pathname) || isChat) {
      const visitorId = await visitorFromRequest(env.SESSION_SECRET, request.headers.get("cookie"));
      if (!visitorId) return json({ error: "missing or invalid visitor cookie" }, 401);

      const name = await doName(env.SESSION_SECRET, bot.slug, bot.channel, visitorId);
      const stub = env.BotAgent.getByName(name);

      if (url.pathname === "/api/bot/chat" || url.pathname.startsWith("/api/bot/chat/")) {
        // WebSocket upgrade (and useAgentChat's /get-messages HTTP fetch) goes
        // to the visitor's own object. The name was derived here, not sent by
        // the client.
        return stub.fetch(request);
      }

      if (url.pathname === "/api/push/subscribe") {
        if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
        const subscription = await request.json().catch(() => null);
        if (!validSubscription(subscription)) return json({ error: "bad subscription" }, 400);
        return json(await stub.addPushSubscription(subscription));
      }

      if (url.pathname === "/api/push/unsubscribe") {
        if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
        const body = (await request.json().catch(() => null)) as { endpoint?: string } | null;
        if (!body?.endpoint) return json({ error: "endpoint required" }, 400);
        return json(await stub.removePushSubscription(body.endpoint));
      }

      if (url.pathname === "/api/push/test") {
        if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
        return json(await stub.sendTestPush());
      }

      return json({ subscriptions: await stub.countPushSubscriptions() });
    }

    // No routeAgentRequest(): the default /agents/:binding/:name path must not
    // be a way to address an object by a client-chosen name.
    if (url.pathname.startsWith("/agents")) return json({ error: "not found" }, 404);

    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
