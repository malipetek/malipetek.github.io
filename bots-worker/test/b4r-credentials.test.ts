// B4R/P1: a live BotAgent/WebSocket must use the current D1 manifest and
// credential generation on every turn (rotation, clear, BOT_SECRET_KEY rotation
// and provider/workflow switches all reach the same open DO).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";
import { generateText } from "ai";
import {
  deleteGatewayCredential,
  getGatewayCredential,
  rotateGatewayCredential,
  setGatewayCredential,
  GATEWAY_ERRORS,
} from "../src/gateway.ts";
import { validateManifest } from "../src/manifest.ts";

const poppy = JSON.parse(readFileSync(new URL("../manifest/poppy.json", import.meta.url), "utf8"));
const waffle = JSON.parse(readFileSync(new URL("../manifest/waffle.json", import.meta.url), "utf8"));
const SECRET = "b4r-test-secret-0123456789abcdef-0123456789abcdef";
const NEW_SECRET = "b4r-new-secret-fedcba9876543210-fedcba9876543210";
const TOKEN_A = "cfut_b4r_token_v1_aaaaaaaaaa";
const TOKEN_B = "cfut_b4r_token_v2_bbbbbbbbbb";
const TOKEN_C = "cfut_b4r_token_v3_cccccccccc";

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
const tmp = join(import.meta.dirname, ".tmp-b4r-credentials.mjs");
writeFileSync(tmp, bundled.outputFiles[0].text);
const { BotAgent } = (await import(pathToFileURL(tmp).href)) as { BotAgent: any };
try { unlinkSync(tmp); } catch {}

const baseProto = Object.getPrototypeOf(BotAgent.prototype);
const originalOnMessage = baseProto.onMessage;
let allowed: string[] = [];
baseProto.onMessage = async function (_connection: unknown, message: unknown) {
  allowed.push(String(message));
};
test.after(() => { baseProto.onMessage = originalOnMessage; });

function d1FromSqlite(db: DatabaseSync) {
  return {
    prepare(sql: string) {
      let params: unknown[] = [];
      const statement = {
        bind(...values: unknown[]) { params = values; return statement; },
        async first() { return db.prepare(sql).get(...(params as never[])) ?? null; },
        async all() { return { success: true, results: db.prepare(sql).all(...(params as never[])), meta: {} }; },
        async run() {
          const result = db.prepare(sql).run(...(params as never[]));
          return { success: true, meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) } };
        },
      };
      return statement;
    },
  } as unknown as D1Database;
}

function makeDb() {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE sites (slug TEXT PRIMARY KEY, name TEXT)");
  db.exec(readFileSync(new URL("../../worker/migrations/0071_bots.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("../../worker/migrations/0072_bot_gateway_credentials.sql", import.meta.url), "utf8"));
  // B5 runtime reads applied channel snapshots + the current saved model.
  db.exec("ALTER TABLE bots ADD COLUMN preview_manifest TEXT; ALTER TABLE bots ADD COLUMN production_manifest TEXT");
  db.exec("CREATE TRIGGER b4r_test_snapshots AFTER UPDATE OF manifest ON bots BEGIN UPDATE bots SET preview_manifest = NEW.manifest, production_manifest = NEW.manifest WHERE slug = NEW.slug; END");
  db.prepare("INSERT INTO bots (slug, name, manifest, state, preview_deploy, production_deploy, preview_manifest, production_manifest, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)").run(
    "waffle", "Waffle", JSON.stringify(waffle), "ready", "dep", "dep", JSON.stringify(waffle), JSON.stringify(waffle), 1, 1,
  );
  return { db, d1: d1FromSqlite(db) };
}

const fields = (m: any) => ({ accountId: m.model.accountId, gateway: m.model.gateway, model: m.model.model, apiTokenRef: m.model.apiTokenRef });
let seq = 0;
function chatFrame() {
  seq++;
  return JSON.stringify({
    type: "cf_agent_use_chat_request", id: `b4r-req-${seq}`,
    init: { body: JSON.stringify({ messages: [{ role: "user", parts: [{ type: "text", text: "hello" }] }] }) },
  });
}
function conn() {
  const sent: Array<{ type?: string; message?: string }> = [];
  return { sent, connection: { send(data: string) { sent.push(JSON.parse(data)); } } };
}

function makeAgent(env: any, initialManifest = waffle) {
  const agent = Object.create(BotAgent.prototype) as any;
  Object.defineProperty(agent, "cachedManifest", { value: initialManifest, writable: true });
  Object.defineProperty(agent, "cachedGateway", { value: null, writable: true });
  Object.defineProperty(agent, "cachedIpDigest", { value: "0123456789abcdef0123456789abcdef", writable: true });
  Object.defineProperty(agent, "name", { value: "v2:production:waffle:hash:c:conv-1" });
  const sql = { exec: () => ({ toArray: () => [], rowsWritten: 0 }) };
  Object.defineProperty(agent, "ctx", { value: { storage: { sql } } });
  Object.defineProperty(agent, "env", { value: env, writable: true });
  return { agent, sql };
}

const makeEnv = (d1: D1Database, secret = SECRET) => ({
  DB: d1,
  BOT_SECRET_KEY: secret,
  BotDirectory: { getByName: () => ({ async takeRate() { return { allowed: true, retryAfter: 0 }; } }) },
});

async function seedCredential(d1: D1Database, token = TOKEN_A) {
  const status = await setGatewayCredential(d1, "waffle", { ...fields(waffle), token }, SECRET);
  return status;
}

function captureGatewayCalls() {
  const calls: Array<{ auth: string; gateway: string }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers ?? input.headers);
    calls.push({ auth: headers.get("authorization") ?? "", gateway: headers.get("cf-aig-gateway-id") ?? "" });
    const body = url.includes("/ai/v1/chat/completions")
      ? { id: "c", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }
      : { success: true, result: { response: "pong" } };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = original; } };
}

