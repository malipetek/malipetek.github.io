// B3 authz: push endpoints require the signed visitor cookie, and every
// visitor's DO name is derived from it — a visitor can only touch their own.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { signVisitor, VISITOR_COOKIE } from "../src/visitor.ts";

// index.ts imports the DO modules (which import `cloudflare:workers`), so for
// Node we bundle it once and give the platform modules inert stubs. This is
// only for the HTTP routing/auth decisions under test.
const CF_STUB =
  "class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }\n" +
  "class RpcTarget {}\nclass WorkerEntrypoint {}\nclass WorkflowEntrypoint {}\nclass EmailMessage {}\n" +
  "const env = {};\nmodule.exports = { DurableObject, RpcTarget, WorkerEntrypoint, WorkflowEntrypoint, EmailMessage, env };";
const bundled = await build({
  entryPoints: [new URL("../src/index.ts", import.meta.url).pathname],
  bundle: true,
  format: "esm",
  platform: "node",
  write: false,
  logLevel: "silent",
  banner: {
    js: 'import { createRequire as __ptechCreateRequire } from "node:module"; globalThis.require = __ptechCreateRequire(import.meta.url);',
  },
  plugins: [
    {
      name: "cloudflare-stubs",
      setup(b) {
        b.onResolve({ filter: /^cloudflare:/ }, (args) => ({ path: args.path, namespace: "cfstub" }));
        b.onLoad({ filter: /.*/, namespace: "cfstub" }, () => ({ contents: CF_STUB, loader: "js" }));
      },
    },
  ],
});
const tmp = join(import.meta.dirname, ".tmp-index.mjs");
writeFileSync(tmp, bundled.outputFiles[0].text);
const worker = (await import(pathToFileURL(tmp).href)).default as { fetch(request: Request, env: never): Promise<Response> };
try {
  unlinkSync(tmp);
} catch {
  /* already gone */
}

const SECRET = "b3-test-secret";
const MANIFEST = readFileSync(new URL("../manifest/poppy.json", import.meta.url), "utf8");
const row = { slug: "poppy", name: "Poppy", manifest: MANIFEST, state: "ready", preview_deploy: "d", production_deploy: "d", preview_manifest: MANIFEST, production_manifest: MANIFEST };

function fakeEnv() {
  const directories = new Map<string, Map<string, { endpoint: string; keys: { p256dh: string; auth: string } }>>();
  const names: string[] = [];

  function directory(name: string) {
    names.push(name);
    let subs = directories.get(name);
    if (!subs) directories.set(name, (subs = new Map()));
    return {
      async list() {
        return [];
      },
      async get() {
        return null;
      },
      async touch() {
        return true;
      },
      async countPushSubscriptions() {
        return subs.size;
      },
      async hasPushSubscription(endpoint: string) {
        return subs.has(endpoint);
      },
      async listPushSubscriptions() {
        return [...subs.values()];
      },
      async addPushSubscription(subscription: { endpoint: string; keys: { p256dh: string; auth: string } }) {
        subs.set(subscription.endpoint, subscription);
        return { ok: true };
      },
      async removePushSubscription(endpoint: string) {
        const had = subs.delete(endpoint);
        return { removed: had ? 1 : 0 };
      },
      async takeRate() {
        return { allowed: true, retryAfter: 0, count: 1 };
      },
      async peekRate() {
        return { allowed: true, retryAfter: 0, count: 0 };
      },
    };
  }

  const env = {
    DB: {
      prepare(sql: string) {
        return {
          bind() {
            return {
              async first() {
                return sql.includes("FROM bots") ? row : null;
              },
            };
          },
        };
      },
    },
    SITES: { async get() { return null; } },
    BotDirectory: { getByName(name: string) { return directory(name); } },
    BotAgent: { getByName() { throw new Error("not used"); } },
    SESSION_SECRET: SECRET,
    VAPID_PUBLIC_KEY: "test-public-key",
    VAPID_PRIVATE_KEY: "test-private-key",
    VAPID_SUBJECT: "mailto:hello@ptechsolutions.net",
    AI: {},
  };
  return { env: env as never, directories, names };
}

let visitorCounter = 0;
function newVisitor() {
  visitorCounter++;
  // deterministic uuid shape
  return `00000000-0000-4000-8000-${String(visitorCounter).padStart(12, "0")}`;
}

