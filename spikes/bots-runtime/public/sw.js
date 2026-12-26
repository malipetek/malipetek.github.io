/* B1 spike service worker: push → notification, notificationclick → focus/open chat. */
self.addEventListener("push", (event) => {
  if (!event.data) return;
  let data = {};
  try { data = event.data.json(); } catch {}
  const title = data.title || "New reply";
  event.waitUntil(
    self.registration.showNotification(title, {
      body: data.body || "",
      icon: data.icon || "/icon.svg",
      badge: data.badge || "/icon.svg",
      tag: data.tag,
      data: { url: data.url || "/" },
    }).then(() => self.clients.matchAll({ type: "window", includeUncontrolled: true }))
      .then((clients) => {
        for (const client of clients) {
          client.postMessage({ type: "push-received", title, body: data.body || "" });
        }
      })
  );
});

function spikeNotificationClick(event) {
  event.notification.close();
  const target = new URL(event.notification.data?.url || "/", self.location.origin).href;
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if (new URL(client.url).origin !== self.location.origin) continue;
        client.postMessage({ type: "notification-click", url: target });
        // A real notification click allows focus(); a synthetic call from a test
        // rejects with "Not allowed to focus a window". Keep the window path
        // from becoming an unhandled rejection either way.
        return client.focus().then(() => undefined, () => undefined);
      }
      return self.clients.openWindow(target);
    })
  );
}

self.addEventListener("notificationclick", spikeNotificationClick);
// Local e2e hook: lets Playwright call the real handler inside the real SW context.
self.__spikeNotificationClick = spikeNotificationClick;
