#!/usr/bin/env node
/**
 * B2 acceptance, against the deployed channels (real Workers, D1, R2, AI).
 *
 *   node test/browser-e2e.mjs [--shots <dir>]
 *
 * Needs Google Chrome at CHROME_PATH (default: the macOS app). It checks the
 * first-visit screen, PWA manifest/icons/service worker/install sheet,
 * streaming → complete → reload persistence, copy + regenerate + stop,
 * 390px layout, drawer, offline banner, a second visitor, preview/production
 * isolation (same visitor cookie), the preview noindex header and unknown-slug
 * 404. Console errors/warnings fail the run (the one Chrome `info` line about
 * beforeinstallprompt is not an error). Screenshots go to --shots or
 * test/artifacts.
 */
import { chromium } from "playwright-core";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PROD = process.env.POPPY_URL || "https://poppy.ptechsolutions.dev";
const PREVIEW = process.env.POPPY_PREVIEW_URL || "https://poppy--preview.ptechsolutions.dev";
const CHROME = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const NEWS = process.argv.includes("--no-screenshots"); // optional speed run
const valueAfter = (flag) => (process.argv.indexOf(flag) >= 0 ? process.argv[process.argv.indexOf(flag) + 1] : undefined);
const OUT = valueAfter("--shots") || join(dirname(fileURLToPath(import.meta.url)), "artifacts");
mkdirSync(OUT, { recursive: true });

const report = { startedAt: new Date().toISOString(), prod: PROD, preview: PREVIEW, checks: [], shots: [], console: [] };
const check = (name, condition) => {
  assert.ok(condition, `CHECK FAILED: ${name}`);
  report.checks.push(name);
  console.log(`  ✓ ${name}`);
};
const shot = async (page, name) => {
  if (NEWS) return;
  await page.screenshot({ path: join(OUT, name) });
  report.shots.push(name);
};

const consoleWatcher = (page, contextName) => {
  page.on("console", (message) => {
    if (message.type() === "info" || message.type() === "debug") return; // e.g. beforeinstallprompt info line
    report.console.push({ context: contextName, type: message.type(), text: message.text() });
  });
  page.on("pageerror", (error) => {
    report.console.push({ context: contextName, type: "pageerror", text: error.message });
  });
};

const state = (page) =>
  page.evaluate(() => ({
    status: document.querySelector(".brand-status")?.textContent?.trim() ?? "",
    bots: Array.from(document.querySelectorAll(".turn-bot .prose")).map((e) => e.textContent).join(""),
    turns: document.querySelectorAll(".turn").length,
    turnBots: document.querySelectorAll(".turn-bot").length,
    last: (() => { const all = document.querySelectorAll(".turn-bot .prose"); return all.length ? all[all.length - 1].textContent : ""; })(),
  }));

async function waitForStatus(page, predicate, timeout = 180000) {
  const start = Date.now();
  for (;;) {
    const s = await state(page);
    if (predicate(s)) return s;
    if (Date.now() - start > timeout) throw new Error(`timed out waiting for status; last=${JSON.stringify(s).slice(0, 200)}`);
    await page.waitForTimeout(120);
  }
}

async function sendAndCapture(page, text, shotPrefix, expectStreamingShot = true) {
  await page.fill("#composerInput", text);
  await page.click('button[aria-label="Send message"]');
  let streamingShot = false;
  const start = Date.now();
  for (;;) {
    const s = await state(page);
    if (expectStreamingShot && !streamingShot && s.status === "Working…" && s.bots.trim().length > 0) {
      await shot(page, `${shotPrefix}-streaming.png`);
      streamingShot = true;
    }
    if (s.status === "Online" && s.bots.trim().length > 0) break;
    if (Date.now() - start > 240000) throw new Error(`send timed out; last=${JSON.stringify(s).slice(0, 200)}`);
    await page.waitForTimeout(90);
  }
  await shot(page, `${shotPrefix}-complete.png`);
  return state(page);
}

const browser = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), "poppy-b2-")), {
  executablePath: CHROME,
  headless: true,
  viewport: { width: 1280, height: 900 },
  args: ["--no-proxy-server"],
});
await browser.grantPermissions(["clipboard-read", "clipboard-write"]);

