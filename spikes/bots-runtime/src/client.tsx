/**
 * B1 spike client — deliberately minimal. It proves the protocol path:
 *   useAgent({ basePath: "/api/bot/chat" }) → useAgentChat() from @cloudflare/think/react
 * plus notification opt-in (service worker + PushManager + /api/push/subscribe).
 * The B0 design replaces this UI; nothing here is the product chat surface.
 */
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { useAgent } from "agents/react";
import { useAgentChat } from "@cloudflare/think/react";

function b64ToBytes(base64: string): Uint8Array {
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function Chat() {
  const agent = useAgent({
    agent: "BotAgent",
    basePath: "/api/bot/chat",
    // PartySocket assumes wss for any host except localhost/127.0.0.1; the
    // *.localhost dev origin is not one of those, so say it explicitly.
    protocol: window.location.protocol === "https:" ? "wss" : "ws",
  });
  const { messages, sendMessage, status } = useAgentChat({ agent });
  const [input, setInput] = useState("");
  const [pushState, setPushState] = useState("not enabled");
  const [log, setLog] = useState<string[]>([]);

  useEffect(() => {
    navigator.serviceWorker?.register("/sw.js").catch(() => {});
    navigator.serviceWorker?.addEventListener("message", (event) => {
      if (event.data?.type === "notification-click") setLog((l) => [...l, `notification clicked → ${event.data.url}`]);
      if (event.data?.type === "push-received") setLog((l) => [...l, `push received: ${event.data.title} — ${event.data.body}`]);
    });
  }, []);

  async function enablePush() {
    try {
      const permission = await Notification.requestPermission();
      if (permission !== "granted") return setPushState(`permission ${permission}`);
      const { publicKey } = (await (await fetch("/api/push/key")).json()) as { publicKey: string };
      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: b64ToBytes(publicKey) as unknown as BufferSource,
      });
      const response = await fetch("/api/push/subscribe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(subscription.toJSON()),
      });
      setPushState(response.ok ? "subscribed" : `subscribe failed (${response.status})`);
    } catch (error) {
      setPushState(`error: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function testPush() {
    const response = await fetch("/api/push/test", { method: "POST" });
    const body = (await response.json()) as { sent: number; failed: number; removed: number };
    setPushState(`test push: sent ${body.sent} failed ${body.failed} removed ${body.removed}`);
  }

  return (
    <main>
      <h1>PTech Bot — B1 runtime spike</h1>
      <p className="meta">
        Think DO · useAgentChat · status: <b>{status}</b>
      </p>
      <section id="messages">
        {messages.length === 0 && <p className="meta">No messages yet.</p>}
        {messages.map((message) => (
          <article key={message.id} className={`msg ${message.role}`}>
            <b>{message.role}</b>
            {message.parts?.map((part, i) =>
              part.type === "text" ? <span key={i}>{part.text}</span> : null,
            )}
          </article>
        ))}
      </section>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const text = input.trim();
          if (!text) return;
          sendMessage({ text });
          setInput("");
        }}
      >
        <textarea value={input} onChange={(e) => setInput(e.target.value)} placeholder="Send a message…" rows={2} />
        <button type="submit" disabled={status === "streaming" || status === "submitted"}>Send</button>
      </form>
      <div className="controls">
        <button onClick={enablePush}>Enable notifications</button>
        <button onClick={testPush}>Send test push</button>
        <span data-testid="push-state">{pushState}</span>
      </div>
      <ul>{log.map((line, i) => <li key={i}>{line}</li>)}</ul>
    </main>
  );
}

function App() {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    fetch("/api/session")
      .then((r) => r.json())
      .then(() => setReady(true));
  }, []);
  if (!ready) return <p>Opening session…</p>;
  return <Chat />;
}

createRoot(document.getElementById("root")!).render(<App />);
