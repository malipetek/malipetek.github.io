// B2R: behaviour (not substring) tests for the generated service worker's
// app-shell cache: install uses cache:'reload', /api/* is never intercepted,
// navigation is network-first with an offline shell, hashed assets are cache-first.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

const ORIGIN = "https://poppy.ptechsolutions.dev";
const SW = readFileSync(join(import.meta.dirname, "..", "build", "poppy", "site", "sw.js"), "utf8");

class FakeRequest {
  url: string;
  method: string;
  mode: string;
  cache: string;
  constructor(input: string | { url: string }, init: any = {}) {
    this.url = new URL(typeof input === "string" ? input : input.url, ORIGIN).href;
    this.method = init.method ?? "GET";
    this.mode = init.mode ?? "cors";
    this.cache = init.cache ?? "default";
  }
}

function load() {
  const listeners: Record<string, Array<(e: any) => void>> = {};
  const added: FakeRequest[][] = [];
  const cacheStore = new Map<string, Response>([["/", new Response("shell")]]);
  const network: string[] = [];
  const fetchImpl = async (request: any) => {
    network.push(String(request.url ?? request));
    return new Response(`net:${String(request.url ?? request)}`, { status: 200 });
  };
  const self: any = {
    location: { origin: ORIGIN, href: `${ORIGIN}/sw.js` },
    addEventListener(type: string, fn: (e: any) => void) { (listeners[type] ??= []).push(fn); },
    skipWaiting: async () => {},
    clients: { claim: async () => {} },
    registration: {},
  };
  const caches = {
    open: async () => ({
      addAll: async (requests: FakeRequest[]) => { added.push(requests); for (const r of requests) cacheStore.set(new URL(r.url).pathname, new Response(`cached:${new URL(r.url).pathname}`)); },
    }),
    keys: async () => ["ptech-bot-old", "unrelated"],
    delete: async () => true,
    match: async (key: any) => {
      const path = new URL(typeof key === "string" ? key : key.url, ORIGIN).pathname;
      return cacheStore.get(path) ?? undefined;
    },
  };
  vm.runInNewContext(SW, { self, caches, Request: FakeRequest, URL, Response, Uint8Array, atob, setTimeout, fetch: fetchImpl, console });
  return { listeners, added, network, cacheStore };
}

test("SW install precaches the shell with cache:'reload' (never from the HTTP cache)", async () => {
  const sw = load();
  let waited: Promise<unknown> | undefined;
  sw.listeners.install[0]({ waitUntil(p: Promise<unknown>) { waited = p; } });
  await waited;
  assert.equal(sw.added.length, 1);
  assert.ok(sw.added[0].length > 5);
  assert.ok(sw.added[0].every((request) => request.cache === "reload"));
  // the precache must use the content-hashed names, never fixed /app.js
  const paths = sw.added[0].map((r) => new URL(r.url).pathname);
  assert.ok(paths.some((p) => /^\/app\.[0-9a-f]{8}\.js$/.test(p)));
  assert.equal(paths.includes("/app.js"), false);
});

test("SW fetch: /api is not intercepted, navigation is network-first, hashed assets are cache-first", async () => {
  const sw = load();
  let waited: Promise<unknown> | undefined;
  sw.listeners.install[0]({ waitUntil(p: Promise<unknown>) { waited = p; } });
  await waited;
  let responded = false;
  sw.listeners.fetch[0]({
    request: new FakeRequest("/api/config"),
    respondWith() { responded = true; },
  });
  assert.equal(responded, false, "the API must never go through the SW cache");

  let nav: Promise<Response> | undefined;
  sw.listeners.fetch[0]({
    request: new FakeRequest("/", { mode: "navigate" }),
    respondWith(p: Promise<Response>) { nav = p; },
  });
  assert.ok((await (await nav!).text()).includes("net:"));
  assert.equal(sw.network.length, 1);

  const assetPath = new URL(sw.added[0].find((r) => /\/app\.[0-9a-f]{8}\.js$/.test(r.url))!.url).pathname;
  let asset: Promise<Response> | undefined;
  sw.listeners.fetch[0]({
    request: new FakeRequest(assetPath),
    respondWith(p: Promise<Response>) { asset = p; },
  });
  const cached = await asset!;
  assert.equal(await cached.text(), `cached:${assetPath}`);
  assert.equal(sw.network.length, 1, "cache-first asset must not hit the network");
});

test("SW navigation falls back to the cached shell only when the network fails", async () => {
  const sw = load();
  // replace the fetch used by the sandbox via a fresh load with failing network
  const failing = load();
  // mutate the closure's fetch through the global sandbox? easier: shadow fetch for the handler via a new vm run
  const failingSW = (() => {
    const listeners: Record<string, Array<(e: any) => void>> = {};
    const self: any = { location: { origin: ORIGIN, href: `${ORIGIN}/sw.js` }, addEventListener(t: string, f: any) { (listeners[t] ??= []).push(f); } };
    const caches = { match: async (key: any) => key === "/" ? { offline: true } : undefined };
    vm.runInNewContext(SW, { self, caches, Request: FakeRequest, URL, atob, setTimeout, fetch: async () => { throw new Error("offline"); }, console });
    return { listeners };
  })();
  let nav: Promise<unknown> | undefined;
  failingSW.listeners.fetch[0]({ request: new FakeRequest("/", { mode: "navigate" }), respondWith(p: Promise<unknown>) { nav = p; } });
  assert.deepEqual(await nav, { offline: true });
  void sw;
  void failing;
});
