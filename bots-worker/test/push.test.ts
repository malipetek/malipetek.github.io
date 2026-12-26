// B3 unit tests: preview text, payload shape, gating, VAPID options, pruning.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import * as webpush from "web-push";
import {
  PREVIEW_LIMIT,
  deliverPush,
  previewText,
  pushOptions,
  isTerminalAssistantMessage,
  replyPushLedgerKey,
  replyPushPayload,
  shouldSendReplyPush,
  testPushPayload,
} from "../src/push.ts";

const ENV = {
  VAPID_PUBLIC_KEY: "public-key",
  VAPID_PRIVATE_KEY: "private-key",
  VAPID_SUBJECT: "mailto:hello@ptechsolutions.net",
} as never;

function subscription(endpoint: string) {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  return { endpoint, keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: crypto.randomBytes(16).toString("base64url") } };
}

test("preview strips markdown + HTML and keeps link labels and image alt text", () => {
  const md = [
    "## Staging is **back up**",
    "",
    "The [status page](https://example.com) says `HTTP 200`. ![chart](https://example.com/c.png)",
    "",
    "| Check | Result |",
    "| --- | --- |",
    "| DNS | Pass |",
    "",
    "```json",
    '{"ok": true}',
    "```",
    "",
    "- one",
    "- two",
    "> quoted",
    "<b>raw</b> &amp; text",
  ].join("\n");
  const preview = previewText(md, "Poppy");
  assert.match(preview, /Staging is back up/);
  assert.match(preview, /The status page says HTTP 200\. chart/);
  assert.match(preview, /Check Result DNS Pass/);
  assert.match(preview, /\{"ok": true\}/);
  assert.match(preview, /one two quoted/);
  assert.match(preview, /raw & text/);
  assert.equal(preview.includes("**"), false);
  assert.equal(preview.includes("https://example.com"), false, "link URL is not in the preview");
  assert.equal(preview.includes("<b>"), false);
  assert.equal(/\s{2,}/.test(preview), false);
});

test("preview truncates at 140 characters with an ellipsis and falls back when empty", () => {
  const long = "a".repeat(200);
  const cut = previewText(long, "Poppy");
  assert.equal(Array.from(cut).length, PREVIEW_LIMIT + 1);
  assert.equal(cut.endsWith("…"), true);
  assert.equal(cut.slice(0, PREVIEW_LIMIT), "a".repeat(PREVIEW_LIMIT));
  const exact = "b".repeat(PREVIEW_LIMIT);
  assert.equal(previewText(exact, "Poppy"), exact);
  assert.equal(previewText("   \n\n  ", "Poppy"), "Poppy replied.");
  assert.equal(previewText("![](x)", "Poppy"), "Poppy replied.");
});

test("reply payload is exactly the six §3.4 fields", () => {
  const id = "e3cbe5e5-2f66-436b-9d6c-3650696b0203";
  const payload = replyPushPayload("Poppy", "**Hello** there", id);
  assert.deepEqual(Object.keys(payload), ["title", "body", "icon", "badge", "conversationId", "url"]);
  assert.equal(payload.title, "Poppy");
  assert.equal(payload.body, "Hello there");
  assert.equal(payload.icon, "/icons/icon-192.png");
  assert.equal(payload.badge, "/icons/badge-96.png");
  assert.equal(payload.conversationId, id);
  assert.equal(payload.url, `/?c=${id}`);
  assert.equal("tag" in payload, false);
  assert.equal("requireInteraction" in payload, false);
  assert.equal("actions" in payload, false);
});

test("test payload uses the exact title/body and a test-<timestamp> tag", () => {
  const payload = testPushPayload("Poppy", 123456789);
  assert.equal(payload.title, "Poppy");
  assert.equal(payload.body, "Test notification. Replies from Poppy will show up like this.");
  assert.equal(payload.tag, "test-123456789");
  assert.equal(payload.url, "/");
  assert.equal("conversationId" in payload, false);
});

test("gating: only completed, non-empty, foreground-free, not-already-sent replies send", () => {
  const base = { status: "completed", text: "A real reply", hasVisibleConnection: false, alreadySent: false };
  assert.equal(shouldSendReplyPush(base), true);
  assert.equal(shouldSendReplyPush({ ...base, hasVisibleConnection: true }), false);
  assert.equal(shouldSendReplyPush({ ...base, status: "aborted" }), false);
  assert.equal(shouldSendReplyPush({ ...base, status: "error" }), false);
  assert.equal(shouldSendReplyPush({ ...base, text: "   \n" }), false);
  assert.equal(shouldSendReplyPush({ ...base, alreadySent: true }), false);
  assert.equal(shouldSendReplyPush({ ...base, hasPendingApproval: true }), false);
  assert.equal(shouldSendReplyPush({ ...base, terminal: false }), false, "an interim tool turn must not push");
});

