// B2R: HTTP-level bots-worker tests against the real bundled Worker with
// in-memory Durable Object / D1 doubles. Covers authz, CSRF, preview split,
// path safety, deploy gating, limits, push caps, get-messages forwarding and
// the same-origin WebSocket gate.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { signVisitor, VISITOR_COOKIE } from "../src/visitor.ts";
import { LIMITS, LIMIT_MESSAGES, TURN_BUCKETS, chatFrameLimit, dailyTurnsLimit, demoDisabled, nextRateWindow, retryAfterSeconds, type RateValue } from "../src/limits.ts";
import { encryptGatewayToken } from "../src/gateway.ts";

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
const tmp = join(import.meta.dirname, ".tmp-routes.mjs");
writeFileSync(tmp, bundled.outputFiles[0].text);
const worker = (await import(pathToFileURL(tmp).href)).default as {
  fetch(request: Request, env: any): Promise<Response>;
};
try { unlinkSync(tmp); } catch { /* already gone */ }

const SECRET = "b2r-route-secret";
const GATEWAY_SECRET = "b4-route-gateway-secret-0123456789abcdef-0123456789abcdef";
const MANIFEST = readFileSync(new URL("../manifest/poppy.json", import.meta.url), "utf8");
const WAFFLE_MANIFEST = readFileSync(new URL("../manifest/waffle.json", import.meta.url), "utf8");
const WAFFLE = JSON.parse(WAFFLE_MANIFEST);
const BASE = "https://poppy.ptechsolutions.dev";
const PREVIEW = "https://poppy--preview.ptechsolutions.dev";
const WAFFLE_BASE = "https://waffle.ptechsolutions.dev";

async function gatewayRecord(manifest: any, token: string) {
  const sealed = await encryptGatewayToken(GATEWAY_SECRET, manifest.slug, token);
  return {
    slug: manifest.slug,
    accountId: manifest.model.accountId,
    gateway: manifest.model.gateway,
    model: manifest.model.model,
    apiTokenRef: manifest.model.apiTokenRef,
    ciphertext: sealed.ciphertext,
    iv: sealed.iv,
    version: 1,
    createdAt: 1,
    updatedAt: 1,
  };
}

interface Conv { id: string; title: string; createdAt: number; updatedAt: number }
interface Sub { endpoint: string; keys: { p256dh: string; auth: string } }
interface DirState { convs: Map<string, Conv>; subs: Map<string, Sub>; rates: Map<string, RateValue> }

