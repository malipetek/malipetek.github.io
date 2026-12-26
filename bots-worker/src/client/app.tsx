/**
 * The bot template application shell (B0 design §2–3).
 *
 * One template, driven by /api/config (the bot manifest's public fields) and
 * the Think /api/chat/<conversationId> WebSocket (`useAgentChat`). Each
 * conversation is its own Durable Object; the visitor's history directory is
 * listed from /api/conversations. Everything visual follows docs/bots/design.md
 * and the classes of docs/bots/mock/chat.css.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useAgent } from "agents/react";
import { useAgentChat } from "@cloudflare/think/react";
import type { UIMessage } from "ai";
import { Icon, Sigil } from "./icons";
import { Markdown } from "./markdown";
import { announce } from "./a11y";
import { NotificationPanel, bellMeta, type NotifBusy, type NotifError, type NotifUiState } from "./notifications";
import { messageToolParts, toolActivityOf } from "./tool-parts";
import { LIMIT_MESSAGES, LIMITS } from "../limits";
import { nextTurnLimit } from "./chat-limits";

export interface BotConfig {
  slug: string;
  name: string;
  role: string;
  greeting: string;
  descriptor: string;
  starters: string[];
  features: { attachments: boolean };
  footerNote?: string;
}

export interface Conversation {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
}

type ThemePref = "system" | "light" | "dark";
type StatusKind = "online" | "working" | "reconnecting" | "offline";

/* ——————————————————————— small helpers ——————————————————————— */

function messageText(message: UIMessage | undefined): string {
  if (!message) return "";
  return (message.parts ?? [])
    .filter((p) => p.type === "text")
    .map((p) => (p as { text?: string }).text ?? "")
    .join("");
}

/* ————— B4 tool activity: render Think/AI SDK tool parts honestly ————— */

function ToolActivity({ message }: { message: UIMessage }) {
  const parts = messageToolParts(message.parts);
  if (parts.length === 0) return null;
  return (
    <div className="tool-steps" aria-label="Tool activity">
      {parts.map((part, index) => {
        const view = toolActivityOf(part);
        const { name, state, done, failed, query, matches, summary } = view;
        return (
          <details className={`tool-step${failed ? " is-failed" : ""}`} key={part.toolCallId ?? `${part.type}-${index}`}>
            <summary>
              <span className="tool-step-icon" aria-hidden="true">
                <Icon name={failed ? "alert" : done ? "check" : "clock"} />
              </span>
              <span className="tool-step-label">{summary}</span>
              {query ? <span className="tool-step-query">“{query}”</span> : null}
              <span className="tool-step-caret" aria-hidden="true"><Icon name="chevronDown" /></span>
            </summary>
            <div className="tool-step-body">
              {query ? <p><span className="tool-step-key">Query</span>{query}</p> : null}
              {failed ? <p className="tool-step-note">The tool did not complete. Try again.</p> : null}
              {matches && matches.length > 0 ? (
                <ul>
                  {matches.map((match, i) => (
                    <li key={i}><strong>{match.title}</strong><p>{match.snippet}</p></li>
                  ))}
                </ul>
              ) : null}
              {matches && matches.length === 0 ? <p className="tool-step-note">No matching entry in this bot’s knowledge base.</p> : null}
              {!done && !failed && !query && name === "knowledge_search" ? <p className="tool-step-note">Waiting for this step to finish…</p> : null}
              {state === "" ? <p className="tool-step-note">This step has not completed.</p> : null}
            </div>
          </details>
        );
      })}
    </div>
  );
}

export function titleFrom(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat) return "New chat";
  return flat.length > 48 ? `${flat.slice(0, 48)}…` : flat;
}

function groupLabel(timestamp: number, now = new Date()): string {
  const d = new Date(timestamp);
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const day = 24 * 60 * 60 * 1000;
  if (d.getTime() >= today) return "Today";
  if (d.getTime() >= today - day) return "Yesterday";
  if (d.getTime() >= today - 7 * day) return "Previous 7 days";
  return "Older";
}

function grouped(conversations: Conversation[]): Array<{ label: string; items: Conversation[] }> {
  const order = ["Today", "Yesterday", "Previous 7 days", "Older"];
  const buckets = new Map<string, Conversation[]>();
  for (const c of [...conversations].sort((a, b) => b.updatedAt - a.updatedAt)) {
    const label = groupLabel(c.updatedAt);
    (buckets.get(label) ?? buckets.set(label, []).get(label)!).push(c);
  }
  return order.filter((label) => buckets.has(label)).map((label) => ({ label, items: buckets.get(label)! }));
}

function isApplePlatform(): boolean {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/.test(navigator.platform);
}

function isCoarsePointer(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches;
}

function isStandalone(): boolean {
  if (typeof window === "undefined") return false;
  return window.matchMedia("(display-mode: standalone)").matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;
}

function isIOS(): boolean {
  if (typeof navigator === "undefined") return false;
  return /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

/* ——————————————————————— install prompt ——————————————————————— */

interface DeferredPrompt extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

let deferredPrompt: DeferredPrompt | null = null;
const installWatchers = new Set<() => void>();
const notifyInstall = () => installWatchers.forEach((fn) => fn());

if (typeof window !== "undefined") {
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    deferredPrompt = event as DeferredPrompt;
    notifyInstall();
  });
  window.addEventListener("appinstalled", () => {
    deferredPrompt = null;
    notifyInstall();
  });
}

function useInstall() {
  const [, force] = useState(0);
  const [installed, setInstalled] = useState(isStandalone());
  useEffect(() => {
    const update = () => {
      setInstalled(isStandalone());
      force((n) => n + 1);
    };
    installWatchers.add(update);
    window.addEventListener("appinstalled", update);
    const mq = window.matchMedia("(display-mode: standalone)");
    mq.addEventListener?.("change", update);
    return () => {
      installWatchers.delete(update);
      window.removeEventListener("appinstalled", update);
      mq.removeEventListener?.("change", update);
    };
  }, []);
  const mode: "none" | "chromium" | "ios" = installed ? "none" : deferredPrompt ? "chromium" : isIOS() ? "ios" : "none";
  return { mode, prompt: deferredPrompt };
}

/* ——————————————————————— theme + online ——————————————————————— */

function storedTheme(key: string): ThemePref {
  const stored = typeof localStorage !== "undefined" ? localStorage.getItem(key) : null;
  return stored === "light" || stored === "dark" ? stored : "system";
}

function useTheme(slug: string) {
  const key = `ptech:theme:${slug}`;
  const [pref, setPref] = useState<ThemePref>(() => storedTheme(key));
  const initialisedKey = useRef(key);
  // App first renders before /api/config arrives, so the first key is a
  // placeholder ("bot"). Re-read the stored preference once the real slug is
  // known — otherwise Dark is stored under ptech:theme:poppy but never read.
  useEffect(() => {
    if (initialisedKey.current === key) return;
    initialisedKey.current = key;
    setPref(storedTheme(key));
  }, [key]);
  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      document.documentElement.dataset.theme = pref === "system" ? (mq.matches ? "dark" : "light") : pref;
    };
    apply();
    mq.addEventListener?.("change", apply);
    return () => mq.removeEventListener?.("change", apply);
  }, [pref]);
  const choose = useCallback(
    (value: ThemePref) => {
      setPref(value);
      localStorage.setItem(key, value);
    },
    [key],
  );
  return { pref, choose };
}

