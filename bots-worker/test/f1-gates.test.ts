// F1/R1: drive the real BotAgent.onMessage gate (not just a pure helper) and
// prove it consumes the same per-visitor minute/day + per-IP minute buckets
// as the quota preflight. Fail-before: before F1 only turn-ws-burst existed,
// so 20/21 visitor-minute frames were all allowed through.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { LIMITS, LIMIT_MESSAGES, TURN_BUCKETS, nextRateWindow, retryAfterSeconds, type RateValue } from "../src/limits.ts";

const CF_STUB =
  "class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }\n" +
  "class RpcTarget {}\nclass WorkerEntrypoint {}\nclass WorkflowEntrypoint {}\nclass EmailMessage {}\n" +
  "const env = {};\nmodule.exports = { DurableObject, RpcTarget, WorkerEntrypoint, WorkflowEntrypoint, EmailMessage, env };";
const bundled = await build({
  entryPoints: [new URL("../src/agent.ts", import.meta.url).pathname],
  bundle: true, format: "esm", platform: "node", write: false, logLevel: "silent",
  banner: { js: 'import { createRequire as __ptechCreateRequire } from "node:module"; globalThis.require = __ptechCreateRequire(import.meta.url);' },
  plugins: [{ name: "cf", setup(b) {
    b.onResolve({ filter: /^cloudflare:/ }, (a) => ({ path: a.path, namespace: "cfstub" }));
    b.onLoad({ filter: /.*/, namespace: "cfstub" }, () => ({ contents: CF_STUB, loader: "js" }));
  } }],
});
const tmp = join(import.meta.dirname, ".tmp-f1-agent.mjs");
writeFileSync(tmp, bundled.outputFiles[0].text);
const { BotAgent } = (await import(pathToFileURL(tmp).href)) as { BotAgent: any };
try { unlinkSync(tmp); } catch {}
const MANIFEST = JSON.parse(readFileSync(new URL("../manifest/poppy.json", import.meta.url), "utf8"));

// Stub only the base Think onMessage dispatch so an allowed frame is observable.
const baseProto = Object.getPrototypeOf(BotAgent.prototype);
const originalOnMessage = baseProto.onMessage;
let allowed: string[] = [];
baseProto.onMessage = async function (_connection: unknown, message: unknown) {
  allowed.push(String(message));
};
test.after(() => { baseProto.onMessage = originalOnMessage; });

class RateStore {
  names = new Map<string, Map<string, RateValue>>();
  name(name: string) {
    let buckets = this.names.get(name);
    if (!buckets) this.names.set(name, (buckets = new Map()));
    return buckets;
  }
  getByName(name: string) {
    const buckets = this.name(name);
    return {
      async takeRate(bucket: string, limit: number, windowMs: number, now = Date.now()) {
        const previous = buckets.get(bucket);
        const value = nextRateWindow(previous ?? null, now, windowMs);
        buckets.set(bucket, value);
        const ok = value.count <= limit;
        return { allowed: ok, retryAfter: ok ? 0 : retryAfterSeconds(value, now, windowMs), count: value.count };
      },
      async peekRate(bucket: string, limit: number, now = Date.now(), windowMs = 24 * 60 * 60_000) {
        const previous = buckets.get(bucket);
        if (!previous || now - previous.windowStart >= windowMs) return { allowed: true, retryAfter: 0, count: 0 };
        const ok = previous.count < limit;
        return { allowed: ok, retryAfter: ok ? 0 : retryAfterSeconds(previous, now, windowMs), count: previous.count };
      },
    };
  }
}

function makeAgent(store: RateStore, name: string, ipDigest: string) {
  const agent = Object.create(BotAgent.prototype) as any;
  Object.defineProperty(agent, "cachedManifest", { value: MANIFEST, writable: true });
  Object.defineProperty(agent, "cachedIpDigest", { value: ipDigest, writable: true });
  Object.defineProperty(agent, "name", { value: name });
  const sql = { exec: () => ({ toArray: () => [], rowsWritten: 0 }) };
  Object.defineProperty(agent, "ctx", { value: { storage: { sql } } });
  const DB = {
    prepare(query: string) {
      if (query.includes("FROM bots")) {
        return { bind: () => ({ first: async () => ({ manifest: JSON.stringify(MANIFEST), state: "ready", preview_deploy: "dep", production_deploy: "dep", preview_manifest: JSON.stringify(MANIFEST), production_manifest: JSON.stringify(MANIFEST) }) }) };
      }
      throw new Error(`unexpected DB query in f1 gate harness: ${query}`);
    },
  };
  Object.defineProperty(agent, "env", { value: { DB, BotDirectory: { getByName: (n: string) => store.getByName(n) } } });
  return agent;
}

let frameSeq = 0;
function chatFrame(text = "hello") {
  frameSeq++;
  return JSON.stringify({
    type: "cf_agent_use_chat_request",
    id: `f1-req-${frameSeq}`,
    init: { body: JSON.stringify({ messages: [{ role: "user", parts: [{ type: "text", text }] }] }) },
  });
}

