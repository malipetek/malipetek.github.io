/* PTech Bot service worker — app-shell cache (B0 §3.1) + reply Web Push (B3 §3.4).
 * It never intercepts /api/*, chat WebSockets, or push routes; chat history is
 * never cached here. */
const BUILD = '__BUILD__';
const CACHE = `ptech-bot-${BUILD}`;
const PRECACHE = __PRECACHE__;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      // cache:'reload' bypasses the HTTP cache: a new SW must never precache
      // the previous deploy's bytes under a fresh cache version.
      .then((cache) => cache.addAll(PRECACHE.map((url) => new Request(url, { cache: 'reload' }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key.startsWith('ptech-bot-') && key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;

  if (request.mode === 'navigate') {
    // Network-first; when offline show the cached shell.
    event.respondWith(fetch(request).catch(() => caches.match('/')));
    return;
  }
  event.respondWith(caches.match(request).then((cached) => cached || fetch(request)));
});

/* ————— reply / test notifications (B3 §3.4) ————— */

function previewOrFallback(payload) {
  const title = (payload && typeof payload.title === 'string' && payload.title) || 'Poppy';
  return title;
}

function sameOriginPath(value, fallback) {
  if (typeof value !== 'string' || !value) return fallback;
  if (value.includes('\\') || /%5c/i.test(value)) return fallback;
  try {
    const url = new URL(value, self.location.origin);
    return url.origin === self.location.origin ? value : fallback;
  } catch {
    return fallback;
  }
}

function notificationFromPayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const conversationId = typeof payload.conversationId === 'string' && payload.conversationId ? payload.conversationId : null;
  const isTest = typeof payload.tag === 'string' && payload.tag.startsWith('test-');
  if (!conversationId && !isTest) return null;
  const tag = conversationId ? `reply:${conversationId}` : payload.tag;
  const url = conversationId
    ? sameOriginPath(payload.url, `/?c=${encodeURIComponent(conversationId)}`)
    : sameOriginPath(payload.url, '/');
  return {
    title: previewOrFallback(payload),
    options: {
      body: typeof payload.body === 'string' ? payload.body : '',
      icon: sameOriginPath(payload.icon, '/icons/icon-192.png'),
      badge: sameOriginPath(payload.badge, '/icons/badge-96.png'),
      tag,
      data: { conversationId, url },
    },
  };
}

self.addEventListener('push', (event) => {
  let payload = null;
  try {
    payload = event.data ? event.data.json() : null;
  } catch {
    return; // not JSON: nothing safe to show
  }
  const notification = notificationFromPayload(payload);
  if (!notification) return;
  event.waitUntil(
    (async () => {
      await self.registration.showNotification(notification.title, notification.options);
      // Small diagnostic signal for an open app / the E2E harness; it never
      // raises an extra notification and is not part of the UI.
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of clients) client.postMessage({ type: 'ptech:push-received', payload, tag: notification.options.tag });
    })(),
  );
});

const CLICK_ACK_TIMEOUT_MS = 500;
const CLICK_ACK_ATTEMPTS = 16;

function postClickAttempt(client, message) {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    let settled = false;
    let timer = 0;
    const finish = (acked) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { channel.port1.close(); } catch {}
      resolve(acked);
    };
    channel.port1.onmessage = (event) => {
      const reply = event && event.data;
      if (reply && reply.type === 'ptech:open-conversation-ack' && reply.clickId === message.clickId) finish(true);
    };
    timer = setTimeout(() => finish(false), CLICK_ACK_TIMEOUT_MS);
    try {
      client.postMessage(message, [channel.port2]);
    } catch {
      finish(false);
    }
  });
}

async function postOpenConversationWithAck(client, conversationId) {
  const clickId = `ptech-click-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const message = { type: 'ptech:open-conversation', conversationId, clickId };
  for (let attempt = 0; attempt < CLICK_ACK_ATTEMPTS; attempt++) {
    if (await postClickAttempt(client, message)) return true;
  }
  return false;
}

function ptechNotificationClick(event) {
  event.notification.close();
  const data = event.notification.data || {};
  const conversationId = typeof data.conversationId === 'string' && data.conversationId ? data.conversationId : null;
  const url = sameOriginPath(data.url, conversationId ? `/?c=${encodeURIComponent(conversationId)}` : '/');

  const work = (async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const here = new URL(self.location.href).origin;
    const client = all.find((c) => {
      try {
        return new URL(c.url).origin === here;
      } catch {
        return false;
      }
    });
    if (client) {
      try {
        await client.focus();
      } catch {
        /* browsers may refuse focus without a user gesture (synthetic tests) */
      }
      // main.tsx queues the message before React and acknowledges it. While
      // the tab is still installing its listener an attempt can be lost, so
      // retry (same clickId) until the page acks. Stop as soon as it does.
      await postOpenConversationWithAck(client, conversationId);
      return;
    }
    await self.clients.openWindow(url);
  })();

  if (event.waitUntil) event.waitUntil(work);
  return work;
}
self.addEventListener('notificationclick', ptechNotificationClick);
self.__ptechNotificationClick = ptechNotificationClick;

/* ————— subscription rotation: re-subscribe with the runtime VAPID key ————— */

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(
    (async () => {
      try {
        const response = await fetch('/api/push/key', { credentials: 'include' });
        if (!response.ok) return;
        const { publicKey } = await response.json();
        if (!publicKey) return;
        const subscription = await self.registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(publicKey),
        });
        const json = subscription.toJSON ? subscription.toJSON() : subscription;
        const saved = await fetch('/api/push/subscribe', {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(json),
        });
        if (!saved.ok) return;
        const oldEndpoint = event.oldSubscription && event.oldSubscription.endpoint;
        if (oldEndpoint && oldEndpoint !== subscription.endpoint) {
          await fetch('/api/push/unsubscribe', {
            method: 'POST',
            credentials: 'include',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ endpoint: oldEndpoint }),
          });
        }
      } catch {
        /* the next subscribe/heartbeat can retry; never surface an exception here */
      }
    })(),
  );
});
