/**
 * B1 browser e2e (local, real Chrome):
 *   useAgentChat over the WebSocket proxied by malipetek-sites → bots Worker →
 *   signed-visitor Durable Object; service worker + real PushManager
 *   subscription; onChatResponse → web-push → FCM → service worker push event.
 *
 * Requires: Google Chrome installed + network access to fcm.googleapis.com.
 * Chrome rejects Push API in incognito contexts, so this uses a persistent
 * profile. *.localhost is a secure context (a .dev host would be HSTS-upgraded).
 * Run: pnpm test:browser
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const CHROME = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!existsSync(join(root, ".dev.vars"))) {
  console.error("Run `node test/e2e.mjs` once first: it creates the local .dev.vars.");
  process.exit(1);
}
if (!existsSync(CHROME)) {
  console.error(`Chrome not found at ${CHROME}; set CHROME_PATH.`);
  process.exit(1);
}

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

const port = await freePort();
const inspector = await freePort();
const child = spawn(
  join(root, "node_modules", ".bin", "wrangler"),
  ["dev", "-c", "fixtures/sites-worker/wrangler.jsonc", "-c", "wrangler.jsonc", "--port", String(port), "--inspector-port", String(inspector), "--ip", "127.0.0.1"],
  { cwd: root, env: { ...process.env, WRANGLER_SEND_METRICS: "false" }, stdio: ["ignore", "pipe", "pipe"] },
);
let output = "";
child.stdout.on("data", (d) => (output += d));
child.stderr.on("data", (d) => (output += d));
const exitPromise = new Promise((resolve) => child.on("exit", resolve));

const profile = mkdtempSync(join(tmpdir(), "bots-spike-chrome-"));
let context;
try {
  const deadline = Date.now() + 60000;
  while (!/Ready on http:\/\/(localhost|127\.0\.0\.1):\d+/.test(output)) {
    if (Date.now() > deadline) throw new Error(`wrangler not ready:\n${output.slice(-1500)}`);
    await sleep(200);
  }
  const origin = `http://spike.localhost:${port}`;

  context = await chromium.launchPersistentContext(profile, {
    executablePath: CHROME,
    headless: true,
    args: ["--no-proxy-server"],
  });
  await context.grantPermissions(["notifications"], { origin });
  const page = await context.newPage();
  page.on("pageerror", (e) => console.log("[pageerror]", e.message.slice(0, 300)));

  await page.goto(`${origin}/`, { waitUntil: "domcontentloaded" });
  assert.equal(await page.title(), "PTech Bot — B1 runtime spike");
  assert.equal(await page.evaluate(() => window.isSecureContext), true, "the *.localhost origin is a secure context");
  await page.waitForSelector("textarea", { timeout: 15000 });
  console.log("ok: page loaded through the service-binding chain, useAgentChat connected");

  await page.fill("textarea", "Hello browser");
  await page.click('button[type="submit"]');
  await page.waitForFunction(() => document.body.innerText.includes("Hello from the Think spike."), null, { timeout: 15000 });
  assert.match(await page.locator("#messages").innerText(), /Hello from the Think spike\./);
  console.log("ok: useAgentChat streamed the mock Think reply into the DOM");

  await page.click("text=Enable notifications");
  await page.waitForFunction(
    () => document.querySelector('[data-testid="push-state"]')?.textContent?.includes("subscribed"),
    null,
    { timeout: 90000 },
  );
  assert.equal(await page.evaluate(() => Notification.permission), "granted");
  const status = await page.evaluate(() => fetch("/api/push/status").then((r) => r.json()));
  assert.equal(status.subscriptions, 1, "subscription stored in the visitor's DO");
  console.log("ok: real FCM PushSubscription created and saved through /api/push/subscribe");

  await page.fill("textarea", "Please push me a reply");
  await page.click('button[type="submit"]');
  await page.waitForFunction(() => document.body.innerText.includes("push received"), null, { timeout: 30000 });
  const pushed = await page.evaluate(() => document.body.innerText.split("\n").filter((l) => l.includes("push received")).join(" | "));
  assert.match(pushed, /Hello from the Think spike\./);
  console.log("ok: real Web Push delivered by FCM and handled by sw.js:", pushed);

  const sw = context.serviceWorkers()[0];
  assert.ok(sw, "a service worker is running");
  const clickResult = await sw.evaluate(async () => {
    let waited;
    self.__spikeNotificationClick({ notification: { close() {}, data: { url: "/?from=push" } }, waitUntil(p) { waited = p; } });
    await waited;
    const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    return { windows: all.length, urls: all.map((c) => c.url) };
  });
  assert.equal(clickResult.windows, 1);
  await page.waitForFunction(() => document.body.innerText.includes("notification clicked"), null, { timeout: 5000 });
  console.log("ok: notificationclick handler (called inside the real SW) matched the open window and posted notification-click");

  await page.close();
  await sleep(200);
  const noWindow = await sw.evaluate(async () => {
    let waited;
    try {
      self.__spikeNotificationClick({ notification: { close() {}, data: { url: "/?from=push" } }, waitUntil(p) { waited = p; } });
      await waited;
      return { ok: true };
    } catch (error) {
      return { ok: false, error: String(error) };
    }
  });
  console.log("synthetic click with no window (expected Chrome user-activation rejection):", JSON.stringify(noWindow));
  assert.match(String(noWindow.error), /Not allowed to open a window/);

  const stubbed = await sw.evaluate(async () => {
    let called = null;
    const original = self.clients.openWindow;
    self.clients.openWindow = async (url) => { called = url; return null; };
    let waited;
    self.__spikeNotificationClick({ notification: { close() {}, data: { url: "/?from=push" } }, waitUntil(p) { waited = p; } });
    await waited;
    self.clients.openWindow = original;
    return called;
  });
  assert.equal(stubbed, `${origin}/?from=push`);
  console.log("ok: notificationclick's openWindow branch resolves the chat URL when no window is open");
  console.log("BROWSER E2E OK");
} finally {
  if (context) await context.close().catch(() => {});
  child.kill("SIGTERM");
  await exitPromise.catch(() => {});
  rmSync(profile, { recursive: true, force: true });
}