try {
  const page = browser.pages()[0] ?? (await browser.newPage());
  consoleWatcher(page, "first-visitor");
  await page.goto(`${PROD}/`, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.waitForSelector("#composerInput", { timeout: 30000 });
  await page.waitForFunction(() => document.body.innerText.includes("What should we look at?"));

  console.log("• first open, 1280");
  check("title is Poppy — Site assistant", (await page.title()) === "Poppy — Site assistant");
  check("greeting and starters render", (await page.locator(".starter").count()) === 4);
  check("desktop sidebar has the empty history copy", (await page.locator(".hist-empty").innerText()).includes("No conversations yet"));
  check("page is not standalone", (await page.evaluate(() => matchMedia("(display-mode: standalone)").matches)) === false);
  await shot(page, "01-first-open-1280.png");

  console.log("• manifest / icons / service worker / installability");
  const manifest = await page.evaluate(async () => (await fetch("/manifest.webmanifest")).json());
  check("manifest name/short_name", manifest.name === "Poppy — Site assistant" && manifest.short_name === "Poppy");
  check("manifest scope/start_url/id are /", manifest.start_url === "/" && manifest.scope === "/" && manifest.id === "/");
  check("manifest display is standalone", manifest.display === "standalone");
  const iconChecks = await page.evaluate(async (icons) => {
    const out = [];
    for (const icon of icons) {
      const res = await fetch(icon.src);
      out.push({ src: icon.src, status: res.status, type: res.headers.get("content-type"), size: (await res.arrayBuffer()).byteLength });
    }
    return out;
  }, manifest.icons);
  for (const icon of iconChecks) check(`icon ${icon.src} 200 + ${icon.type} (${icon.size}b)`, icon.status === 200 && icon.type.startsWith("image/png") && icon.size > 500);
  const extraIcons = await page.evaluate(async () => {
    const paths = ["/icons/favicon.svg", "/icons/favicon-16.png", "/icons/favicon-32.png", "/icons/favicon.ico", "/icons/apple-touch-icon.png", "/icons/badge-96.png", "/favicon.ico"];
    return Promise.all(paths.map(async (p) => ({ p, status: (await fetch(p)).status })));
  });
  for (const e of extraIcons) check(`asset ${e.p} 200`, e.status === 200);
  const swReady = await page.evaluate(async () => {
    const reg = await navigator.serviceWorker.ready;
    return { scope: reg.scope, active: !!reg.active, controller: !!navigator.serviceWorker.controller };
  });
  check("service worker active with scope /", swReady.active && swReady.scope === PROD + "/");
  const cdp = await browser.newCDPSession(page);
  const installability = await cdp.send("Page.getInstallabilityErrors");
  check("Chrome reports no installability errors", installability.installabilityErrors.length === 0);
  await page.waitForSelector(".btn-install", { timeout: 30000 });
  check("Install app button appears after beforeinstallprompt", (await page.locator(".btn-install").count()) === 1);
  await page.click(".btn-install");
  await page.waitForSelector(".sheet");
  await page.waitForTimeout(350); // let the 220ms pop-in finish before the screenshot
  const sheetText = await page.locator(".sheet").innerText();
  check("Chromium install sheet copy", sheetText.includes("Install Poppy") && sheetText.includes("Opens without the address bar") && sheetText.includes("Your browser shows its own confirmation next."));
  await shot(page, "02-install-sheet-1280.png");
  await page.click('.sheet button:has-text("Not now")');
  await page.waitForSelector(".sheet", { state: "detached" });

  console.log("• theme survives reload (B2R)");
  await page.locator(".side-foot .seg button", { hasText: "Dark" }).click();
  check("dark theme applies immediately", await page.evaluate(() => document.documentElement.dataset.theme === "dark"));
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector("#composerInput", { timeout: 30000 });
  await page.waitForFunction(() => document.documentElement.dataset.theme === "dark", null, { timeout: 8000 });
  check("dark theme survives reload", await page.evaluate(() => localStorage.getItem("ptech:theme:poppy") === "dark" && document.documentElement.dataset.theme === "dark"));
  await page.locator(".side-foot .seg button", { hasText: "System" }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme !== "dark");

  console.log("• chat: send → stream → complete → reload");
  const answer = await sendAndCapture(page, "In one sentence, what does PTech do?", "03-chat-1280");
  check("reply is real model text (PTech)", /PTech/i.test(answer.bots) && answer.bots.length > 40);
  check("history got one titled conversation", (await page.locator(".hist-name").count()) === 1 && (await page.locator(".hist-name").innerText()).includes("In one sentence"));
  check("assistant turn ends with Copy and Regenerate", (await page.locator(".msg-actions").innerText()).includes("Copy") && (await page.locator(".msg-actions").innerText()).includes("Regenerate"));
  const firstText = answer.bots;

  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector(".turn-bot .prose", { timeout: 30000 });
  const afterReload = await state(page);
  check("conversation persists across reload", afterReload.bots.trim() === firstText.trim() && (await page.locator(".hist-name").count()) === 1);
  const convForPreload = await page.evaluate(async () => (await (await fetch("/api/conversations")).json()).conversations[0].id);
  const preloaded = await page.evaluate(async (id) => (await fetch(`/api/chat/${id}/get-messages`)).json(), convForPreload);
  check("get-messages HTTP preload returns the persisted transcript", Array.isArray(preloaded) && preloaded.length >= 2 && preloaded.some((m) => m.role === "assistant"));
  await page.waitForTimeout(800);
  await shot(page, "04-reloaded-1280.png");

  // copy
  await page.locator(".msg-actions .action", { hasText: "Copy" }).first().click();
  await page.waitForFunction(() => document.querySelector(".msg-actions .action")?.textContent?.includes("Copied"));
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  check("Copy writes the reply to the clipboard", clip.trim() === firstText.trim());

  // regenerate
  await page.locator(".msg-actions .action", { hasText: "Regenerate" }).first().click();
  const regen = await waitForStatus(page, (s) => s.status === "Online" && s.bots.trim().length > 0);
  check("Regenerate completes with a reply", regen.bots.length > 40);
  check("Regenerate kept a single assistant turn", regen.turns === 2);

  // stop mid-stream
  const botsBeforeStop = (await state(page)).turnBots;
  await page.fill("#composerInput", "Give me a numbered list of five ways to make a website faster.");
  await page.click('button[aria-label="Send message"]');
  {
    const start = Date.now();
    for (;;) {
      const s = await state(page);
      if (s.status === "Working…" && s.turnBots > botsBeforeStop && s.last.trim().length > 0) break;
      if (Date.now() - start > 60000) throw new Error("no streaming text for the stop test");
      await page.waitForTimeout(80);
    }
  }
  await page.click('button[aria-label="Stop generating"]');
  await waitForStatus(page, (s) => s.status === "Online");
  check("Stop is offered while generating and adds the Stopped chip", (await page.locator(".stopped-chip").count()) === 1);
  await shot(page, "05-stopped-1280.png");

  console.log("• 390px: empty state, chat, install sheet, drawer");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  check("390 desktop sidebar is hidden, hamburger shown", (await page.locator(".sidebar").isVisible()) === false && (await page.locator("#menuBtn").isVisible()) === true);
  await page.click("#menuBtn");
  await page.waitForTimeout(350);
  check("drawer opens", await page.locator(".sidebar").isVisible());
  await shot(page, "07-drawer-390.png");
  await page.click(".btn-new");
  await page.waitForSelector(".empty");
  await page.waitForTimeout(200);
  await shot(page, "06-first-open-390.png");
  await page.click("#menuBtn");
  await page.waitForTimeout(350);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  check("Escape closes the drawer", (await page.locator(".sidebar").isVisible()) === false);

  await page.click(".starter");
  let streaming390 = false;
  {
    const start = Date.now();
    for (;;) {
      const s = await state(page);
      if (!streaming390 && s.status === "Working…" && s.bots.trim().length > 0) {
        await shot(page, "08-chat-390-streaming.png");
        streaming390 = true;
      }
      if (s.status === "Online" && s.bots.trim().length > 0) break;
      if (Date.now() - start > 240000) throw new Error("390 send timed out");
      await page.waitForTimeout(90);
    }
  }
  await shot(page, "09-chat-390-complete.png");
  check("390 starter sends a real reply", (await state(page)).bots.length > 30);

  await page.click(".btn-install");
  await page.waitForSelector(".sheet");
  await page.waitForTimeout(350);
  await shot(page, "10-install-sheet-390.png");
  check("390 install sheet fits the viewport", (await page.locator(".sheet").boundingBox()).width <= 390);
  await page.click('.sheet button:has-text("Not now")');

  console.log("• offline banner");
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.waitForTimeout(200);
  await browser.setOffline(true);
  await waitForStatus(page, (s) => s.status === "Offline", 15000);
  check("offline banner shows", (await page.locator(".banner").innerText()).includes("You're offline"));
  check("composer disables offline", await page.locator("#composerInput").isDisabled());
  await shot(page, "11-offline-1280.png");
  await browser.setOffline(false);
  await waitForStatus(page, (s) => s.status === "Online", 15000);
  check("online recovers the composer", !(await page.locator("#composerInput").isDisabled()));

  console.log("• preview/production isolation with the same visitor cookie");
  const prodCookies = await browser.cookies(PROD);
  const visitorCookie = prodCookies.find((cookie) => cookie.name === "__Host-pt_bot_vid");
  check("visitor cookie is the __Host- form, HttpOnly + Secure + Lax, host-only", !!visitorCookie && visitorCookie.httpOnly && visitorCookie.secure && visitorCookie.sameSite === "Lax" && !visitorCookie.domain.startsWith(".") && visitorCookie.path === "/");
  check("the pre-B2R cookie name is gone", prodCookies.some((cookie) => cookie.name === "pt_bot_vid") === false);
  const prodConvCount = (await page.locator(".hist-name").count());
  await browser.addCookies([{ name: "__Host-pt_bot_vid", value: visitorCookie.value, domain: new URL(PREVIEW).hostname, path: "/", httpOnly: true, secure: true, sameSite: "Lax" }]);
  await page.goto(`${PREVIEW}/`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#composerInput");
  await page.waitForFunction(() => document.body.innerText.includes("What should we look at?"));
  await page.waitForTimeout(800);
  check("same cookie on preview shows a separate (empty) directory", (await page.locator(".hist-name").count()) === 0);
  const previewCdp = await browser.newCDPSession(page);
  await page.goto(`${PREVIEW}/manifest.webmanifest`);
  check("preview manifest is served", (await page.locator("body").innerText()).includes('"short_name": "Poppy"'));
  await page.goto(`${PREVIEW}/`);
  await page.waitForSelector("#composerInput");
  const previewConversations = await page.evaluate(async () => (await fetch("/api/conversations")).json());
  check("preview directory is empty for the same visitor", previewConversations.conversations.length === 0);
  const previewApi = await page.evaluate(async () => (await fetch("/api/config")).headers.get("x-robots-tag"));
  check("preview api response is noindex", previewApi === "noindex");
  await page.goto(`${PROD}/`);
  await page.waitForSelector(".turn-bot .prose");
  check("production conversations are unchanged after the preview visit", (await page.locator(".hist-name").count()) === prodConvCount);

  console.log("• second visitor is isolated");
  const anon = await chromium.launch({ executablePath: CHROME, headless: true, args: ["--no-proxy-server"] });
  const anonContext = await anon.newContext({ viewport: { width: 1280, height: 900 } });
  const anonPage = await anonContext.newPage();
  consoleWatcher(anonPage, "second-visitor");
  await anonPage.goto(`${PROD}/`, { waitUntil: "domcontentloaded" });
  await anonPage.waitForSelector("#composerInput");
  await anonPage.waitForFunction(() => document.body.innerText.includes("No conversations yet"));
  const anonConversations = await anonPage.evaluate(async () => (await fetch("/api/conversations")).json());
  check("second visitor starts with no conversations", anonConversations.conversations.length === 0);
  const secondCookie = (await anonContext.cookies(PROD)).find((cookie) => cookie.name === "__Host-pt_bot_vid");
  check("second visitor got a different visitor id", secondCookie.value.split(".")[0] !== visitorCookie.value.split(".")[0]);
  await shot(anonPage, "12-second-visitor-1280.png");

  console.log("• unknown slug is an honest 404");
  // a separate page: the browser's expected "Failed to load resource: 404" console lines
  // from these navigations must not count against the app's console check.
  const unknownPage = await anonContext.newPage();
  const unknownRes = await unknownPage.goto(`https://no-such-bot-b2.ptechsolutions.dev/`, { waitUntil: "domcontentloaded" });
  check("unknown bot host → 404 site copy", unknownRes.status() === 404 && (await unknownPage.locator("body").innerText()).includes("This site is not up yet."));
  const unknownPreviewRes = await unknownPage.goto(`https://no-such-bot-b2--preview.ptechsolutions.dev/`, { waitUntil: "domcontentloaded" });
  check("unknown preview host → 404", unknownPreviewRes.status() === 404 && (await unknownPage.locator("body").innerText()).includes("This site is not up yet."));
  await unknownPage.close();

  // anonymous API must still require the cookie
  await anonContext.clearCookies();
  const noCookie = await anonContext.request.get(`${PROD}/api/conversations`);
  check("API without a visitor cookie is 401", noCookie.status() === 401);
  // and a bot cannot be reached via /agents paths
  const agents = await anonContext.request.get(`${PROD}/agents/botagent/x`);
  check("/agents path is 404", agents.status() === 404);

  await anon.close();

  check("no console errors/warnings across the session", report.console.length === 0);
  report.ok = true;
  console.log(`\nPASS — ${report.checks.length} checks; ${report.shots.length} screenshots in ${OUT}`);
} catch (error) {
  report.ok = false;
  report.error = error instanceof Error ? error.stack || error.message : String(error);
  console.error("\nFAIL:", report.error);
  process.exitCode = 1;
} finally {
  report.finishedAt = new Date().toISOString();
  writeFileSync(join(OUT, "browser-e2e-report.json"), JSON.stringify(report, null, 2));
  await browser.close();
}
