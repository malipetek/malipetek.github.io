// B4: per-bot gateway credentials (AES-GCM at rest), manifest workflow slots,
// knowledge_search, and the two-bot gateway route/isolation contract.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";
import { generateText } from "ai";
import { writeFileSync, unlinkSync } from "node:fs";
import {
  GatewayCredentialError,
  decryptGatewayToken,
  deleteGatewayCredential,
  gatewayFieldsError,
  gatewayRecordMatchesManifest,
  gatewayStatus,
  gatewayStatusOf,
  getGatewayCredential,
  rotateGatewayCredential,
  setGatewayCredential,
} from "../src/gateway.ts";
import { firstSecretField, publicConfig, validateManifest } from "../src/manifest.ts";
import { KNOWLEDGE_LIMITS, searchKnowledge, validateWorkflow, workflowOf, workflowTools } from "../src/workflow.ts";
import { assertManifest } from "../scripts/build.mjs";

const poppy = JSON.parse(readFileSync(new URL("../manifest/poppy.json", import.meta.url), "utf8"));
const waffle = JSON.parse(readFileSync(new URL("../manifest/waffle.json", import.meta.url), "utf8"));
const SECRET = "b4-test-secret-0123456789abcdef-0123456789abcdef";
const TOKEN_A = "cfut_test_token_waffle_aaaaaaaaaa";
const TOKEN_B = "cfut_test_token_flapjack_bbbbbbbbbb";