function useOnline(): boolean {
  const [online, setOnline] = useState(() => (typeof navigator === "undefined" ? true : navigator.onLine));
  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
    };
  }, []);
  return online;
}

/* ——————————————————————— modal focus helper ——————————————————————— */

function useDialogFocus(ref: React.RefObject<HTMLElement | null>, onClose: () => void) {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const previous = document.activeElement as HTMLElement | null;
    const focusables = () =>
      Array.from(el.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], input, textarea, select, [tabindex]:not([tabindex="-1"])'));
    focusables()[0]?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const items = focusables();
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      previous?.focus?.();
    };
  }, [ref]);
}

/* ——————————————————————— top bar ——————————————————————— */

function TopBar(props: {
  config: BotConfig;
  status: { kind: StatusKind; label: string };
  installMode: "none" | "chromium" | "ios";
  notifState: NotifUiState;
  notifOpen: boolean;
  onInstall: () => void;
  onNotif: () => void;
  onMenu: () => void;
  onNewChat: () => void;
}) {
  const { config, status, installMode, notifState, notifOpen, onInstall, onNotif, onMenu, onNewChat } = props;
  const bell = bellMeta(notifState);
  return (
    <header className="topbar">
      <button className="iconbtn only-narrow" type="button" aria-label="Open chat history" aria-controls="sidebar" id="menuBtn" onClick={onMenu}>
        <Icon name="panelLeft" />
      </button>
      <div className="brand">
        <Sigil px={28} />
        <div className="brand-text">
          <h1 className="brand-name">{config.name}</h1>
          <p className="brand-status" data-kind={status.kind} role="status" aria-live="polite">
            <span className="status-dot" />
            <span>{status.label}</span>
          </p>
        </div>
      </div>
      <div className="top-actions">
        {installMode !== "none" && (
          <button className="btn btn-install" type="button" onClick={onInstall}>
            <Icon name="download" />
            <span>Install app</span>
          </button>
        )}
        {/* install always before the bell; the bell always before New chat on phones */}
        <button
          className="iconbtn bell"
          id="notifBtn"
          type="button"
          data-notif={notifState}
          aria-label={bell.aria}
          aria-haspopup="dialog"
          aria-expanded={notifOpen}
          onClick={onNotif}
        >
          <span className="bell-ico">
            <Icon name={bell.icon} />
            <i className="bell-dot" />
          </span>
          <span className="top-label">{bell.label}</span>
        </button>
        <button className="iconbtn only-narrow" type="button" aria-label="New chat" onClick={onNewChat}>
          <Icon name="squarePlus" />
        </button>
      </div>
    </header>
  );
}

/* ——————————————————————— sidebar ——————————————————————— */