async function req(visitorId: string | null, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (visitorId) headers.set("cookie", `${VISITOR_COOKIE}=${await signVisitor(SECRET, visitorId)}`);
  headers.set("origin", "https://poppy.ptechsolutions.dev");
  if ((init.method ?? "GET").toUpperCase() !== "GET" && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  return new Request(`https://poppy.ptechsolutions.dev${path}`, { ...init, headers });
}

const subscription = (endpoint: string) => ({
  endpoint,
  expirationTime: null,
  keys: { p256dh: "p".repeat(40), auth: "a".repeat(16) },
});

test("push endpoints require a signed visitor cookie", async () => {
  const { env } = fakeEnv();
  for (const [path, init] of [
    ["/api/push/status", {}],
    ["/api/push/subscribe", { method: "POST", body: JSON.stringify(subscription("https://push.example.test/send/a")), headers: { "content-type": "application/json" } }],
    ["/api/push/unsubscribe", { method: "POST", body: JSON.stringify({ endpoint: "x" }), headers: { "content-type": "application/json" } }],
    ["/api/push/test", { method: "POST" }],
  ] as Array<[string, RequestInit]>) {
    const response = await worker.fetch(await req(null, path, init), env);
    assert.equal(response.status, 401, path);
  }
  const key = await worker.fetch(await req(null, "/api/push/key"), env);
  assert.equal(key.status, 200);
  const keyBody = (await key.json()) as { publicKey: string };
  assert.equal(keyBody.publicKey, "test-public-key");
});

test("subscribe / status / unsubscribe are scoped to the visitor's own DO", async () => {
  const { env, names } = fakeEnv();
  const a = newVisitor();
  const b = newVisitor();
  const endpoint = "https://push.example.test/send/a";

  const bad = await worker.fetch(await req(a, "/api/push/subscribe", { method: "POST", body: "{}", headers: { "content-type": "application/json" } }), env);
  assert.equal(bad.status, 400, "bad subscription shape is rejected");

  const subscribed = await worker.fetch(await req(a, "/api/push/subscribe", { method: "POST", body: JSON.stringify(subscription(endpoint)), headers: { "content-type": "application/json" } }), env);
  assert.equal(subscribed.status, 200);

  const aStatus = await (await worker.fetch(await req(a, `/api/push/status?endpoint=${encodeURIComponent(endpoint)}`), env)).json() as any;
  assert.equal(aStatus.subscriptions, 1);
  assert.equal(aStatus.subscribed, true);

  const bStatus = await (await worker.fetch(await req(b, `/api/push/status?endpoint=${encodeURIComponent(endpoint)}`), env)).json() as any;
  assert.equal(bStatus.subscriptions, 0);
  assert.equal(bStatus.subscribed, false, "another visitor cannot see visitor A's subscription");
  const bDirName = names[names.length - 1];
  const aDirName = names[0];
  assert.notEqual(bDirName, aDirName, "the directory DO name is derived from the visitor HMAC");

  // B cannot delete A's endpoint through their own directory
  const bUnsub = await (await worker.fetch(await req(b, "/api/push/unsubscribe", { method: "POST", body: JSON.stringify({ endpoint }), headers: { "content-type": "application/json" } }), env)).json() as any;
  assert.equal(bUnsub.removed, 0);
  const still = await (await worker.fetch(await req(a, `/api/push/status?endpoint=${encodeURIComponent(endpoint)}`), env)).json() as any;
  assert.equal(still.subscribed, true);

  const aUnsub = await (await worker.fetch(await req(a, "/api/push/unsubscribe", { method: "POST", body: JSON.stringify({ endpoint }), headers: { "content-type": "application/json" } }), env)).json() as any;
  assert.equal(aUnsub.removed, 1);
  const after = await (await worker.fetch(await req(a, `/api/push/status?endpoint=${encodeURIComponent(endpoint)}`), env)).json() as any;
  assert.equal(after.subscribed, false);
});

test("the test endpoint with no subscription is a 409, not a fake success; method and shape are checked", async () => {
  const { env } = fakeEnv();
  const a = newVisitor();
  const response = await worker.fetch(await req(a, "/api/push/test", { method: "POST" }), env);
  assert.equal(response.status, 409);
  const wrongMethod = await worker.fetch(await req(a, "/api/push/test"), env);
  assert.equal(wrongMethod.status, 405);
  const wrongUnsub = await worker.fetch(await req(a, "/api/push/unsubscribe", { method: "POST", body: "{}", headers: { "content-type": "application/json" } }), env);
  assert.equal(wrongUnsub.status, 400);
});