test("B4R P1: rotate v1 → v2 on the same open DO uses v2 on the next turn; clear rejects and clears cache", async () => {
  const { db, d1 } = makeDb();
  const capture = captureGatewayCalls();
  try {
    await seedCredential(d1, TOKEN_A);
    const env = makeEnv(d1);
    const { agent } = makeAgent(env);
    const context = { directoryName: "v2:production:waffle:hash:dir", conversationId: "conv-1", gateway: await getGatewayCredential(d1, "waffle"), ipDigest: "0123456789abcdef0123456789abcdef" };
    await agent.setManifest(waffle, context);

    allowed = [];
    const c1 = conn();
    await agent.onMessage(c1.connection, chatFrame());
    assert.equal(allowed.length, 1, "v1 turn reaches Think");
    assert.equal(agent.cachedGateway.version, 1);
    let model = await agent.getModel();
    await generateText({ model, prompt: "ping" });
    assert.equal(capture.calls.at(-1)?.auth, `Bearer ${TOKEN_A}`);

    // Rotate D1 behind the open socket. Same DO object, no new setManifest call.
    await rotateGatewayCredential(d1, "waffle", { ...fields(waffle), token: TOKEN_B }, SECRET);
    assert.equal((await getGatewayCredential(d1, "waffle"))!.version, 2);
    const c2 = conn();
    await agent.onMessage(c2.connection, chatFrame());
    assert.equal(allowed.length, 2, "the v2 turn reaches Think");
    assert.equal(agent.cachedGateway.version, 2, "same DO adopted the v2 sealed record from D1");
    model = await agent.getModel();
    await generateText({ model, prompt: "ping" });
    assert.equal(capture.calls.at(-1)?.auth, `Bearer ${TOKEN_B}`, "the next model call uses the rotated v2 token");
    assert.equal(JSON.stringify(c2.sent).includes(TOKEN_A), false);

    // Clear D1: the next frame is rejected before Think/model, and the stale
    // sealed record is removed from memory + DO SQLite.
    await deleteGatewayCredential(d1, "waffle");
    const beforeCalls = capture.calls.length;
    const c3 = conn();
    await agent.onMessage(c3.connection, chatFrame());
    assert.equal(allowed.length, 2, "a cleared credential must not reach Think");
    const notice = c3.sent.find((m) => m.type === "ptech:rate-limited");
    assert.equal(notice?.message, GATEWAY_ERRORS.notConfigured);
    assert.equal(agent.cachedGateway, null, "the stale sealed credential is cleared from the DO cache");
    await assert.rejects(async () => await agent.getModel(), /credential is not configured/i);
    assert.equal(capture.calls.length, beforeCalls, "no old token request is made after clear");
  } finally {
    capture.restore();
    db.close();
  }
});