test("terminal-message gate: text before a tool call is interim; text after the last settled tool is final", () => {
  const text = (t: string) => ({ type: "text", text: t });
  const tool = (state = "output-available") => ({ type: "dynamic-tool", toolName: "knowledge_search", toolCallId: "t1", state, input: { query: "hours" }, output: { matches: [] } });
  assert.equal(isTerminalAssistantMessage({ parts: [text("hello")] }), true);
  assert.equal(isTerminalAssistantMessage({ parts: [text("Let me look"), tool()] }), false, "text before an open continuation is not terminal");
  assert.equal(isTerminalAssistantMessage({ parts: [text("Let me look"), tool()] }), false);
  assert.equal(isTerminalAssistantMessage({ parts: [text("Let me look"), tool(), text("The cart is open.")] }), true);
  assert.equal(isTerminalAssistantMessage({ parts: [text("Let me look"), tool("input-available")] }), false);
  assert.equal(isTerminalAssistantMessage({ parts: [tool(), text("The cart is open.")] }), true);
  assert.equal(isTerminalAssistantMessage({ parts: [text("Let me look"), tool(), text("The cart is open."), tool("approval-requested")] }), false);
  assert.equal(isTerminalAssistantMessage({ parts: [] }), false);
  assert.equal(isTerminalAssistantMessage(null), false);
});

test("reply ledger identity is the assistant message id: a continuation turn cannot double-push", () => {
  const first = { requestId: "req-1", message: { id: "assistant-1" } };
  const continuation = { requestId: "req-2", message: { id: "assistant-1" }, continuation: true };
  assert.equal(replyPushLedgerKey(first), replyPushLedgerKey(continuation));
  assert.equal(replyPushLedgerKey(first), "message:assistant-1");
  assert.notEqual(replyPushLedgerKey(first), replyPushLedgerKey({ requestId: "req-3", message: { id: "assistant-2" } }));
  // Simulate the real INSERT OR IGNORE ledger across first + continuation + recovery.
  const claimed = new Set<string>();
  const claim = (result: { requestId: string; message?: { id?: string } }) => {
    const key = replyPushLedgerKey(result);
    if (claimed.has(key)) return false;
    claimed.add(key);
    return true;
  };
  assert.equal(claim(first), true);
  assert.equal(claim(continuation), false);
  assert.equal(claim({ ...first, requestId: "recovered-replay" }), false);
  // A failed send deletes the claim, so the recovered hook can claim it again.
  claimed.delete(replyPushLedgerKey(first));
  assert.equal(claim(continuation), true);
  // A result without a message id falls back to its request id.
  assert.equal(replyPushLedgerKey({ requestId: "only-request" }), "request:only-request");
});

test("options are TTL 24h, urgency normal, VAPID, and no Topic", () => {
  const options = pushOptions(ENV);
  assert.equal(options.TTL, 86400);
  assert.equal(options.urgency, "normal");
  assert.equal("topic" in (options as object), false);
  assert.equal(options.vapidDetails.subject, "mailto:hello@ptechsolutions.net");

  const { subscription: sub } = { subscription: subscription("https://push.example.test/send/abc") };
  const vapid = webpush.generateVAPIDKeys();
  const realOptions = pushOptions({
    VAPID_PUBLIC_KEY: vapid.publicKey,
    VAPID_PRIVATE_KEY: vapid.privateKey,
    VAPID_SUBJECT: "mailto:hello@ptechsolutions.net",
  } as never);
  const details = webpush.generateRequestDetails(sub, JSON.stringify(replyPushPayload("Poppy", "Hello", "id")), realOptions);
  assert.equal(Number(details.headers.TTL), 86400);
  assert.equal(details.headers.Urgency, "normal");
  assert.equal(details.headers.Topic, undefined);
  assert.match(details.headers.Authorization, /^vapid t=/);
  assert.equal(details.headers["Content-Encoding"], "aes128gcm");
});

test("deliverPush sends once per subscription; 404/410 are pruned and other failures are counted", async () => {
  const calls: Array<{ endpoint: string; options: unknown; body: unknown }> = [];
  const subs = [subscription("https://push.example.test/gone404"), subscription("https://push.example.test/gone410"), subscription("https://push.example.test/fail500"), subscription("https://push.example.test/ok")];
  const send = async (s: { endpoint: string }, payload: string, options: unknown) => {
    calls.push({ endpoint: s.endpoint, options, body: JSON.parse(payload) });
    const suffix = s.endpoint.split("/").pop();
    if (suffix === "gone404") throw Object.assign(new Error("gone"), { statusCode: 404 });
    if (suffix === "gone410") throw Object.assign(new Error("gone"), { statusCode: 410 });
    if (suffix === "fail500") throw Object.assign(new Error("boom"), { statusCode: 500 });
    return undefined;
  };
  const outcome = await deliverPush(ENV, subs, replyPushPayload("Poppy", "Hi", "c1"), send as never);
  assert.equal(outcome.sent, 1);
  assert.deepEqual(outcome.gone.sort(), ["https://push.example.test/gone404", "https://push.example.test/gone410"]);
  assert.equal(outcome.failed, 1);
  assert.equal(calls.length, 4, "each subscription exactly once");
  assert.equal(new Set(calls.map((c) => c.endpoint)).size, 4);
  assert.equal((calls[0].options as { TTL: number }).TTL, 86400);
  assert.equal((calls[0].options as { urgency: string }).urgency, "normal");
  assert.equal((calls[0].options as Record<string, unknown>).topic, undefined);
  assert.deepEqual(Object.keys(calls[0].body as object), ["title", "body", "icon", "badge", "conversationId", "url"]);
});
