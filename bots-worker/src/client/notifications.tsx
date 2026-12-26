/**
 * B3 §3.3 — the notification bell's panel: default / granted / paused /
 * denied / unsupported / needs-install plus the transient error row.
 *
 * Copy is verbatim from docs/bots/design.md §3.5. Nothing here requests a
 * permission: `onEnable` / the switches call into the caller's gesture
 * handler, which is the only place Notification.requestPermission is called.
 */
import { useEffect, useRef } from "react";
import { Icon } from "./icons";

export type NotifUiState = "default" | "granted" | "paused" | "denied" | "unsupported" | "needs-install";
export type NotifBusy = "on" | "off" | "test" | null;
export type NotifError = "on" | "off" | "test" | null;

export interface BellMeta {
  icon: "bell" | "bellOff";
  label: string;
  aria: string;
}

export function bellMeta(state: NotifUiState): BellMeta {
  switch (state) {
    case "granted":
      return { icon: "bell", label: "Notifications on", aria: "Notifications on. Open notification settings" };
    case "paused":
      return { icon: "bell", label: "Notifications", aria: "Notifications paused on this device. Open notification settings" };
    case "denied":
      return { icon: "bellOff", label: "Notifications", aria: "Notifications blocked by your browser. Open notification settings" };
    case "unsupported":
      return { icon: "bellOff", label: "Notifications", aria: "Notifications aren't available in this browser. Learn more" };
    case "needs-install":
      return { icon: "bell", label: "Notifications", aria: "Notifications need the installed app. Learn more" };
    default:
      return { icon: "bell", label: "Notifications", aria: "Notifications: off. Open notification settings" };
  }
}

const ERROR_COPY: Record<Exclude<NotifError, null>, string> = {
  on: "Notifications couldn't be turned on. Try again.",
  off: "Notifications couldn't be turned off. Try again.",
  test: "Couldn't send a test notification. Try again.",
};

function ErrorRow({ error }: { error: NotifError }) {
  if (!error) return null;
  return (
    <div className="notif-error" role="alert">
      <Icon name="alert" />
      <span>{ERROR_COPY[error]}</span>
    </div>
  );
}

function usePanelDialog(
  ref: React.RefObject<HTMLElement | null>,
  onClose: () => void,
  state: NotifUiState,
) {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const previous = document.activeElement as HTMLElement | null;
    const focusables = () =>
      Array.from(el.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], input, [tabindex]:not([tabindex="-1"])')).filter(
        (node) => node.offsetParent !== null,
      );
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
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (el.contains(target)) return;
      if ((target as Element).closest?.("#notifBtn")) return; // the bell toggles itself
      closeRef.current();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointerDown, true);
      previous?.focus?.();
    };
  }, [ref]);

  // Opening and every state change puts the explanation's heading first in
  // the reading order (tabindex=-1 on the h3).
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>("h3")?.focus();
  }, [ref, state]);
}

export interface NotificationPanelProps {
  botName: string;
  state: NotifUiState;
  busy: NotifBusy;
  error: NotifError;
  onClose: () => void;
  onEnable: () => void;
  onDisable: () => void;
  onSendTest: () => void;
  onShowInstall: () => void;
}