function conn() {
  const sent: Array<{ type?: string; message?: string; id?: string; error?: boolean; done?: boolean; body?: string }> = [];
  return { sent, connection: { send(data: string) { sent.push(JSON.parse(data)); } } };
}
const noticeOf = (c: { sent: Array<{ type?: string; message?: string }> }) => c.sent.filter((s) => s.type === "ptech:rate-limited").at(-1);
const terminalOf = (c: { sent: Array<{ type?: string }> }) => c.sent.filter((s) => s.type === "cf_agent_use_chat_response").at(-1) as
  | { id?: string; error?: boolean; done?: boolean; body?: string }
  | undefined;

const IP = "0123456789abcdef0123456789abcdef";
const NAME = "v2:production:poppy:visitor-a:c:conv-1";
const DIR = "v2:production:poppy:visitor-a:dir";

test("WS gate: the 21st turn in a minute is rejected with the calm copy (visitor-minute bucket)", async () => {
  const store = new RateStore();
  const agent = makeAgent(store, NAME, IP);
  allowed = [];
  const c = conn();
  for (let i = 0; i < LIMITS.turnPreflight.limit; i++) {
    await agent.onMessage(c.connection, chatFrame());
    assert.equal(allowed.length, i + 1, `frame ${i} must reach Think`);
  }
  const rejectedFrame = chatFrame();
  await agent.onMessage(c.connection, rejectedFrame);
  assert.equal(allowed.length, LIMITS.turnPreflight.limit, "the 21st must not reach Think");
  assert.equal(noticeOf(c)?.message, LIMIT_MESSAGES.turnRate);
  assert.equal(terminalOf(c)?.id, JSON.parse(rejectedFrame).id, "the terminal error frame settles the exact request");
  assert.equal(terminalOf(c)?.error, true);
  assert.equal(terminalOf(c)?.done, true);
  assert.equal(terminalOf(c)?.body, LIMIT_MESSAGES.turnRate);
  assert.equal(store.getByName(DIR) === undefined, false);
  assert.equal(store.name(DIR).has(TURN_BUCKETS.visitorMinute), true);
});

test("WS gate: visitor-day bucket (300/day) stops the next turn and is charged once per allowed turn", async () => {
  const store = new RateStore();
  store.name(DIR).set(TURN_BUCKETS.visitorDay, { windowStart: Date.now(), count: LIMITS.turnVisitorDay.limit - 1 });
  const agent = makeAgent(store, NAME, IP);
  allowed = [];
  const c = conn();
  await agent.onMessage(c.connection, chatFrame());
  assert.equal(allowed.length, 1, "one last turn fits the day quota");
  assert.equal(store.name(DIR).get(TURN_BUCKETS.visitorDay)!.count, LIMITS.turnVisitorDay.limit);
  await agent.onMessage(c.connection, chatFrame());
  assert.equal(allowed.length, 1, "next turn is over the visitor-day limit");
  assert.equal(noticeOf(c)?.message, LIMIT_MESSAGES.turnRate);
  assert.equal(terminalOf(c)?.error, true);
});

test("WS gate: per-IP 120/min is shared across visitors and cannot be skipped by a fresh visitor", async () => {
  const store = new RateStore();
  const ipBucket = `v1:ratelimit:${IP}`;
  store.name(ipBucket).set(TURN_BUCKETS.ipMinute, { windowStart: Date.now(), count: LIMITS.turnPerIp.limit - 1 });
  const a = makeAgent(store, "v2:production:poppy:visitor-a:c:conv-1", IP);
  const b = makeAgent(store, "v2:production:poppy:visitor-b:c:conv-2", IP);
  allowed = [];
  const ca = conn();
  const cb = conn();
  await a.onMessage(ca.connection, chatFrame());
  assert.equal(allowed.length, 1, "the 120th IP turn is allowed");
  assert.equal(store.name(ipBucket).get(TURN_BUCKETS.ipMinute)!.count, LIMITS.turnPerIp.limit);
  await b.onMessage(cb.connection, chatFrame());
  assert.equal(allowed.length, 1, "a different visitor on the same IP is blocked at 121");
  assert.equal(noticeOf(cb)?.message, LIMIT_MESSAGES.turnRate);
  assert.equal(terminalOf(cb)?.error, true);
  assert.equal(store.name(ipBucket).get(TURN_BUCKETS.ipMinute)!.count, LIMITS.turnPerIp.limit + 1);
});

test("WS gate: an invalid/oversized frame is rejected before any quota bucket is charged", async () => {
  const store = new RateStore();
  const agent = makeAgent(store, NAME, IP);
  allowed = [];
  const c = conn();
  const oversized = JSON.stringify({
    type: "cf_agent_use_chat_request",
    id: "big",
    init: { body: JSON.stringify({ messages: [{ role: "user", parts: [{ type: "text", text: "x".repeat(LIMITS.maxMessageChars + 1) }] }] }) },
  });
  await agent.onMessage(c.connection, oversized);
  assert.equal(allowed.length, 0);
  assert.equal(noticeOf(c)?.message, LIMIT_MESSAGES.messageTooLong);
  assert.equal(terminalOf(c)?.body, LIMIT_MESSAGES.messageTooLong);
  assert.equal(store.name(DIR).has(TURN_BUCKETS.visitorMinute), false, "no bucket is consumed by a rejected oversized frame");
  assert.equal(store.name(`v1:ratelimit:${IP}`).has(TURN_BUCKETS.ipMinute), false);
});
