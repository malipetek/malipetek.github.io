// B3 service-worker unit tests: push, notificationclick, pushsubscriptionchange.
// Runs the real template/sw.js (placeholders filled) in a vm sandbox.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const ORIGIN = "https://poppy.ptechsolutions.dev";
const SW_TEMPLATE = readFileSync(new URL("../template/sw.js", import.meta.url), "utf8")
  .replace("__BUILD__", "testbuild")
  .replace("__PRECACHE__", "[]");

interface FakeClient {
  url: string;
  postMessage: (message: unknown, transfer?: unknown[]) => void;
  focus: () => Promise<void>;
}

function loadSW(options: { clients?: FakeClient[]; ackAfter?: number } = {}) {
  const listeners: Record<string, Array<(event: any) => void>> = {};
  const notifications: Array<{ title: string; options: any }> = [];
  const posted: Prop[] = [];
  let focused = 0;
  const closed: number[] = [];
  const opened: string[] = [];
  const fetchCalls: Array<{ url: string; init: any }> = [];
  const subscribeCalls: any[] = [];
  const ackAfter = options.ackAfter ?? 1;
  let clickPosts = 0;
  const clients = options.clients ?? [
    {
      url: `${ORIGIN}/`,
      postMessage(message: unknown, transfer?: unknown[]) {
        posted.push(message as Prop);
        if ((message as Prop).type === "ptech:open-conversation") {
          clickPosts++;
          if (clickPosts >= ackAfter) {
            const port = transfer?.[0] as { postMessage?: (data: unknown) => void } | undefined;
            port?.postMessage?.({
              type: "ptech:open-conversation-ack",
              clickId: (message as Prop).clickId,
              conversationId: (message as Prop).conversationId,
            });
          }
        }
      },
      focus() {
        focused++;
        return Promise.resolve();
      },
    },
  ];
  const self: any = {
    addEventListener(type: string, fn: (event: any) => void) {
      (listeners[type] ??= []).push(fn);
    },
    registration: {
      showNotification: async (title: string, options: any) => {
        notifications.push({ title, options });
      },
      pushManager: {
        subscribe: async (opts: any) => {
          subscribeCalls.push(opts);
          return {
            endpoint: "https://push.example.test/send/new",
            toJSON: () => ({ endpoint: "https://push.example.test/send/new", keys: { p256dh: "new-p", auth: "new-a" } }),
          };
        },
      },
    },
    clients: {
      matchAll: async () => clients,
      openWindow: async (url: string) => {
        opened.push(url);
        return null;
      },
    },
    location: { origin: ORIGIN, href: `${ORIGIN}/sw.js` },
  };
  const context: Record<string, unknown> = {
    self,
    URL,
    console,
    Uint8Array,
    atob,
    setTimeout,
    clearTimeout,
    MessageChannel,
    fetch: async (url: string, init: any) => {
      fetchCalls.push({ url, init });
      if (url.includes("/api/push/key")) return { ok: true, json: async () => ({ publicKey: Buffer.alloc(65, 7).toString("base64url") }) };
      return { ok: true, json: async () => ({ ok: true }) };
    },
  };
  vm.runInNewContext(SW_TEMPLATE, context);
  return {
    listeners,
    notifications,
    posted,
    opened,
    fetchCalls,
    subscribeCalls,
    get focused() {
      return focused;
    },
    get closed() {
      return closed;
    },
    fire(type: string, event: any) {
      for (const fn of listeners[type] ?? []) fn(event);
    },
  };
}
type Prop = Record<string, unknown>;

const replyPayload = {
  title: "Poppy",
  body: "Staging is back up.",
  icon: "/icons/icon-192.png",
  badge: "/icons/badge-96.png",
  conversationId: "conv-1",
  url: "/?c=conv-1",
};

test("push shows the reply notification with tag reply:<id> and no requireInteraction/actions", async () => {
  const sw = loadSW();
  let waited: Promise<unknown> | undefined;
  sw.fire("push", { data: { json: () => replyPayload }, waitUntil(p: Promise<unknown>) { waited = p; } });
  await waited;
  assert.equal(sw.notifications.length, 1);
  assert.equal(sw.notifications[0].title, "Poppy");
  assert.equal(sw.notifications[0].options.body, "Staging is back up.");
  assert.equal(sw.notifications[0].options.icon, "/icons/icon-192.png");
  assert.equal(sw.notifications[0].options.badge, "/icons/badge-96.png");
  assert.equal(sw.notifications[0].options.tag, "reply:conv-1");
  assert.equal(sw.notifications[0].options.requireInteraction, undefined);
  assert.equal(sw.notifications[0].options.actions, undefined);
  assert.equal(sw.notifications[0].options.renotify, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(sw.notifications[0].options.data)), { conversationId: "conv-1", url: "/?c=conv-1" });
  assert.deepEqual(JSON.parse(JSON.stringify(sw.posted[0])).type, "ptech:push-received");
});