function makeEnv(options: { row?: Record<string, unknown> | null; extra?: Record<string, unknown>; gateway?: Record<string, any> | null } = {}) {
  const baseRow = { slug: "poppy", name: "Poppy", manifest: MANIFEST, state: "ready", preview_deploy: "dep", production_deploy: "dep", preview_manifest: MANIFEST, production_manifest: MANIFEST };
  const row = options.row === undefined ? baseRow : options.row === null ? null : { ...baseRow, ...options.row };
  const dirs = new Map<string, DirState>();
  const directoryNames: string[] = [];
  const agentCalls: Array<{ name: string; phase: string; path?: string }> = [];
  const setManifestCalls: unknown[][] = [];

  function stateFor(name: string): DirState {
    let state = dirs.get(name);
    if (!state) dirs.set(name, (state = { convs: new Map(), subs: new Map(), rates: new Map() }));
    return state;
  }

  function directory(name: string) {
    directoryNames.push(name);
    const state = stateFor(name);
    return {
      async list() {
        return [...state.convs.values()].sort((a, b) => b.updatedAt - a.updatedAt);
      },
      async get(id: string) { return state.convs.get(id) ?? null; },
      async create(id: string, title?: string) {
        const now = Date.now();
        const meta = { id, title: (title || "New chat").slice(0, 80), createdAt: now, updatedAt: now };
        state.convs.set(id, meta);
        return meta;
      },
      async rename(id: string, title: string) {
        const current = state.convs.get(id);
        if (!current) return null;
        current.title = title.slice(0, 80);
        current.updatedAt = Date.now();
        return current;
      },
      async touch(id: string) {
        const current = state.convs.get(id);
        if (!current) return false;
        current.updatedAt = Date.now();
        return true;
      },
      async remove(id: string) { return state.convs.delete(id); },
      async countPushSubscriptions() { return state.subs.size; },
      async hasPushSubscription(endpoint: string) { return state.subs.has(endpoint); },
      async listPushSubscriptions() { return [...state.subs.values()]; },
      async addPushSubscription(s: Sub) { state.subs.set(s.endpoint, s); return { ok: true }; },
      async removePushSubscription(endpoint: string) { return { removed: state.subs.delete(endpoint) ? 1 : 0 }; },
      async takeRate(bucket: string, limit: number, windowMs: number, now = Date.now()) {
        const value = nextRateWindow(state.rates.get(bucket), now, windowMs);
        state.rates.set(bucket, value);
        const allowed = value.count <= limit;
        return { allowed, retryAfter: allowed ? 0 : retryAfterSeconds(value, now, windowMs), count: value.count };
      },
      async peekRate(bucket: string, limit: number, now = Date.now(), windowMs = 24 * 60 * 60_000) {
        const value = state.rates.get(bucket);
        if (!value || now - value.windowStart >= windowMs) return { allowed: true, retryAfter: 0, count: 0 };
        const allowed = value.count < limit;
        return { allowed, retryAfter: allowed ? 0 : retryAfterSeconds(value, now, windowMs), count: value.count };
      },
    };
  }

  function agent(name: string) {
    return {
      async setManifest(...args: unknown[]) { agentCalls.push({ name, phase: "setManifest" }); setManifestCalls.push(args); return { ok: true }; },
      async fetch(request: Request) {
        agentCalls.push({ name, phase: "fetch", path: new URL(request.url).pathname });
        return new Response(JSON.stringify({ forwarded: true }), { status: 200, headers: { "content-type": "application/json" } });
      },
      async wipe() { agentCalls.push({ name, phase: "wipe" }); return { ok: true }; },
    };
  }

  const env: any = {
    DB: {
      prepare(sql: string) {
        return {
          bind(...values: unknown[]) {
            return {
              async first() {
                if (sql.includes("FROM bots")) return row && values[0] === row.slug ? row : null;
                if (sql.includes("FROM bot_gateway_credentials")) {
                  const g = options.gateway;
                  if (!g || !row || values[0] !== row.slug) return null;
                  return {
                    slug: g.slug,
                    account_id: g.accountId,
                    gateway_id: g.gateway,
                    model_id: g.model,
                    token_ref: g.apiTokenRef,
                    token_ciphertext: g.ciphertext,
                    token_iv: g.iv,
                    version: g.version,
                    created_at: g.createdAt,
                    updated_at: g.updatedAt,
                  };
                }
                return null;
              },
            };
          },
        };
      },
    },
    SITES: { async get() { return null; } },
    BotDirectory: { getByName(name: string) { return directory(name); } },
    BotAgent: { getByName(name: string) { return agent(name); } },
    SESSION_SECRET: SECRET,
    BOT_SECRET_KEY: GATEWAY_SECRET,
    VAPID_PUBLIC_KEY: "test-public-key",
    VAPID_PRIVATE_KEY: "test-private-key",
    VAPID_SUBJECT: "mailto:hello@ptechsolutions.net",
    AI: {},
    ...options.extra,
  };
  return { env, dirs, directoryNames, agentCalls, setManifestCalls, row, stateFor };
}

let visitorCount = 0;
function newVisitor(): string {
  visitorCount++;
  return `00000000-0000-4000-8000-${String(visitorCount).padStart(12, "0")}`;
}

async function authed(visitorId: string | null, url: string, init: RequestInit = {}): Promise<Request> {
  const headers = new Headers(init.headers);
  if (visitorId) headers.set("cookie", `${VISITOR_COOKIE}=${await signVisitor(SECRET, visitorId)}`);
  if (!headers.has("origin")) headers.set("origin", new URL(url).origin);
  const method = (init.method ?? "GET").toUpperCase();
  if ((method === "POST" || method === "PATCH") && !headers.has("content-type")) headers.set("content-type", "application/json");
  return new Request(url, { ...init, headers });
}
const call = (env: any, visitorId: string | null, url: string, init?: RequestInit) =>
  authed(visitorId, url, init).then((request) => worker.fetch(request, env));

