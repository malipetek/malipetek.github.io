#!/usr/bin/env node
/**
 * F1/R2 deployed acceptance: a normal long conversation crossing the message
 * and context caps must keep the draft and leave the composer usable.
 *
 *   node test/f1-context-limit-e2e.mjs [--shots <dir>]
 *
 * It creates one throwaway conversation for a fresh browser visitor. The
 * get-messages endpoint is intercepted ONLY for the context-cap case so we do
 * not have to send 200 real model turns; the real `/api/config`, cookie and
 * chat UI run unchanged. No request crosses the quota or model path here.
 */
import { chromium } from "playwright-core";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PROD = process.env.POPPY_URL || "https://poppy.ptechsolutions.dev";
const CHROME = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const valueAfter = (flag) => (process.argv.indexOf(flag) >= 0 ? process.argv[process.argv.indexOf(flag) + 1] : undefined);
const OUT = valueAfter("--shots") || join(dirname(fileURLToPath(import.meta.url)), "artifacts-f1");
mkdirSync(OUT, { recursive: true });
const MESSAGE_TOO_LONG = "That message is too long. Keep it under 4,000 characters.";
const CONTEXT_TOO_LARGE = "This chat is getting long. Start a new chat to keep going.";
const report = { startedAt: new Date().toISOString(), prod: PROD, checks: [], shots: [], console: [] };
const check = (name, condition) => {
  assert.ok(condition, `CHECK FAILED: ${name}`);
  report.checks.push(name);
  console.log(`  ✓ ${name}`);
};
const shot = async (page, name) => {
  await page.screenshot({ path: join(OUT, name) });
  report.shots.push(name);
};