test("B4R P1: same DO adopts demo↔gateway provider and manifest/workflow changes without a reconnect", async () => {
  const { db, d1 } = makeDb();
  try {
    await seedCredential(d1, TOKEN_A);
    const env = makeEnv(d1);
    const { agent } = makeAgent(env);
    await agent.setManifest(waffle, { directoryName: "v2:production:waffle:hash:dir", conversationId: "conv-1", gateway: await getGatewayCredential(d1, "waffle"), ipDigest: "0123456789abcdef0123456789abcdef" });
    allowed = [];
    const c = conn();
    await agent.onMessage(c.connection, chatFrame());
    assert.equal(allowed.length, 1);

    // D1 switches the same bot to the demo provider; the open DO must not
    // keep the gateway manifest/gateway record.
    const demoManifest = { ...poppy, slug: "waffle", name: "Waffle" };
    assert.equal(validateManifest(demoManifest), true);
    db.prepare("UPDATE bots SET manifest = ?, updated_at = ? WHERE slug = ?").run(JSON.stringify(demoManifest), Date.now(), "waffle");
    const c2 = conn();
    await agent.onMessage(c2.connection, chatFrame());
    assert.equal(allowed.length, 2);
    assert.equal(agent.manifest().model.provider, "cloudflare-workers-ai");
    assert.equal(agent.cachedGateway, null, "switching to demo removes the closed gateway record");

    // Switch back to gateway; same DO picks up the gateway manifest and record.
    db.prepare("UPDATE bots SET manifest = ?, updated_at = ? WHERE slug = ?").run(JSON.stringify(waffle), Date.now(), "waffle");
    const c3 = conn();
    await agent.onMessage(c3.connection, chatFrame());
    assert.equal(allowed.length, 3);
    assert.equal(agent.manifest().model.provider, "cloudflare-ai-gateway");
    assert.equal(agent.cachedGateway.version, 1);
    assert.deepEqual(Object.keys(agent.getTools()), ["knowledge_search"]);

    // A live manifest/prompt/workflow edit is picked up on the next turn too.
    const changed = { ...waffle, persona: { ...waffle.persona, systemPrompt: `${waffle.persona.systemPrompt} UPDATED-WORKFLOW-PROMPT` } };
    db.prepare("UPDATE bots SET manifest = ?, updated_at = ? WHERE slug = ?").run(JSON.stringify(changed), Date.now(), "waffle");
    await agent.onMessage(conn().connection, chatFrame());
    assert.match(agent.getSystemPrompt(), /UPDATED-WORKFLOW-PROMPT/);
    assert.deepEqual(Object.keys(agent.getTools()), ["knowledge_search"]);
  } finally { db.close(); }
});

test("B4R P1: BOT_SECRET_KEY rotation rejects until the credential is re-set under the new key", async () => {
  const { db, d1 } = makeDb();
  try {
    await seedCredential(d1, TOKEN_A);
    const envOld = makeEnv(d1, SECRET);
    const { agent } = makeAgent(envOld);
    await agent.setManifest(waffle, { directoryName: "v2:production:waffle:hash:dir", conversationId: "conv-1", gateway: await getGatewayCredential(d1, "waffle"), ipDigest: "0123456789abcdef0123456789abcdef" });
    allowed = [];
    await agent.onMessage(conn().connection, chatFrame());
    assert.equal(allowed.length, 1);

    // Simulate a rotated Worker secret without re-setting the credential.
    envOld.BOT_SECRET_KEY = NEW_SECRET;
    const c2 = conn();
    await agent.onMessage(c2.connection, chatFrame());
    assert.equal(allowed.length, 1, "wrong-key ciphertext must not reach Think");
    assert.equal(c2.sent.find((m) => m.type === "ptech:rate-limited")?.message, GATEWAY_ERRORS.unavailable);
    assert.equal(agent.cachedGateway, null);

    // Re-set the credential under the new secret; the same DO recovers.
    await setGatewayCredential(d1, "waffle", { ...fields(waffle), token: TOKEN_C }, NEW_SECRET);
    await agent.onMessage(conn().connection, chatFrame());
    assert.equal(allowed.length, 2, "re-set credential works on the same DO");
    assert.equal(agent.cachedGateway.version, 2);
  } finally { db.close(); }
});