async function createConversation(env: any, visitorId: string, base = BASE): Promise<{ id: string }> {
  const response = await call(env, visitorId, `${base}/api/conversations`, { method: "POST", body: JSON.stringify({ title: "A chat" }) });
  assert.equal(response.status, 201, await response.clone().text());
  return response.json();
}
const sub = (endpoint: string, extra: Partial<{ p256dh: string; auth: string }> = {}) => ({
  endpoint,
  expirationTime: null,
  keys: { p256dh: "p".repeat(40), auth: "a".repeat(16), ...extra },
});

test("a seeded bot with no channel pointer is not live yet — APIs/config too, not just static assets", async () => {
  const unlive = makeEnv({ row: { production_deploy: null } });
  const config = await call(unlive.env, null, `${BASE}/api/config`);
  assert.equal(config.status, 404);
  assert.equal(await config.text(), "This bot is not live yet.");
  const session = await call(unlive.env, null, `${BASE}/api/session`);
  assert.equal(session.status, 404, "no visitor cookie is minted before a deploy exists");
  const preview = await call(unlive.env, null, `${PREVIEW}/api/config`);
  assert.equal(preview.status, 200, "the preview channel with its own pointer still works");
  assert.equal(preview.headers.get("x-robots-tag"), "noindex");

  const paused = makeEnv({ row: { state: "paused" } });
  const refused = await call(paused.env, null, `${BASE}/api/config`);
  assert.equal(refused.status, 404);
  assert.equal(await refused.text(), "This bot is not live yet.");
});

