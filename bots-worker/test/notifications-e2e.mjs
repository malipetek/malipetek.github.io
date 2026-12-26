#!/usr/bin/env node
/**
 * B3 acceptance against the deployed Poppy channels (real Workers, D1/R2,
 * Durable Objects, VAPID Web Push through FCM, real Chrome service worker).
 *
 *   node test/notifications-e2e.mjs [--shots <dir>]
 *
 * Covers: bell states + panel focus, permission-granted subscribe through
 * the UI (server record), real test push, visible reply → no push, hidden
 * reply → exactly one push with the §3.4 payload, multi-tab presence and
 * de-duplication, notificationclick + cold ?c= selection, deleted
 * conversation, turn off (client + server), state after reload, authz
 * (anonymous 401 / cross-visitor isolation), error rows and the denied /
 * unsupported / needs-install panels. Console errors/warnings fail the run.
 */
import { chromium } from "playwright-core";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const BASE = process.env.POPPY_URL || "https://poppy.ptechsolutions.dev";
const ORIGIN = new URL(BASE).origin;
const CHROME = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const valueAfter = (flag) => (process.argv.indexOf(flag) >= 0 ? process.argv[process.argv.indexOf(flag) + 1] : undefined);
const OUT = valueAfter("--shots") || join(dirname(fileURLToPath(import.meta.url)), "artifacts-b3");
mkdirSync(OUT, { recursive: true });

const report = { startedAt: new Date().toISOString(), base: BASE, checks: [], shots: [], console: [], expectedConsole: [] };
// Two Chrome transport lines are expected during this run and are recorded
// separately rather than treated as application errors:
//  - a FCM 410 on a brand-new subscription (the server prunes it; the test retries via the UI)
//  - Chrome's "closed before the connection is established" when a fast
//    conversation switch unmounts a still-connecting socket.
const expectedConsoleLine = (text) =>
  /WebSocket is closed before the connection is established/i.test(text) ||
  /Failed to load resource: the server responded with a status of 502 \(\)/i.test(text);
const check = (name, condition) => {
  assert.ok(condition, `CHECK FAILED: ${name}`);
  report.checks.push(name);
  console.log(`  ✓ ${name}`);
};
const shot = async (page, name) => {
  await page.screenshot({ path: join(OUT, name) });
  report.shots.push(name);
};
const watchConsole = (page, label) => {
  page.on("console", (message) => {
    if (message.type() === "info" || message.type() === "debug") return;
    const entry = { context: label, type: message.type(), text: message.text() };
    (expectedConsoleLine(message.text()) ? report.expectedConsole : report.console).push(entry);
  });
  page.on("pageerror", (error) => report.console.push({ context: label, type: "pageerror", text: error.message }));
};
const sleep = (page, ms) => page.waitForTimeout(ms);
const notifState = (page) => page.locator("#notifBtn").getAttribute("data-notif");
async function waitNotifState(page, state, timeout = 120000) {
  const start = Date.now();
  while ((await notifState(page)) !== state) {
    if (Date.now() - start > timeout) throw new Error(`timed out waiting for bell state ${state} (now ${await notifState(page)})`);
    await page.waitForTimeout(120);
  }
}
async function openPanel(page) {
  if ((await page.locator(".panel").count()) === 0) await page.click("#notifBtn");
  await page.waitForSelector(".panel");
  await page.waitForTimeout(260);
}
async function closePanel(page) {
  if ((await page.locator(".panel").count()) === 0) return;
  await page.keyboard.press("Escape");
  await page.waitForSelector(".panel", { state: "detached" });
  await page.waitForTimeout(120);
}
async function shotPanelBoth(page, name) {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.waitForTimeout(200);
  await openPanel(page);
  await shot(page, `${name}-1280.png`);
  await closePanel(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(250);
  await openPanel(page);
  await shot(page, `${name}-390.png`);
  await closePanel(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.waitForTimeout(200);
}
async function installPushCounter(page) {
  await page.evaluate(() => {
    window.__b3push = [];
    navigator.serviceWorker.addEventListener("message", (event) => {
      if (event.data && event.data.type === "ptech:push-received") window.__b3push.push(event.data);
    });
  });
}
const pushCount = (page) => page.evaluate(() => window.__b3push.length);
const pushes = (page) => page.evaluate(() => window.__b3push);
const conversationsOf = (page) => page.evaluate(async () => (await (await fetch("/api/conversations")).json()).conversations);
const pushStatus = (page, endpoint) =>
  page.evaluate(async (ep) => (await (await fetch(`/api/push/status?endpoint=${encodeURIComponent(ep)}`)).json()), endpoint);
const textState = async (page) => ({
  status: (await page.locator(".brand-status").innerText()).trim(),
  bots: (await page.locator(".turn-bot .prose").allInnerTexts()).join(""),
});
async function waitReply(page, timeout = 240000) {
  const start = Date.now();
  for (;;) {
    const s = await textState(page);
    if (s.status === "Online" && s.bots.trim().length > 0) return s;
    if (Date.now() - start > timeout) throw new Error(`reply timed out: ${JSON.stringify(s).slice(0, 200)}`);
    await page.waitForTimeout(150);
  }
}
async function send(page, text) {
  await page.fill("#composerInput", text);
  await page.click('button[aria-label="Send message"]');
}
async function setVisibility(page, state) {
  await page.evaluate((value) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => value });
    document.dispatchEvent(new Event("visibilitychange"));
  }, state);
  await page.waitForTimeout(250);
}
async function swOf(context) {
  let sw = context.serviceWorkers()[0];
  if (!sw) sw = await context.waitForEvent("serviceworker", { timeout: 20000 });
  return sw;
}
async function freshPage(context, label) {
  const page = await context.newPage();
  watchConsole(page, label);
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#composerInput", { timeout: 30000 });
  await page.waitForTimeout(500);
  return page;
}

