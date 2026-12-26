/**
 * Web Push without a browser or account: web-push encrypts + signs a payload
 * for a P-256 subscription, http_ece decrypts it with the receiver's private
 * key, and the real public/sw.js handlers are run in a vm sandbox.
 */
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import * as webpush from "web-push";

const require = createRequire(import.meta.url);
const ece = require("http_ece") as {
  decrypt: (buffer: Buffer, params: Record<string, unknown>) => Buffer;
};

const ORIGIN = "https://spike.ptechsolutions.dev";
const SW_SOURCE = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");

function receiver() {
  const ecdh = crypto.createECDH("prime256v1");
  const publicKey = ecdh.generateKeys();
  const authSecret = crypto.randomBytes(16);
  return {
    ecdh,
    authSecret,
    subscription: {
      endpoint: "https://push.example.test/send/fixture-subscription",
      expirationTime: null,
      keys: { p256dh: publicKey.toString("base64url"), auth: authSecret.toString("base64url") },
    },
  };
}

function loadServiceWorker() {
  const listeners: Record<string, Array<(event: any) => void>> = {};
  const notifications: Array<{ title: string; options: any }> = [];
  const posted: any[] = [];
  let focused = 0;
  let closed = 0;
  const opened: string[] = [];
  const windowClients: any[] = [
    {
      url: `${ORIGIN}/`,
      postMessage(message: unknown) { posted.push(message); },
      focus() { focused++; return Promise.resolve(); },
    },
  ];
  const self = {
    addEventListener(type: string, fn: (event: any) => void) { (listeners[type] ??= []).push(fn); },
    registration: { showNotification: async (title: string, options: any) => { notifications.push({ title, options }); } },
    clients: {
      matchAll: async () => windowClients,
      openWindow: async (url: string) => { opened.push(url); return null; },
    },
    location: { origin: ORIGIN },
  };
  vm.runInNewContext(SW_SOURCE, { self, URL, console });
  return { listeners, notifications, posted, opened, windowClients, get focused() { return focused; }, get closed() { return closed; } };
}

test("web-push builds a VAPID-signed aes128gcm request that the receiver decrypts to the payload", async () => {
  const { ecdh, authSecret, subscription } = receiver();
  const vapid = webpush.generateVAPIDKeys();
  const payload = { title: "PTech Bot", body: "Hello from the DO", tag: "reply-42", url: "/?from=push" };
  const details = webpush.generateRequestDetails(subscription, JSON.stringify(payload), {
    TTL: 300,
    urgency: "normal",
    vapidDetails: { subject: "mailto:spike@ptechsolutions.dev", ...vapid },
  });

  assert.equal(details.method, "POST");
  assert.equal(details.endpoint, subscription.endpoint);
  assert.equal(details.headers["Content-Encoding"], "aes128gcm");
  assert.equal(Number(details.headers.TTL), 300);
  assert.equal(details.headers.Urgency, "normal");
  assert.match(details.headers.Authorization, /^vapid t=[^,]+,\s*k=/);

  const decrypted = ece.decrypt(details.body as Buffer, {
    version: "aes128gcm",
    privateKey: ecdh,
    authSecret: authSecret.toString("base64url"),
  });
  assert.deepEqual(JSON.parse(decrypted.toString()), payload);
});

test("sw.js push handler shows the notification and tells an open window", async () => {
  const sw = loadServiceWorker();
  let waited: Promise<unknown> | undefined;
  sw.listeners.push[0]({
    data: { json: () => ({ title: "PTech Bot", body: "Hello from the DO", tag: "reply-42", url: "/?from=push" }) },
    waitUntil(p: Promise<unknown>) { waited = p; },
  });
  await waited;

  assert.equal(sw.notifications.length, 1);
  assert.equal(sw.notifications[0].title, "PTech Bot");
  assert.equal(sw.notifications[0].options.body, "Hello from the DO");
  assert.equal(sw.notifications[0].options.tag, "reply-42");
  assert.deepEqual(JSON.parse(JSON.stringify(sw.notifications[0].options.data)), { url: "/?from=push" });
  assert.deepEqual(JSON.parse(JSON.stringify(sw.posted)), [{ type: "push-received", title: "PTech Bot", body: "Hello from the DO" }]);
});

test("sw.js notificationclick focuses an existing window and posts the target", async () => {
  const sw = loadServiceWorker();
  let waited: Promise<unknown> | undefined;
  sw.listeners.notificationclick[0]({
    notification: { close() {}, data: { url: "/?from=push" } },
    waitUntil(p: Promise<unknown>) { waited = p; },
  });
  await waited;

  assert.equal(sw.focused, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(sw.posted.at(-1))), { type: "notification-click", url: `${ORIGIN}/?from=push` });
  assert.equal(sw.opened.length, 0, "an open same-origin window is focused instead of opening another");
});

test("sw.js notificationclick opens the chat URL when no window is open", async () => {
  const sw = loadServiceWorker();
  sw.windowClients.length = 0;
  let waited: Promise<unknown> | undefined;
  sw.listeners.notificationclick[0]({
    notification: { close() {}, data: { url: "/?from=push" } },
    waitUntil(p: Promise<unknown>) { waited = p; },
  });
  await waited;
  assert.deepEqual(sw.opened, [`${ORIGIN}/?from=push`]);
});
