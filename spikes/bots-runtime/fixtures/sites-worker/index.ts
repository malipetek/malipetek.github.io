/**
 * malipetek-sites fixture for the B1 spike.
 *
 * The production sites-worker (malipetek.github.io/sites-worker) owns
 * *.ptechsolutions.dev/* and only allows GET/HEAD. The proposed branch, shown
 * here in isolation, is:
 *
 *   bot host (a slug in the bots registry) → BOTS service binding, all methods
 *   site host                              → the existing GET/HEAD-only serve path
 *
 * The service binding carries the original Request, including Upgrade:
 * websocket for the agent's /api/bot/chat connection. The Worker overwrites
 * x-ptech-bot / x-ptech-bot-channel so the bots Worker can trust them.
 */
interface Env {
  BOTS: Fetcher;
  BOT_SLUGS: string;
}

const DOMAIN = "ptechsolutions.dev";
const SLUG = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const host = (request.headers.get("host") ?? url.hostname).toLowerCase().replace(/:\d+$/, "");

    // Local browser testing only: *.localhost is a secure context in Chrome, so
    // the service worker / Push API work over http. A .dev host is HSTS-preloaded
    // and Chrome would upgrade it to https. Production hosts always go through
    // the DOMAIN branch below.
    let sub: string | null = null;
    if (host.endsWith(".localhost")) {
      sub = host.slice(0, -".localhost".length);
    } else if (host.endsWith(`.${DOMAIN}`)) {
      sub = host.slice(0, -(DOMAIN.length + 1));
    }
    if (sub === null) return new Response("not found", { status: 404 });

    const preview = sub.endsWith("--preview");
    const slug = preview ? sub.slice(0, -"--preview".length) : sub;
    if (!SLUG.test(slug)) return new Response("not found", { status: 404 });

    if (env.BOT_SLUGS.split(",").map((s) => s.trim()).includes(slug)) {
      const forwarded = new Request(request);
      forwarded.headers.set("x-ptech-bot", slug);
      forwarded.headers.set("x-ptech-bot-channel", preview ? "preview" : "production");
      return env.BOTS.fetch(forwarded);
    }

    // Today's site behaviour (the real worker would resolve the deploy here).
    if (request.method !== "GET" && request.method !== "HEAD") return new Response("method not allowed", { status: 405 });
    return new Response(`static site: ${slug}${preview ? " (preview)" : ""}\n`, {
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  },
} satisfies ExportedHandler<Env>;