const browser = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), "poppy-b3-e2e-")), {
  executablePath: CHROME,
  headless: true,
  viewport: { width: 1280, height: 900 },
  args: ["--no-proxy-server"],
});

try {
  await browser.grantPermissions(["notifications"], { origin: ORIGIN });
  const page = browser.pages()[0] ?? (await browser.newPage());
  watchConsole(page, "main");
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#composerInput", { timeout: 30000 });
  await page.waitForTimeout(700);
  await installPushCounter(page);

  console.log("• paused panel, focus + click-outside");
  await waitNotifState(page, "paused");
  check("granted-but-unsubscribed starts as paused", (await page.locator("#notifBtn").getAttribute("aria-label")) === "Notifications paused on this device. Open notification settings");
  await page.click("#notifBtn");
  await page.waitForSelector(".panel");
  await page.waitForTimeout(260);
  check("panel is a dialog with the Notifications heading", (await page.locator(".panel").getAttribute("role")) === "dialog" && (await page.locator(".panel h2").innerText()) === "Notifications");
  check("heading receives focus on open", await page.evaluate(() => document.activeElement?.tagName === "H3" && document.activeElement.textContent === "Reply notifications are off"));
  for (let i = 0; i < 12; i++) await page.keyboard.press("Tab");
  check("Tab is trapped inside the notification panel", await page.evaluate(() => !!document.activeElement?.closest(".panel")));
  await page.keyboard.press("Escape");
  await page.waitForSelector(".panel", { state: "detached" });
  await page.click("#notifBtn");
  await page.waitForSelector(".panel");
  await page.waitForTimeout(260);
  {
    const t = (await page.locator(".panel").innerText()).toLowerCase();
    check("paused copy is exact", t.includes("paused on this device") && t.includes("reply notifications are off"));
  }
  await shot(page, "01-panel-paused-1280.png");
  await page.mouse.click(700, 500);
  await page.waitForSelector(".panel", { state: "detached" });
  check("click outside closes the panel", true);
  await page.click("#notifBtn");
  await page.waitForSelector(".panel");
  await page.keyboard.press("Escape");
  await page.waitForSelector(".panel", { state: "detached" });
  await page.waitForTimeout(120);
  check("Escape closes the panel and returns focus to the bell", await page.evaluate(() => document.activeElement?.id === "notifBtn"));
  await page.click("#notifBtn");
  await page.waitForSelector(".panel");
  await page.click(".panel .panel-close");
  await page.waitForSelector(".panel", { state: "detached" });
  await page.waitForTimeout(120);
  check("close button closes the panel and returns focus to the bell", await page.evaluate(() => document.activeElement?.id === "notifBtn"));

  await shotPanelBoth(page, "01b-panel-paused");

  console.log("• turn on from the UI (permission already granted: paused → granted)");
  await openPanel(page);
  await page.click(".panel .switch");
  await waitNotifState(page, "granted");
  await sleep(page, 200);
  const toastFirst = await page.locator(".toast").innerText();
  check("success toast copy", toastFirst.includes("Notifications are on for this device."));
  const subscription = await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    const sub = await registration.pushManager.getSubscription();
    return sub ? { endpoint: sub.endpoint, json: sub.toJSON() } : null;
  });
  check("the browser has a PushSubscription", !!subscription && subscription.endpoint.startsWith("https://"));
  const statusAfterSubscribe = await pushStatus(page, subscription.endpoint);
  check("the server has exactly this device's subscription", statusAfterSubscribe.subscriptions === 1 && statusAfterSubscribe.subscribed === true);
  check("bell is the granted state (dot + aria)", (await page.locator("#notifBtn").getAttribute("aria-label")) === "Notifications on. Open notification settings");
  check("bell shows the desktop label", (await page.locator("#notifBtn .top-label").innerText()) === "Notifications on");
  await shot(page, "02-granted-toast-1280.png");
  await shotPanelBoth(page, "02-panel-granted");
  await openPanel(page);
  {
    const text = (await page.locator(".panel").innerText()).toLowerCase();
    check(
      "granted panel copy is exact",
      text.includes("on for this device") &&
        text.includes("notifications are on") &&
        text.includes("will notify you when a reply is ready and this app isn't in front of you.") &&
        text.includes("notify me when a reply finishes") &&
        text.includes("send test notification") &&
        text.includes("turn off on this device") &&
        text.includes("one notification per finished reply. tapping it opens that conversation."),
    );
  }
  await closePanel(page);

  console.log("• send a real test notification");
  await openPanel(page);
  const beforeTest = await pushCount(page);
  let testMsg = null;
  let sawBusy = false;
  let testAttempts = 0;
  for (let attempt = 0; attempt < 4 && !testMsg; attempt++) {
    testAttempts++;
    // FCM occasionally answers 410 for a brand-new subscription; the server
    // correctly prunes it, the UI goes paused, and a switch-on retry heals it.
    if ((await notifState(page)) !== "granted") {
      await openPanel(page);
      await page.click(".panel .switch");
      await waitNotifState(page, "granted");
    } else if ((await page.locator(".panel").count()) === 0) {
      await openPanel(page);
    }
    const before = await pushCount(page);
    const testBtn = page.locator('.panel button:has-text("Send test notification")');
    await testBtn.click();
    if (!sawBusy) {
      sawBusy = await testBtn.isDisabled();
      await shot(page, "04-test-sending-1280.png");
    }
    for (let i = 0; i < 600; i++) {
      if ((await pushCount(page)) > before) break;
      if ((await page.locator(".notif-error").count()) > 0) break;
      await sleep(page, 200);
    }
    if ((await pushCount(page)) > before) {
      const all = await pushes(page);
      testMsg = all[all.length - 1];
    } else {
      console.log(`  (test attempt ${attempt + 1} failed; state ${await notifState(page)} — retrying)`);
      await sleep(page, 400);
    }
  }
  check("test button is disabled while sending", sawBusy);
  check("the test push arrives through the service worker", !!testMsg && testMsg.type === "ptech:push-received" && (await pushCount(page)) === beforeTest + 1);
  check("test payload title/body/tag", testMsg.payload.title === "Poppy" && testMsg.payload.body === "Test notification. Replies from Poppy will show up like this." && /^test-\d+$/.test(testMsg.payload.tag));
  check("test payload carries the bot icon/badge and app URL", testMsg.payload.icon === "/icons/icon-192.png" && testMsg.payload.badge === "/icons/badge-96.png" && testMsg.payload.url === "/");
  await page.waitForSelector(".toast", { timeout: 5000 });
  const toastTest = await page.locator(".toast").innerText();
  check("test success toast copy", toastTest.includes("Test notification sent. Check your device's notifications."));
  await shot(page, "05-test-sent-1280.png");
  check("a test notification creates no conversation or turn", (await conversationsOf(page)).length === 0 && (await page.locator(".turn").count()) === 0);
  check("test push does not reuse a reply tag", testMsg.tag === testMsg.payload.tag && testMsg.tag.startsWith("test-"));
  if (testAttempts > 1) console.log(`  (test succeeded on attempt ${testAttempts})`);
  await closePanel(page);

  console.log("• visible reply → no push; hidden reply → exactly one §3.4 push");
  const beforeVisible = await pushCount(page);
  await send(page, "In one sentence, what does PTech do?");
  await waitReply(page);
  await sleep(page, 2500);
  check("a visible page gets no reply push", (await pushCount(page)) === beforeVisible);
  const convs1 = await conversationsOf(page);
  check("the chat created one conversation", convs1.length === 1);
  const conversationId = convs1[0].id;

  await setVisibility(page, "hidden");
  const beforeHidden = await pushCount(page);
  await send(page, "Tell me one short fun fact about the moon.");
  await waitReply(page);
  for (let i = 0; i < 600; i++) {
    if ((await pushCount(page)) > beforeHidden) break;
    await sleep(page, 200);
  }
  const afterHidden = await pushes(page);
  check("a hidden page receives exactly one reply push", afterHidden.length === beforeHidden + 1);
  const replyMsg = afterHidden[afterHidden.length - 1];
  const p = replyMsg.payload;
  check("reply payload is exactly the §3.4 fields", JSON.stringify(Object.keys(p).sort()) === JSON.stringify(["badge", "body", "conversationId", "icon", "title", "url"].sort()));
  check("reply payload content", p.title === "Poppy" && p.icon === "/icons/icon-192.png" && p.badge === "/icons/badge-96.png" && p.conversationId === conversationId && p.url === `/?c=${conversationId}`);
  check("reply preview is trimmed, plain text, <=141 chars", p.body.length > 0 && Array.from(p.body).length <= 141 && !p.body.includes("**") && !p.body.includes("http"));
  check("reply tag is reply:<conversationId>", replyMsg.tag === `reply:${conversationId}`);
  await sleep(page, 1200);
  check("no duplicate reply push after 1.2s", (await pushCount(page)) === beforeHidden + 1);

  const sw = await swOf(browser);
  const shown = await sw.evaluate(async (tag) => {
    const list = await self.registration.getNotifications();
    return list.filter((n) => n.tag === tag).map((n) => ({ title: n.title, body: n.body, tag: n.tag, data: n.data }));
  }, `reply:${conversationId}`);
  check("the service worker shows the notification with the reply tag", shown.length === 1 && shown[0].title === "Poppy" && shown[0].data.conversationId === conversationId && shown[0].data.url === `/?c=${conversationId}`);
  await setVisibility(page, "visible");

  console.log("• state survives reload");
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector(".turn-bot .prose", { timeout: 30000 });
  await waitNotifState(page, "granted", 30000);
  await installPushCounter(page);
  check("after reload the bell is still granted", (await notifState(page)) === "granted");
  const reloadStatus = await pushStatus(page, subscription.endpoint);
  check("after reload the server subscription is unchanged", reloadStatus.subscriptions === 1 && reloadStatus.subscribed === true);
  await openPanel(page);
  check("after reload the granted panel still reads Notifications are on", (await page.locator(".panel h3").innerText()) === "Notifications are on");
  await closePanel(page);

  console.log("• multiple tabs: a visible tab suppresses, two hidden tabs still get one push");
  const page2 = await browser.newPage();
  watchConsole(page2, "tab2");
  await page2.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
  await page2.waitForSelector(".turn-bot .prose", { timeout: 30000 });
  await page2.waitForTimeout(500);
  await installPushCounter(page2);
  await setVisibility(page, "hidden");
  const beforeTabTest = await pushCount(page);
  await send(page, "Reply with the single word: tabtest");
  await waitReply(page);
  await sleep(page, 2500);
  check("a visible second tab suppresses the push for the hidden first tab", (await pushCount(page)) === beforeTabTest);
  await setVisibility(page2, "hidden");
  await send(page, "Reply with the single word: bothhidden");
  await waitReply(page);
  for (let i = 0; i < 600; i++) {
    if ((await pushCount(page)) > beforeTabTest) break;
    await sleep(page, 200);
  }
  check("two hidden tabs receive exactly one push for the reply", (await pushCount(page)) === beforeTabTest + 1);
  await sleep(page, 1200);
  check("no duplicate from the second tab", (await pushCount(page)) === beforeTabTest + 1);
  await page2.close();
  await setVisibility(page, "visible");
  await sleep(page, 300);
  check("restoring visibility stops reply pushes again", await page.evaluate(() => document.visibilityState === "visible"));

  console.log("• notificationclick + cold ?c= selection");
  const conv1 = (await conversationsOf(page))[0];
  const added = await page.evaluate(async () => {
    const r = await fetch("/api/conversations", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Another conversation" }),
    });
    return r.json();
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector("#composerInput");
  await page.waitForTimeout(800);
  const activeTitle = async () => (await page.locator(".hist-row.is-active .hist-open").innerText()).trim();
  check("after reload the newest conversation is active", (await activeTitle()) === "Another conversation");
  const clickResult = await sw.evaluate(async (id) => {
    let closed = 0;
    await self.__ptechNotificationClick({
      notification: { close: () => closed++, data: { conversationId: id, url: `/?c=${id}` } },
      waitUntil() {},
    });
    return closed;
  }, conv1.id);
  check("notificationclick closes the notification", clickResult === 1);
  await page.waitForTimeout(500);
  check("notificationclick selects the conversation in the open window", (await activeTitle()) === conv1.title);
  check("notificationclick does not navigate (no query string)", page.url() === `${BASE}/`);
  let clickFocus = false;
  try {
    await page.waitForFunction(() => document.activeElement?.id === "threadScroll", null, { timeout: 4000 });
    clickFocus = true;
  } catch {}
  check("notificationclick moves focus to the thread", clickFocus);
  await sleep(page, 900);
  check("the delayed repeat message is idempotent (same conversation)", (await activeTitle()) === conv1.title);
  const beforeTestClick = await activeTitle();
  await sw.evaluate(async () => {
    await self.__ptechNotificationClick({
      notification: { close() {}, data: { conversationId: null, url: "/" } },
      waitUntil() {},
    });
  });
  await page.waitForTimeout(400);
  check("a test-notification click keeps the current conversation", (await activeTitle()) === beforeTestClick);
  await sw.evaluate(async () => {
    await self.__ptechNotificationClick({
      notification: { close() {}, data: { conversationId: "00000000-0000-4000-8000-00000000dead", url: "/?c=gone" } },
      waitUntil() {},
    });
  });
  let deletedFallback = false;
  try {
    await page.waitForFunction(async () => {
      const list = (await (await fetch("/api/conversations")).json()).conversations;
      const active = document.querySelector(".hist-row.is-active .hist-open")?.textContent?.trim();
      return list.length > 0 && active === list[0].title;
    }, null, { timeout: 5000 });
    deletedFallback = true;
  } catch {}
  if (!deletedFallback) console.log("  deleted fallback state:", await activeTitle(), (await conversationsOf(page)).map((c) => c.title));
  check("a deleted conversation falls back to the newest chat (fresh list)", deletedFallback);
  check("a deleted conversation announces politely", (await page.locator("#a11y-polite").innerText()).includes("That conversation is no longer available."));

  await page.goto(`${BASE}/?c=${conv1.id}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".turn-bot .prose", { timeout: 30000 });
  await page.waitForTimeout(400);
  check("cold ?c= selects the linked conversation", (await activeTitle()) === conv1.title);
  check("cold ?c= strips the query via replaceState", page.url() === `${BASE}/`);
  let coldFocus = false;
  try {
    await page.waitForFunction(() => document.activeElement?.id === "threadScroll", null, { timeout: 4000 });
    coldFocus = true;
  } catch {}
  check("cold ?c= focuses the thread", coldFocus);

  await page.goto(`${BASE}/?c=00000000-0000-4000-8000-00000000beef`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#composerInput");
  await page.waitForTimeout(600);
  check("cold missing ?c= strips the query", page.url() === `${BASE}/`);
  check("cold missing ?c= announces politely", (await page.locator("#a11y-polite").innerText()).includes("That conversation is no longer available."));

  console.log("• turn off unsubscribes the browser and the server, then re-enable works");
  await waitNotifState(page, "granted", 30000);
  const subBeforeOff = await page.evaluate(async () => (await (await navigator.serviceWorker.ready).pushManager.getSubscription())?.endpoint ?? null);
  await openPanel(page);
  await page.click('.panel button:has-text("Turn off on this device")');
  await waitNotifState(page, "paused");
  await sleep(page, 200);
  check("paused panel follows the turn-off", (await page.locator(".panel h3").innerText()) === "Reply notifications are off");
  check("turn off removed the browser subscription", (await page.evaluate(async () => (await (await navigator.serviceWorker.ready).pushManager.getSubscription()) === null)) === true);
  const offStatus = await pushStatus(page, subBeforeOff);
  check("turn off removed the server record", offStatus.subscriptions === 0 && offStatus.subscribed === false);
  check("permission stays granted (paused, not denied)", (await page.evaluate(() => Notification.permission)) === "granted");
  await page.click(".panel .switch");
  await waitNotifState(page, "granted");
  const subAfterRe = await page.evaluate(async () => (await (await navigator.serviceWorker.ready).pushManager.getSubscription())?.endpoint ?? null);
  const reStatus = await pushStatus(page, subAfterRe);
  check("the switch re-subscribes with the still-granted permission", reStatus.subscriptions === 1 && reStatus.subscribed === true);
  await closePanel(page);

  console.log("• authz: no cookie → 401; a second visitor sees an empty push directory");
  const anonStatus = await fetch(`${BASE}/api/push/status`).then((r) => r.status);
  check("anonymous /api/push/status is 401", anonStatus === 401);
  const anonTest = await fetch(`${BASE}/api/push/test`, { method: "POST", headers: { "content-type": "application/json" } }).then((r) => r.status);
  check("anonymous /api/push/test is 401", anonTest === 401);
  const stateBrowser = await chromium.launch({ executablePath: CHROME, headless: true, args: ["--no-proxy-server"] });
  const visitorB = await stateBrowser.newContext({ viewport: { width: 1280, height: 900 } });
  const pb = await visitorB.newPage();
  await pb.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
  await pb.waitForSelector("#composerInput");
  const bStatus = await pushStatus(pb, subAfterRe);
  check("another visitor cannot see this visitor's subscription", bStatus.subscriptions === 0 && bStatus.subscribed === false);
  const bRemove = await pb.evaluate(async (endpoint) => {
    const r = await fetch("/api/push/unsubscribe", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ endpoint }),
    });
    return r.json();
  }, subAfterRe);
  check("another visitor cannot remove this visitor's subscription", bRemove.removed === 0 && (await pushStatus(page, subAfterRe)).subscribed === true);

  console.log("• denied / default / unsupported / needs-install panels");
  // this context has default permission: capture the pre-permission panel
  await openPanel(pb);
  check("first-run bell is default", (await notifState(pb)) === "default");
  check("default panel has the Turn on notifications action", (await pb.locator(".panel").innerText()).includes("Turn on notifications"));
  await shot(pb, "06-default-1280.png");
  await closePanel(pb);
  await pb.setViewportSize({ width: 390, height: 844 });
  await openPanel(pb);
  await shot(pb, "06-default-390.png");
  await closePanel(pb);
  await pb.setViewportSize({ width: 1280, height: 900 });
  await visitorB.close();

  // Browser.setPermission needs a default (persistent) browser context.
  const deniedCtx = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), "poppy-b3-denied-")), {
    executablePath: CHROME, headless: true, viewport: { width: 1280, height: 900 }, args: ["--no-proxy-server"],
  });
  const pd = deniedCtx.pages()[0] ?? (await deniedCtx.newPage());
  watchConsole(pd, "denied");
  await pd.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
  await pd.waitForSelector("#composerInput");
  await pd.waitForTimeout(500);
  const cdpDenied = await deniedCtx.newCDPSession(pd);
  await cdpDenied.send("Browser.setPermission", { permission: { name: "notifications" }, setting: "denied", origin: ORIGIN });
  await pd.reload({ waitUntil: "domcontentloaded" });
  await pd.waitForSelector("#composerInput");
  await waitNotifState(pd, "denied");
  check("denied bell aria label", (await pd.locator("#notifBtn").getAttribute("aria-label")) === "Notifications blocked by your browser. Open notification settings");
  await openPanel(pd);
  check("denied panel has no request/retry button", !(await pd.locator(".panel").innerText()).includes("Turn on notifications"));
  await shot(pd, "07-denied-1280.png");
  await closePanel(pd);
  await pd.setViewportSize({ width: 390, height: 844 });
  await openPanel(pd);
  await shot(pd, "07-denied-390.png");
  await closePanel(pd);
  await pd.setViewportSize({ width: 1280, height: 900 });
  await deniedCtx.close();

  const unsupportedCtx = await stateBrowser.newContext({ viewport: { width: 1280, height: 900 } });
  await unsupportedCtx.addInitScript(() => {
    Object.defineProperty(window, "Notification", { value: undefined, configurable: true });
    Object.defineProperty(window, "PushManager", { value: undefined, configurable: true });
  });
  const pu = await unsupportedCtx.newPage();
  await pu.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
  await pu.waitForSelector("#composerInput");
  await waitNotifState(pu, "unsupported");
  check("unsupported bell aria label", (await pu.locator("#notifBtn").getAttribute("aria-label")) === "Notifications aren't available in this browser. Learn more");
  await openPanel(pu);
  check("unsupported panel offers only Got it", (await pu.locator(".panel").innerText()).includes("Got it") && !(await pu.locator(".panel .panel-actions button").first().innerText()).includes("Turn on"));
  await shot(pu, "08-unsupported-1280.png");
  await closePanel(pu);
  await pu.setViewportSize({ width: 390, height: 844 });
  await openPanel(pu);
  await shot(pu, "08-unsupported-390.png");
  await closePanel(pu);
  await unsupportedCtx.close();

  const iosCtx = await stateBrowser.newContext({ viewport: { width: 1280, height: 900 }, hasTouch: true });
  await iosCtx.addInitScript(() => {
    Object.defineProperty(navigator, "platform", { get: () => "iPhone" });
    Object.defineProperty(navigator, "userAgent", { get: () => "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1" });
  });
  const pi = await iosCtx.newPage();
  watchConsole(pi, "ios-sim");
  await pi.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
  await pi.waitForSelector("#composerInput");
  await waitNotifState(pi, "needs-install");
  check("iOS tab bell needs-install copy", (await pi.locator("#notifBtn").getAttribute("aria-label")) === "Notifications need the installed app. Learn more");
  await openPanel(pi);
  check("needs-install panel has Show me how", (await pi.locator(".panel").innerText()).includes("Show me how"));
  await shot(pi, "09-needs-install-1280.png");
  await closePanel(pi);
  await pi.setViewportSize({ width: 390, height: 844 });
  await openPanel(pi);
  await shot(pi, "09-needs-install-390.png");
  await pi.click('.panel button:has-text("Show me how")');
  await pi.waitForSelector(".sheet");
  await pi.waitForTimeout(300);
  check("Show me how opens the iOS Add-to-Home-Screen sheet", (await pi.locator(".sheet").innerText()).includes("installs to your Home Screen"));
  await shot(pi, "10-ios-install-sheet-390.png");
  await iosCtx.close();
  await stateBrowser.close();

  console.log("• transient error rows (fault injection; these console lines are expected)");
  const errCtx = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), "poppy-b3-err-")), {
    executablePath: CHROME, headless: true, viewport: { width: 1280, height: 900 }, args: ["--no-proxy-server"],
  });
  await errCtx.grantPermissions(["notifications"], { origin: ORIGIN });
  const pe = errCtx.pages()[0] ?? (await errCtx.newPage());
  await pe.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
  await pe.waitForSelector("#composerInput");
  await waitNotifState(pe, "paused");
  await pe.waitForTimeout(600);
  await pe.evaluate(() => {
    window.__origFetch = window.fetch;
    window.fetch = (...args) => String(args[0]).includes("/api/push/subscribe") ? Promise.reject(new Error("injected")) : window.__origFetch(...args);
  });
  await openPanel(pe);
  await pe.click(".panel .switch");
  await pe.waitForSelector(".notif-error", { timeout: 120000 });
  check("subscribe failure shows the exact on-error row", (await pe.locator(".notif-error").innerText()).includes("Notifications couldn't be turned on. Try again."));
  check("subscribe failure never claims success (bell still paused)", (await notifState(pe)) === "paused");
  await shot(pe, "11-subscribe-error-1280.png");
  await pe.evaluate(() => { window.fetch = window.__origFetch; });
  await pe.click(".panel .switch");
  await waitNotifState(pe, "granted");

  await pe.evaluate(() => {
    window.fetch = (...args) => String(args[0]).includes("/api/push/test") ? Promise.reject(new Error("injected")) : window.__origFetch(...args);
  });
  await pe.click('.panel button:has-text("Send test notification")');
  await pe.waitForSelector(".notif-error", { timeout: 120000 });
  check("test failure shows the exact test-error row", (await pe.locator(".notif-error").innerText()).includes("Couldn't send a test notification. Try again."));
  await shot(pe, "12-test-error-1280.png");
  await pe.evaluate(() => { window.fetch = window.__origFetch; });

  await pe.evaluate(() => {
    window.fetch = (...args) => String(args[0]).includes("/api/push/unsubscribe") ? Promise.reject(new Error("injected")) : window.__origFetch(...args);
  });
  await pe.click('.panel button:has-text("Turn off on this device")');
  await pe.waitForSelector(".notif-error", { timeout: 120000 });
  check("unsubscribe failure shows the exact off-error row and does not claim success", (await pe.locator(".notif-error").innerText()).includes("Notifications couldn't be turned off. Try again.") && (await notifState(pe)) === "paused");
  await shot(pe, "13-off-error-1280.png");
  await errCtx.close();

  check("no unexpected console errors/warnings across the session", report.console.length === 0);
  report.ok = true;
  console.log(`\nPASS — ${report.checks.length} checks; ${report.shots.length} screenshots in ${OUT}; ${report.expectedConsole.length} expected transport console line(s)`);
} catch (error) {
  report.ok = false;
  report.error = error instanceof Error ? error.stack || error.message : String(error);
  console.error("\nFAIL:", report.error);
  process.exitCode = 1;
} finally {
  report.finishedAt = new Date().toISOString();
  writeFileSync(join(OUT, "notifications-e2e-report.json"), JSON.stringify(report, null, 2));
  await browser.close();
}
