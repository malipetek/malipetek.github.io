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
}
const w = window as Window & { __ptechNotifQueue?: NotificationOpenMessage[] };
const queue = (w.__ptechNotifQueue ??= []);
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.addEventListener("message", (event: MessageEvent) => {
    const data = event.data as NotificationOpenMessage | null;
    if (data && data.type === "ptech:open-conversation") {
      queue.push(data);
      window.dispatchEvent(new Event("ptech:notification-open"));
    }
  });
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<App />);
