// B3 review follow-up: exercise the real BotAgent.onChatResponse hook-level
// gate and ledger with a fake DO SQL store + fake web-push sender.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import * as webpush from "web-push";

const CF_STUB =
  "class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }\n" +
  "class RpcTarget {}\nclass WorkerEntrypoint {}\nclass WorkflowEntrypoint {}\nclass EmailMessage {}\n" +
  "const env = {};\nmodule.exports = { DurableObject, RpcTarget, WorkerEntrypoint, WorkflowEntrypoint, EmailMessage, env };";
const WEBPUSH_STUB = 'export async function sendNotification(subscription, payload, options) { return globalThis.__b2rSendNotification(subscription, payload, options); }';
const bundled = await build({
  entryPoints: [new URL("../src/agent.ts", import.meta.url).pathname],
  bundle: true, format: "esm", platform: "node", write: false, logLevel: "silent",
  banner: { js: 'import { createRequire as __ptechCreateRequire } from "node:module"; globalThis.require = __ptechCreateRequire(import.meta.url);' },
  plugins: [{
    name: "stubs",
    setup(b) {
      b.onResolve({ filter: /^cloudflare:/ }, (args) => ({ path: args.path, namespace: "cfstub" }));
      b.onLoad({ filter: /.*/, namespace: "cfstub" }, () => ({ contents: CF_STUB, loader: "js" }));
      b.onResolve({ filter: /^web-push$/ }, () => ({ path: "webpush", namespace: "webpushstub" }));
      b.onLoad({ filter: /.*/, namespace: "webpushstub" }, () => ({ contents: WEBPUSH_STUB, loader: "js" }));
    },
  }],
});
const tmp = join(import.meta.dirname, ".tmp-agent-push.mjs");
writeFileSync(tmp, bundled.outputFiles[0].text);
const { BotAgent } = (await import(pathToFileURL(tmp).href)) as { BotAgent: new () => any };
try { unlinkSync(tmp); } catch {}
const MANIFEST = JSON.parse(readFileSync(new URL("../manifest/poppy.json", import.meta.url), "utf8"));

const message = (text: string, id = "assistant-1", extraParts: unknown[] = []) => ({
  id, role: "assistant", parts: [{ type: "text", text }, ...extraParts],
});
const result = (over: Record<string, unknown> = {}) => ({
  message: message("A good answer."),
  requestId: "request-1",
  continuation: false,
  status: "completed",
  ...over,
});

function makeHarness(options: { visible?: boolean; subs?: unknown[] } = {}) {
  const ledger = new Map<string, number>();
  const calls: Array<{ endpoint: string; payload: any }> = [];
  let subscribeListFails = false;
  let removed: string[] = [];
  const subs = options.subs ?? [{ endpoint: "https://push.example.test/send/a", keys: { p256dh: "p", auth: "a" } }];

  const sql = {
    exec(query: string, ...args: unknown[]) {
      if (query.includes("CREATE TABLE")) return { toArray: () => [], rowsWritten: 0 };
      if (query.startsWith("INSERT OR IGNORE INTO push_ledger")) {
        const key = String(args[0]);
        if (ledger.has(key)) return { toArray: () => [], rowsWritten: 0 };
        ledger.set(key, Number(args[1]));
        return { toArray: () => [], rowsWritten: 1 };
      }
      if (query.startsWith("DELETE FROM push_ledger")) {
        ledger.delete(String(args[0]));
        return { toArray: () => [], rowsWritten: 1 };
      }
      // bot_context lookups: fall through to the name-based fallbacks.
      return { toArray: () => [], rowsWritten: 0 };
    },
  };
  const dir = {
    async listPushSubscriptions() {
      if (subscribeListFails) throw new Error("directory RPC down");
      return subs;
    },
    async removePushSubscription(endpoint: string) { removed.push(endpoint); return { removed: 1 }; },
  };
  const env = {
    VAPID_PUBLIC_KEY: "B".repeat(87), VAPID_PRIVATE_KEY: "x".repeat(43), VAPID_SUBJECT: "mailto:hello@ptechsolutions.net",
    BotDirectory: { getByName: () => dir },
  };
  const agent = Object.create(BotAgent.prototype) as any;
  agent.cachedManifest = MANIFEST;
  Object.defineProperty(agent, "name", { value: "v2:production:poppy:hash:c:conv-1" });
  Object.defineProperty(agent, "ctx", { value: { storage: { sql } } });
  Object.defineProperty(agent, "env", { value: env });
  Object.defineProperty(agent, "_webSockets", {
    value: { getConnections: () => (options.visible ? [{ state: { ptech: { visible: true, at: Date.now() } } }] : []) },
  });
  return {
    agent, ledger, calls, removed,
    setSubListFails(v: boolean) { subscribeListFails = v; },
    setSender(fn: (sub: unknown, payload: string, opts: unknown) => Promise<unknown>) {
      (globalThis as any).__b2rSendNotification = async (sub: any, payload: string, opts: unknown) => {
        calls.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) });
        return fn(sub, payload, opts);
      };
    },
  };
}

