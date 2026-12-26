/**
 * BYO AI Gateway contract, proven with a fetch fixture (no account, no network).
 * `createAI({ accountId, apiToken, gateway })(model)` is the documented
 * account/token path for a gateway in another account.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createAI } from "agents/models/ai-sdk";
import { generateText, streamText } from "ai";

type Captured = { url: string; headers: Record<string, string>; body: string };
const realFetch = globalThis.fetch;

function capture(respond: (call: Captured) => Response): Captured[] {
  const calls: Captured[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const call = { url, headers: Object.fromEntries(headers), body: String(init?.body ?? "") };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  return calls;
}

test.afterEach(() => {
  globalThis.fetch = realFetch;
});

const ACCOUNT = "acct_example";
const TOKEN = "token_example";
const GATEWAY = "customer-gateway";
const WORKERS_MODEL = "@cf/zai-org/glm-4.7-flash";
const CATALOG_MODEL = "anthropic/claude-opus-5.6";

test("createAI({accountId, apiToken, gateway}) sends a Workers AI id to /ai/run with the gateway header", async () => {
  const calls = capture(() =>
    new Response(JSON.stringify({ success: true, result: { response: "pong" } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
  const ai = createAI({ accountId: ACCOUNT, apiToken: TOKEN, gateway: GATEWAY });
  const result = await generateText({ model: ai(WORKERS_MODEL), prompt: "ping" });
  assert.equal(result.text, "pong");

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/ai/run/${WORKERS_MODEL}`);
  assert.equal(calls[0].headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(calls[0].headers["cf-aig-gateway-id"], GATEWAY);
  assert.equal(calls[0].headers["content-type"], "application/json");
  const sent = JSON.parse(calls[0].body);
  assert.deepEqual(sent.messages, [{ role: "user", content: "ping" }]);
});

test("streamText uses the same path and parses the Workers AI SSE stream", async () => {
  const calls = capture(
    () =>
      new Response(
        [
          `data: {"response":"Hello"}\n\n`,
          `data: {"response":" stream"}\n\n`,
          `data: {"response":"","usage":{"prompt_tokens":1,"completion_tokens":2,"total_tokens":3}}\n\n`,
          `data: [DONE]\n\n`,
        ].join(""),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
  );
  const ai = createAI({ accountId: ACCOUNT, apiToken: TOKEN, gateway: GATEWAY });
  const result = streamText({ model: ai(WORKERS_MODEL), prompt: "ping" });
  let text = "";
  for await (const chunk of result.textStream) text += chunk;
  assert.equal(text, "Hello stream");
  assert.equal(calls.length, 1);
  assert.equal(JSON.parse(calls[0].body).stream, true);
  assert.equal(calls[0].headers["cf-aig-gateway-id"], GATEWAY);
});

test("an AI Gateway catalog id uses /ai/v1/chat/completions with model in the body", async () => {
  const calls = capture(
    () =>
      new Response(
        JSON.stringify({
          id: "chatcmpl-fixture",
          object: "chat.completion",
          created: 1,
          model: CATALOG_MODEL,
          choices: [{ index: 0, message: { role: "assistant", content: "catalog pong" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  );
  const ai = createAI({ accountId: ACCOUNT, apiToken: TOKEN, gateway: GATEWAY });
  const result = await generateText({ model: ai(CATALOG_MODEL), prompt: "ping" });
  assert.equal(result.text, "catalog pong");
  assert.equal(calls[0].url, `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/ai/v1/chat/completions`);
  assert.equal(calls[0].headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(calls[0].headers["cf-aig-gateway-id"], GATEWAY);
  assert.equal(JSON.parse(calls[0].body).model, CATALOG_MODEL);
});

test("the gateway defaults to 'default' when omitted", async () => {
  const calls = capture(() => new Response(JSON.stringify({ success: true, result: { response: "ok" } }), { status: 200 }));
  const ai = createAI({ accountId: ACCOUNT, apiToken: TOKEN });
  await generateText({ model: ai(WORKERS_MODEL), prompt: "ping" });
  assert.equal(calls[0].headers["cf-aig-gateway-id"], "default");
});

test("a catalog-only helper requires accountId/apiToken together (no silent binding fallback)", () => {
  assert.throws(() => createAI({ apiToken: TOKEN } as never), /account/i);
});
