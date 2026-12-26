import { createRoot } from "react-dom/client";
import { App } from "./app";

/**
 * B3: listen for the service worker's conversation-click message before React
 * mounts. A notification click may resume a tab that is still booting, so a
 * message that arrives before the App's listener exists waits in this queue.
 */
interface NotificationOpenMessage {
  type?: string;
  conversationId?: string | null;
  clickId?: string;
}
const w = window as Window & { __ptechNotifQueue?: NotificationOpenMessage[] };
const queue = (w.__ptechNotifQueue ??= []);
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.addEventListener("message", (event: MessageEvent) => {
    const data = event.data as NotificationOpenMessage | null;
    if (data && data.type === "ptech:open-conversation") {
      queue.push(data);
      window.dispatchEvent(new Event("ptech:notification-open"));
      // The listener is live and the message is queued — acknowledge the
      // service worker so it stops retrying (F1/R4 ready handshake).
      try {
        event.ports?.[0]?.postMessage({ type: "ptech:open-conversation-ack", clickId: data.clickId, conversationId: data.conversationId });
      } catch {
        /* no ack port: the old one-way path still queued the message */
      }
    }
  });
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<App />);