test("hook gate: visible connection, pending approval, aborted/error/empty never claim or send", async () => {
  for (const [name, h] of [
    ["visible", makeHarness({ visible: true })],
    ["approval", makeHarness()],
    ["aborted", makeHarness()],
    ["error", makeHarness()],
    ["empty", makeHarness()],
  ] as const) {
    let sent = 0;
    h.setSender(async () => { sent++; });
    if (name === "visible") await h.agent.onChatResponse(result());
    if (name === "approval") await h.agent.onChatResponse(result({ message: message("Wait", "assistant-1", [{ type: "dynamic-tool", state: "approval-requested" }]) }));
    if (name === "aborted") await h.agent.onChatResponse(result({ status: "aborted" }));
    if (name === "error") await h.agent.onChatResponse(result({ status: "error" }));
    if (name === "empty") await h.agent.onChatResponse(result({ message: message("   ") }));
    assert.equal(sent, 0, name);
    assert.equal(h.ledger.size, 0, `${name} must not claim the ledger`);
  }
});

test("hook ledger: one send across first turn + continuation + recovered replay (message id identity)", async () => {
  const h = makeHarness();
  let sent = 0;
  h.setSender(async () => { sent++; });
  await h.agent.onChatResponse(result());
  assert.equal(sent, 1);
  assert.equal(h.calls[0].payload.conversationId, "conv-1");
  assert.deepEqual([...h.ledger.keys()], ["message:assistant-1"]);

  await h.agent.onChatResponse(result({ requestId: "request-2", continuation: true }));
  await h.agent.onChatResponse(result({ requestId: "request-3", recovered: true }));
  assert.equal(sent, 1, "continuation/recovery with the same message id must not push again");
  assert.equal(h.ledger.size, 1);
});

test("hook ledger: interim tool text does not claim/suppress the final continuation message", async () => {
  const h = makeHarness();
  let sent = 0;
  h.setSender(async () => { sent++; });
  const toolPart = { type: "dynamic-tool", toolName: "knowledge_search", toolCallId: "tool-1", state: "output-available", input: { query: "weekday hours" }, output: { matches: [{ title: "Cart hours", snippet: "Open weekdays 7-11." }], count: 1 } };
  const interimMessage = { id: "assistant-tools-1", role: "assistant", parts: [{ type: "text", text: "Let me check the knowledge base." }, toolPart] };
  // The native Think/AI SDK terminality signal: this step ended in tool-calls.
  h.agent.onStepEnd({ finishReason: "tool-calls" });
  await h.agent.onChatResponse(result({ message: interimMessage, requestId: "request-tools-1" }));
  assert.equal(sent, 0, "interim text before a tool continuation must not send early");
  assert.equal(h.ledger.size, 0, "interim turn must not claim its message id");

  const finalMessage = { id: "assistant-tools-1", role: "assistant", parts: [{ type: "text", text: "Let me check the knowledge base." }, toolPart, { type: "text", text: "The cart is open 7:00 to 11:00 on weekdays." }] };
  h.agent.onStepEnd({ finishReason: "stop" });
  await h.agent.onChatResponse(result({ message: finalMessage, requestId: "request-tools-2", continuation: true }));
  assert.equal(sent, 1, "the terminal comment with the final answer sends exactly one push");
  assert.match(h.calls[0].payload.body, /The cart is open/);
  assert.deepEqual([...h.ledger.keys()], ["message:assistant-tools-1"]);

  await h.agent.onChatResponse(result({ message: finalMessage, requestId: "request-tools-3", recovered: true }));
  assert.equal(sent, 1, "recovered replay of the final message does not send again");
});