function d1FromSqlite(db: DatabaseSync) {
  return {
    prepare(sql: string) {
      let params: unknown[] = [];
      const statement = {
        bind(...values: unknown[]) {
          params = values;
          return statement;
        },
        async first() {
          const row = db.prepare(sql).get(...(params as never[]));
          return row ?? null;
        },
        async all() {
          return { success: true, results: db.prepare(sql).all(...(params as never[])), meta: {} };
        },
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
  db.prepare("INSERT INTO bots (slug, name, manifest, state, created_at, updated_at) VALUES (?,?,?,?,?,?)").run(
    "waffle", "Waffle", JSON.stringify(waffle), "ready", 1, 1,
  );
  const flapjack = {
    ...waffle,
    slug: "flapjack",
    name: "Flapjack",
    icon: { seed: "flapjack" },
    model: {
      provider: "cloudflare-ai-gateway",
      accountId: "fedcba9876543210fedcba9876543210",
      gateway: "flapjack-gateway",
      model: "@cf/zai-org/glm-4.7-flash",
      apiTokenRef: "flapjack-gateway-token",
    },
  };
  db.prepare("INSERT INTO bots (slug, name, manifest, state, created_at, updated_at) VALUES (?,?,?,?,?,?)").run(
    "flapjack", "Flapjack", JSON.stringify(flapjack), "ready", 1, 1,
  );
  return { db, d1: d1FromSqlite(db), flapjack };
}

const fields = (m: any) => ({
  accountId: m.model.accountId,
  gateway: m.model.gateway,
  model: m.model.model,
  apiTokenRef: m.model.apiTokenRef,
});

test("B4 manifest: workflow and gateway fields validate, Poppy stays demo, Waffle is a different fixture", () => {
  assert.equal(validateManifest(poppy), true);
  assert.equal(poppy.model.provider, "cloudflare-workers-ai");
  assert.equal(poppy.model.mode, "demo");
  assert.equal(validateManifest(waffle), true);
  assert.equal(waffle.model.provider, "cloudflare-ai-gateway");
  assert.equal(waffle.model.model, "anthropic/claude-opus-5.6");
  assert.notEqual(waffle.icon.seed, poppy.icon.seed);
  assert.notEqual(waffle.persona.systemPrompt, poppy.persona.systemPrompt);
  assert.notEqual(waffle.starters[0], poppy.starters[0]);
  assert.equal(validateWorkflow(waffle.workflow), null);
  assert.equal(validateWorkflow(undefined), null);
  assert.doesNotThrow(() => assertManifest(waffle, "waffle"));
  assert.doesNotThrow(() => assertManifest(poppy, "poppy"));
  assert.throws(() => assertManifest({ ...waffle, model: { ...waffle.model, apiToken: "inline-secret" } }, "waffle"), /must not carry a secret/i);
  assert.throws(() => assertManifest({ ...waffle, workflow: { tools: ["not_a_tool"], knowledge: [] } }, "waffle"), /workflow|invalid/i);

  const bad = (over: unknown) => validateManifest({ ...waffle, ...(over as object) });
  assert.equal(bad({ workflow: { tools: ["run_shell"], knowledge: [] } }), false);
  assert.equal(bad({ workflow: { tools: ["knowledge_search", "knowledge_search"] } }), false);
  assert.equal(bad({ workflow: { tools: [], schedules: ["nightly"] } }), false);
  assert.equal(bad({ workflow: { tools: [], knowledge: new Array(KNOWLEDGE_LIMITS.entries + 1).fill({ title: "x", text: "y" }) } }), false);
  assert.equal(bad({ workflow: { tools: [], knowledge: [{ title: "x".repeat(KNOWLEDGE_LIMITS.titleChars + 1), text: "y" }] } }), false);
  assert.equal(bad({ workflow: { tools: [], knowledge: [{ title: "x", text: "y".repeat(KNOWLEDGE_LIMITS.textChars + 1) }] } }), false);
  const heavy = Array.from({ length: 11 }, (_, i) => ({ title: `x${i}`, text: "y".repeat(KNOWLEDGE_LIMITS.textChars) }));
  assert.equal(bad({ workflow: { tools: [], knowledge: heavy } }), false, "total knowledge chars cap");
  // Provider/model contract is closed, and non-demo Workers AI must say demo.
  assert.equal(bad({ model: { ...waffle.model, accountId: "not-an-account" } }), false);
  assert.equal(bad({ model: { ...waffle.model, gateway: "has a space" } }), false);
  assert.equal(bad({ model: { provider: "cloudflare-workers-ai", model: "@cf/zai-org/glm-4.7-flash" } }), false);
  assert.equal(bad({ model: { provider: "openai", model: "gpt-x" } }), false);
  // Inline secrets are refused, apiTokenRef is allowed.
  assert.equal(firstSecretField({ ...waffle, model: { ...waffle.model, apiToken: "secret" } }), "model.apiToken");
  assert.equal(firstSecretField(waffle), null);
  assert.equal(bad({ apiKey: "x" }), true, "unknown harmless top-level keys do not fail the light validator");
  // The browser config never exposes the model binding or workflow knowledge.
  const pub = publicConfig(waffle) as unknown as Record<string, unknown>;
  assert.equal("model" in pub, false);
  assert.equal("workflow" in pub, false);
  const text = JSON.stringify(pub);
  for (const needle of [waffle.model.accountId, waffle.model.gateway, waffle.model.apiTokenRef, "More allergens", "systemPrompt"]) {
    assert.equal(text.includes(needle), false, needle);
  }
});

test("workflow tools: only allowlisted built-ins; knowledge_search is bounded, case-insensitive and honest on no match", async () => {
  const wf = workflowOf(waffle);
  const tools: any = workflowTools(wf);
  assert.deepEqual(Object.keys(tools), ["knowledge_search"]);
  assert.deepEqual(Object.keys(workflowTools({ ...wf, tools: [] })), []);
  assert.equal(Object.keys(workflowTools({ tools: [], knowledge: wf.knowledge })).length, 0);
  assert.equal("read" in workflowTools(wf), false, "no workspace filesystem tools come from the workflow helper");

  const hit = await tools.knowledge_search.execute({ query: "OPEN ON A SATURDAY" });
  assert.equal(hit.query, "OPEN ON A SATURDAY");
  assert.equal(hit.count >= 1, true);
  assert.match(hit.matches[0].title, /Cart hours|Allergens/);
  assert.match(hit.matches[0].snippet, /Saturday|allergen|wheat/i);
  assert.ok(hit.matches.length <= 3);
  assert.ok(hit.matches.every((m: any) => typeof m.title === "string" && m.snippet.length <= KNOWLEDGE_LIMITS.textChars));
  const none = await tools.knowledge_search.execute({ query: "quantum tunnelling" });
  assert.equal(none.count, 0);
  assert.deepEqual(none.matches, []);
  assert.ok(searchKnowledge(wf.knowledge, "weekdays").some((m) => /Cart hours/.test(m.title)));
  assert.ok(searchKnowledge(wf.knowledge, "weekdays").every((m) => m.snippet.length <= 280));
  assert.equal(searchKnowledge(wf.knowledge, "weekdays", 1).length, 1);
  assert.equal(searchKnowledge(wf.knowledge, "   ").length, 0);
  // Entries reach the model only through the tool, never the system prompt helper.
  const source = readFileSync(new URL("../src/agent.ts", import.meta.url), "utf8");
  assert.match(source, /knowledge entries never/);
  assert.equal(source.includes("workflow.knowledge.join"), false);
});

test("the built Waffle fixture uses its own manifest (name, accent, seed) and leaks no binding details into assets", () => {
  const build = join(import.meta.dirname, "..", "build", "waffle", "site");
  if (!existsSync(join(build, "index.html"))) assert.fail("run `node scripts/build.mjs waffle` before pnpm test (same fixture rule as Poppy)");
  const html = readFileSync(join(build, "index.html"), "utf8");
  assert.match(html, /<title>Waffle — Breakfast guide<\/title>/);
  assert.equal(html.includes("Poppy"), false, "the template is not hard-coded to Poppy");
  const accent = readdirSync(build).find((f) => /^accent\.[0-9a-f]{8}\.css$/.test(f));
  assert.ok(accent);
  assert.match(readFileSync(join(build, accent!), "utf8"), /--ui-accent:#e23e74/);
  const files: string[] = [];
  const walk = (dir: string) => { for (const f of readdirSync(dir)) { const p = join(dir, f); if (statSync(p).isDirectory()) walk(p); else files.push(p); } };
  walk(build);
  const corpus = files.map((f) => readFileSync(f, "utf8")).join("\n");
  for (const needle of [waffle.model.accountId, waffle.model.gateway, waffle.model.apiTokenRef, TOKEN_A, TOKEN_B]) {
    assert.equal(corpus.includes(needle), false, `${needle} must not be in built assets`);
  }
  // The manifest's icon seed controls the generated accent (theme) — a second seed is visibly different.
  assert.notEqual(readFileSync(join(build, accent!), "utf8"), readdirSync(join(import.meta.dirname, "..", "build", "poppy", "site")).filter((f) => /^accent\./.test(f)).map((f) => readFileSync(join(import.meta.dirname, "..", "build", "poppy", "site", f), "utf8")).join(""));
});

test("gateway credential: set/status/rotate/delete, encrypted at rest, no token or ciphertext in any output", async () => {
  const { d1, db } = makeDb();
  try {
    assert.deepEqual(await gatewayStatus(d1, "waffle"), { slug: "waffle", configured: false });
    await assert.rejects(() => rotateGatewayCredential(d1, "waffle", { ...fields(waffle), token: TOKEN_A }, SECRET), /no gateway credential/);
    const status = await setGatewayCredential(d1, "waffle", { ...fields(waffle), token: TOKEN_A }, SECRET);
    assert.equal(status.configured, true);
    assert.equal(status.accountId, waffle.model.accountId);
    assert.equal(status.gateway, waffle.model.gateway);
    assert.equal(status.model, waffle.model.model);
    assert.equal(status.version, 1);
    assert.equal("token" in status, false);

    const record = await getGatewayCredential(d1, "waffle");
    assert.ok(record);
    const rawRow = db.prepare("SELECT * FROM bot_gateway_credentials WHERE slug = 'waffle'").get() as Record<string, unknown>;
    for (const [column, value] of Object.entries(rawRow)) {
      if (typeof value !== "string") continue;
      assert.equal(value.includes(TOKEN_A), false, `${column} must not carry the plaintext token`);
    }
    assert.notEqual(record!.ciphertext, TOKEN_A);
    assert.equal(Buffer.from(record!.iv, "base64").length, 12);
    assert.equal(await decryptGatewayToken(SECRET, "waffle", record!.ciphertext, record!.iv), TOKEN_A);
    // AAD binds the slug; wrong key/slug and a tampered ciphertext cannot decrypt.
    await assert.rejects(() => decryptGatewayToken(SECRET, "flapjack", record!.ciphertext, record!.iv), /could not be decrypted/);
    await assert.rejects(() => decryptGatewayToken(SECRET + "x", "waffle", record!.ciphertext, record!.iv), /could not be decrypted/);
    const flipped = record!.ciphertext.slice(0, -4) + "AAAA";
    await assert.rejects(() => decryptGatewayToken(SECRET, "waffle", flipped, record!.iv), /could not be decrypted/);

    const status2 = await rotateGatewayCredential(d1, "waffle", { ...fields(waffle), token: TOKEN_A }, SECRET);
    assert.equal(status2.version, 2);
    const record2 = await getGatewayCredential(d1, "waffle");
    assert.notEqual(record2!.ciphertext, record!.ciphertext);
    assert.equal(await decryptGatewayToken(SECRET, "waffle", record2!.ciphertext, record2!.iv), TOKEN_A);

    const secretSnapshot = JSON.stringify([status, status2, gatewayStatusOf(record), gatewayStatusOf(record2)]);
    assert.equal(secretSnapshot.includes(TOKEN_A), false);
    assert.equal(secretSnapshot.includes(record!.ciphertext), false);
    assert.equal(secretSnapshot.includes(record!.iv), false);

    const cleared = await deleteGatewayCredential(d1, "waffle");
    assert.equal(cleared.configured, false);
    assert.equal(await getGatewayCredential(d1, "waffle"), null);
    assert.deepEqual(await gatewayStatus(d1, "waffle"), { slug: "waffle", configured: false });
  } finally { db.close(); }
});

test("gateway credential validation and safe errors never echo the secret", async () => {
  const { d1, db, flapjack } = makeDb();
  try {
    assert.ok(gatewayFieldsError({ ...fields(waffle), accountId: "nope" }));
    assert.ok(gatewayFieldsError({ ...fields(waffle), gateway: "bad space" }));
    assert.ok(gatewayFieldsError({ ...fields(waffle), model: "has space" }));
    await assert.rejects(
      () => setGatewayCredential(d1, "waffle", { ...fields(waffle), token: TOKEN_A }, undefined),
      (error: unknown) => error instanceof GatewayCredentialError && /BOT_SECRET_KEY/.test(String(error)) && !String(error).includes(TOKEN_A),
    );
    await assert.rejects(() => setGatewayCredential(d1, "waffle", { ...fields(waffle), token: "short" }, SECRET), /too short/);
    await assert.rejects(() => setGatewayCredential(d1, "waffle", { ...fields(waffle), token: `${TOKEN_A} extra` }, SECRET), /whitespace/);
    await assert.rejects(() => setGatewayCredential(d1, "nobody", { ...fields(waffle), token: TOKEN_A }, SECRET), /no bots row/);
    // A manifest/client can tell that the binding mismatches, but never gets the token.
    const status = await setGatewayCredential(d1, "flapjack", { ...fields(waffle), token: TOKEN_A }, SECRET);
    assert.equal("manifestMatches" in status, false);
    const record = await getGatewayCredential(d1, "flapjack");
    assert.equal(gatewayRecordMatchesManifest(record!, flapjack.model), false);
  } finally { db.close(); }
});

test("two gateway bots resolve different accounts, gateways, models and tokens per request (exact fetch fixture)", async () => {
  const { d1, db, flapjack } = makeDb();
  const originalFetch = globalThis.fetch;
  try {
    await setGatewayCredential(d1, "waffle", { ...fields(waffle), token: TOKEN_A }, SECRET);
    await setGatewayCredential(d1, "flapjack", { ...fields(flapjack), token: TOKEN_B }, SECRET);

    // Load the real BotAgent class bundle (stubs for cloudflare: imports only).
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
    const tmp = join(import.meta.dirname, ".tmp-gateway-agent.mjs");
    writeFileSync(tmp, bundled.outputFiles[0].text);
    const { BotAgent } = (await import(pathToFileURL(tmp).href)) as { BotAgent: any };
    try { unlinkSync(tmp); } catch {}

    const toolProbe = Object.create(BotAgent.prototype) as any;
    Object.defineProperty(toolProbe, "cachedManifest", { value: waffle });
    assert.deepEqual(Object.keys(toolProbe.getTools()), ["knowledge_search"]);
    assert.deepEqual(toolProbe.beforeTurn(), { activeTools: ["knowledge_search"] });
    assert.match(toolProbe.getSystemPrompt(), /knowledge_search tool/);
    assert.equal(toolProbe.getSystemPrompt().includes(waffle.workflow.knowledge[0].text), false, "knowledge entries are never in the system prompt");
    const demoProbe = Object.create(BotAgent.prototype) as any;
    Object.defineProperty(demoProbe, "cachedManifest", { value: poppy });
    assert.deepEqual(Object.keys(demoProbe.getTools()), []);
    assert.deepEqual(demoProbe.beforeTurn(), { activeTools: [] }, "no built-in/workspace tools for a chat-only bot");

    const calls: Array<{ url: string; auth: string; gateway: string; model?: string }> = [];
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers ?? input.headers);
      let model: string | undefined;
      try { model = JSON.parse(String(init?.body ?? "{}")).model; } catch {}
      calls.push({ url, auth: headers.get("authorization") ?? "", gateway: headers.get("cf-aig-gateway-id") ?? "", model });
      const body = url.includes("/ai/v1/chat/completions")
        ? { id: "cmpl", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: { role: "assistant", content: "catalog pong" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }
        : { success: true, result: { response: "workers pong" }, success2: true };
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    for (const [slug, manifestAny, token, account, gateway, model, expectCatalog] of [
      ["waffle", waffle, TOKEN_A, waffle.model.accountId, "waffle-gateway", "anthropic/claude-opus-5.6", true],
      ["flapjack", flapjack, TOKEN_B, flapjack.model.accountId, "flapjack-gateway", "@cf/zai-org/glm-4.7-flash", false],
    ] as const) {
      const record = await getGatewayCredential(d1, slug);
      const agent = Object.create(BotAgent.prototype) as any;
      Object.defineProperty(agent, "cachedManifest", { value: manifestAny, writable: true });
      Object.defineProperty(agent, "cachedGateway", { value: record, writable: true });
      Object.defineProperty(agent, "env", { value: { BOT_SECRET_KEY: SECRET, AI: {} } });
      const resolved = await agent.getModel();
      calls.length = 0;
      const out = await generateText({ model: resolved, prompt: "ping" });
      assert.equal(calls.length, 1, slug);
      assert.equal(calls[0].url.includes(`/accounts/${account}/`), true, slug);
      assert.equal(calls[0].auth, `Bearer ${token}`, slug);
      assert.equal(calls[0].gateway, gateway, slug);
      assert.equal(calls[0].model === model, expectCatalog, slug);
      assert.equal(out.text, expectCatalog ? "catalog pong" : "workers pong");
      assert.equal(JSON.stringify(calls).includes(token === TOKEN_A ? TOKEN_B : TOKEN_A), false, "the other bot's token never reaches this route");
    }

    // No fallback: a gateway manifest without a credential throws a safe error.
    const noCred = Object.create(BotAgent.prototype) as any;
    Object.defineProperty(noCred, "cachedManifest", { value: waffle });
    Object.defineProperty(noCred, "cachedGateway", { value: null });
    Object.defineProperty(noCred, "env", { value: { BOT_SECRET_KEY: SECRET, AI: {} } });
    await assert.rejects(async () => await noCred.getModel(), /credential is not configured/i);
    // Mismatched manifest/credential must fail rather than use the wrong bot's gateway.
    const wrong = Object.create(BotAgent.prototype) as any;
    Object.defineProperty(wrong, "cachedManifest", { value: flapjack });
    Object.defineProperty(wrong, "cachedGateway", { value: await getGatewayCredential(d1, "waffle") });
    Object.defineProperty(wrong, "env", { value: { BOT_SECRET_KEY: SECRET, AI: {} } });
    await assert.rejects(async () => await wrong.getModel(), /does not match/);
    // Wrong key is a safe error, not a token disclosure.
    const badKey = Object.create(BotAgent.prototype) as any;
    Object.defineProperty(badKey, "cachedManifest", { value: waffle });
    Object.defineProperty(badKey, "cachedGateway", { value: await getGatewayCredential(d1, "waffle") });
    Object.defineProperty(badKey, "env", { value: { BOT_SECRET_KEY: "another-secret-0123456789abcdef-0123456789abcdef", AI: {} } });
    await assert.rejects(async () => await badKey.getModel(), (e: unknown) => /could not be decrypted/.test(String(e)) && !String(e).includes(TOKEN_A));
  } finally {
    globalThis.fetch = originalFetch;
    db.close();
  }
});
