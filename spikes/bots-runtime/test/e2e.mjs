/**
 * B1 local e2e:
 *   malipetek-sites fixture ──service binding──▶ ptechsolutions-bots-spike
 *   host routing (GET + POST + WebSocket) · Think streaming via useAgentChat's
 *   cf_agent_chat_* protocol · signed-visitor DO isolation · persistence.
 *
 * Spawns `wrangler dev -c fixtures/sites-worker/wrangler.jsonc -c wrangler.jsonc`
 * (two configs in one local workerd) and talks to the primary (sites) Worker.
 * Run: pnpm test:e2e
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import http from "node:http";
import crypto from "node:crypto";
import assert from "node:assert/strict";
import WebSocket from "ws";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const BOT_HOST = "spike.ptechsolutions.dev";
const PREVIEW_HOST = "spike--preview.ptechsolutions.dev";
const SITE_HOST = "site.ptechsolutions.dev";

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function ensureDevVars() {
  const file = join(root, ".dev.vars");
  if (existsSync(file)) return;
  // Generate throwaway local secrets so a fresh clone can run this test.
  // web-push VAPID is a P-256 key pair; use its generator (same format).
  const vapid = await import("web-push").then((m) => m.generateVAPIDKeys());
  writeFileSync(
    file,
    [
      `SESSION_SECRET=${crypto.randomBytes(32).toString("base64url")}`,
      `VAPID_PUBLIC_KEY=${vapid.publicKey}`,
      `VAPID_PRIVATE_KEY=${vapid.privateKey}`,
      "VAPID_SUBJECT=mailto:spike@ptechsolutions.dev",
      "SPIKE_MODEL=mock",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  console.log("wrote .dev.vars (throwaway local secrets)");
}

function request(port, { method = "GET", path = "/", host = BOT_HOST, headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: "127.0.0.1", port, path, method, headers: { host, ...headers } },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function newVisitor(port) {
  const res = await request(port, { path: "/api/session" });
  assert.equal(res.status, 200);
  const setCookie = res.headers["set-cookie"]?.[0];
  assert.ok(setCookie, "session must set a cookie");
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Lax/i);
  return setCookie.split(";")[0];
}

async function openWs(port, cookie, host = BOT_HOST) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/bot/chat`, {
      headers: { host, ...(cookie ? { cookie } : {}) },
    });
    const frames = [];
    ws.on("message", (data) => {
      try {
        frames.push(JSON.parse(data.toString()));
      } catch {}
    });
    ws.once("open", () => resolve({ ws, frames, status: 101 }));
    ws.once("unexpected-response", (_req, res) => resolve({ status: res.statusCode }));
    ws.once("error", (error) => resolve({ error: error.message }));
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForFrame(frames, predicate, timeoutMs = 15000, from = 0) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (let i = from; i < frames.length; i++) if (predicate(frames[i])) return frames[i];
    await sleep(20);
  }
  throw new Error(`timeout waiting for frame; have ${frames.length}: ${JSON.stringify(frames.slice(-3)).slice(0, 500)}`);
}

async function chat(ws, frames, requestId, text) {
  const messageId = `u-${requestId}`;
  const body = JSON.stringify({
    messages: [{ id: messageId, role: "user", parts: [{ type: "text", text }] }],
    trigger: "submit-message",
    messageId,
  });
  const from = frames.length;
  ws.send(JSON.stringify({ type: "cf_agent_use_chat_request", id: requestId, init: { method: "POST", body } }));
  const done = await waitForFrame(
    frames,
    (frame) => frame.type === "cf_agent_use_chat_response" && frame.id === requestId && frame.done === true,
    15000,
    from,
  );
  let streamed = "";
  for (const frame of frames.slice(from)) {
    if (frame.type !== "cf_agent_use_chat_response" || frame.id !== requestId || !frame.body) continue;
    try {
      const chunk = JSON.parse(frame.body);
      if (chunk.type === "text-delta" && chunk.delta) streamed += chunk.delta;
    } catch {}
  }
  return { streamed, outcome: done.outcome };
}

async function main() {
  await ensureDevVars();
  const devVars = readFileSync(join(root, ".dev.vars"), "utf8");
  const vapidPublic = devVars.match(/^VAPID_PUBLIC_KEY=(.*)$/m)?.[1]?.trim();

  const port = await freePort();
  const inspector = await freePort();
  const wrangler = join(root, "node_modules", ".bin", "wrangler");
  const child = spawn(
    wrangler,
    ["dev", "-c", "fixtures/sites-worker/wrangler.jsonc", "-c", "wrangler.jsonc", "--port", String(port), "--inspector-port", String(inspector), "--ip", "127.0.0.1"],
    { cwd: root, env: { ...process.env, WRANGLER_SEND_METRICS: "false" }, stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  const exitPromise = new Promise((resolve) => child.on("exit", resolve));

  try {
    const deadline = Date.now() + 60000;
    while (!/Ready on http:\/\/localhost:\d+|Ready on http:\/\/127\.0\.0\.1:\d+/.test(output)) {
      if (Date.now() > deadline) throw new Error(`wrangler did not become ready:\n${output.slice(-2000)}`);
      if (child.exitCode !== null) throw new Error(`wrangler exited early:\n${output.slice(-2000)}`);
      await sleep(200);
    }

    // ── host routing through the service binding ─────────────────────────
    {
      const siteGet = await request(port, { path: "/", host: SITE_HOST });
      assert.equal(siteGet.status, 200);
      assert.match(siteGet.body, /static site: site/);
      const sitePost = await request(port, { method: "POST", path: "/", host: SITE_HOST, body: "x" });
      assert.equal(sitePost.status, 405, "a non-bot host keeps today's GET/HEAD-only behaviour");

      const echo = await request(port, {
        method: "POST",
        path: "/api/bot/echo",
        host: BOT_HOST,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ hello: "world" }),
      });
      assert.equal(echo.status, 200, "POST on a bot host reaches the bots Worker via the service binding");
      const par = JSON.parse(echo.body);
      assert.equal(par.method, "POST");
      assert.deepEqual(par.bot, { slug: "spike", channel: "production" });
      assert.equal(par.body, JSON.stringify({ hello: "world" }));

      const key = await request(port, { path: "/api/push/key" });
      assert.equal(key.status, 200);
      assert.equal(JSON.parse(key.body).publicKey, vapidPublic);
    }

    // ── the visitor cookie is required and is the only router input ─────
    {
      const anon = await request(port, { path: "/api/push/status" });
      assert.equal(anon.status, 401);
      const bad = await request(port, { path: "/api/push/status", headers: { cookie: "pt_bot_vid=00000000-0000-0000-0000-000000000000.deadbeef" } });
      assert.equal(bad.status, 401);

      const noCookie = await openWs(port, null);
      assert.equal(noCookie.status, 401, "a WebSocket upgrade without a signed cookie is refused");
      const forged = await openWs(port, "pt_bot_vid=00000000-0000-0000-0000-000000000000.deadbeef");
      assert.equal(forged.status, 401, "a forged cookie is refused");
    }

    const cookieA = await newVisitor(port);
    const cookieB = await newVisitor(port);
    assert.notEqual(cookieA, cookieB);

    // ── stream a chat turn over the WebSocket carried through the binding ─
    const a = await openWs(port, cookieA);
    assert.equal(a.status, 101, "WebSocket upgrade crossed the service binding");
    const hello = await waitForFrame(a.frames, (f) => f.type === "cf_agent_chat_messages" && f.connect === true);
    assert.equal(hello.messages.length, 0, "a fresh visitor has an empty transcript");
    const identity = await waitForFrame(a.frames, (f) => f.type === "cf_agent_identity");
    assert.match(identity.name, /^v1:production:spike:/);

    const first = await chat(a.ws, a.frames, "req-a1", "Hello from the e2e test");
    assert.equal(first.streamed, "Hello from the Think spike.");
    assert.equal(first.outcome, "completed");
    a.ws.close();
    await sleep(200);

    // Same cookie → same DO → the transcript persisted.
    const a2 = await openWs(port, cookieA);
    assert.equal(a2.status, 101);
    const snapshot = await waitForFrame(a2.frames, (f) => f.type === "cf_agent_chat_messages" && f.connect === true);
    assert.ok(snapshot.messages.length >= 2, "the transcript persisted across reconnect");
    assert.equal(
      snapshot.messages.at(-1).parts.filter((p) => p.type === "text").map((p) => p.text).join(""),
      "Hello from the Think spike.",
    );
    a2.ws.close();

    // A different visitor is a different DO: no transcript, same URL.
    const b = await openWs(port, cookieB);
    assert.equal(b.status, 101);
    const bHello = await waitForFrame(b.frames, (f) => f.type === "cf_agent_chat_messages" && f.connect === true);
    assert.equal(bHello.messages.length, 0, "visitor B must not see visitor A's conversation");
    b.ws.close();

    // The default agent route is not mounted: a client-chosen DO name reaches nothing.
    for (const path of [`/agents/bot-agent/${encodeURIComponent(identity.name)}`, "/agents/bot-agent/victim"]) {
      const probe = await request(port, { path, host: BOT_HOST });
      assert.equal(probe.status, 404, "no /agents/:binding/:name route exists");
    }

    // Preview is its own channel (separate DO), even with the same visitor cookie.
    const preview = await openWs(port, cookieA, PREVIEW_HOST);
    assert.equal(preview.status, 101);
    const previewHello = await waitForFrame(preview.frames, (f) => f.type === "cf_agent_chat_messages" && f.connect === true);
    assert.equal(previewHello.messages.length, 0, "preview has its own DO state");
    preview.ws.close();

    // ── push subscription plumbing (no FCM call here — the browser e2e does) ─
    {
      const sub = {
        endpoint: "https://push.example.test/send/e2e",
        expirationTime: null,
        keys: { p256dh: "A".repeat(87), auth: "B".repeat(22) },
      };
      const saved = await request(port, {
        method: "POST",
        path: "/api/push/subscribe",
        headers: { cookie: cookieB, "content-type": "application/json" },
        body: JSON.stringify(sub),
      });
      assert.equal(saved.status, 200);
      const status = await request(port, { path: "/api/push/status", headers: { cookie: cookieB } });
      assert.equal(JSON.parse(status.body).subscriptions, 1);
      const aStatus = await request(port, { path: "/api/push/status", headers: { cookie: cookieA } });
      assert.equal(JSON.parse(aStatus.body).subscriptions, 0, "subscriptions are scoped to the visitor's DO");
      const removed = await request(port, {
        method: "POST",
        path: "/api/push/unsubscribe",
        headers: { cookie: cookieB, "content-type": "application/json" },
        body: JSON.stringify({ endpoint: "https://push.example.test/send/e2e" }),
      });
      assert.equal(JSON.parse(removed.body).removed, 1);
    }

    // ── streaming from default route via /api/bot/chat/get-messages is routed too ─
    {
      const msgs = await request(port, { path: "/api/bot/chat/get-messages", headers: { cookie: cookieA } });
      assert.notEqual(msgs.status, 401, "cookie-checked chat sub-paths are routed to the visitor's DO");
    }

    console.log("E2E OK — host routing (GET/POST/101 WS), Think stream, persistence, isolation, preview channel, push plumbing, no /agents route");
  } finally {
    child.kill("SIGTERM");
    await exitPromise.catch(() => {});
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