test("push ignores off-origin url/icon/badge and falls back to same-origin defaults", async () => {
  const sw = loadSW();
  let waited: Promise<unknown> | undefined;
  sw.fire("push", {
    data: { json: () => ({ ...replyPayload, url: "https://evil.example/phish", icon: "https://evil.example/i.png", badge: "//evil.example/b.png" }) },
    waitUntil(p: Promise<unknown>) { waited = p; },
  });
  await waited;
  assert.equal(sw.notifications[0].options.icon, "/icons/icon-192.png");
  assert.equal(sw.notifications[0].options.badge, "/icons/badge-96.png");
  assert.deepEqual(JSON.parse(JSON.stringify(sw.notifications[0].options.data)), { conversationId: "conv-1", url: "/?c=conv-1" });
});

test("push handles test payloads (tag test-<ts>) and ignores unknown payload shapes", async () => {
  const sw = loadSW();
  let waited: Promise<unknown> | undefined;
  sw.fire("push", {
    data: { json: () => ({ title: "Poppy", body: "Test notification. Replies from Poppy will show up like this.", tag: "test-42", url: "/" }) },
    waitUntil(p: Promise<unknown>) { waited = p; },
  });
  await waited;
  assert.equal(sw.notifications.length, 1);
  assert.equal(sw.notifications[0].options.tag, "test-42");
  assert.deepEqual(JSON.parse(JSON.stringify(sw.notifications[0].options.data)), { conversationId: null, url: "/" });

  sw.fire("push", { data: { json: () => ({ title: "x" }) }, waitUntil() { throw new Error("must not wait"); } });
  sw.fire("push", { data: { json: () => { throw new Error("bad json"); } }, waitUntil() { throw new Error("must not wait"); } });
  assert.equal(sw.notifications.length, 1);
});

test("notificationclick closes, focuses an existing window and one immediate ack stops the postMessage at one", async () => {
  const sw = loadSW();
  let closed = 0;
  const event = {
    notification: { close() { closed++; }, data: { conversationId: "conv-1", url: "/?c=conv-1" } },
    waitUntil(p: Promise<unknown>) { this.waited = p; },
    waited: undefined as Promise<unknown> | undefined,
  };
  await sw.listeners.notificationclick[0](event);
  assert.equal(closed, 1);
  assert.equal(sw.focused, 1);
  assert.equal(sw.opened.length, 0);
  const messages = sw.posted.filter((m) => m.type === "ptech:open-conversation");
  assert.equal(messages.length, 1, "one click message: main.tsx queues it before React, no delayed second message");
  assert.equal(messages.at(-1)?.conversationId, "conv-1");
  assert.equal("url" in (messages.at(-1) ?? {}), false, "the in-app handler gets an id, not a URL to navigate to");
});

test("notificationclick retries until the page acks (delayed-ready), then stops", async () => {
  const sw = loadSW({ ackAfter: 2 });
  await sw.listeners.notificationclick[0]({
    notification: { close() {}, data: { conversationId: "conv-1", url: "/?c=conv-1" } },
    waitUntil(p: Promise<unknown>) { this.waited = p; },
  });
  const messages = sw.posted.filter((m) => m.type === "ptech:open-conversation");
  assert.equal(messages.length, 2, "first attempt is lost while the tab installs; second gets the ack");
  assert.equal(messages[0].clickId, messages[1].clickId, "the retry is the same click");
  assert.match(String(messages[0].clickId), /^ptech-click-/);
  assert.equal(messages[1].conversationId, "conv-1");
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(sw.posted.filter((m) => m.type === "ptech:open-conversation").length, 2, "no retry after the ack");
});

test("notificationclick opens url when there is no same-origin window", async () => {
  const sw = loadSW({ clients: [] });
  await sw.listeners.notificationclick[0]({
    notification: { close() {}, data: { conversationId: "conv-1", url: "/?c=conv-1" } },
    waitUntil(p: Promise<unknown>) { this.waited = p; },
  });
  assert.deepEqual(sw.opened, ["/?c=conv-1"]);
});

test("pushsubscriptionchange re-subscribes with the runtime VAPID key and saves the new endpoint, removing the old one", async () => {
  const sw = loadSW();
  let waited: Promise<unknown> | undefined;
  sw.fire("pushsubscriptionchange", {
    oldSubscription: { endpoint: "https://push.example.test/send/old" },
    waitUntil(p: Promise<unknown>) { waited = p; },
  });
  await waited;
  assert.equal(sw.subscribeCalls.length, 1);
  assert.equal(sw.subscribeCalls[0].userVisibleOnly, true);
  assert.ok(sw.subscribeCalls[0].applicationServerKey instanceof Uint8Array || Array.from(sw.subscribeCalls[0].applicationServerKey).length === 65);
  const urls = sw.fetchCalls.map((c) => c.url);
  assert.ok(urls.includes("/api/push/key"));
  const subscribe = sw.fetchCalls.find((c) => c.url === "/api/push/subscribe");
  assert.equal(subscribe?.init.method, "POST");
  assert.equal(JSON.parse(subscribe?.init.body).endpoint, "https://push.example.test/send/new");
  const unsubscribe = sw.fetchCalls.find((c) => c.url === "/api/push/unsubscribe");
  assert.equal(JSON.parse(unsubscribe?.init.body).endpoint, "https://push.example.test/send/old");
});
