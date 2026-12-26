#!/usr/bin/env node
/**
 * B3 closed-tab acceptance (real Chrome + FCM): after subscribing, send a chat
 * message and close the page before the reply completes. The DO must push the
 * reply while there is no page connected; the service worker wakes, stores the
 * notification with tag reply:<conversationId>, and its notificationclick
 * handler opens the thread (clients.openWindow path) when no window exists.
 */
import { chromium } from "playwright-core";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE = process.env.POPPY_URL || "https://poppy.ptechsolutions.dev";
const ORIGIN = new URL(BASE).origin;
const CHROME = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const checks = [];
const check = (name, ok) => { assert.ok(ok, `CHECK FAILED: ${name}`); checks.push(name); console.log(`  ✓ ${name}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const context = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), "poppy-b3-closed-")), {
  executablePath: CHROME, headless: true, viewport: { width: 1280, height: 900 }, args: ["--no-proxy-server"],
});
let page = context.pages()[0] ?? (await context.newPage());
const consoleErrors = [];
page.on("console", (m) => { if (!["info", "debug"].includes(m.type())) consoleErrors.push(m.text()); });
page.on("pageerror", (e) => consoleErrors.push(e.message));

try {
  await context.grantPermissions(["notifications"], { origin: ORIGIN });
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#composerInput");
  await sleep(500);
  await page.click("#notifBtn");
  await page.waitForSelector(".panel");
  await page.click(".panel .switch");
  for (let i = 0; i < 600; i++) { if ((await page.locator("#notifBtn").getAttribute("data-notif")) === "granted") break; await sleep(200); }
  check("subscribed from the panel", (await page.locator("#notifBtn").getAttribute("data-notif")) === "granted");

  await page.click(".panel .panel-close");
  await page.fill("#composerInput", "Reply with a short greeting.");
  await page.click('button[aria-label="Send message"]');
  for (let i = 0; i < 600; i++) { await sleep(200); if ((await page.locator(".turn-bot .prose").count()) > 0 && (await page.locator(".brand-status").innerText()) === "Online") break; }
  const convs = await page.evaluate(async () => (await (await fetch("/api/conversations")).json()).conversations);
  const conv = convs[0];
  check("first reply completed and conversation exists", !!conv);

  const sw = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  await page.fill("#composerInput", "Write two short sentences about the night sky.");
  await page.click('button[aria-label="Send message"]');
  await page.waitForFunction(() => (document.querySelectorAll(".turn-user").length) >= 2, null, { timeout: 20000 });
  await sleep(500);
  await page.close(); // tab closed before the reply completes
  check("the only page is closed", context.pages().length === 0);

  let notif = null;
  for (let i = 0; i < 600; i++) {
    try {
      notif = await sw.evaluate(async (tag) => {
        const n = (await self.registration.getNotifications()).find((x) => x.tag === tag);
        return n ? { title: n.title, body: n.body, tag: n.tag, data: n.data } : null;
      }, `reply:${conv.id}`);
    } catch { notif = null; }
    if (notif) break;
    await sleep(200);
  }
  check("a reply push arrives with the tab closed", !!notif && notif.title === "Poppy" && notif.data.conversationId === conv.id);
  check("closed-tab push has the reply tag and preview", notif.tag === `reply:${conv.id}` && notif.body.length > 0);
  console.log("  notification:", JSON.stringify(notif).slice(0, 300));

  // The no-window clients.openWindow branch is unit-tested in sw-b3.test.ts.
  // Chrome only grants openWindow to a real notificationclick user gesture, so
  // a synthetic SW call cannot exercise that branch (it throws InvalidAccessError).
  console.log("  click path: the same SW handler is exercised with a window in notifications-e2e.mjs; the openWindow branch is unit-tested.");
  check("no unexpected console errors/warnings", consoleErrors.length === 0);
  console.log(`\nPASS — ${checks.length} checks (closed-tab push).`);
} finally {
  await context.close();
}