function Sidebar(props: {
  config: BotConfig;
  conversations: Conversation[];
  activeId: string | null;
  theme: ThemePref;
  onTheme: (value: ThemePref) => void;
  onSelect: (id: string) => void;
  onNew: () => void;
  onRename: (id: string, title: string) => void;
  onDelete: (conversation: Conversation) => void;
  onClose: () => void;
}) {
  const { config, conversations, activeId, theme, onTheme, onSelect, onNew, onRename, onDelete, onClose } = props;
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const groups = useMemo(() => grouped(conversations), [conversations]);

  return (
    <>
      <aside className="sidebar" id="sidebar" aria-label="Chat history">
        <div className="side-sigil-row">
          <Sigil px={26} />
          <span className="brand-name">{config.name}</span>
          <button className="iconbtn" type="button" aria-label="Close chat history" onClick={onClose}>
            <Icon name="x" />
          </button>
        </div>
        <button className="btn btn--primary btn-new" type="button" onClick={onNew}>
          <Icon name="plus" />
          <span className="new-label">New chat</span>
          <kbd>{isApplePlatform() ? "⌘⇧O" : "Ctrl+Shift+O"}</kbd>
        </button>
        <nav className="history" aria-label="Conversations">
          {conversations.length === 0 ? (
            <>
              <div className="hist-title-row"><span className="t">History</span><span className="n">0</span></div>
              <div className="hist-empty"><strong>No conversations yet</strong>Chats you start will show up here.</div>
            </>
          ) : (
            <>
              <div className="hist-title-row"><span className="t">History</span><span className="n">{conversations.length}</span></div>
              {groups.map((group) => (
                <div key={group.label} className="hist-section">
                  <div className="hist-group">{group.label}</div>
                  {group.items.map((conversation) => {
                    const active = conversation.id === activeId;
                    if (renaming === conversation.id) {
                      return (
                        <div key={conversation.id} className={`hist-row${active ? " is-active" : ""}`}>
                          <input
                            className="hist-rename"
                            aria-label="Conversation name"
                            value={renameValue}
                            autoFocus
                            maxLength={80}
                            onChange={(e) => setRenameValue(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                setRenaming(null);
                                if (renameValue.trim()) onRename(conversation.id, renameValue.trim());
                              } else if (e.key === "Escape") {
                                e.preventDefault();
                                setRenaming(null);
                              }
                            }}
                            onBlur={() => {
                              setRenaming(null);
                              if (renameValue.trim() && renameValue.trim() !== conversation.title) onRename(conversation.id, renameValue.trim());
                            }}
                          />
                        </div>
                      );
                    }
                    return (
                      <div key={conversation.id} className={`hist-row${active ? " is-active" : ""}`}>
                        <button
                          type="button"
                          className="hist-name hist-open"
                          aria-current={active ? "true" : undefined}
                          aria-label={`Open conversation: ${conversation.title}`}
                          onClick={() => onSelect(conversation.id)}
                        >
                          {conversation.title}
                        </button>
                        <button
                          type="button"
                          className="hist-more"
                          aria-label="Conversation actions"
                          aria-expanded={menuFor === conversation.id}
                          onClick={() => setMenuFor(menuFor === conversation.id ? null : conversation.id)}
                        >
                          <Icon name="more" />
                        </button>
                        {menuFor === conversation.id && (
                          <div className="hist-menu" role="menu" aria-label="Conversation actions">
                            <button type="button" role="menuitem" onClick={() => { setMenuFor(null); setRenaming(conversation.id); setRenameValue(conversation.title); }}>
                              Rename
                            </button>
                            <button type="button" role="menuitem" onClick={() => { setMenuFor(null); onDelete(conversation); }}>
                              Delete
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              ))}
            </>
          )}
        </nav>
        <div className="side-foot">
          <div className="side-foot-label">Appearance</div>
          <div className="seg" role="group" aria-label="Appearance">
            {(["system", "light", "dark"] as ThemePref[]).map((value) => (
              <button key={value} type="button" aria-pressed={theme === value} onClick={() => onTheme(value)}>
                <Icon name={value === "system" ? "monitor" : value === "light" ? "sun" : "moon"} />
                {value === "system" ? "System" : value === "light" ? "Light" : "Dark"}
              </button>
            ))}
          </div>
        </div>
      </aside>
      <div className="drawer-scrim" onClick={onClose} />
    </>
  );
}

/* ——————————————————————— empty state ——————————————————————— */

function EmptyState({ config, onStarter }: { config: BotConfig; onStarter: (text: string) => void }) {
  return (
    <section className="empty" aria-label="Start a chat">
      <div className="empty-sigil"><Sigil px={72} /></div>
      <p className="empty-eyebrow">{config.role}</p>
      <h2 className="empty-greeting">{config.greeting}</h2>
      <p className="empty-lede">{config.descriptor}</p>
      {config.starters.length > 0 && (
        <div className="starters" role="group" aria-label="Starter prompts">
          {config.starters.map((starter) => (
            <button key={starter} type="button" className="starter" onClick={() => onStarter(starter)}>
              <Icon name="arrowUpRight" />
              <span>{starter}</span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

/* ——————————————————————— composer ——————————————————————— */

function Composer(props: {
  name: string;
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  onStop: () => void;
  busy: boolean;
  disabled?: boolean;
  placeholder?: string;
}) {
  const { name, value, onChange, onSubmit, onStop, busy, disabled = false, placeholder } = props;
  const ref = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 168)}px`;
  }, [value]);

  return (
    <div className="composer-wrap">
      <form
        className={`composer${disabled ? " is-disabled" : ""}`}
        id="composer"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          if (busy || disabled || !value.trim()) return;
          onSubmit();
        }}
      >
        <div className="composer-row">
          <label className="sr-only" htmlFor="composerInput">Message {name}</label>
          <textarea
            ref={ref}
            className="composer-input"
            id="composerInput"
            name="message"
            maxLength={LIMITS.maxMessageChars}
            rows={1}
            value={value}
            disabled={disabled}
            placeholder={placeholder ?? `Message ${name}…`}
            autoCapitalize="sentences"
            spellCheck
            enterKeyHint={isCoarsePointer() ? "enter" : "send"}
            onChange={(event) => onChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.shiftKey) return;
              if (event.nativeEvent.isComposing || isCoarsePointer()) return;
              event.preventDefault();
              if (!busy && !disabled && value.trim()) onSubmit();
            }}
          />
          {busy ? (
            <button type="button" className="composer-btn sendbtn" data-mode="stop" aria-label="Stop generating" onClick={onStop}>
              <Icon name="stop" />
            </button>
          ) : (
            <button type="submit" className="composer-btn sendbtn" data-mode="send" aria-label="Send message" disabled={disabled || !value.trim()}>
              <Icon name="arrowUp" />
            </button>
          )}
        </div>
      </form>
      <p className="composer-hint">Enter to send · Shift+Enter for a new line</p>
    </div>
  );
}

/* ——————————————————————— message pieces ——————————————————————— */

function AssistantTurn(props: {
  config: BotConfig;
  message: UIMessage;
  streaming: boolean;
  stopped: boolean;
  isLatest: boolean;
  onRegenerate: () => void;
  time?: number;
}) {
  const { config, message, streaming, stopped, isLatest, onRegenerate, time } = props;
  const text = messageText(message);
  return (
    <article className="turn turn-bot" aria-label={config.name} aria-busy={streaming ? "true" : undefined}>
      <div className="bot-gutter"><Sigil px={28} /></div>
      <div className="bot-body">
        <header className="bot-meta">
          <span className="bot-name">{config.name}</span>
          {time ? <time className="bot-time">{new Date(time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })}</time> : null}
        </header>
        <ToolActivity message={message} />
        {text ? (
          <div className="prose">
            <Markdown text={text} />
            {streaming ? <span className="stream-tail" aria-hidden="true" /> : null}
          </div>
        ) : streaming ? (
          <p className="pre-token">
            <span className="dots" aria-hidden="true"><i /><i /><i /></span>
            <span>{config.name} is working…</span>
          </p>
        ) : (
          <div className="prose" />
        )}
        {!streaming && (
          <div className="msg-actions">
            {isLatest && stopped ? <span className="stopped-chip">Stopped</span> : null}
            <CopyAction text={text} />
            {isLatest && (
              <button type="button" className="action" onClick={onRegenerate}>
                <Icon name="refresh" />
                <span>Regenerate</span>
              </button>
            )}
          </div>
        )}
      </div>
    </article>
  );
}

function CopyAction({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <button
      type="button"
      className="action"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
          setFailed(false);
          announce("Reply copied.");
          window.setTimeout(() => setCopied(false), 2000);
        } catch {
          setFailed(true);
          window.setTimeout(() => setFailed(false), 3000);
        }
      }}
    >
      <Icon name={copied ? "check" : "copy"} />
      <span>{copied ? "Copied" : failed ? "Couldn't copy" : "Copy"}</span>
    </button>
  );
}

function UserTurn({ message }: { message: UIMessage }) {
  return (
    <article className="turn turn-user" aria-label="You">
      <div className="user-bubble">{messageText(message)}</div>
    </article>
  );
}

function PendingTurn({ config, label = "working" }: { config: BotConfig; label?: string }) {
  return (
    <article className="turn turn-bot" aria-label={config.name} aria-busy="true">
      <div className="bot-gutter"><Sigil px={28} /></div>
      <div className="bot-body">
        <header className="bot-meta"><span className="bot-name">{config.name}</span></header>
        <p className="pre-token">
          <span className="dots" aria-hidden="true"><i /><i /><i /></span>
          <span>{config.name} is working…</span>
        </p>
      </div>
    </article>
  );
}

function ErrorCard(props: { config: BotConfig; reason: string; onRetry: () => void; hasPartial: boolean; onRegenerate: () => void }) {
  const { config, reason, onRetry, hasPartial, onRegenerate } = props;
  return (
    <article className="turn turn-bot" aria-label={config.name}>
      <div className="bot-gutter"><Sigil px={28} /></div>
      <div className="bot-body">
        <header className="bot-meta"><span className="bot-name">{config.name}</span></header>
        <div className="error-card" role="alert">
          <span className="error-ico"><Icon name="alert" /></span>
          <div className="error-body">
            <h3>{config.name} couldn't finish this reply</h3>
            <p>{reason}</p>
            <div className="error-actions">
              <button type="button" className="btn btn--primary btn--sm" onClick={onRetry}>
                <Icon name="refresh" />Try again
              </button>
              {hasPartial && (
                <button type="button" className="btn btn--ghost btn--sm" onClick={onRegenerate}>
                  Regenerate
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </article>
  );
}

/* ——————————————————————— install sheet + dialogs ——————————————————————— */

function InstallSheet(props: {
  mode: "chromium" | "ios";
  config: BotConfig;
  onClose: () => void;
  onInstall: () => void;
}) {
  const { mode, config, onClose, onInstall } = props;
  const ref = useRef<HTMLElement>(null);
  useDialogFocus(ref, onClose);
  return (
    <>
      <div className="overlay-scrim" onClick={onClose} />
      <section className="sheet" role="dialog" aria-modal="true" aria-labelledby="installTitle" data-overlay="install" ref={ref}>
        <div className="sheet-grab" />
        <button type="button" className="iconbtn sheet-close" aria-label="Close" onClick={onClose}><Icon name="x" /></button>
        <div className="sheet-head">
          <Sigil px={56} />
          <h2 id="installTitle">Install {config.name}</h2>
          {mode === "ios" ? (
            <p>{config.name} installs to your Home Screen and opens full screen, like an app.</p>
          ) : (
            <p>Add {config.name} to this device. It opens in its own window, right from your dock or Home Screen.</p>
          )}
        </div>
        {mode === "ios" ? (
          <>
            <div className="steps-how" role="list" aria-label="Add to Home Screen steps">
              <div className="how-row" role="listitem">
                <span className="how-num">1</span>
                <span className="how-text">Tap the Share button in your browser's toolbar. <kbd><Icon name="share" />Share</kbd></span>
              </div>
              <div className="how-row" role="listitem">
                <span className="how-num">2</span>
                <span className="how-text">Scroll down and choose <strong>Add to Home Screen</strong>.</span>
              </div>
              <div className="how-row" role="listitem">
                <span className="how-num">3</span>
                <span className="how-text">Tap <strong>Add</strong>.</span>
              </div>
            </div>
            <div className="sheet-actions">
              <button type="button" className="btn btn--primary btn--block" onClick={onClose}>Done</button>
              <button type="button" className="btn btn--ghost btn--block" onClick={onClose}>Not now</button>
            </div>
            <p className="sheet-note">On iPhone and iPad, reply notifications work once {config.name} is installed and opened from your Home Screen.</p>
          </>
        ) : (
          <>
            <ul className="sheet-actions-slot sheet-list">
              <li><Icon name="circleCheck" />Opens without the address bar</li>
              <li><Icon name="circleCheck" />Uses the same conversations as here</li>
              <li><Icon name="circleCheck" />Works with reply notifications</li>
            </ul>
            <div className="sheet-actions">
              <button type="button" className="btn btn--primary btn--block" onClick={onInstall}>Install app</button>
              <button type="button" className="btn btn--ghost btn--block" onClick={onClose}>Not now</button>
            </div>
            <p className="sheet-note">Your browser shows its own confirmation next.</p>
          </>
        )}
      </section>
    </>
  );
}

function ConfirmDialog(props: { title: string; body: string; confirmLabel: string; onConfirm: () => void; onCancel: () => void }) {
  const { title, body, confirmLabel, onConfirm, onCancel } = props;
  const ref = useRef<HTMLElement>(null);
  useDialogFocus(ref, onCancel);
  return (
    <>
      <div className="overlay-scrim" onClick={onCancel} />
      <section className="sheet" role="dialog" aria-modal="true" aria-labelledby="confirmTitle" ref={ref}>
        <div className="sheet-grab" />
        <div className="sheet-head">
          <h2 id="confirmTitle">{title}</h2>
          <p>{body}</p>
        </div>
        <div className="sheet-actions">
          <button type="button" className="btn btn--primary btn--block" onClick={onConfirm}>{confirmLabel}</button>
          <button type="button" className="btn btn--ghost btn--block" onClick={onCancel}>Keep</button>
        </div>
      </section>
    </>
  );
}

/* ——————————————————————— chat pane (one conversation) ——————————————————————— */

interface ChatPaneProps {
  config: BotConfig;
  conversation: Conversation;
  pendingText: string | null;
  onPendingSent: () => void;
  onStatus: (status: { kind: StatusKind; label: string }) => void;
  onActivity: () => void;
  onTitle: (title: string) => void;
}

function ChatPane({ config, conversation, pendingText, onPendingSent, onStatus, onActivity, onTitle }: ChatPaneProps) {
  const agent = useAgent({
    agent: "BotAgent",
    basePath: `/api/chat/${conversation.id}`,
    protocol: window.location.protocol === "https:" ? "wss" : "ws",
  });
  const chat = useAgentChat({ agent });
  const { messages } = chat;
  const chatRef = useRef(chat);
  chatRef.current = chat;
  usePresence(agent as unknown as PresenceSocket, conversation.id);
  const online = useOnline();
  const [stopped, setStopped] = useState(false);
  const [limitNotice, setLimitNotice] = useState<string | null>(null);
  const [draft, setDraft] = useState(() => sessionStorage.getItem(`ptech:draft:${config.slug}:${conversation.id}`) ?? "");
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const timesRef = useRef(new Map<string, number>());
  const pendingSentRef = useRef(false);
  const lastSentRef = useRef<string | null>(null);
  const [settleRejectedLimit, setSettleRejectedLimit] = useState(false);
  const announcedRef = useRef<string | null>(null);
  const skippedInitialAnnounceRef = useRef(false);

  const busy = chat.status === "streaming" || chat.status === "submitted";
  const status: { kind: StatusKind; label: string } = !online
    ? { kind: "offline", label: "Offline" }
    : busy
      ? { kind: "working", label: "Working…" }
      : chat.connectionError
        ? { kind: "reconnecting", label: "Reconnecting…" }
        : { kind: "online", label: "Online" };

  useEffect(() => onStatus(status), [status.kind, status.label]); // eslint-disable-line react-hooks/exhaustive-deps

  // F1/R1: the quota route is a non-consuming peek of the shared buckets;
  // the WebSocket gate charges them per actual turn. This preflight still
  // answers 429 with the calm copy before the UI clears its draft.
  const checkQuota = useCallback(async (): Promise<string | null> => {
    try {
      const response = await fetch(`/api/chat/${conversation.id}/quota`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
      });
      if (response.ok) return null;
      const body = (await response.json().catch(() => ({}))) as { message?: unknown };
      return typeof body.message === "string" ? body.message : "Couldn't send that message right now. Try again.";
    } catch {
      return "Couldn't check the message limit. Try again.";
    }
  }, [conversation.id]);

  // F1/R2: a WebSocket-level gate rejection gets a safe terminal chat error
  // frame from the Worker. Show its calm copy, restore the draft if the user
  // has not typed anything else, remove the optimistic local user message and
  // clear the error back to the ready composer (no stuck Stop button).
  useEffect(() => {
    const socket = agent as unknown as {
      addEventListener?: (type: string, fn: (event: { data?: unknown }) => void) => void;
      removeEventListener?: (type: string, fn: (event: { data?: unknown }) => void) => void;
    };
    const onMessage = (event: { data?: unknown }) => {
      try {
        const data = JSON.parse(String(event.data ?? "")) as { type?: unknown; message?: unknown; requestId?: unknown };
        if (data?.type === "ptech:rate-limited" && typeof data.message === "string") {
          setLimitNotice(data.message);
          announce(data.message);
          const text = lastSentRef.current;
          lastSentRef.current = null;
          if (text) {
            setDraft((current) => {
              if (current.trim()) return current;
              try { sessionStorage.setItem(`ptech:draft:${config.slug}:${conversation.id}`, text); } catch {}
              return text;
            });
            try {
              chatRef.current.setMessages((current: UIMessage[]) => {
                const last = current[current.length - 1];
                return last?.role === "user" && messageText(last) === text ? current.slice(0, -1) : current;
              });
            } catch {
              /* the optimistic message may not be in the list yet */
            }
            setStopped(false);
            setSettleRejectedLimit(true);
          }
        }
      } catch {
        /* another chat frame */
      }
    };
    socket.addEventListener?.("message", onMessage);
    return () => socket.removeEventListener?.("message", onMessage);
  }, [agent, config.slug, conversation.id]);

  // After the server's terminal chat error frame has landed, clear the error
  // so the composer is ready again; the banner remains the calm limit copy and
  // the draft is already back in the textarea.
  useEffect(() => {
    if (!settleRejectedLimit || chat.status !== "error") return;
    chatRef.current.clearError?.();
    setSettleRejectedLimit(false);
  }, [settleRejectedLimit, chat.status]);

  // A successful send makes the last-sent text no longer a rejected draft.
  useEffect(() => {
    if (chat.status === "streaming" || chat.status === "ready") lastSentRef.current = null;
  }, [chat.status]);

  useEffect(() => {
    for (const message of messages) {
      if (!timesRef.current.has(message.id)) timesRef.current.set(message.id, Date.now());
    }
  }, [messages]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (stickRef.current) el.scrollTop = el.scrollHeight;
  }, [messages]);

  const send = useCallback(
    async (text: string) => {
      const trimmed = text.trim();
      if (!trimmed || busy) return;
      // F1/R2: check the same message/context caps as the WebSocket gate
      // before clearing the draft. A normal long conversation gets the calm
      // notice and the text stays right where it was.
      const sizeNotice = nextTurnLimit(messages, trimmed);
      if (sizeNotice) {
        setLimitNotice(sizeNotice);
        announce(sizeNotice);
        return;
      }
      const notice = await checkQuota();
      if (notice) {
        setLimitNotice(notice);
        announce(notice);
        return;
      }
      setLimitNotice(null);
      setStopped(false);
      setDraft("");
      sessionStorage.removeItem(`ptech:draft:${config.slug}:${conversation.id}`);
      lastSentRef.current = trimmed;
      announce(`Message sent. ${config.name} is working.`);
      stickRef.current = true;
      void chat.sendMessage({ text: trimmed });
      onActivity();
    },
    [busy, chat, checkQuota, config.name, config.slug, conversation.id, messages, onActivity],
  );

  useEffect(() => {
    if (pendingText && !pendingSentRef.current) {
      pendingSentRef.current = true;
      void (async () => {
        const sizeNotice = nextTurnLimit(messages, pendingText);
        if (sizeNotice) {
          setDraft(pendingText);
          setLimitNotice(sizeNotice);
          announce(sizeNotice);
          onPendingSent();
          return;
        }
        const notice = await checkQuota();
        if (notice) {
          // Keep the text: the user can send it again when the window frees up.
          setDraft(pendingText);
          setLimitNotice(notice);
          announce(notice);
          onPendingSent();
          return;
        }
        setLimitNotice(null);
        setStopped(false);
        lastSentRef.current = pendingText;
        announce(`Message sent. ${config.name} is working.`);
        void chat.sendMessage({ text: pendingText });
        onPendingSent();
      })();
    }
  }, [pendingText]); // eslint-disable-line react-hooks/exhaustive-deps

  // Announce the first token and a completed reply for this chat.
  useEffect(() => {
    const last = messages[messages.length - 1];
    if (!last) return;
    // A reloaded transcript is not a fresh reply: seed the marker from it so
    // the polite live region is free for cold-link notices.
    if (!skippedInitialAnnounceRef.current) {
      skippedInitialAnnounceRef.current = true;
      announcedRef.current = `d:${last.id}`;
      return;
    }
    if (chat.status === "streaming" && announcedRef.current !== `s:${last.id}`) {
      announcedRef.current = `s:${last.id}`;
      announce(`${config.name} is replying.`);
    }
    if (chat.status === "ready" && last.role === "assistant" && announcedRef.current !== `d:${last.id}`) {
      announcedRef.current = `d:${last.id}`;
      if (!busy && messageText(last)) announce(`${config.name} replied.`);
    }
  }, [messages, chat.status]); // eslint-disable-line react-hooks/exhaustive-deps

  const onRegenerate = useCallback(async () => {
    const notice = await checkQuota();
    if (notice) {
      setLimitNotice(notice);
      announce(notice);
      return;
    }
    setLimitNotice(null);
    setStopped(false);
    announce(`${config.name} is working.`);
    void chat.regenerate();
    onActivity();
  }, [chat, checkQuota, config.name, onActivity]);

  const onStop = useCallback(async () => {
    await chat.stop();
    setStopped(true);
    announce("Stopped.");
  }, [chat]);

  const lastMessage = messages[messages.length - 1];
  const lastAssistantIndex = (() => {
    for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === "assistant") return i;
    return -1;
  })();
  const hasPartial = lastAssistantIndex >= 0 && messageText(messages[lastAssistantIndex]).length > 0;
  const lastAssistant = lastAssistantIndex >= 0 ? messages[lastAssistantIndex] : undefined;

  const errorReason = (() => {
    const raw = chat.error?.message ?? "";
    if (limitNotice) return limitNotice;
    if (raw === LIMIT_MESSAGES.turnRate || raw === LIMIT_MESSAGES.contextTooLarge || raw === LIMIT_MESSAGES.messageTooLong || raw === LIMIT_MESSAGES.dailyBudget || raw === LIMIT_MESSAGES.demoDisabled) return raw;
    if (/timeout|timed out|time out/i.test(raw)) return `The model gateway timed out before ${config.name} sent a reply. Your message is saved.`;
    return `The model gateway didn't answer before ${config.name} could finish. Your message is saved.`;
  })();

  const empty = messages.length === 0 && chat.status !== "error";

  return (
    <main className="main" id="main">
      {limitNotice && (
        <div className="banner" role="alert">
          <Icon name="alert" />
          <span className="banner-text">{limitNotice}</span>
          <button type="button" className="banner-act" onClick={() => setLimitNotice(null)}>Dismiss</button>
        </div>
      )}
      {!online && (
        <div className="banner" role="status">
          <Icon name="wifiOff" />
          <span className="banner-text">You're offline. Your draft is kept here — sending will be available when you reconnect.</span>
          <button type="button" className="banner-act" onClick={() => window.location.reload()}>Try again</button>
        </div>
      )}
      <div
        className="thread-scroll"
        id="threadScroll"
        ref={scrollRef}
        tabIndex={-1}
        onScroll={(event) => {
          const el = event.currentTarget;
          stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        <div className="thread" id="thread" role="log" aria-label={`Conversation with ${config.name}`} aria-live="off">
          {empty ? (
            <EmptyState config={config} onStarter={(text) => send(text)} />
          ) : (
            <>
              {messages.map((message, index) => {
                if (message.role === "user") return <UserTurn key={message.id} message={message} />;
                if (message.role !== "assistant") return null;
                const isLatest = index === lastAssistantIndex;
                const streaming = isLatest && chat.status === "streaming";
                return (
                  <AssistantTurn
                    key={message.id}
                    config={config}
                    message={message}
                    streaming={streaming}
                    stopped={isLatest && stopped && !streaming}
                    isLatest={isLatest && chat.status === "ready"}
                    onRegenerate={onRegenerate}
                    time={timesRef.current.get(message.id)}
                  />
                );
              })}
              {chat.status === "submitted" && lastMessage?.role === "user" && <PendingTurn config={config} />}
              {chat.status === "streaming" && lastMessage?.role === "user" && <PendingTurn config={config} />}
              {chat.status === "error" && (
                <ErrorCard config={config} reason={errorReason} onRetry={onRegenerate} hasPartial={hasPartial} onRegenerate={onRegenerate} />
              )}
            </>
          )}
        </div>
      </div>
      <div className="composer-dock" id="composerDock">
        <Composer
          name={config.name}
          value={draft}
          onChange={(value) => {
            setDraft(value);
            sessionStorage.setItem(`ptech:draft:${config.slug}:${conversation.id}`, value);
          }}
          onSubmit={() => send(draft)}
          onStop={onStop}
          busy={busy}
          disabled={!online}
          placeholder={!online ? "Offline" : undefined}
        />
      </div>
    </main>
  );
}

/* ——————————————————————— new chat pane (no conversation yet) ——————————————————————— */

function NewChatPane(props: { config: BotConfig; onStart: (text: string) => void; onStatus: (status: { kind: StatusKind; label: string }) => void }) {
  const { config, onStart, onStatus } = props;
  const online = useOnline();
  const [draft, setDraft] = useState(() => sessionStorage.getItem(`ptech:draft:${config.slug}:new`) ?? "");

  useEffect(() => onStatus(!online ? { kind: "offline", label: "Offline" } : { kind: "online", label: "Online" }), [online]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    sessionStorage.setItem(`ptech:draft:${config.slug}:new`, draft);
  }, [draft, config.slug]);

  const submit = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || !online) return;
    setDraft("");
    sessionStorage.removeItem(`ptech:draft:${config.slug}:new`);
    announce(`Message sent. ${config.name} is working.`);
    onStart(trimmed);
  };

  return (
    <main className="main" id="main">
      {!online && (
        <div className="banner" role="status">
          <Icon name="wifiOff" />
          <span className="banner-text">You're offline. Your draft is kept here — sending will be available when you reconnect.</span>
          <button type="button" className="banner-act" onClick={() => window.location.reload()}>Try again</button>
        </div>
      )}
      <div className="thread-scroll" id="threadScroll" tabIndex={-1}>
        <div className="thread" id="thread" role="log" aria-label={`Conversation with ${config.name}`} aria-live="off">
          <EmptyState config={config} onStarter={submit} />
        </div>
      </div>
      <div className="composer-dock" id="composerDock">
        <Composer
          name={config.name}
          value={draft}
          onChange={setDraft}
          onSubmit={() => submit(draft)}
          onStop={() => {}}
          busy={false}
          disabled={!online}
          placeholder={!online ? "Offline" : undefined}
        />
      </div>
    </main>
  );
}

/* ——————————————————————— app ——————————————————————— */


/** VAPID public key (URL-safe base64) → the Uint8Array PushManager wants. */
function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out as Uint8Array<ArrayBuffer>;
}

type PresenceSocket = {
  send?: (data: string) => void;
  ready?: Promise<unknown>;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
};

/**
 * B3 presence: report foreground state over the live chat socket. The DO's
 * BotAgent uses it to decide whether a finished reply needs a Web Push.
 */
function usePresence(agent: PresenceSocket, conversationId: string) {
  const agentRef = useRef(agent);
  agentRef.current = agent;
  useEffect(() => {
    const socket = agentRef.current;
    if (!socket || typeof socket.send !== "function") return;
    let stopped = false;
    const send = (state?: "visible" | "hidden") => {
      if (stopped) return;
      const value = state ?? (document.visibilityState === "visible" ? "visible" : "hidden");
      try {
        socket.send?.(JSON.stringify({ type: "ptech:presence", state: value }));
      } catch {
        /* the socket is not open yet; onopen below will send it */
      }
    };
    const onVisibility = () => send();
    const onPageHide = () => send("hidden");
    const onPageShow = () => send();
    const onOpen = () => send();
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    socket.addEventListener?.("open", onOpen);
    socket.ready?.then(
      () => send(),
      () => {},
    );
    // Heartbeat: the DO treats a visible state older than 90s as stale, so a
    // sleeping laptop / crashed tab cannot suppress reply pushes forever.
    const heartbeat = window.setInterval(() => {
      if (document.visibilityState === "visible") send("visible");
    }, 20_000);
    return () => {
      stopped = true;
      window.clearInterval(heartbeat);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
      socket.removeEventListener?.("open", onOpen);
    };
  }, [conversationId]);
}

export function App() {
  const [config, setConfig] = useState<BotConfig | null>(null);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [pending, setPending] = useState<{ id: string; text: string } | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);
  const [drawer, setDrawer] = useState(false);
  const [overlay, setOverlay] = useState<null | { kind: "install" } | { kind: "confirm"; conversation: Conversation } | { kind: "notif" }>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [status, setStatus] = useState<{ kind: StatusKind; label: string }>({ kind: "online", label: "Online" });
  const { pref: theme, choose: setTheme } = useTheme(config?.slug ?? "bot");
  const install = useInstall();
  const busyRef = useRef(false);

  // ——— B3 notifications state ———
  const [notifPermission, setNotifPermission] = useState<NotificationPermission>(() =>
    typeof Notification === "undefined" ? "default" : Notification.permission,
  );
  const [notifSubscribed, setNotifSubscribed] = useState(false);
  const [notifEndpoint, setNotifEndpoint] = useState<string | null>(null);
  const [notifBusy, setNotifBusy] = useState<NotifBusy>(null);
  const [notifError, setNotifError] = useState<NotifError>(null);
  const [threadFocusTick, setThreadFocusTick] = useState(0);
  const notifSupported =
    typeof window !== "undefined" &&
    typeof Notification !== "undefined" &&
    typeof PushManager !== "undefined" &&
    "serviceWorker" in navigator &&
    window.isSecureContext;
  const notifNeedsInstall = isIOS() && !isStandalone();
  const notifUi: NotifUiState = notifNeedsInstall
    ? "needs-install"
    : !notifSupported
      ? "unsupported"
      : notifPermission === "denied"
        ? "denied"
        : notifPermission === "granted"
          ? notifSubscribed
            ? "granted"
            : "paused"
          : "default";
  const conversationsRef = useRef(conversations);
  conversationsRef.current = conversations;

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        await fetch("/api/session", { credentials: "same-origin" });
        const [configRes, convRes] = await Promise.all([
          fetch("/api/config", { credentials: "same-origin" }),
          fetch("/api/conversations", { credentials: "same-origin" }),
        ]);
        if (!configRes.ok || !convRes.ok) throw new Error("Could not load this bot.");
        const cfg = (await configRes.json()) as BotConfig;
        const list = ((await convRes.json()) as { conversations: Conversation[] }).conversations ?? [];
        if (cancelled) return;
        setConfig(cfg);
        setConversations(list);
        // Cold notification link (B3 §3.4): /?c=<id> selects that conversation,
        // or falls back to the newest/fresh chat with a polite announcement.
        let initialId: string | null = list[0]?.id ?? null;
        const linkedId = new URL(window.location.href).searchParams.get("c");
        if (linkedId) {
          const linkedExists = list.some((c) => c.id === linkedId);
          if (linkedExists) initialId = linkedId;
          else announce("That conversation is no longer available.");
          const clean = new URL(window.location.href);
          clean.searchParams.delete("c");
          window.history.replaceState(null, "", clean.pathname + (clean.search || "") + clean.hash);
          setThreadFocusTick((n) => n + 1);
        }
        setActiveId(initialId);
      } catch (error) {
        if (!cancelled) setBootError(error instanceof Error ? error.message : String(error));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }, []);

  useEffect(() => {
    if (install.mode === "none" && isStandalone()) setOverlay(null);
  }, [install.mode]);

  const showToast = useCallback((text: string) => {
    setToast(text);
    window.setTimeout(() => setToast((current) => (current === text ? null : current)), 4000);
  }, []);

  // ——— B3 notification controller ——————————————————————————————————————

  const syncPushState = useCallback(async () => {
    if (!notifSupported) return;
    try {
      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.getSubscription();
      setNotifEndpoint(subscription?.endpoint ?? null);
      if (!subscription) {
        setNotifSubscribed(false);
        return;
      }
      const response = await fetch(`/api/push/status?endpoint=${encodeURIComponent(subscription.endpoint)}`, {
        credentials: "same-origin",
      });
      if (!response.ok) return;
      const data = (await response.json()) as { subscribed?: boolean };
      setNotifSubscribed(data.subscribed === true);
    } catch {
      /* keep the last known state */
    }
  }, [notifSupported]);

  useEffect(() => {
    if (!config || !notifSupported) return;
    setNotifPermission(Notification.permission);
    void syncPushState();
    let cancelled = false;
    let permissionStatus: PermissionStatus | null = null;
    void (async () => {
      try {
        const status = await navigator.permissions.query({ name: "notifications" as PermissionName });
        if (cancelled) return;
        permissionStatus = status;
        status.onchange = () => {
          setNotifPermission(Notification.permission);
          void syncPushState();
        };
      } catch {
        /* older browsers without permissions.query */
      }
    })();
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      setNotifPermission(Notification.permission);
      void syncPushState();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    window.addEventListener("pageshow", onVisible);
    return () => {
      cancelled = true;
      if (permissionStatus) permissionStatus.onchange = null;
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
      window.removeEventListener("pageshow", onVisible);
    };
  }, [config, notifSupported, syncPushState]);

  /** The only path that may call Notification.requestPermission(): a click. */
  const enableNotifications = useCallback(async () => {
    if (notifBusy) return;
    setNotifError(null);
    setNotifBusy("on");
    try {
      let permission: NotificationPermission = Notification.permission;
      if (permission === "default") permission = await Notification.requestPermission();
      setNotifPermission(permission);
      if (permission !== "granted") return; // denied → denied panel; dismissed → default panel, no error
      const registration = await navigator.serviceWorker.ready;
      const keyResponse = await fetch("/api/push/key", { credentials: "same-origin" });
      if (!keyResponse.ok) throw new Error("push key unavailable");
      const { publicKey } = (await keyResponse.json()) as { publicKey?: string };
      if (!publicKey) throw new Error("push key unavailable");
      const subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey),
      });
      const saved = await fetch("/api/push/subscribe", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(subscription.toJSON()),
      });
      if (!saved.ok) throw new Error("subscription not saved");
      setNotifEndpoint(subscription.endpoint);
      setNotifSubscribed(true);
      showToast("Notifications are on for this device.");
    } catch {
      setNotifError("on");
    } finally {
      setNotifBusy(null);
    }
  }, [notifBusy, showToast]);

  const disableNotifications = useCallback(async () => {
    if (notifBusy) return;
    setNotifError(null);
    setNotifBusy("off");
    try {
      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.getSubscription();
      const endpoint = subscription?.endpoint ?? notifEndpoint;
      if (subscription && !(await subscription.unsubscribe())) throw new Error("unsubscribe failed");
      if (!endpoint) throw new Error("no subscription endpoint");
      const removed = await fetch("/api/push/unsubscribe", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ endpoint }),
      });
      if (!removed.ok) throw new Error("subscription not removed");
      setNotifSubscribed(false);
      setNotifEndpoint(null);
    } catch {
      setNotifError("off");
      void syncPushState();
    } finally {
      setNotifBusy(null);
    }
  }, [notifBusy, notifEndpoint, syncPushState]);

  const sendTestNotification = useCallback(async () => {
    if (notifBusy) return;
    setNotifError(null);
    setNotifBusy("test");
    try {
      const response = await fetch("/api/push/test", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ endpoint: notifEndpoint }),
      });
      if (!response.ok) throw new Error("test push failed");
      showToast("Test notification sent. Check your device's notifications.");
    } catch {
      setNotifError("test");
    } finally {
      setNotifBusy(null);
      void syncPushState();
    }
  }, [notifBusy, notifEndpoint, showToast, syncPushState]);

  const focusThread = useCallback(() => {
    setThreadFocusTick((n) => n + 1);
  }, []);

  // Focus the thread once it exists (the linked conversation may still be
  // mounting): retry briefly instead of one brittle timeout.
  useEffect(() => {
    if (!threadFocusTick) return;
    let cancelled = false;
    let attempts = 0;
    const tryFocus = () => {
      if (cancelled) return;
      const el = document.getElementById("threadScroll");
      if (el) {
        el.focus();
        return;
      }
      if (attempts++ < 20) window.setTimeout(tryFocus, 50);
    };
    tryFocus();
    return () => {
      cancelled = true;
    };
  }, [threadFocusTick, activeId, config]);

  /** §3.4: SW click message / cold ?c= — select the thread without navigating. */
  const openFromNotification = useCallback(
    (conversationId: string | null) => {
      setOverlay(null);
      setDrawer(false);
      if (!conversationId) {
        focusThread(); // test notification: focus the app, keep the conversation
        return;
      }
      const list = conversationsRef.current;
      if (list.some((c) => c.id === conversationId)) {
        setPending(null);
        setActiveId(conversationId);
        focusThread();
        return;
      }
      // Another tab may have created this conversation after our boot list
      // was fetched. Re-read the list before calling it deleted.
      void (async () => {
        let fresh = list;
        try {
          const response = await fetch("/api/conversations", { credentials: "same-origin" });
          if (response.ok) fresh = ((await response.json()) as { conversations?: Conversation[] }).conversations ?? fresh;
        } catch {
          /* fall back to the cached list */
        }
        if (fresh.some((c) => c.id === conversationId)) {
          setConversations(fresh);
          setPending(null);
          setActiveId(conversationId);
        } else {
          setActiveId(fresh[0]?.id ?? null);
          announce("That conversation is no longer available.");
        }
        focusThread();
      })();
    },
    [focusThread],
  );

  useEffect(() => {
    if (!config) return;
    const take = () => {
      const queue = (window as Window & { __ptechNotifQueue?: Array<{ conversationId?: string | null }> }).__ptechNotifQueue;
      if (!queue || queue.length === 0) return;
      const items = queue.splice(0, queue.length);
      for (const item of items) {
        openFromNotification(typeof item.conversationId === "string" ? item.conversationId : null);
      }
    };
    take();
    window.addEventListener("ptech:notification-open", take);
    return () => window.removeEventListener("ptech:notification-open", take);
  }, [config, openFromNotification]);

  const focusComposer = useCallback(() => {
    window.setTimeout(() => {
      const el = document.getElementById("composerInput") as HTMLTextAreaElement | null;
      el?.focus();
    }, 30);
  }, []);

  const newChat = useCallback(() => {
    setActiveId(null);
    setPending(null);
    setDrawer(false);
    focusComposer();
  }, [focusComposer]);

  const createAndSend = useCallback(
    async (text: string) => {
      const title = titleFrom(text);
      const response = await fetch("/api/conversations", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title }),
      });
      if (!response.ok) {
        let copy = "Could not start a new chat. Try again.";
        try {
          const body = (await response.json()) as { message?: unknown };
          if (response.status === 429 && typeof body.message === "string" && body.message) copy = body.message;
        } catch {
          /* no JSON body: keep the generic fallback */
        }
        showToast(copy);
        return;
      }
      const conversation = (await response.json()) as Conversation;
      setConversations((list) => [conversation, ...list.filter((c) => c.id !== conversation.id)]);
      setPending({ id: conversation.id, text });
      setActiveId(conversation.id);
      setDrawer(false);
    },
    [showToast],
  );

  const touchConversation = useCallback((id: string) => {
    setConversations((list) => {
      const next = list.map((c) => (c.id === id ? { ...c, updatedAt: Date.now() } : c));
      next.sort((a, b) => b.updatedAt - a.updatedAt);
      return next;
    });
    void fetch(`/api/conversations/${id}/touch`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
    });
  }, []);

  const renameConversation = useCallback(async (id: string, title: string) => {
    const response = await fetch(`/api/conversations/${id}`, {
      method: "PATCH",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title }),
    });
    if (!response.ok) return;
    const meta = (await response.json()) as Conversation;
    setConversations((list) => list.map((c) => (c.id === id ? meta : c)));
  }, []);

  const deleteConversation = useCallback(
    async (conversation: Conversation) => {
      const response = await fetch(`/api/conversations/${conversation.id}`, { method: "DELETE", credentials: "same-origin" });
      if (!response.ok) {
        showToast("Could not delete that conversation. Try again.");
        return;
      }
      setConversations((list) => list.filter((c) => c.id !== conversation.id));
      if (activeId === conversation.id) setActiveId(null);
    },
    [activeId, showToast],
  );

  // Global shortcuts: New chat (⌘/Ctrl+Shift+O) and "/" to focus the composer.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const typing = !!target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "o") {
        event.preventDefault();
        newChat();
      } else if (event.key === "/" && !typing && !overlay) {
        const el = document.getElementById("composerInput") as HTMLTextAreaElement | null;
        if (el) {
          event.preventDefault();
          el.focus();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [newChat, overlay]);

  useEffect(() => {
    if (!drawer) return;
    const btn = document.querySelector<HTMLButtonElement>("#sidebar .side-sigil-row .iconbtn");
    btn?.focus();
    // Esc closes the drawer; Tab stays inside it while it is open.
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setDrawer(false);
        return;
      }
      if (event.key !== "Tab") return;
      const sidebar = document.getElementById("sidebar");
      if (!sidebar) return;
      const items = Array.from(
        sidebar.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], input, [tabindex]:not([tabindex="-1"])'),
      ).filter((el) => el.offsetParent !== null);
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawer]);

  if (bootError) return <div className="boot-error"><h1>This bot could not be opened.</h1><p>{bootError}</p></div>;
  if (!config) return <div className="boot-loading">Opening…</div>;

  const activeConversation = conversations.find((c) => c.id === activeId) ?? null;
  const active = activeConversation && activeId === activeConversation.id ? activeConversation : null;

  return (
    <div className="app" id="app" data-drawer={drawer ? "open" : undefined}>
      <a className="skip" href="#composerInput">Skip to message box</a>
      <TopBar
        config={config}
        status={status}
        installMode={install.mode}
        notifState={notifUi}
        notifOpen={overlay?.kind === "notif"}
        onNotif={() => {
          if (overlay?.kind === "notif") {
            setOverlay(null);
            return;
          }
          setNotifError(null);
          setOverlay({ kind: "notif" });
          void syncPushState();
        }}
        onInstall={() => setOverlay({ kind: "install" })}
        onMenu={() => setDrawer(true)}
        onNewChat={newChat}
      />
      <div className="shell">
        <Sidebar
          config={config}
          conversations={conversations}
          activeId={activeId}
          theme={theme}
          onTheme={setTheme}
          onSelect={(id) => {
            setActiveId(id);
            setPending(null);
            setDrawer(false);
          }}
          onNew={newChat}
          onRename={renameConversation}
          onDelete={(conversation) => setOverlay({ kind: "confirm", conversation })}
          onClose={() => setDrawer(false)}
        />
        {active ? (
          <ChatPane
            key={active.id}
            config={config}
            conversation={active}
            pendingText={pending && pending.id === active.id ? pending.text : null}
            onPendingSent={() => setPending(null)}
            onStatus={setStatus}
            onActivity={() => touchConversation(active.id)}
            onTitle={() => {}}
          />
        ) : (
          <NewChatPane config={config} onStart={createAndSend} onStatus={setStatus} />
        )}
      </div>

      {overlay?.kind === "install" && install.mode !== "none" && (
        <InstallSheet
          mode={install.mode}
          config={config}
          onClose={() => setOverlay(null)}
          onInstall={async () => {
            if (!install.prompt) return;
            setOverlay(null);
            await install.prompt.prompt();
            const choice = await install.prompt.userChoice;
            if (choice.outcome === "accepted") showToast(`${config.name} was installed.`);
          }}
        />
      )}

      {overlay?.kind === "confirm" && (
        <ConfirmDialog
          title="Delete conversation?"
          body={`This permanently deletes “${overlay.conversation.title}” and its messages.`}
          confirmLabel="Delete"
          onCancel={() => setOverlay(null)}
          onConfirm={() => {
            const target = overlay.conversation;
            setOverlay(null);
            void deleteConversation(target);
          }}
        />
      )}

      {overlay?.kind === "notif" && (
        <NotificationPanel
          botName={config.name}
          state={notifUi}
          busy={notifBusy}
          error={notifError}
          onClose={() => setOverlay(null)}
          onEnable={() => {
            void enableNotifications();
          }}
          onDisable={() => {
            void disableNotifications();
          }}
          onSendTest={() => {
            void sendTestNotification();
          }}
          onShowInstall={() => setOverlay({ kind: "install" })}
        />
      )}

      {toast && (
        <div className="toast" role="status">
          <Icon name="circleCheck" />
          <span>{toast}</span>
        </div>
      )}
    </div>
  );
}