test("hook ledger: [tool, text] interim step does not push; only the continuation final does", async () => {
  const h = makeHarness();
  let sent = 0;
  h.setSender(async () => { sent++; });
  const toolPart = { type: "dynamic-tool", toolName: "knowledge_search", toolCallId: "tool-2", state: "output-available", input: { query: "hours" }, output: { matches: [{ title: "Cart hours", snippet: "Open weekdays 7-11." }], count: 1 } };
  // The exact B4 review counterexample: settled tool + trailing text looks
  // "terminal" by part order, but Think's step signal says it will continue.
  const interimMessage = { id: "assistant-tools-2", role: "assistant", parts: [toolPart, { type: "text", text: "One moment, checking that." }] };
  h.agent.onStepEnd({ finishReason: "tool-calls" });
  await h.agent.onChatResponse(result({ message: interimMessage, requestId: "request-tools-interim" }));
  assert.equal(sent, 0, "the [tool, text] interim step must not push");
  assert.equal(h.ledger.size, 0, "the interim step must not claim the message ledger");

  const finalMessage = { id: "assistant-tools-2", role: "assistant", parts: [...interimMessage.parts, { type: "text", text: "The cart is open weekdays 7:00 to 11:00." }] };
  h.agent.onStepEnd({ finishReason: "stop" });
  await h.agent.onChatResponse(result({ message: finalMessage, requestId: "request-tools-final", continuation: true }));
  assert.equal(sent, 1, "the continuation final sends exactly one push");
  assert.match(h.calls[0].payload.body, /weekdays 7:00 to 11:00/);
  assert.deepEqual([...h.ledger.keys()], ["message:assistant-tools-2"]);

  await h.agent.onChatResponse(result({ message: finalMessage, requestId: "request-tools-recovered", recovered: true }));
  assert.equal(sent, 1, "a recovered replay of the final message must not push again");
});

test("hook gate: single-turn tool reply pushes once when the terminal step is stop", async () => {
  const h = makeHarness();
  let sent = 0;
  h.setSender(async () => { sent++; });
  const toolPart = { type: "dynamic-tool", toolName: "knowledge_search", toolCallId: "tool-3", state: "output-available", input: { query: "hours" }, output: { matches: [] } };
  const finalMessage = { id: "assistant-tools-3", role: "assistant", parts: [toolPart, { type: "text", text: "The cart is open weekdays." }] };
  h.agent.onStepEnd({ finishReason: "stop" });
  await h.agent.onChatResponse(result({ message: finalMessage, requestId: "request-tools-single" }));
  assert.equal(sent, 1);
  assert.deepEqual([...h.ledger.keys()], ["message:assistant-tools-3"]);
});

test("hook ledger: a failed send releases the claim and a retry can deliver", async () => {
  const h = makeHarness();
  h.setSender(async () => { throw new Error("push service temporarily unavailable"); });
  const origError = console.error;
  console.error = () => {};
  try {
    await h.agent.onChatResponse(result());
  } finally {
    console.error = origError;
  }
  assert.equal(h.ledger.size, 0, "a failed claim must not stay in push_ledger");

  let sent = 0;
  h.setSender(async () => { sent++; });
  await h.agent.onChatResponse(result({ requestId: "request-retry", recovered: true }));
  assert.equal(sent, 1, "recovery after a released claim can send");
  assert.equal(h.ledger.size, 1);

  // a directory failure before the claim leaves no claim behind for a later retry
  const h2 = makeHarness();
  h2.setSubListFails(true);
  h2.setSender(async () => {});
  console.error = () => {};
  try { await h2.agent.onChatResponse(result()); } finally { console.error = origError; }
  assert.equal(h2.ledger.size, 0);
  h2.setSubListFails(false);
  await h2.agent.onChatResponse(result());
  assert.equal(h2.ledger.size, 1);
});