export function NotificationPanel(props: NotificationPanelProps) {
  const { botName, state, busy, error, onClose, onEnable, onDisable, onSendTest, onShowInstall } = props;
  const ref = useRef<HTMLElement>(null);
  usePanelDialog(ref, onClose, state);
  const isBusy = busy !== null;
  const testBusy = busy === "test";

  const toggle = (
    <div className="toggle-row">
      <span className="tl">
        <b>Reply notifications</b>
        <span>Notify me when a reply finishes</span>
      </span>
      <button
        type="button"
        className="switch"
        role="switch"
        aria-checked={state === "granted"}
        aria-label="Reply notifications"
        disabled={isBusy}
        onClick={state === "granted" ? onDisable : onEnable}
      />
    </div>
  );

  let body: React.ReactNode;
  if (state === "default") {
    body = (
      <>
        <span className="panel-ico"><Icon name="bell" /></span>
        <h3 tabIndex={-1}>Get a notification when {botName} replies.</h3>
        <p>{botName} can notify this device when a reply is ready and the app isn't open on your screen.</p>
        <ul className="panel-list">
          <li><Icon name="check" />One notification when a reply finishes.</li>
          <li><Icon name="check" />Tap it to open that conversation.</li>
          <li><Icon name="check" />Turn it off here whenever you like.</li>
        </ul>
        <ErrorRow error={error} />
        <div className="panel-actions">
          <button type="button" className="btn btn--primary btn--block" onClick={onEnable} disabled={isBusy} aria-busy={busy === "on"}>
            {busy === "on" ? <Icon name="spinner" className="spin" /> : null}Turn on notifications
          </button>
          <button type="button" className="btn btn--ghost btn--block" onClick={onClose}>Not now</button>
        </div>
        <p className="panel-fine">Your browser will ask for permission next. You can change this later in this panel or your browser settings.</p>
      </>
    );
  } else if (state === "granted") {
    body = (
      <>
        <span className="status-line" data-tone="ok"><span className="status-dot" />On for this device</span>
        <h3 tabIndex={-1}>Notifications are on</h3>
        <p>{botName} will notify you when a reply is ready and this app isn't in front of you.</p>
        {toggle}
        <ErrorRow error={error} />
        <div className="panel-actions">
          <button type="button" className="btn btn--block" onClick={onSendTest} disabled={isBusy} aria-busy={testBusy}>
            <Icon name={testBusy ? "spinner" : "bell"} className={testBusy ? "spin" : undefined} />
            Send test notification
          </button>
          <button type="button" className="btn btn--ghost btn--block" onClick={onDisable} disabled={isBusy}>
            Turn off on this device
          </button>
        </div>
        <p className="panel-fine">One notification per finished reply. Tapping it opens that conversation.</p>
      </>
    );
  } else if (state === "paused") {
    body = (
      <>
        <span className="status-line" data-tone="muted"><span className="status-dot" />Paused on this device</span>
        <h3 tabIndex={-1}>Reply notifications are off</h3>
        <p>{botName} won't send notifications to this device. Your browser still allows notifications for this site.</p>
        {toggle}
        <ErrorRow error={error} />
        <div className="panel-actions">
          <button type="button" className="btn btn--ghost btn--block" onClick={onClose}>Done</button>
        </div>
      </>
    );
  } else if (state === "denied") {
    body = (
      <>
        <span className="status-line" data-tone="bad"><span className="status-dot" />Blocked in this browser</span>
        <h3 tabIndex={-1}>Notifications are blocked in this browser</h3>
        <p>
          Your browser is blocking notifications for {botName}. {botName} can't ask again — you'll need to allow them in the site settings.
        </p>
        <ul className="howto-list">
          <li><span>1.</span>Open the lock or settings icon in your browser's address bar.</li>
          <li><span>2.</span>Allow notifications for this site.</li>
          <li><span>3.</span>Reload the page and reopen this panel.</li>
        </ul>
        <div className="panel-actions">
          <button type="button" className="btn btn--ghost btn--block" onClick={onClose}>Got it</button>
        </div>
      </>
    );
  } else if (state === "unsupported") {
    body = (
      <>
        <span className="status-line" data-tone="muted"><span className="status-dot" />Not available here</span>
        <h3 tabIndex={-1}>Notifications aren't available in this browser</h3>
        <p>This browser can't receive notifications from {botName}. Everything else in the chat works as usual.</p>
        <div className="panel-actions">
          <button type="button" className="btn btn--ghost btn--block" onClick={onClose}>Got it</button>
        </div>
      </>
    );
  } else {
    body = (
      <>
        <span className="status-line" data-tone="muted"><span className="status-dot" />Needs the installed app</span>
        <h3 tabIndex={-1}>Notifications need the installed app</h3>
        <p>On iPhone and iPad, notifications work after {botName} is added to your Home Screen and opened from there.</p>
        <div className="panel-actions">
          <button type="button" className="btn btn--primary btn--block" onClick={onShowInstall}>Show me how</button>
          <button type="button" className="btn btn--ghost btn--block" onClick={onClose}>Not now</button>
        </div>
      </>
    );
  }

  return (
    <>
      <div className="overlay-scrim notif-scrim" onClick={onClose} />
      <section
        className="panel"
        role="dialog"
        aria-label="Notifications"
        aria-modal="true"
        data-overlay="notif"
        data-notif-state={state}
        aria-busy={isBusy ? "true" : undefined}
        ref={ref}
      >
        <div className="panel-grab" aria-hidden="true" />
        <div className="panel-head">
          <h2>Notifications</h2>
          <button type="button" className="iconbtn panel-close" aria-label="Close notifications" onClick={onClose}>
            <Icon name="x" />
          </button>
        </div>
        <div className="panel-body">{body}</div>
      </section>
    </>
  );
}