const browser = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), "poppy-f1-")), {
  executablePath: CHROME, headless: true, viewport: { width: 1280, height: 900 }, args: ["--no-proxy-server"],
});
try {
  const page = browser.pages()[0] ?? (await browser.newPage());
  page.on("console", (message) => {
    if (message.type() === "info" || message.type() === "debug") return;
    report.console.push({ type: message.type(), text: message.text() });
  });
  page.on("pageerror", (error) => report.console.push({ type: "pageerror", text: error.message }));

  let quotaCalls = 0;
  page.on("request", (request) => {
    if (/\/api\/chat\/[^/]+\/quota$/.test(new URL(request.url()).pathname)) quotaCalls++;
  });

  await page.goto(`${PROD}/`, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.waitForSelector("#composerInput", { timeout: 30000 });
  const conversation = await page.evaluate(async () => {
    const response = await fetch("/api/conversations", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "F1 long-context limit test" }),
    });
    if (!response.ok) throw new Error(`create conversation HTTP ${response.status}`);
    return response.json();
  });
  check("a throwaway conversation was created for the fresh visitor", typeof conversation.id === "string" && conversation.id.length === 36);

  await page.goto(`${PROD}/?c=${conversation.id}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#composerInput", { timeout: 30000 });
  await page.waitForFunction(() => document.querySelectorAll(".turn").length === 0);

  // 1) The per-message cap: set a >4,000-char value programmatically (the
  // textarea maxLength only stops typing, not a paste/script) and send.
  await page.evaluate(() => {
    const el = document.querySelector("#composerInput");
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    setter.call(el, "x".repeat(4001));
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.waitForTimeout(80);
  const beforeTooLong = quotaCalls;
  await page.click('button[aria-label="Send message"]');
  await page.waitForFunction((copy) => document.querySelector(".banner")?.innerText.includes(copy), MESSAGE_TOO_LONG, { timeout: 5000 });
  const tooLong = await page.evaluate(() => ({
    draft: document.querySelector("#composerInput").value,
    sendMode: document.querySelector("button.composer-btn.sendbtn")?.getAttribute("data-mode"),
    turns: document.querySelectorAll(".turn").length,
  }));
  check("oversized message shows the calm message limit copy", true);
  check("oversized message keeps the full draft", tooLong.draft.length === 4001);
  check("oversized message leaves the composer in send mode (not stuck busy)", tooLong.sendMode === "send");
  check("oversized message adds no optimistic turn", tooLong.turns === 0);
  check("the client precheck did not call /quota", quotaCalls === beforeTooLong);
  await shot(page, "01-message-limit-draft-kept-1280.png");

  // 2) Context cap: serve a 200-message synthetic transcript from the
  // get-messages endpoint for this throwaway id, then reload. The next new
  // message would be 201 messages, so send() must stop before clearing.
  const history = Array.from({ length: 200 }, (_, i) => ({
    id: `f1-synthetic-${i}`, role: i % 2 ? "assistant" : "user", parts: [{ type: "text", text: i % 2 ? "A synthetic reply." : "A synthetic message." }],
  }));
  await page.route("**/api/chat/*/get-messages", async (route) => {
    const url = route.request().url();
    if (url.includes(`/api/chat/${conversation.id}/get-messages`)) {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(history) });
    }
    return route.continue();
  });
  await page.goto(`${PROD}/?c=${conversation.id}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#composerInput", { timeout: 30000 });
  await page.waitForFunction(() => document.querySelectorAll(".turn").length === 200, null, { timeout: 30000 });
  check("the 200-message conversation is loaded", (await page.locator(".turn").count()) === 200);

  const draft = "This new message should stay in the draft";
  await page.fill("#composerInput", draft);
  const beforeContext = quotaCalls;
  await page.click('button[aria-label="Send message"]');
  await page.waitForFunction((copy) => document.querySelector(".banner")?.innerText.includes(copy), CONTEXT_TOO_LARGE, { timeout: 5000 });
  const context = await page.evaluate(() => ({
    draft: document.querySelector("#composerInput").value,
    sendMode: document.querySelector("button.composer-btn.sendbtn")?.getAttribute("data-mode"),
    turns: document.querySelectorAll(".turn").length,
    status: document.querySelector(".brand-status")?.textContent?.trim() ?? "",
  }));
  check("the 201st message shows the calm context limit copy", true);
  check("the context-limit draft is kept intact", context.draft === draft);
  check("the composer stays usable after the context limit", context.sendMode === "send" && context.status === "Online");
  check("no optimistic turn was added to the 200-message history", context.turns === 200);
  check("the context-limit precheck did not call /quota", quotaCalls === beforeContext);
  await shot(page, "02-context-limit-draft-kept-1280.png");

  // 3) createAndSend: the server's calm 429 body must reach the toast instead
  // of the old generic "Could not start a new chat." copy.
  const createLimit = "You've reached the chat limit. Delete an old chat to start a new one.";
  await page.route("**/api/conversations", async (route) => {
    if (route.request().method() === "POST") {
      return route.fulfill({ status: 429, contentType: "application/json", body: JSON.stringify({ error: "conversation_limit", message: createLimit }) });
    }
    return route.continue();
  });
  await page.click(".btn-new");
  await page.waitForSelector("#composerInput");
  await page.fill("#composerInput", "Start another chat for me");
  await page.click('button[aria-label="Send message"]');
  await page.waitForSelector(".toast");
  const toast = await page.locator(".toast").innerText();
  check("createAndSend surfaces the specific 429 limit copy", toast.includes(createLimit));
  await shot(page, "03-create-limit-specific-toast-1280.png");

  // The script deliberately triggers a 429 toast and navigates between
  // conversations (closing a still-connecting socket): those two browser
  // console lines are expected; anything else fails the run.
  report.expectedConsole = report.console.filter((line) =>
    /WebSocket is closed before the connection is established/.test(line.text) ||
    /Failed to load resource: the server responded with a status of 429/.test(line.text),
  );
  const unexpected = report.console.filter((line) => !report.expectedConsole.includes(line));
  check("no unexpected console errors/warnings across the session", unexpected.length === 0);
  report.ok = true;
  console.log(`PASS — ${report.checks.length} checks; ${report.shots.length} screenshots in ${OUT}`);
} catch (error) {
  report.error = error instanceof Error ? error.stack || error.message : String(error);
  console.error("\nFAIL:", report.error);
  process.exitCode = 1;
} finally {
  writeFileSync(join(OUT, "f1-context-limit-e2e-report.json"), JSON.stringify({ ...report, finishedAt: new Date().toISOString() }, null, 2));
  await browser.close();
}
