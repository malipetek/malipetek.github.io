/*
 * B2: malipetek-sites → ptechsolutions-bots routing, and the site path it
 * must leave untouched. No wrangler: a fake D1/R2 and a recording BOTS binding.
 *
 *   node --experimental-strip-types --no-warnings --test test/bots-routing.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import sites from "../../sites-worker/src/index.ts";

interface FakeOptions {
  bots?: Array<{ slug: string }>;
  sites?: Array<{ slug: string; preview_deploy?: string | null; production_deploy?: string | null; spa?: number; state?: string }>;
  manifests?: Record<string, { files: Record<string, { sha: string; size: number; type?: string }> }>;
  blobs?: Record<string, string>;
  noBotsTable?: boolean;
}

function envFor(options: FakeOptions = {}) {
  const bots = options.bots ?? [{ slug: "poppy" }];
  const sitesRows = options.sites ?? [];
  const manifests = options.manifests ?? {};
  const blobs = options.blobs ?? {};
  const forwarded: Array<{ url: string; method: string; headers: Record<string, string>; body: string }> = [];

  const db = {
    prepare(sql: string) {
      return {
        bind(...values: unknown[]) {
          return {
            async first() {
              if (sql.includes("FROM bots")) {
                if (options.noBotsTable) throw new Error("no such table: bots");
                return bots.find((b) => b.slug === values[0]) ?? null;
              }
              if (sql.includes("FROM sites")) {
                const row = sitesRows.find((s) => s.slug === values[0]);
                return row ? { state: "ready", spa: 0, ...row } : null;
              }
              return null;
            },
          };
        },
      };
    },
  };

  const r2 = {
    async get(key: string) {
      if (manifests[key]) {
        const json = JSON.stringify(manifests[key]);
        return { json: async () => JSON.parse(json), text: async () => json, body: new Blob([json]).stream(), httpEtag: '"manifest"' };
      }
      const blob = blobs[key];
      if (blob === undefined) return null;
      return { body: new Blob([blob]).stream(), text: async () => blob, json: async () => JSON.parse(blob), httpEtag: '"blob"' };
    },
  };

  const BOTS = {
    async fetch(request: Request) {
      forwarded.push({
        url: request.url,
        method: request.method,
        headers: Object.fromEntries(request.headers),
        body: await request.text(),
      });
      return new Response("from-bots", { status: 201 });
    },
  };

  return { env: { DB: db, SITES: r2, BOTS } as never, forwarded };
}

const siteManifest = {
  files: {
    "index.html": { sha: "a".repeat(64), size: 15, type: "text/html" },
    "404.html": { sha: "b".repeat(64), size: 14, type: "text/html" },
  },
};
const siteBlobs = { [`sites/example/blobs/${"a".repeat(64)}`]: "<h1>Example</h1>", [`sites/example/blobs/${"b".repeat(64)}`]: "<h1>Not here</h1>" };
const siteOpts: FakeOptions = {
  sites: [{ slug: "example", ...{ preview_deploy: null, production_deploy: "d1" } }],
  manifests: { "sites/example/deploys/d1/manifest.json": siteManifest, "sites/example/deploys/dp/manifest.json": siteManifest },
  blobs: siteBlobs,
};

test("a bot host POST is forwarded whole (method, body, headers) over the BOTS binding before the 405 gate", async () => {
  const { env, forwarded } = envFor();
  const response = await sites.fetch(
    new Request("https://poppy.ptechsolutions.dev/api/chat/abc", {
      method: "POST",
      body: "hello",
      headers: { "x-ptech-bot": "evil", "x-ptech-bot-channel": "preview" },
    }),
    env,
  );
  assert.equal(response.status, 201);
  assert.equal(await response.text(), "from-bots");
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].method, "POST");
  assert.equal(forwarded[0].url, "https://poppy.ptechsolutions.dev/api/chat/abc");
  assert.equal(forwarded[0].body, "hello");
  // the site-derived values overwrite whatever the client sent
  assert.equal(forwarded[0].headers["x-ptech-bot"], "poppy");
  assert.equal(forwarded[0].headers["x-ptech-bot-channel"], "production");
});

test("a preview bot host is forwarded as --preview channel, and any path reaches the bots Worker", async () => {
  const { env, forwarded } = envFor();
  const response = await sites.fetch(new Request("https://poppy--preview.ptechsolutions.dev/icons/icon-192.png"), env);
  assert.equal(response.status, 201);
  assert.equal(forwarded[0].headers["x-ptech-bot"], "poppy");
  assert.equal(forwarded[0].headers["x-ptech-bot-channel"], "preview");
});

test("the forwarded request keeps the WebSocket upgrade headers", async () => {
  const { env, forwarded } = envFor();
  await sites.fetch(
    new Request("https://poppy.ptechsolutions.dev/api/chat/abc", {
      headers: { upgrade: "websocket", connection: "Upgrade", "sec-websocket-key": "ddd", "sec-websocket-version": "13" },
    }),
    env,
  );
  assert.equal(forwarded[0].headers.upgrade, "websocket");
  assert.equal(forwarded[0].headers.connection, "Upgrade");
});

test("a site host keeps today's behaviour: GET works, POST is 405, no bot call", async () => {
  const { env, forwarded } = envFor(siteOpts);
  const get = await sites.fetch(new Request("https://example.ptechsolutions.dev/"), env);
  assert.equal(get.status, 200);
  assert.equal(await get.text(), "<h1>Example</h1>");

  const post = await sites.fetch(new Request("https://example.ptechsolutions.dev/", { method: "POST", body: "x" }), env);
  assert.equal(post.status, 405);
  assert.equal(await post.text(), "method not allowed");
  assert.equal(forwarded.length, 0);
});

test("an unknown slug still gets the site 404 copy; a bot host does not leak to the site path", async () => {
  const { env, forwarded } = envFor(siteOpts);
  const unknown = await sites.fetch(new Request("https://nobody.ptechsolutions.dev/"), env);
  assert.equal(unknown.status, 404);
  assert.equal(await unknown.text(), "This site is not up yet.");
  assert.equal(forwarded.length, 0);
});

test("a bot slug that exists in sites is a site (bot lookup misses) and keeps serving", async () => {
  const envs = envFor({ ...siteOpts, bots: [] });
  const res = await sites.fetch(new Request("https://example.ptechsolutions.dev/"), envs.env);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "<h1>Example</h1>");
  assert.equal(envs.forwarded.length, 0);
});

test("preview HTML still gets the feedback script (existing preview behaviour untouched)", async () => {
  const { env } = envFor({ ...siteOpts, sites: [{ slug: "example", preview_deploy: "dp" }] });
  const res = await sites.fetch(new Request("https://example--preview.ptechsolutions.dev/"), env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-robots-tag"), "noindex");
  assert.match(await res.text(), /data-malipetek-feedback/);
});

test("apex redirects to the portal (302) and a POST to it is still 405", async () => {
  const { env } = envFor();
  const apex = await sites.fetch(new Request("https://ptechsolutions.dev/"), env);
  assert.equal(apex.status, 302);
  assert.match(apex.headers.get("location") ?? "", /ptechsolutions\.net\/portal/);
  const post = await sites.fetch(new Request("https://ptechsolutions.dev/", { method: "POST" }), env);
  assert.equal(post.status, 405);
});

test("malipetek.online bot hosts still 301 to the canonical host (all methods that were allowed stay allowed)", async () => {
  const { env, forwarded } = envFor();
  const res = await sites.fetch(new Request("https://poppy.malipetek.online/x?y=1"), env);
  assert.equal(res.status, 301);
  assert.equal(res.headers.get("location"), "https://poppy.ptechsolutions.dev/x?y=1");
  assert.equal(forwarded.length, 0);
  const post = await sites.fetch(new Request("https://poppy.malipetek.online/x", { method: "POST" }), env);
  assert.equal(post.status, 405);
});

test("missing bots table falls back to the site path instead of breaking site hosts", async () => {
  const { env } = envFor({ ...siteOpts, noBotsTable: true });
  const res = await sites.fetch(new Request("https://example.ptechsolutions.dev/"), env);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "<h1>Example</h1>");
});

test("no BOTS binding falls back to the site path (old sites worker keeps working)", async () => {
  const { env } = envFor();
  const { BOTS: _unused, ...rest } = env as Record<string, unknown>;
  const res = await sites.fetch(new Request("https://poppy.ptechsolutions.dev/"), rest as never);
  assert.equal(res.status, 404); // site 404 copy (not a bot forward)
  assert.equal(await res.text(), "This site is not up yet.");
});

test("a bot host with a HEAD request still goes to the bots Worker", async () => {
  const { env, forwarded } = envFor();
  const res = await sites.fetch(new Request("https://poppy.ptechsolutions.dev/", { method: "HEAD" }), env);
  assert.equal(res.status, 201);
  assert.equal(forwarded[0].method, "HEAD");
});