test("/api/session mints a __Host cookie, rejects duplicate names, and expires the legacy cookie", async () => {
  const { env } = makeEnv();
  const fresh = await worker.fetch(new Request(`${BASE}/api/session`, { headers: { "cf-connecting-ip": "198.51.100.4" } }), env);
  assert.equal(fresh.status, 200);
  const setCookies = fresh.headers.getSetCookie();
  assert.ok(setCookies.some((c) => c.startsWith(`__Host-pt_bot_vid=`) && /Secure/.test(c) && /Path=\//.test(c)));
  assert.equal(setCookies.some((c) => /^pt_bot_vid=/.test(c)), false, "fresh visit does not drop a legacy cookie");

  const legacy = await signVisitor(SECRET, newVisitor());
  const migrated = await worker.fetch(new Request(`${BASE}/api/session`, { headers: { cookie: `pt_bot_vid=${legacy}`, "cf-connecting-ip": "198.51.100.4" } }), env);
  assert.equal(migrated.status, 200);
  assert.equal((await migrated.json() as { visitor: string }).visitor, "new", "the legacy name is ignored, not trusted");
  const legacyHeaders = migrated.headers.getSetCookie();
  assert.ok(legacyHeaders.some((c) => c.includes("pt_bot_vid=;") && c.includes("Max-Age=0")));

  const value = (await signVisitor(SECRET, newVisitor()));
  const dup = await worker.fetch(new Request(`${BASE}/api/session`, { headers: { cookie: `__Host-pt_bot_vid=${value}; __Host-pt_bot_vid=${value}` } }), env);
  assert.equal(dup.status, 400);
});

test("binding headers are trusted only when the shared slug rule accepts them; the host fallback agrees", async () => {
  const { env } = makeEnv();
  const viaHeader = await worker.fetch(
    new Request("https://any-host.example/api/config", { headers: { "x-ptech-bot": "poppy", "x-ptech-bot-channel": "preview" } }),
    env,
  );
  assert.equal(viaHeader.status, 200);
  assert.equal(viaHeader.headers.get("x-robots-tag"), "noindex");
  for (const bad of ["poppy--preview", "www", "api", "ab"]) {
    const response = await worker.fetch(
      new Request("https://any-host.example/api/config", { headers: { "x-ptech-bot": bad, "x-ptech-bot-channel": "production" } }),
      env,
    );
    assert.equal(response.status, 404, bad);
  }
  const fallback = await worker.fetch(new Request(`${BASE}/api/config`), env);
  assert.equal(fallback.status, 200);
});

test("visitor A's conversations are invisible/untouchable to visitor B, and preview is a separate namespace", async () => {
  const { env } = makeEnv();
  const a = newVisitor();
  const b = newVisitor();
  const conv = await createConversation(env, a);
  const listA = await (await call(env, a, `${BASE}/api/conversations`)).json() as { conversations: Conv[] };
  assert.equal(listA.conversations.length, 1);
  const listB = await (await call(env, b, `${BASE}/api/conversations`)).json() as { conversations: Conv[] };
  assert.equal(listB.conversations.length, 0);
  const patch = await call(env, b, `${BASE}/api/conversations/${conv.id}`, { method: "PATCH", body: JSON.stringify({ title: "hijack" }) });
  assert.equal(patch.status, 404);
  const del = await call(env, b, `${BASE}/api/conversations/${conv.id}`, { method: "DELETE" });
  assert.equal(del.status, 404);
  const previewList = await (await call(env, a, `${PREVIEW}/api/conversations`)).json() as { conversations: Conv[] };
  assert.equal(previewList.conversations.length, 0, "preview uses its own DO namespace");
});

test("CSRF: cross-origin JSON posts and cross-origin chat WebSockets are refused; same-origin JSON is accepted", async () => {
  const { env, agentCalls } = makeEnv();
  const v = newVisitor();
  const evil = await call(env, v, `${BASE}/api/conversations`, {
    method: "POST",
    headers: { origin: "https://sibling.ptechsolutions.dev" },
    body: "{}",
  });
  assert.equal(evil.status, 403);
  const evilSubscribe = await call(env, v, `${BASE}/api/push/subscribe`, {
    method: "POST",
    headers: { origin: "https://sibling.ptechsolutions.dev" },
    body: JSON.stringify(sub("https://push.example.test/evil")),
  });
  assert.equal(evilSubscribe.status, 403, "the B3 push-subscribe CSRF path is closed");

  const wrongType = await authed(v, `${BASE}/api/conversations`, { method: "POST", body: "{}" });
  wrongType.headers.delete("content-type");
  const wrongTypeResponse = await worker.fetch(wrongType, env);
  assert.equal(wrongTypeResponse.status, 415);

  const good = await createConversation(env, v);

  const crossWs = await worker.fetch(
    await authed(v, `${BASE}/api/chat/${good.id}`, {
      headers: { origin: "https://sibling.ptechsolutions.dev", upgrade: "websocket", connection: "Upgrade" },
    }),
    env,
  );
  assert.equal(crossWs.status, 403);
  assert.equal(agentCalls.filter((c) => c.phase === "fetch").length, 0);

  const sameWs = await worker.fetch(
    await authed(v, `${BASE}/api/chat/${good.id}`, { headers: { origin: BASE, upgrade: "websocket", connection: "Upgrade" } }),
    env,
  );
  assert.equal(sameWs.status, 200);
  assert.equal(agentCalls.filter((c) => c.phase === "fetch").length, 1);
});

test("path traversal is refused and the get-messages preload is forwarded to Think after setManifest", async () => {
  const { env, agentCalls, setManifestCalls } = makeEnv();
  const v = newVisitor();
  const conv = await createConversation(env, v);
  const bad = await call(env, v, `${BASE}/..%2fapi/config`);
  assert.equal(bad.status, 400);

  const get = await call(env, v, `${BASE}/api/chat/${conv.id}/get-messages`);
  assert.equal(get.status, 200);
  assert.deepEqual(await get.json(), { forwarded: true });
  const phases = agentCalls.map((c) => c.phase);
  assert.ok(phases.indexOf("setManifest") >= 0 && phases.indexOf("setManifest") < phases.indexOf("fetch"));
  assert.equal(agentCalls.at(-1)?.path, `/api/chat/${conv.id}/get-messages`);
  const context = setManifestCalls.at(-1)?.[1] as { ipDigest?: string };
  assert.match(context.ipDigest ?? "", /^[0-9a-f]{32}$/, "F1/R1: the hashed IP reaches the DO quota gate");
});

test("per-IP /api/session mint rate, conversation cap, turn quota, push caps and body caps answer 429/4xx", async () => {
  // 1) /api/session per-IP: the 21st mint (10-min window, limit 20) is a 429.
  const sessionEnv = makeEnv().env;
  for (let i = 0; i < LIMITS.sessionPerIp.limit; i++) {
    const r = await worker.fetch(new Request(`${BASE}/api/session`, { headers: { "cf-connecting-ip": "203.0.113.9" } }), sessionEnv);
    assert.equal(r.status, 200, `session ${i}`);
  }
  const throttled = await worker.fetch(new Request(`${BASE}/api/session`, { headers: { "cf-connecting-ip": "203.0.113.9" } }), sessionEnv);
  assert.equal(throttled.status, 429);
  assert.ok(Number(throttled.headers.get("retry-after")) > 0);
  assert.equal((await throttled.json() as { error: string }).error, "rate_limited");

  const { env, directoryNames, stateFor } = makeEnv();
  const v = newVisitor();
  let first: { id: string } | null = null;
  for (let i = 0; i < LIMITS.maxConversations; i++) {
    first = await createConversation(env, v);
  }
  const overCap = await call(env, v, `${BASE}/api/conversations`, { method: "POST", body: "{}" });
  assert.equal(overCap.status, 429);
  assert.equal((await overCap.json() as { error: string }).error, "conversation_limit");
  assert.ok(first);

  // 2) The quota preflight is a non-consuming peek now: BotAgent.onMessage
  // charges the same buckets for the actual WebSocket turn (see
  // test/f1-gates.test.ts). Calling it repeatedly must not eat the budget.
  for (let i = 0; i < LIMITS.turnPreflight.limit + 2; i++) {
    const q = await call(env, v, `${BASE}/api/chat/${first!.id}/quota`, { method: "POST" });
    assert.equal(q.status, 200, `quota peek ${i}: ${await q.clone().text()}`);
  }
  const visitorDir = [...new Set(directoryNames.filter((n) => n.endsWith(":dir")))].at(-1)!;
  assert.ok(visitorDir, "the visitor directory is addressed by the Worker");
  stateFor(visitorDir).rates.set(TURN_BUCKETS.visitorMinute, { windowStart: Date.now(), count: LIMITS.turnPreflight.limit });
  const overQuota = await call(env, v, `${BASE}/api/chat/${first!.id}/quota`, { method: "POST" });
  assert.equal(overQuota.status, 429);
  const quotaBody = await overQuota.json() as { message: string; retryAfter: number };
  assert.equal(quotaBody.message, LIMIT_MESSAGES.turnRate);
  assert.ok(quotaBody.retryAfter > 0);

  // 3) push subscription cap + per-visitor subscribe rate + length caps.
  const pv = newVisitor();
  for (let i = 0; i < LIMITS.maxSubscriptions; i++) {
    const r = await call(env, pv, `${BASE}/api/push/subscribe`, { method: "POST", body: JSON.stringify(sub(`https://push.example.test/send/${i}`)) });
    assert.equal(r.status, 200, `sub ${i}`);
  }
  const overSubs = await call(env, pv, `${BASE}/api/push/subscribe`, { method: "POST", body: JSON.stringify(sub("https://push.example.test/send/overflow")) });
  assert.equal(overSubs.status, 429);
  assert.equal((await overSubs.json() as { error: string }).error, "subscription_limit");

  const inv = newVisitor();
  for (const bad of [
    sub(`https://push.example.test/${"a".repeat(1100)}`),
    sub("https://push.example.test/x", { p256dh: "p".repeat(300) }),
    sub("https://push.example.test/x", { auth: "a".repeat(100) }),
  ]) {
    const r = await call(env, inv, `${BASE}/api/push/subscribe`, { method: "POST", body: JSON.stringify(bad) });
    assert.equal(r.status, 400);
  }

  const body = JSON.stringify({ title: "x".repeat(70 * 1024) });
  const tooBig = await call(env, newVisitor(), `${BASE}/api/conversations`, { method: "POST", body });
  assert.equal(tooBig.status, 413);
});

test("the demos have a kill switch + daily budget guard with honest 429/503 copy", async () => {
  const { env, stateFor } = makeEnv();
  const v = newVisitor();
  const conv = await createConversation(env, v);

  env.BOT_DAILY_TURNS = "1";
  const bucket = `turn:${new Date().toISOString().slice(0, 10)}`;
  stateFor("v1:global:usage").rates.set(bucket, { windowStart: Date.now(), count: 1 });
  const budget = await call(env, v, `${BASE}/api/chat/${conv.id}/quota`, { method: "POST" });
  assert.equal(budget.status, 429);
  assert.equal((await budget.json() as { error: string }).error, "daily_budget");

  env.BOT_DEMO_DISABLED = "1";
  const killed = await call(env, v, `${BASE}/api/chat/${conv.id}/quota`, { method: "POST" });
  assert.equal(killed.status, 503);
  assert.equal((await killed.json() as { message: string }).message, LIMIT_MESSAGES.demoDisabled);
  assert.equal(demoDisabled(env), true);
  assert.equal(dailyTurnsLimit({ BOT_DAILY_TURNS: "7" }), 7);
});

test("chat frame caps: 4000-char message, 200-message / 80k-char context, 256KB frame", () => {
  const frameOf = (messages: unknown[], pad = "") => ({
    type: "cf_agent_use_chat_request",
    id: "req-1",
    init: { body: JSON.stringify({ messages, pad }) },
  });
  const msg = (text: string) => ({ role: "user", parts: [{ type: "text", text }] });
  assert.equal(chatFrameLimit(frameOf([msg("fine")])), null);
  assert.equal(chatFrameLimit(frameOf([msg("x".repeat(LIMITS.maxMessageChars + 1))])), LIMIT_MESSAGES.messageTooLong);
  assert.equal(chatFrameLimit(frameOf(Array.from({ length: LIMITS.maxContextMessages + 1 }, () => msg("hi")))), LIMIT_MESSAGES.contextTooLarge);
  assert.equal(chatFrameLimit(frameOf(Array.from({ length: 30 }, () => msg("x".repeat(3000))))), LIMIT_MESSAGES.contextTooLarge);
  assert.equal(chatFrameLimit(frameOf([msg("hi")], "y".repeat(LIMITS.maxChatFrameBytes))), LIMIT_MESSAGES.contextTooLarge);
  assert.equal(chatFrameLimit({ type: "cf_agent_use_chat_request", id: "r", init: { body: "not json" } }), LIMIT_MESSAGES.contextTooLarge);
});

test("B4 gateway path: missing credential is a safe 503; a valid record is forwarded sealed to the agent, never exposed", async () => {
  const v = newVisitor();
  const waffleRow = { slug: "waffle", name: "Waffle", manifest: WAFFLE_MANIFEST, preview_deploy: "dep", production_deploy: "dep", preview_manifest: WAFFLE_MANIFEST, production_manifest: WAFFLE_MANIFEST };
  const noCred = makeEnv({ row: waffleRow });
  const conv = await createConversation(noCred.env, v, WAFFLE_BASE);
  const missing = await call(noCred.env, v, `${WAFFLE_BASE}/api/chat/${conv.id}/quota`, { method: "POST" });
  assert.equal(missing.status, 503);
  const missingBody = (await missing.json()) as { error: string; message: string };
  assert.equal(missingBody.error, "gateway_not_configured");
  assert.match(missingBody.message, /credential is not configured/i);
  assert.equal((await call(noCred.env, v, `${WAFFLE_BASE}/api/config`).then((r) => r.text())).includes(WAFFLE.model.accountId), false);
  const upgrade = await call(noCred.env, v, `${WAFFLE_BASE}/api/chat/${conv.id}`, {
    headers: { upgrade: "websocket", connection: "Upgrade", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", "sec-websocket-version": "13" },
  });
  assert.equal(upgrade.status, 503);
  // B4R/P1: the 503 paths refresh/clear the DO's stale sealed record instead
  // of leaving it for an open socket, but never forward a chat turn.
  assert.equal(noCred.setManifestCalls.length, 2);
  for (const call of noCred.setManifestCalls) {
    assert.equal((call[1] as { gateway?: unknown }).gateway ?? null, null, "the stale gateway record is cleared");
  }
  assert.equal(noCred.agentCalls.some((call) => call.phase === "fetch"), false, "an uncredentialed gateway bot never forwards a chat turn");

  const TOKEN = "cfut_route_fixture_secret_token_zzzzzz";
  const record = await gatewayRecord(WAFFLE, TOKEN);
  const withCred = makeEnv({ row: waffleRow, gateway: record });
  const conv2 = await createConversation(withCred.env, v, WAFFLE_BASE);
  const validQuota = await call(withCred.env, v, `${WAFFLE_BASE}/api/chat/${conv2.id}/quota`, { method: "POST" });
  assert.equal(validQuota.status, 200, await validQuota.clone().text());
  assert.equal(withCred.setManifestCalls.length, 1, "the quota preflight now refreshes the live DO manifest/credential");
  const forwarded = await call(withCred.env, v, `${WAFFLE_BASE}/api/chat/${conv2.id}`);
  assert.equal(forwarded.status, 200);
  assert.equal(withCred.setManifestCalls.length, 2);
  const context = withCred.setManifestCalls.at(-1)![1] as { gateway?: { ciphertext?: string; apiToken?: string } };
  assert.ok(context.gateway && typeof context.gateway.ciphertext === "string");
  assert.equal("apiToken" in context.gateway!, false);
  for (const text of [JSON.stringify(context), await forwarded.text(), JSON.stringify(record)]) {
    assert.equal(text.includes(TOKEN), false);
  }
  // Public config cannot even see the gateway binding.
  const configText = await call(withCred.env, v, `${WAFFLE_BASE}/api/config`).then((r) => r.text());
  for (const needle of [WAFFLE.model.accountId, WAFFLE.model.gateway, WAFFLE.model.apiTokenRef, TOKEN]) assert.equal(configText.includes(needle), false);

  // The B2R global free-demo budget / demo kill switch must not block a BYO
  // gateway bot. Its per-visitor / burst limits still apply.
  withCred.env.BOT_DAILY_TURNS = "1";
  withCred.env.BOT_DEMO_DISABLED = "1";
  const bucket = `turn:${new Date().toISOString().slice(0, 10)}`;
  withCred.stateFor("v1:global:usage").rates.set(bucket, { windowStart: Date.now(), count: 999 });
  const stillOk = await call(withCred.env, v, `${WAFFLE_BASE}/api/chat/${conv2.id}/quota`, { method: "POST" });
  assert.equal(stillOk.status, 200, await stillOk.clone().text());
});

test("B5: saved manifest edits never change public config until an applied preview snapshot changes", async () => {
  const made = makeEnv();
  assert.ok(made.row);
  const original = await (await call(made.env, null, `${BASE}/api/config`)).json() as { name: string; greeting: string };
  assert.equal(original.name, "Poppy");
  made.row.manifest = JSON.stringify({ ...JSON.parse(MANIFEST), name: "Changed Working Copy", persona: { ...JSON.parse(MANIFEST).persona, greeting: "Unsaved greeting" } });
  const afterSave = await (await call(made.env, null, `${BASE}/api/config`)).json() as { name: string; greeting: string };
  assert.equal(afterSave.name, "Poppy", "the saved working copy is not served");
  assert.equal(afterSave.greeting, original.greeting);

  made.row.preview_manifest = JSON.stringify({ ...JSON.parse(MANIFEST), name: "Changed Preview Snapshot" });
  const afterBuild = await (await call(made.env, null, `${PREVIEW}/api/config`)).json() as { name: string };
  assert.equal(afterBuild.name, "Changed Preview Snapshot", "only an applied immutable snapshot changes what preview serves");
  const production = await (await call(made.env, null, `${BASE}/api/config`)).json() as { name: string };
  assert.equal(production.name, "Poppy", "the preview build leaves production on its own applied snapshot");
});

test("B5R MEDIUM: an Admin-created draft host is 404 not-live; a pointer with a missing snapshot is still 500", async () => {
  const draft = makeEnv({ row: { preview_deploy: null, production_deploy: null, preview_manifest: null, production_manifest: null } });
  const liveConfig = await call(draft.env, null, `${BASE}/api/config`);
  assert.equal(liveConfig.status, 404);
  assert.equal(await liveConfig.text(), "This bot is not live yet.", "no pointer is a draft, not a broken package");
  const previewConfig = await call(draft.env, null, `${PREVIEW}/api/config`);
  assert.equal(previewConfig.status, 404);
  assert.equal(await previewConfig.text(), "This bot is not live yet.");

  const broken = makeEnv({ row: { preview_deploy: "dep", preview_manifest: null } });
  const brokenPreview = await call(broken.env, null, `${PREVIEW}/api/config`);
  assert.equal(brokenPreview.status, 500);
  assert.equal(await brokenPreview.text(), "This bot is not packaged correctly.", "a pointer without its snapshot stays a 500");
  const goodProduction = await call(broken.env, null, `${BASE}/api/config`);
  assert.equal(goodProduction.status, 200, "the other channel keeps serving");
});
