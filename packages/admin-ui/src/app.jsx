/*
 * The admin workbench: an activity bar, an explorer, tabs, and a status bar,
 * like an editor; boards, lists and ticket pages, like a task tracker.
 * Geometry, keys and states: docs/admin-ui-refresh/01-ui-contract.md.
 *
 * Props:
 *   api(method, path, body) → Promise<json>   throws { code, status } on failure
 *   platform  'web' | 'dsh'
 *   host      optional, the Harness only: { command(line) → { ok, text } } for this machine's node
 *   fullscreen  fill the viewport (the web page)
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AdminContext, useAdmin as useAdminCtx, useAdminData, useMeter, useTicket } from './store.js';
import { AGENTS, CLIENT_VISIBLE, PRIORITIES, STATUS_ACTION, STATUS_LABEL, errorText, needsYou, predict, slugify } from './format.js';
import { Button, Chips, Confirm, Dot, Field, Icon, Modal, Resizer, Segmented, Skeleton, Toast, cx, layerOpen, useContextMenu } from './ui.jsx';
import { BoardView, InboxView, ListView } from './board.jsx';
import { SuperagentView } from './superagent.jsx';
import { TicketDetails, TicketView } from './ticket.jsx';
import { InjectedStyles } from './ui/injected-styles.js';
import { ClientView, ClientsView, FleetView, SettingsView } from './fleet.jsx';
import { isSettingsKey, settingsSection } from './settings-link.js';
import { DESKTOP_APP } from './desktop-app.js';
import { MachineOnboarding, MachineStatusPill } from './machine.jsx';
import { MarketingView } from './marketing.jsx';
import { SeoView } from './seo.jsx';
import { HealthView } from './health.jsx';
import { FactoryOpsView } from './factory-ops.jsx';
import { STYLES } from './styles.js';
import { ProjectView } from './project.jsx';
import { createTaskSubmission, createProjectSubmission, destinationFromHash, workbenchAllowed, projectCreationRequest } from './workbench.js';

/** The destinations, in shortcut order. Settings sits at the foot of the bar. */
const VIEWS = [
  { key: 'inbox', label: 'Needs you', icon: 'inbox' },
  { key: 'superagent', label: 'Superagent', icon: 'spark' },
  { key: 'board', label: 'Board', icon: 'board' },
  { key: 'list', label: 'All work', icon: 'list' },
  { key: 'marketing', label: 'Marketing', icon: 'megaphone' },
  { key: 'seo', label: 'SEO', icon: 'seo' },
  { key: 'fleet', label: 'Fleet', icon: 'fleet' },
  { key: 'factory', label: 'Factory', icon: 'spark' },
  { key: 'clients', label: 'Clients', icon: 'clients' },
  { key: 'settings', label: 'Settings', icon: 'settings' },
];
const viewOf = (key) => VIEWS.find((v) => v.key === key);
// Health is folded into Fleet: an old tab or hash still lands somewhere.
// Every Settings address (settings#seo, settings/marketing) is the one Settings
// tab; SettingsView reads the section from the link or the page hash.
const aliasView = (key) => (key === 'health' ? 'fleet' : isSettingsKey(key) ? 'settings' : key);
const TABS_KEY = 'aw-tabs-v1';
const NARROW_WIDTH = '(max-width: 900px)';
const domId = (prefix, key) => `${prefix}-${String(key).replace(/[^a-zA-Z0-9_-]/g, '-')}`;
const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
const MOD = isMac ? '⌘' : 'Ctrl+';
/** The browser keeps ⌘1…8 and ⌘W for itself; the Harness hands them to us. */
const viewKey = (platform, n) => (platform === 'dsh' ? `${MOD}${n}` : `${isMac ? '⌃⌥' : 'Ctrl+Alt+'}${n}`);
const closeKey = (platform) => (platform === 'dsh' ? `${MOD}W` : `${isMac ? '⌃⌥' : 'Ctrl+Alt+'}W`);

function loadTabs() {
  try {
    const saved = JSON.parse(localStorage.getItem(TABS_KEY) ?? 'null');
    if (saved && Array.isArray(saved.tabs) && saved.tabs.length) {
      const tabs = saved.tabs.map(aliasView);
      const active = aliasView(saved.active ?? tabs[0]);
      return { tabs, active: tabs.includes(active) ? active : tabs[0] };
    }
  } catch {
    /* fresh */
  }
  return { tabs: ['inbox', 'board'], active: 'inbox' };
}

const typingIn = (el) => el?.tagName === 'INPUT' || el?.tagName === 'TEXTAREA' || el?.tagName === 'SELECT' || el?.isContentEditable;

/* ————— the keyboard map (contract §6) ————— */

/** ⌘ or Ctrl held, without Alt: the app's own modifier. */
const isCmd = (e) => (e.metaKey || e.ctrlKey) && !e.altKey;

/** ⌘K toggles the palette, whatever else is open. */
function maybeTogglePalette(e, setPalette) {
  if (!isCmd(e) || e.key.toLowerCase() !== 'k') return false;
  e.preventDefault();
  setPalette((p) => !p);
  return true;
}

/** ⌘B shows or hides the explorer. */
function maybeToggleExplorer(e, toggleExplorer) {
  if (!isCmd(e) || e.key.toLowerCase() !== 'b') return false;
  e.preventDefault();
  toggleExplorer();
  return true;
}

/**
 * ⌘1…8 in the Harness; Ctrl+Alt+1…8 anywhere (the browser keeps ⌘digits).
 * A digit naming a view the user may not open is swallowed, not passed on.
 */
function maybeOpenView(e, state, { platform, access, open }) {
  const digit = /^Digit([1-8])$/.exec(e.code)?.[1];
  const viaWeb = e.ctrlKey && e.altKey;
  const mine = (platform === 'dsh' && isCmd(e)) || viaWeb;
  if (!digit || !state.ready || !mine) return false;
  const view = VIEWS[Number(digit) - 1];
  if (!view || !workbenchAllowed(view.key, access)) return false;
  e.preventDefault();
  open(view.key);
  return true;
}

/** ⌘W in the Harness, Ctrl+Alt+W in the browser: close the active tab. */
function maybeCloseTab(e, state, { platform, close }) {
  const viaWeb = e.ctrlKey && e.altKey;
  const mine = (platform === 'dsh' && isCmd(e)) || viaWeb;
  if (e.code !== 'KeyW' || !mine) return false;
  e.preventDefault();
  if (state.active) close(state.active);
  return true;
}

/** ⌃Tab and ⌃⇧Tab walk the open tabs. */
function maybeCycleTab(e, state, setTabs) {
  if (!(e.ctrlKey && e.key === 'Tab' && state.visibleTabs.length > 1)) return false;
  e.preventDefault();
  const tabs = state.visibleTabs;
  const i = tabs.indexOf(state.active);
  const next = tabs[(i + (e.shiftKey ? -1 : 1) + tabs.length) % tabs.length];
  setTabs((s) => ({ ...s, active: next }));
  return true;
}

/** Esc closes the explorer drawer; layers handle their own Esc. */
function maybeCloseDrawer(e, state, setDrawer) {
  if (e.key !== 'Escape' || !state.drawer) return false;
  setDrawer(false);
  return true;
}

/** The bare keys — N for a new task, ? for the sheet — stand down while typing or with modifiers. */
function maybeBareKey(e, state, { setModal, setKeys }) {
  if (typingIn(e.target) || e.metaKey || e.ctrlKey || e.altKey || !state.ready || state.modal || state.ask) return false;
  if (e.key.toLowerCase() === 'n') {
    e.preventDefault();
    setModal({ kind: 'task' });
    return true;
  }
  if (e.key === '?') {
    e.preventDefault();
    setKeys(true);
    return true;
  }
  return false;
}

/** The explorer is a column on a wide window and an overlay drawer on a narrow one. */
const explorerShown = (narrow, sidebar, drawer) => (narrow && drawer) || (!narrow && sidebar);

/** A tab's icon: tickets, projects and clients have one each; views carry their own. */
const TAB_ICONS = { p: 'folder', t: 'ticket', c: 'clients' };
const tabIcon = (key) => TAB_ICONS[key.split(':', 1)[0]] ?? viewOf(key)?.icon ?? 'list';

/** A ticket tab's label: the ticket's title, or its number until it loads. */
function ticketTabLabel(key, ticketsById) {
  const t = ticketsById.get(Number(key.slice(2)));
  return t ? `#${t.id} ${t.title}` : `#${key.slice(2)}`;
}

/** A client tab's label: their name, their email, or a fallback. */
function clientTabLabel(key, data) {
  const c = data.clients.find((x) => x.id === key.slice(2));
  return c ? c.name || c.email : 'Client';
}

/** A tab's label: the ticket's title, the project's or client's name, or the view's label. */
function tabLabel(key, data, ticketsById) {
  if (key.startsWith('t:')) return ticketTabLabel(key, ticketsById);
  if (key.startsWith('p:')) return data.projects.find((p) => p.id === key.slice(2))?.name ?? 'Project';
  if (key.startsWith('c:')) return clientTabLabel(key, data);
  return viewOf(key)?.label ?? key;
}

/**
 * True when the app's top-left corner sits under the macOS window buttons
 * (the Harness can show a page edge to edge), so the corner gets room.
 */
function useUnderWindowButtons(ref, enabled) {
  const [under, setUnder] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!enabled || !el) return undefined;
    const check = () => {
      const r = el.getBoundingClientRect();
      setUnder(r.left < 90 && r.top < 30);
    };
    check();
    const observer = new ResizeObserver(check);
    observer.observe(el);
    window.addEventListener('resize', check);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', check);
    };
  }, [ref, enabled]);
  return under;
}

/**
 * The actions every admin surface shares: report a result as a toast, confirm a
 * client-visible status change, and reload after either. One implementation, so
 * the shell, a standalone project page and a ticket pane cannot drift.
 */
function useWorkbenchActions({ api, reload, setAsk, onNotify }) {
  const [toast, setToast] = useState(null);
  const notify = useCallback((text, kind = 'ok') => {
    setToast({ text, kind, at: Date.now() });
    onNotify?.(text, kind);
  }, [onNotify]);
  const dismissToast = useCallback(() => setToast(null), []);
  useEffect(() => {
    // An error stays until dismissed; a result goes away on its own.
    if (!toast || toast.kind === 'error') return undefined;
    const id = setTimeout(() => setToast(null), 3000);
    return () => clearTimeout(id);
  }, [toast]);

  /** Run a mutation, report it, refresh. */
  const act = useCallback(
    async (fn, done) => {
      try {
        const out = await fn();
        if (done) notify(typeof done === 'function' ? done(out) : done);
        void reload();
        return out;
      } catch (error) {
        notify(errorText(error), 'error');
        throw error;
      }
    },
    [notify, reload],
  );

  const setStatus = useCallback(
    (ticket, status) => {
      if (status === ticket.status) return Promise.resolve();
      const run = () => act(() => api('PATCH', `/admin/tickets/${ticket.id}`, { status }), `#${ticket.id} → ${STATUS_LABEL[status]}`);
      if (ticket.kind !== 'system' && CLIENT_VISIBLE.includes(status)) {
        return new Promise((resolve) =>
          setAsk({
            title: `${STATUS_ACTION[status] ?? STATUS_LABEL[status]}: #${ticket.id}?`,
            text: `${ticket.client_email ?? ticket.clientEmail ?? 'The client'} is emailed about this change.`,
            confirm: STATUS_ACTION[status] ?? STATUS_LABEL[status],
            run: () => run().then(resolve, resolve),
          }),
        );
      }
      return run().catch(() => undefined);
    },
    [act, api, setAsk],
  );

  return { notify, act, setStatus, toast, dismissToast };
}

export function AdminApp({ api, platform = 'web', host = null, fullscreen = false, files = null }) {
  const rootRef = useRef(null);
  const underButtons = useUnderWindowButtons(rootRef, platform === 'dsh');
  const [data, reload] = useAdminData(api);
  const [{ tabs, active }, setTabs] = useState(loadTabs);
  const [boardProject, setBoardProject] = useState('all');
  const [modal, setModal] = useState(null);
  const [ask, setAsk] = useState(null);
  const [palette, setPalette] = useState(false);
  const [keys, setKeys] = useState(false);
  const [sidebar, setSidebar] = useState(true);
  const [drawer, setDrawer] = useState(false);
  const [narrow, setNarrow] = useState(() => typeof window !== 'undefined' && Boolean(window.matchMedia?.(NARROW_WIDTH).matches));
  const tabRefs = useRef({});
  const { notify, act, setStatus, toast, dismissToast } = useWorkbenchActions({ api, reload, setAsk });
  const signedOut = data.error && ['unauthorized', 'signed_out', 'forbidden'].includes(data.error.code);

  useEffect(() => {
    try {
      localStorage.setItem(TABS_KEY, JSON.stringify({ tabs, active }));
    } catch {
      /* private mode */
    }
  }, [tabs, active]);

  // The explorer is a column on a wide window and an overlay drawer on a narrow one.
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return undefined;
    const query = window.matchMedia(NARROW_WIDTH);
    const sync = () => setNarrow(query.matches);
    sync();
    query.addEventListener('change', sync);
    return () => query.removeEventListener('change', sync);
  }, []);

  const open = useCallback((key) => {
    const target = aliasView(key);
    if (!target) return undefined;
    setDrawer(false);
    if (target.startsWith('p:') && host?.openProject) return host.openProject(target.slice(2));
    setTabs((s) => ({ tabs: s.tabs.includes(target) ? s.tabs : [...s.tabs, target], active: target }));
    return undefined;
  }, [host]);
  const closeMany = useCallback(
    (drop) =>
      setTabs((s) => {
        const gone = new Set(drop(s.tabs));
        const next = s.tabs.filter((t) => !gone.has(t));
        if (!next.length) return { tabs: ['inbox'], active: 'inbox' };
        if (!gone.has(s.active)) return { tabs: next, active: s.active };
        const i = s.tabs.indexOf(s.active);
        const left = s.tabs.slice(0, i).reverse().find((t) => !gone.has(t));
        return { tabs: next, active: left ?? next[0] };
      }),
    [],
  );
  const close = useCallback((key) => closeMany(() => [key]), [closeMany]);
  const openTicket = useCallback((id) => open(`t:${id}`), [open]);

  // Links in Ali's notification mail end in #ticket=<id>: open that ticket.
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const fromHash = () => {
      const hash = window.location.hash.slice(1);
      const destination = destinationFromHash(hash);
      if (destination) open(destination);
      // Notification mail links to #marketing; a view name is a valid target too.
      const view = aliasView(hash);
      if (viewOf(view)) open(view);
    };
    fromHash();
    window.addEventListener('hashchange', fromHash);
    return () => window.removeEventListener('hashchange', fromHash);
  }, [open, openTicket]);

  const toggleExplorer = useCallback(() => {
    if (narrow) setDrawer((d) => !d);
    else setSidebar((s) => !s);
  }, [narrow]);

  const allowedViews = VIEWS.filter((v) => viewOffered(v, data.access, host));
  const visibleTabs = tabs.filter((key) => workbenchAllowed(key, data.access));

  // The keyboard map (contract §6). Every shortcut stands down while a text
  // field has focus (except the modifier ones) or a layer is open.
  const shell = useRef({});
  shell.current = { palette, modal, ask, keys, ready: data.loaded && !signedOut, active, visibleTabs, allowedViews, drawer };
  useEffect(() => {
    const actions = { platform, access: data.access, open, close, setModal, setKeys };
    const onKey = (e) => {
      const state = shell.current;
      if (maybeTogglePalette(e, setPalette)) return;
      if (layerOpen() || state.palette) return;
      if (maybeToggleExplorer(e, toggleExplorer)) return;
      if (maybeOpenView(e, state, actions)) return;
      if (maybeCloseTab(e, state, actions)) return;
      maybeCycleTab(e, state, setTabs);
      maybeCloseDrawer(e, state, setDrawer);
      maybeBareKey(e, state, actions);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [toggleExplorer, open, close, platform, data.access]);

  useEffect(() => {
    if (data.loaded && !workbenchAllowed(active, data.access)) open('board');
  }, [data.loaded, data.access, active, open]);

  // The active tab is always in view, however many are open.
  useEffect(() => {
    tabRefs.current[active]?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [active]);

  const ctx = useMemo(
    () => ({ api, files, data, reload, platform, host, open, openTicket, setStatus, act, notify, ask: setAsk, setModal, boardProject, setBoardProject, activeTab: active, closeTab: close }),
    [api, files, data, reload, platform, host, open, openTicket, setStatus, act, notify, boardProject, active, close],
  );

  const inbox = needsYou(data);
  const inboxCount = inbox.waiting.length + inbox.review.length + inbox.new.length + inbox.stalled.length + inbox.stuck.length;
  const ticketById = new Map(data.tickets.map((t) => [t.id, t]));

  // A tablist behaves like a tablist: arrows move and activate, Home/End jump.
  const shiftTab = (e, key) => {
    const i = visibleTabs.indexOf(key);
    if (i < 0) return;
    let next = null;
    if (e.key === 'ArrowRight') next = visibleTabs[(i + 1) % visibleTabs.length];
    else if (e.key === 'ArrowLeft') next = visibleTabs[(i - 1 + visibleTabs.length) % visibleTabs.length];
    else if (e.key === 'Home') next = visibleTabs[0];
    else if (e.key === 'End') next = visibleTabs[visibleTabs.length - 1];
    else if (e.key === 'Delete') {
      e.preventDefault();
      close(key);
      return;
    }
    if (next == null) return;
    e.preventDefault();
    setTabs((s) => ({ ...s, active: next }));
    tabRefs.current[next]?.focus();
  };

  const showExplorer = explorerShown(narrow, sidebar, drawer);
  const mainViews = allowedViews.filter((v) => v.key !== 'settings');
  const settingsView = allowedViews.find((v) => v.key === 'settings');

  return (
    <AdminContext.Provider value={ctx}>
      <InjectedStyles id="aw-app-styles" css={STYLES} />
      <div ref={rootRef} className={cx('aw', fullscreen && 'aw--fullscreen', `aw--${platform}`, underButtons && 'aw--inset', !showExplorer && 'aw--noexplorer')}>
        <ActivityBar
          views={mainViews}
          settingsView={settingsView}
          active={active}
          platform={platform}
          inboxCount={inboxCount}
          onOpen={open}
          onNewTask={() => setModal({ kind: 'task' })}
          onSearch={() => setPalette(true)}
        />

        <ExplorerPane narrow={narrow} sidebar={sidebar} drawer={drawer} shown={showExplorer} onCloseDrawer={() => setDrawer(false)} />

        <main className="aw-main">
          <TabsRow
            showExplorer={showExplorer}
            onToggle={toggleExplorer}
            visibleTabs={visibleTabs}
            active={active}
            platform={platform}
            data={data}
            ticketsById={ticketById}
            tabRefs={tabRefs}
            onSelect={(key) => setTabs((s) => ({ ...s, active: key }))}
            onClose={close}
            closeMany={closeMany}
            onKeyDown={shiftTab}
          />

          <div className="aw-content">
            <WorkbenchBanner signedOut={signedOut} error={data.error} loaded={data.loaded} fetchedAt={data.fetchedAt} onRetry={() => void reload()} />
            <WorkbenchPanes signedOut={signedOut} loaded={data.loaded} visibleTabs={visibleTabs} active={active} />
          </div>
        </main>

        <StatusBar onPalette={() => setPalette(true)} onKeys={() => setKeys(true)} />

        <Toast toast={toast} onDismiss={dismissToast} />
        <WorkbenchLayers
          palette={palette}
          keys={keys}
          modal={modal}
          ask={ask}
          onClosePalette={() => setPalette(false)}
          onKeysSheet={() => setKeys(true)}
          onCloseKeys={() => setKeys(false)}
          onCloseModal={() => setModal(null)}
          onCloseAsk={() => setAsk(null)}
          toggleExplorer={toggleExplorer}
        />
      </div>
    </AdminContext.Provider>
  );
}

/** One destination on the activity bar, with the inbox's badge. */
function ActivityButton({ view, active, platform, inboxCount, onOpen }) {
  return (
    <button
      type="button"
      aria-label={view.label}
      aria-current={active === view.key ? 'page' : undefined}
      aria-keyshortcuts={platform === 'dsh' ? `Meta+${VIEWS.indexOf(view) + 1}` : `Control+Alt+${VIEWS.indexOf(view) + 1}`}
      data-tip={`${view.label}  ${viewKey(platform, VIEWS.indexOf(view) + 1)}`}
      data-tip-side="right"
      onClick={() => onOpen(view.key)}
    >
      <Icon name={view.icon} size={20} />
      {view.key === 'inbox' && inboxCount ? <span className="aw-badge" aria-label={`${inboxCount} need you`}>{inboxCount}</span> : null}
    </button>
  );
}

/** The activity bar: one button per destination, plus new task and search; Settings sits at the foot. */
function ActivityBar({ views, settingsView, active, platform, inboxCount, onOpen, onNewTask, onSearch }) {
  return (
    <nav className="aw-activity" aria-label="Views">
      {views.map((v) => (
        <ActivityButton key={v.key} view={v} active={active} platform={platform} inboxCount={inboxCount} onOpen={onOpen} />
      ))}
      <span className="aw-activity__spacer" />
      <button type="button" aria-label="New task" aria-keyshortcuts="N" data-tip="New task  N" data-tip-side="right" onClick={onNewTask}>
        <Icon name="plus" size={20} />
      </button>
      <button type="button" aria-label="Search and commands" aria-keyshortcuts="Meta+K Control+K" data-tip={`Search and commands  ${MOD}K`} data-tip-side="right" onClick={onSearch}>
        <Icon name="search" size={20} />
      </button>
      {settingsView ? <ActivityButton view={settingsView} active={active} platform={platform} inboxCount={inboxCount} onOpen={onOpen} /> : null}
    </nav>
  );
}

/** The explorer column, the narrow-window scrim behind it, and its width resizer. */
function ExplorerPane({ narrow, sidebar, drawer, shown, onCloseDrawer }) {
  return (
    <>
      {narrow && drawer ? <div className="aw-drawer-scrim" onClick={onCloseDrawer} /> : null}
      {shown ? <Explorer drawer={narrow} /> : null}
      {!narrow && sidebar ? <Resizer host=".aw" cssVar="--aw-explorer-w" def={260} min={180} max={520} storage="aw.explorer.w" className="aw-resize--explorer" /> : null}
    </>
  );
}

/** The tab strip: the explorer toggle, and the tablist with its tab behavior. */
function TabsRow({ showExplorer, onToggle, visibleTabs, active, platform, data, ticketsById, tabRefs, onSelect, onClose, closeMany, onKeyDown }) {
  return (
    <div className="aw-tabs">
      <Button
        kind="ghost"
        size="sm"
        className="aw-tabs__toggle"
        aria-label={showExplorer ? 'Hide explorer' : 'Show explorer'}
        aria-expanded={showExplorer}
        aria-keyshortcuts="Meta+B Control+B"
        title={`${showExplorer ? 'Hide' : 'Show'} explorer (${MOD}B)`}
        onClick={onToggle}
      >
        <Icon name="sidebar" size={16} />
      </Button>
      <div className="aw-tablist" role="tablist" aria-label="Open views">
        {visibleTabs.map((key) => (
          <Tab
            key={key}
            tabKey={key}
            active={key === active}
            label={tabLabel(key, data, ticketsById)}
            icon={tabIcon(key)}
            closeShortcut={closeKey(platform)}
            refFn={(node) => {
              if (node) tabRefs.current[key] = node;
              else delete tabRefs.current[key];
            }}
            onSelect={() => onSelect(key)}
            onClose={() => onClose(key)}
            onCloseOthers={() => closeMany((all) => all.filter((t) => t !== key))}
            onCloseRight={() => closeMany((all) => all.slice(all.indexOf(key) + 1))}
            isLast={visibleTabs[visibleTabs.length - 1] === key}
            only={visibleTabs.length === 1}
            onKeyDown={(e) => onKeyDown(e, key)}
          />
        ))}
      </div>
    </div>
  );
}

/** The stale-data banner: signed-out users get the empty state instead. */
function WorkbenchBanner({ signedOut, error, loaded, fetchedAt, onRetry }) {
  if (signedOut || !error || !loaded) return null;
  return (
    <div className="aw-topbanner" role="alert">
      <span>{errorText(error)}{fetchedAt ? ` Showing data from ${new Date(fetchedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.` : ''}</span>
      <Button size="sm" onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}

/** What one tab shows: a ticket, a project, a client, or one of the views. */
function PaneContent({ tabKey, active }) {
  if (tabKey.startsWith('t:')) return <TicketView id={Number(tabKey.slice(2))} active={active} />;
  if (tabKey.startsWith('p:')) return <ProjectView id={tabKey.slice(2)} />;
  if (tabKey.startsWith('c:')) return <ClientView id={tabKey.slice(2)} />;
  return <View name={tabKey} />;
}

/** The tab panels: the signed-out state, the loading state, or one pane per open tab. */
function WorkbenchPanes({ signedOut, loaded, visibleTabs, active }) {
  if (signedOut) return <SignedOut />;
  if (!loaded) {
    return (
      <div className="aw-loading--fill">
        <Skeleton variant="pane" label="Loading the workbench…" />
      </div>
    );
  }
  return visibleTabs.map((key) => (
    <section key={key} id={domId('aw-pane', key)} role="tabpanel" aria-labelledby={domId('aw-tab', key)} className="aw-pane" hidden={key !== active}>
      <PaneContent tabKey={key} active={key === active} />
    </section>
  ));
}

/** The filing modal the shell opened, if any: a task, a project, or the host's own. */
function ShellModal({ modal, onClose }) {
  if (modal?.kind === 'task') return <TaskModal preset={modal} onClose={onClose} />;
  if (modal?.kind === 'project') return <ProjectModal onClose={onClose} initialClients={modal?.clientIds ?? []} />;
  if (modal?.kind === 'custom') return modal.render(onClose);
  return null;
}

/** The layers over the shell: the palette, the key sheet, the filing modals and the ask. */
function WorkbenchLayers({ palette, keys, modal, ask, onClosePalette, onKeysSheet, onCloseKeys, onCloseModal, onCloseAsk, toggleExplorer }) {
  return (
    <>
      {palette ? <Palette onClose={onClosePalette} onKeys={onKeysSheet} toggleExplorer={toggleExplorer} /> : null}
      {keys ? <ShortcutSheet onClose={onCloseKeys} /> : null}
      <MachineOnboarding />
      <ShellModal modal={modal} onClose={onCloseModal} />
      {ask ? <Confirm ask={ask} onClose={onCloseAsk} /> : null}
    </>
  );
}

/** One tab: click selects, middle-click closes, right-click (or Shift+F10) opens its menu. */
function Tab({ tabKey, active, label, icon, refFn, onSelect, onClose, onCloseOthers, onCloseRight, isLast, only, onKeyDown, closeShortcut }) {
  const ctxMenu = useContextMenu(() => [
    { label: 'Close', shortcut: closeShortcut, run: onClose },
    { label: 'Close others', run: onCloseOthers, disabled: only, disabledReason: 'This is the only tab.' },
    { label: 'Close tabs to the right', run: onCloseRight, disabled: isLast, disabledReason: 'No tabs to the right.' },
  ], 'Tab actions');
  return (
    <div
      ref={refFn}
      role="tab"
      id={domId('aw-tab', tabKey)}
      aria-selected={active}
      aria-controls={domId('aw-pane', tabKey)}
      tabIndex={active ? 0 : -1}
      className={cx('aw-tab', active && 'is-active')}
      onClick={onSelect}
      onMouseDown={(e) => e.button === 1 && e.preventDefault()}
      onAuxClick={(e) => e.button === 1 && onClose()}
      onContextMenu={ctxMenu.bind.onContextMenu}
      onKeyDown={(e) => {
        ctxMenu.bind.onKeyDown(e);
        if (!e.defaultPrevented) onKeyDown(e);
      }}
      title={label}
    >
      <Icon name={icon} size={14} />
      <span className="aw-tab__label">{label}</span>
      <button
        type="button"
        className="aw-tab__close"
        aria-label={`Close ${label}`}
        tabIndex={-1}
        onClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
      >
        <Icon name="close" size={12} />
      </button>
      {ctxMenu.menu}
    </div>
  );
}

/** One view per key; every Settings address is the one Settings tab. */
const VIEW_COMPONENTS = {
  inbox: InboxView,
  superagent: SuperagentView,
  board: BoardView,
  list: ListView,
  marketing: MarketingView,
  seo: SeoView,
  health: HealthView,
  fleet: FleetView,
  factory: FactoryOpsView,
  clients: ClientsView,
  settings: SettingsView,
};

function View({ name }) {
  const Known = VIEW_COMPONENTS[name];
  if (Known) return <Known />;
  if (isSettingsKey(name)) return <SettingsView section={settingsSection(name) ?? undefined} />;
  return <p className="aw-empty">Unknown view.</p>;
}

function SignedOut() {
  const { platform, data } = useAdminCtx();
  return (
    <div className="aw-empty">
      <p>{errorText(data.error)}</p>
      {platform === 'web' ? (
        <p>
          <a href="/portal">Sign in on the portal</a>, then come back.
        </p>
      ) : (
        <p>Open Settings and choose <strong>Sign in with portal</strong>.</p>
      )}
      {platform === 'dsh' ? <SettingsView section="account" /> : null}
    </div>
  );
}

/* ————— the explorer: projects as folders, their open work ————— */

const NEEDS_YOU = new Set(['new', 'review']);

function Explorer({ drawer = false }) {
  const { data, open, openTicket, setModal, setBoardProject, boardProject, activeTab } = useAdminCtx();
  const [openSlug, setOpenSlug] = useState({});
  const byProject = new Map();
  for (const t of data.tickets) {
    const key = t.project_id ?? '';
    if (!byProject.has(key)) byProject.set(key, []);
    byProject.get(key).push(t);
  }
  const live = (t) => !['done', 'declined'].includes(t.status);
  const runningTicket = new Set(data.running.map((r) => r.ticket_id));
  return (
    <aside className={cx('aw-explorer', drawer && 'aw-explorer--drawer')} aria-label="Explorer">
      <h3>
        Projects
        {data.access?.canUseWorkbench ? <Button kind="ghost" size="sm" iconOnly icon="plus" aria-label="New project" onClick={() => setModal({ kind: 'project' })} /> : null}
      </h3>
      <ul className="aw-tree" role="tree" aria-label="Projects and open work">
        {data.projects.map((p) => {
          const items = (byProject.get(p.id) ?? []).filter(live);
          const expanded = openSlug[p.id] ?? items.length > 0;
          return (
            <ExplorerProject
              key={p.id}
              project={p}
              items={items}
              expanded={expanded}
              selected={activeTab === `p:${p.id}` || boardProject === p.id}
              activeTab={activeTab}
              running={runningTicket}
              onToggle={() => setOpenSlug((s) => ({ ...s, [p.id]: !expanded }))}
              onOpen={() => {
                setBoardProject(p.id);
                open(`p:${p.id}`);
              }}
              onBoard={() => {
                setBoardProject(p.id);
                open('board');
              }}
              onTask={() => setModal({ kind: 'task', projectId: p.id })}
              openTicket={openTicket}
            />
          );
        })}
        {!data.projects.length ? <li className="aw-tree__none" role="none">No projects yet</li> : null}
      </ul>
    </aside>
  );
}

function ExplorerProject({ project: p, items, expanded, selected, activeTab, running, onToggle, onOpen, onBoard, onTask, openTicket }) {
  const menu = useContextMenu([
    { label: 'Open project', run: onOpen },
    { label: 'Show on the board', run: onBoard },
    { label: 'New task in this project…', shortcut: 'N', run: onTask },
    { separator: true },
    { label: expanded ? 'Collapse' : 'Expand', run: onToggle },
  ], `${p.name} actions`);
  return (
    <li role="treeitem" aria-expanded={expanded} aria-selected={selected}>
      <div className={cx('aw-tree__row', selected && 'is-active')} {...menu.bind}>
        <button type="button" className="aw-tree__twist" onClick={onToggle} aria-expanded={expanded} aria-label={expanded ? `Collapse ${p.name}` : `Expand ${p.name}`}>
          <Icon name="chevron" size={12} />
        </button>
        <button type="button" className="aw-tree__name" onClick={onOpen} title={`Open ${p.name}`}>
          <Icon name="folder" size={14} /> <span>{p.name}</span>
        </button>
        {items.length ? <span className="aw-count" aria-label={`${items.length} open`}>{items.length}</span> : null}
      </div>
      {expanded ? (
        <ul role="group">
          {items.map((t) => (
            <ExplorerTicket key={t.id} t={t} active={activeTab === `t:${t.id}`} running={running.has(t.id)} openTicket={openTicket} />
          ))}
          {!items.length ? <li className="aw-tree__none" role="none">No open work</li> : null}
        </ul>
      ) : null}
      {menu.menu}
    </li>
  );
}

function ExplorerTicket({ t, active, running, openTicket }) {
  const { platform } = useAdminCtx();
  const menu = useContextMenu([
    { label: 'Open', run: () => openTicket(t.id) },
    {
      label: 'Copy link',
      run: () => void navigator.clipboard?.writeText(`${platform === 'web' ? location.origin + location.pathname : 'https://ptechsolutions.net/portal/admin'}#ticket=${t.id}`),
    },
  ], `#${t.id} actions`);
  const state = running ? 'live' : NEEDS_YOU.has(t.status) ? 'needs' : 'open';
  const stateText = running ? 'agent running' : STATUS_LABEL[t.status] ?? t.status;
  return (
    <li role="treeitem" aria-selected={active}>
      <div className={cx('aw-tree__leafrow', active && 'is-active')} {...menu.bind}>
        <button type="button" className="aw-tree__leaf" onClick={() => openTicket(t.id)} title={`#${t.id} ${t.title} · ${stateText}`}>
          <span className={cx('aw-mark', state !== 'open' && `aw-mark--${state}`)} aria-hidden="true" />
          <span className="aw-tree__title">{t.title}</span>
          <span className="aw-sr">, {stateText}</span>
          <span className="aw-tree__id">#{t.id}</span>
        </button>
      </div>
      {menu.menu}
    </li>
  );
}

/** Fleet health at a glance: everything online, something offline, or nothing up. */
function fleetHealth(nodes, online) {
  if (!nodes.length) return 'bad';
  if (online === nodes.length) return 'ok';
  return online ? 'warn' : 'bad';
}

/** The sync button's label, in its four states. */
function syncLabel(syncing, error, time) {
  if (syncing) return 'Syncing…';
  if (error) return 'Sync failed · retry';
  return time ? `Synced ${time}` : 'Not synced yet';
}

/** “1 node” / “2 nodes”. */
const plural = (count, one, many) => (count === 1 ? one : many);

/** The fleet line for a super admin: health, counts, and the stuck queue. */
function FleetStatus({ data, online, waiting, stuck, health, onOpen }) {
  return (
    <button type="button" onClick={onOpen} title="Open Fleet: nodes, the queue and health">
      <Dot state={health} />
      <span>
        {online} of {data.nodes.length} {plural(data.nodes.length, 'node', 'nodes')} online · {data.running.length} running · {waiting} queued
        {stuck ? ` · ${stuck} stuck` : ''}
      </span>
    </button>
  );
}

/** One line: fleet health, this Mac, sync time (click = refresh), the palette and the key sheet. */
function StatusBar({ onPalette, onKeys }) {
  const { data, open, reload, platform } = useAdminCtx();
  const [syncing, setSyncing] = useState(false);
  const online = data.nodes.filter((n) => n.online).length;
  const waiting = data.queue.length;
  const stuck = data.queue.filter((q) => !q.eligible.length).length;
  const health = fleetHealth(data.nodes, online);
  const sync = () => {
    setSyncing(true);
    void Promise.resolve(reload()).finally(() => setSyncing(false));
  };
  const time = data.fetchedAt ? new Date(data.fetchedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : null;
  return (
    <footer className="aw-status">
      {data.access?.superAdmin ? (
        <FleetStatus data={data} online={online} waiting={waiting} stuck={stuck} health={health} onOpen={() => open('fleet')} />
      ) : (
        <span className="aw-status__item">{data.projects.length} {plural(data.projects.length, 'project', 'projects')}</span>
      )}
      {platform === 'dsh' ? <MachineStatusPill /> : null}
      <span className="aw-status__fill" />
      {platform === 'web' ? (
        <a href={DESKTOP_APP.url} title={`Download ${DESKTOP_APP.label} (${DESKTOP_APP.requirement})`}>
          <Icon name="download" size={12} />
          Mac app
        </a>
      ) : null}
      <button type="button" onClick={sync} disabled={syncing} title="Refresh now (it also refreshes every 15 seconds)" className={data.error ? 'aw-status__err' : undefined}>
        <Icon name="refresh" size={12} />
        {syncLabel(syncing, data.error, time)}
      </button>
      <button type="button" onClick={onPalette} title="Search and commands">
        <kbd>{MOD}K</kbd>
      </button>
      <button type="button" onClick={onKeys} title="Keyboard shortcuts" aria-label="Keyboard shortcuts">
        <kbd>?</kbd>
      </button>
    </footer>
  );
}

/* ————— the palette: jump to anything, run any command ————— */

/**
 * Whether a destination is offered here: the access rules, and the superagent
 * only where a conversation can start (the desktop app, not the web admin).
 * The activity bar and the command palette both ask this one function.
 */
export function viewOffered(view, access, host) {
  return workbenchAllowed(view.key, access) && (view.key !== 'superagent' || Boolean(host?.superagent?.start));
}

function Palette({ onClose, onKeys, toggleExplorer }) {
  const { data, host, open, openTicket, setModal, reload, activeTab, closeTab, platform } = useAdminCtx();
  const [q, setQ] = useState('');
  const [i, setI] = useState(0);
  const input = useRef(null);
  const listRef = useRef(null);
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    input.current?.focus();
    return () => opener?.focus?.();
  }, []);
  const { items, total } = useMemo(() => {
    const cmds = [
      { label: 'New task…', hint: 'N', run: () => setModal({ kind: 'task' }) },
      ...(data.access?.canUseWorkbench ? [{ label: 'New project…', hint: 'command', run: () => setModal({ kind: 'project' }) }] : []),
      { label: 'Refresh', hint: 'command', run: () => void reload() },
      { label: 'Toggle explorer', hint: `${MOD}B`, run: toggleExplorer },
      ...(activeTab ? [{ label: 'Close tab', hint: closeKey(platform), run: () => closeTab(activeTab) }] : []),
      { label: 'Keyboard shortcuts', hint: '?', run: onKeys },
      ...(platform === 'web' ? [{ label: `Download ${DESKTOP_APP.label}`, hint: DESKTOP_APP.requirement, run: () => { window.location.href = DESKTOP_APP.url; } }] : []),
      ...VIEWS.filter((v) => viewOffered(v, data.access, host)).map((v) => ({ label: `Go to ${v.label}`, hint: viewKey(platform, VIEWS.indexOf(v) + 1), run: () => open(v.key) })),
      ...data.projects.map((p) => ({ label: p.name, hint: 'project', run: () => open(`p:${p.id}`) })),
      ...data.clients.map((c) => ({ label: c.name || c.email, hint: c.name ? `client · ${c.email}` : 'client', run: () => open(`c:${c.id}`) })),
      ...data.tickets.map((t) => ({ label: `#${t.id} ${t.title}`, hint: `${STATUS_LABEL[t.status]} · ${t.project_name ?? 'no project'}`, run: () => openTicket(t.id) })),
    ];
    const needle = q.trim().toLowerCase();
    const matched = needle ? cmds.filter((c) => `${c.label} ${c.hint}`.toLowerCase().includes(needle)) : cmds;
    return { items: matched.slice(0, 40), total: matched.length };
  }, [q, data, host, open, openTicket, setModal, reload, toggleExplorer, activeTab, closeTab, onKeys, platform]);
  useEffect(() => {
    listRef.current?.querySelector('.is-active')?.scrollIntoView?.({ block: 'nearest' });
  }, [i]);
  const pick = (item) => {
    onClose();
    item?.run();
  };
  return (
    <div className="aw-scrim aw-scrim--top" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="aw-palette" role="dialog" aria-label="Command palette">
        <input
          ref={input}
          role="combobox"
          aria-label="Search tickets, views and commands"
          aria-expanded="true"
          aria-controls="aw-palette-list"
          aria-autocomplete="list"
          aria-activedescendant={items[i] ? `aw-palette-option-${i}` : undefined}
          value={q}
          placeholder="Search tickets, projects, clients and commands…"
          onChange={(e) => {
            setQ(e.target.value);
            setI(0);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') onClose();
            else if (e.key === 'ArrowDown') (e.preventDefault(), setI((n) => Math.min(items.length - 1, n + 1)));
            else if (e.key === 'ArrowUp') (e.preventDefault(), setI((n) => Math.max(0, n - 1)));
            else if (e.key === 'Home' && e.metaKey) (e.preventDefault(), setI(0));
            else if (e.key === 'Enter') pick(items[i]);
            else if (e.key === 'Tab') e.preventDefault();
          }}
        />
        <ul id="aw-palette-list" role="listbox" aria-label="Results" ref={listRef}>
          {items.map((item, n) => (
            <li
              key={item.label + n}
              id={`aw-palette-option-${n}`}
              role="option"
              aria-selected={n === i}
              className={n === i ? 'is-active' : ''}
              onMouseEnter={() => setI(n)}
              onMouseDown={() => pick(item)}
            >
              <span>{item.label}</span>
              <small>{item.hint}</small>
            </li>
          ))}
          {!items.length ? <li className="aw-muted" role="presentation">No matches. Try a ticket number, a project or a view.</li> : null}
        </ul>
        {total > items.length ? <p className="aw-palette__count">Showing {items.length} of {total}</p> : null}
      </div>
    </div>
  );
}

/** `?`: every shortcut on one sheet. */
function ShortcutSheet({ onClose }) {
  const { platform } = useAdminCtx();
  const alt = isMac ? '⌃⌥' : 'Ctrl+Alt+';
  const rows = [
    [[`${MOD}K`], 'Search and commands'],
    [[`${MOD}B`], 'Show or hide the explorer'],
    [[platform === 'dsh' ? `${MOD}1…8` : `${alt}1…8`], 'Needs you, Board, All work, Marketing, SEO, Fleet, Clients, Settings'],
    [[closeKey(platform)], 'Close the tab'],
    [['⌃Tab', '⌃⇧Tab'], 'Next / previous tab'],
    [['←', '→', 'Home', 'End'], 'Move along tabs and section tabs'],
    [['N'], 'New task'],
    [['/'], 'Filter the list (web)'],
    [['J', 'K', '↑', '↓'], 'Move between rows'],
    [['Return'], 'Open the row, or confirm'],
    [['⇧F10'], 'Actions for the focused row or tab'],
    [[`${MOD}Return`], 'Send or save the form'],
    [['Esc'], 'Close the menu, dialog or drawer'],
    [['?'], 'This sheet'],
  ];
  return (
    <Modal kind="confirm" title="Keyboard shortcuts" subtitle="Everything else is in the palette." onClose={onClose} wide>
      <dl className="aw-keys">
        {rows.map(([keys, what]) => (
          <div key={what}>
            <dt>{keys.map((k) => <kbd key={k} className="aw-kbd">{k}</kbd>)}</dt>
            <dd>{what}</dd>
          </div>
        ))}
      </dl>
    </Modal>
  );
}

/* ————— filing work ————— */

/** The project a new task starts in: the preset's, the only one, or none yet. */
function initialProjectId(preset, projects) {
  return preset.projectId ?? (projects.length === 1 ? projects[0].id : '');
}

/** The priority a new task starts with. */
const defaultPriority = (settings) => settings?.defaultPriority ?? 0;

/** The task's project slug, for the run prediction. */
function projectSlug(projects, projectId) {
  return projects.find((p) => p.id === projectId)?.slug ?? null;
}

/** The capability chips a task can ask for, or none before the catalog loads. */
const catalogCapabilities = (catalog) => catalog?.capabilities ?? [];

/** Everything the task form needs before it can be saved. */
const taskComplete = (title, brief, projectId) => Boolean(title.trim() && brief.trim() && projectId);

/** Why the save button is disabled, in reading order. */
function saveDisabledReason(busy, title, brief, projectId) {
  if (busy) return undefined;
  if (!title.trim()) return 'Add a title first.';
  if (!brief.trim()) return 'Write the brief first.';
  if (!projectId) return 'Pick a project first.';
  return undefined;
}

/** Where the task will run, for a super admin; guidance for everyone else. */
function WherePredicts({ where, projectId, approve, superAdmin }) {
  if (!superAdmin || !where) {
    return <span className="aw-muted">{!projectId ? 'Pick a project to see where it runs.' : approve ? 'The agent will be queued when you save.' : 'Draft only · no agent starts.'}</span>;
  }
  return (
    <span className={`aw-predict aw-predict--${where.state}`}>
      <Dot state={where.state} /> {where.text}
    </span>
  );
}

/** The save button: its state, its reason, and what it says. */
function SaveTaskButton({ busy, complete, reason, approve, onSave }) {
  return (
    <Button kind="primary" disabled={busy || !complete} disabledReason={reason} onClick={onSave}>
      {busy ? 'Saving…' : approve ? 'Save and queue agent' : 'Save draft'}
    </Button>
  );
}

export function TaskModal({ preset = {}, onClose }) {
  const { api, data, act, openTicket } = useAdminCtx();
  const [title, setTitle] = useState('');
  const [brief, setBrief] = useState('');
  const [projectId, setProjectId] = useState(() => initialProjectId(preset, data.projects));
  const [priority, setPriority] = useState(() => defaultPriority(data.settings));
  const [executor, setExecutor] = useState(null);
  const [requires, setRequires] = useState([]);
  const [approve, setApprove] = useState(false);
  const [busy, setBusy] = useState(false);
  const slug = projectSlug(data.projects, projectId);
  const where = projectId ? predict(data.nodes, { slug, requires, executor, kind: 'system' }) : null;
  const caps = catalogCapabilities(data.catalog);
  const complete = taskComplete(title, brief, projectId);
  const submitRef = useRef(null);
  if (!submitRef.current) submitRef.current = createTaskSubmission((body) =>
    act(() => api('POST', '/admin/work', body), (o) => `Saved #${o.id}${body.approve ? ' and queued it' : ' as a draft'}.`));
  const busyRef = useRef(false);
  const submit = async () => {
    if (busyRef.current || !complete) return;
    busyRef.current = true;
    const pending = submitRef.current({ title, brief, projectId, priority, requires, executor, approve });
    setBusy(true);
    try {
      const out = await pending;
      if (out) { onClose(); openTicket(out.id); }
    } catch { /* act displays the error; keep the form for retry. */ }
    finally { busyRef.current = false; setBusy(false); }
  };
  return (
    <Modal kind="create"
      title="New task"
      subtitle="Your own work on one of your projects. The brief is trusted guidance for the agent."
      onClose={() => !busyRef.current && onClose()}
      wide
      actions={
        <>
          <WherePredicts where={where} projectId={projectId} approve={approve} superAdmin={data.access?.superAdmin} />
          <Button disabled={busy} onClick={onClose}>Cancel</Button>
          <SaveTaskButton busy={busy} complete={complete} reason={saveDisabledReason(busy, title, brief, projectId)} approve={approve} onSave={submit} />
        </>
      }
    >
      <fieldset disabled={busy} className="aw-formset">
      <Field label="Title">
        <input disabled={busy} value={title} maxLength={140} placeholder="Fix the checkout total rounding" onChange={(e) => setTitle(e.target.value)} />
      </Field>
      <Field label="Brief" hint="What to change, where, and how to check it.">
        <textarea
          disabled={busy}
          rows={4}
          value={brief}
          onChange={(e) => setBrief(e.target.value)}
          onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); void submit(); } }}
        />
      </Field>
      <div className="aw-grid2 aw-taskform">
        <Field label="Project">
          <select value={projectId} onChange={(e) => setProjectId(e.target.value)}>
            <option value="">Pick a project…</option>
            {data.projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Priority">
          <Segmented value={priority} options={PRIORITIES} onChange={setPriority} />
        </Field>
        <Field label="Agent">
          <select value={executor ?? ''} onChange={(e) => setExecutor(e.target.value || null)}>
            {AGENTS.map((agent) => (
              <option key={String(agent.value)} value={agent.value ?? ''} title={agent.hint}>
                {agent.label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Start">
          <Segmented value={approve} disabled={busy} options={[{ value: false, label: 'Draft only' }, { value: true, label: 'Queue agent' }]} onChange={setApprove} />
        </Field>
      </div>
      {caps.length ? (
        <Field label="Needs" hint="Only nodes with all of these take it.">
          <Chips value={requires} options={caps.map((c) => ({ value: c.id, label: c.label, hint: c.hint }))} onChange={setRequires} />
        </Field>
      ) : null}
      </fieldset>
    </Modal>
  );
}

/* ————— the project wizard ————— */

/** The wizard's steps, by the kind of project being added. */
const WIZARD_STEPS = {
  existing: ['Source', 'Details', 'Clients', 'Review'],
  new: ['Details', 'Clients', 'Review'],
};

/** The last path or repo segment: "…/acme/" → "acme"; a repo drops its ".git". */
function sourceSegment(value, fromRepo) {
  const base = String(value).trim().replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).pop() ?? '';
  return fromRepo ? base.replace(/\.git$/, '') : base;
}

/** A detected folder or repo name, as a human would write the project's name. */
const prettified = (segment) => segment.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

/** Two projects cannot share one repository: compare their URLs loosely. */
const repoKey = (value) => String(value ?? '').trim().replace(/\.git$/, '').replace(/\/+$/, '').toLowerCase();

/** The slug is the project's address, so it must be unique. */
function slugTaken(projects, slug) {
  return Boolean(slug) && projects.some((p) => p.slug === slug.toLowerCase());
}

/** One repo, one project. */
function repoTaken(projects, repo) {
  return Boolean(repo.trim()) && projects.some((p) => repoKey(p.repo) === repoKey(repo));
}

/** A super admin picks the slug; everyone else's slug follows the name. */
function nameReady(name, slug, taken, superAdmin) {
  if (!name.trim()) return false;
  if (!superAdmin) return true;
  return /^[a-z0-9][a-z0-9-]{0,62}$/.test(slug) && !taken;
}

/** A super admin files the brief in the project; a client states it up front. */
const briefReady = (what, goal, superAdmin) => Boolean(superAdmin || (what.trim() && goal.trim()));

/** An existing project needs a source: a folder, a repo, or a node's folder. */
function sourceReady(code, localPath, repo, taken, existing) {
  if (!existing) return true;
  if (code === 'folder') return Boolean(localPath.trim());
  if (code === 'repo') return Boolean(repo.trim()) && !taken;
  return code === 'node';
}

/** Everything checked: the project can be created. */
const projectReady = (name, brief, source, code, taken) => Boolean(name && brief && source && !(code === 'repo' && taken));

/** Which step blocks Continue: the source, or the details. */
function wizardStepReady({ step, existing, detailsStep, readyName, readyBrief, readySource }) {
  if (step === 0 && existing) return readySource;
  if (step === detailsStep) return Boolean(readyName && readyBrief);
  return true;
}

/** The clients that match the search box. */
function matchingClients(clients, query) {
  const needle = query.trim().toLowerCase();
  if (!needle) return clients;
  return clients.filter((c) => `${c.name ?? ''} ${c.email ?? ''}`.toLowerCase().includes(needle));
}

/** A client's display name: their name, or their email. */
function clientLabel(clients, id) {
  const c = clients.find((x) => x.id === id);
  return c?.name || c?.email;
}

/** What the wizard submits, derived from the form's state. */
function submissionInput({ name, slug, kind, code, repo, what, goal, localPath, owner }) {
  return {
    name,
    slug,
    kind,
    code: code === 'node' ? 'folder' : code,
    repo: code === 'repo' ? repo.trim() : undefined,
    brief: { what: what.trim(), goal: goal.trim() },
    localPath: code === 'folder' ? localPath.trim() : '',
    ownerUserId: owner,
  };
}

/** Attach the project to each client; a failed attach is reported, not fatal. */
async function assignClients(api, clientIds, projectId, notify) {
  for (const id of clientIds) {
    await api('PUT', `/admin/clients/${id}/projects/${projectId}`).catch(() => notify?.('Project created, but assigning a client failed.', 'error'));
  }
}

/** The host's directory picker, with its failure reported as a toast. */
async function pickDirectory(host, notify) {
  try {
    const picked = await host.pickDirectory();
    if (typeof picked === 'string' && picked) return picked;
  } catch (error) {
    notify?.(errorText(error), 'error');
  }
  return null;
}

/** What the wizard will do with the name and slug, in plain words. */
function sourceNote(name, slug, code, canFolder) {
  if (name.trim()) return `Will create “${name.trim()}”${slug ? ` (${slug})` : ''}.`;
  if (code === 'node') return 'The name and slug are yours; the node folder follows the slug.';
  if (canFolder) return 'The name and slug are taken from the folder or repository; you can change them next.';
  return 'The name and slug are taken from the repository; you can change them next.';
}

/** The folder, the node note, or the repository input, per the chosen source. */
function SourceField({ code, canFolder, localPath, setLocalPath, detect, repo, setRepo, repoTaken, host, notify }) {
  if (code === 'node') {
    return <p className="ui-note">A node with a folder named after this project's slug shares its origin; nothing is cloned. The node picks it up on its next sync.</p>;
  }
  if (code === 'folder' && canFolder) {
    return (
      <Field label="Folder" hint="An existing checkout on this computer. Nothing is cloned or created in it.">
        <div className="aw-pick">
          <input className="aw-mono" value={localPath} placeholder="/Users/you/Projects/acme" onChange={(e) => { setLocalPath(e.target.value); detect(e.target.value, false); }} />
          {host?.canPickDirectory ? (
            <Button onClick={async () => { const picked = await pickDirectory(host, notify); if (picked) { setLocalPath(picked); detect(picked, false); } }}>Choose folder…</Button>
          ) : null}
        </div>
      </Field>
    );
  }
  return (
    <Field label="Repository URL" hint={repoTaken ? 'Another project already uses this repository. One repo, one project.' : 'Nodes clone this. A private repo needs a node whose git can reach it.'}>
      <input className="aw-mono" value={repo} maxLength={300} aria-invalid={repoTaken || undefined} placeholder="https://github.com/owner/repo" onChange={(e) => { setRepo(e.target.value); detect(e.target.value, true); }} />
    </Field>
  );
}

/** Step 1 for an existing project: where its code already lives. */
function SourceStep({ wizard }) {
  const { canFolder, superAdmin, code, chooseCode, name, slug, localPath, setLocalPath, detect, repo, setRepo, repoTaken, host, notify, onNewWebsite } = wizard;
  return (
    <>
      {canFolder || superAdmin ? (
        <Field label="Where is it?">
          <Segmented
            value={code}
            options={[
              ...(canFolder ? [{ value: 'folder', label: 'Folder on this computer' }] : []),
              { value: 'repo', label: 'Git repository' },
              ...(superAdmin ? [{ value: 'node', label: 'Folder on a node' }] : []),
            ]}
            onChange={chooseCode}
          />
        </Field>
      ) : null}
      <SourceField code={code} canFolder={canFolder} localPath={localPath} setLocalPath={setLocalPath} detect={detect} repo={repo} setRepo={setRepo} repoTaken={repoTaken} host={host} notify={notify} />
      <p className="ui-note">{sourceNote(name, slug, code, canFolder)}</p>
      <Button kind="ghost" size="sm" onClick={onNewWebsite}>This is a new website instead →</Button>
    </>
  );
}

/** The slug is the project's address; a super admin can edit it. */
function SlugField({ slug, onSlug, taken }) {
  return (
    <Field label="Slug" hint={taken ? 'Already used by another project. Slug is the project\'s address, so it must be unique.' : 'Lowercase and dashes.'}>
      <input className="aw-mono" value={slug} maxLength={63} aria-invalid={taken || undefined} onChange={onSlug} />
    </Field>
  );
}

/** An optional local checkout folder for a new project; the host maps it, nothing is cloned. */
function OptionalLocalCheckout({ host, notify, busy, localPath, setLocalPath }) {
  if (!host?.projectConfigureLocal) return null;
  return (
    <Field label="Local checkout folder (optional)" hint="Map an existing checkout on this computer. This does not clone a repository.">
      <div className="aw-pick">
        <input disabled={busy} value={localPath} placeholder="/Users/you/Projects/acme" onChange={(e) => setLocalPath(e.target.value)} />
        {host?.canPickDirectory ? (
          <Button disabled={busy} onClick={async () => { const picked = await pickDirectory(host, notify); if (picked) setLocalPath(picked); }}>Choose folder…</Button>
        ) : null}
      </div>
    </Field>
  );
}

/** A new project's code source: create a repo, clone one, or a node's folder. */
function NewProjectSource({ wizard }) {
  const { code, setCode, repo, setRepo, repoTaken, superAdmin, host, notify, busy, localPath, setLocalPath } = wizard;
  return (
    <>
      <Field label="Code" hint={code === 'create' ? 'A node makes a private repo from the site template (main + preview).' : code === 'repo' ? 'Nodes clone this. A private repo needs a node whose git can reach it.' : superAdmin ? 'A node with a folder named like the slug shares its origin.' : 'Create the project without linking a repository yet.'}>
        <Segmented value={code} options={[{ value: 'create', label: 'Create a repo' }, { value: 'repo', label: 'Use a repo URL' }, { value: 'folder', label: superAdmin ? 'Folder on a node' : 'Not linked yet' }]} onChange={setCode} />
      </Field>
      {code === 'repo' ? <Field label="Repo URL" hint={repoTaken ? 'Another project already uses this repository.' : undefined}><input className="aw-mono" value={repo} maxLength={300} aria-invalid={repoTaken || undefined} placeholder="https://github.com/owner/repo" onChange={(e) => setRepo(e.target.value)} /></Field> : null}
      <OptionalLocalCheckout host={host} notify={notify} busy={busy} localPath={localPath} setLocalPath={setLocalPath} />
    </>
  );
}

/** The existing project's source, restated on the details step. */
function ExistingSourceNote({ code, localPath, repo }) {
  return <p className="ui-note">Source: <span className="aw-mono">{code === 'folder' ? localPath || '—' : repo || '—'}</span></p>;
}

/** The name, the slug, and — for a new project — its code source. */
function DetailsStep({ wizard, existing }) {
  const { kind, chooseKind, name, onName, superAdmin, slug, onSlug, slugTaken, what, setWhat, goal, setGoal, code, localPath, repo } = wizard;
  return (
    <>
      <Field label="What it is">
        <Segmented value={kind} options={[{ value: 'existing', label: 'Existing code or system' }, { value: 'new', label: 'New website' }]} onChange={chooseKind} />
      </Field>
      <Field label="Name">
        <input value={name} maxLength={80} placeholder="Acme storefront" onChange={onName} />
      </Field>
      {superAdmin ? <SlugField slug={slug} onSlug={onSlug} taken={slugTaken} /> : null}
      {superAdmin ? null : (
        <>
          <Field label="What are you building?"><textarea value={what} maxLength={4000} onChange={(e) => setWhat(e.target.value)} /></Field>
          <Field label="What should happen first?"><textarea value={goal} maxLength={4000} onChange={(e) => setGoal(e.target.value)} /></Field>
        </>
      )}
      {existing ? <ExistingSourceNote code={code} localPath={localPath} repo={repo} /> : <NewProjectSource wizard={wizard} />}
    </>
  );
}

/** One client row: select them, or hand them the project's ownership. */
function ClientRow({ client: c, checked, owner, onToggle, onMakeOwner }) {
  return (
    <label className="aw-assign__row" data-checked={checked || undefined}>
      <input type="checkbox" checked={checked} onChange={() => onToggle((current) => (checked ? current.filter((id) => id !== c.id) : [...current, c.id]))} />
      <span className="aw-assign__name">{c.name || c.email}</span>
      {c.name ? <span className="aw-assign__slug">{c.email}</span> : null}
      {checked && c.id === owner ? <span className="aw-assign__state">Owner</span> : null}
      {checked && c.id !== owner ? <Button kind="ghost" size="sm" onClick={(e) => { e.preventDefault(); onMakeOwner(c.id); }}>Make owner</Button> : null}
    </label>
  );
}

/** Whose connections carry the project: the owner client's. */
function OwnerNote({ clients, owner }) {
  return <p className="ui-note">{clientLabel(clients, owner)} is the owner: their Cloudflare and GitHub connections carry this project's deploys and repo access.</p>;
}

/** Pick the project's clients, and which of them owns it. */
function ClientsStep({ wizard }) {
  const { clients, clientQuery, setClientQuery, clientIds, setClientIds, owner, setOwnerId } = wizard;
  const shown = matchingClients(clients, clientQuery);
  return (
    <>
      <Field label="Find a client">
        <input value={clientQuery} placeholder="Search by name or email…" onChange={(e) => setClientQuery(e.target.value)} />
      </Field>
      <div className="aw-assign__list" role="group" aria-label="Clients">
        {shown.length === 0 ? <p className="aw-muted">{clients.length ? `No client matches “${clientQuery}”.` : 'No clients yet. You can assign them from the client page later.'}</p> : shown.map((c) => (
          <ClientRow key={c.id} client={c} checked={clientIds.includes(c.id)} owner={owner} onToggle={setClientIds} onMakeOwner={setOwnerId} />
        ))}
      </div>
      <p className="aw-muted">{clientIds.length} of {clients.length} clients selected. You can change this later on either side.</p>
      {clientIds.length ? <OwnerNote clients={clients} owner={owner} /> : <p className="ui-note">No clients selected — an internal project, with no owner and no client credentials.</p>}
    </>
  );
}

/** Which selected client owns the project: the chosen one, or the first in line. */
function ownerOf(clientIds, ownerId) {
  return clientIds.includes(ownerId) ? ownerId : clientIds[0] ?? null;
}

/** Everything the wizard will create, on one page. */
function ReviewStep({ wizard, existing }) {
  const { name, slug, code, localPath, repo, clientIds, clients, owner, superAdmin, what } = wizard;
  return (
    <dl className="ui-props">
      <dt>Name</dt><dd>{name}</dd>
      <dt>Slug</dt><dd className="aw-mono">{slug || '—'}</dd>
      {existing ? (
        <><dt>Source</dt><dd className="aw-mono">{code === 'folder' ? localPath : code === 'node' ? 'Folder on a node (named after the slug)' : repo}</dd></>
      ) : (
        <><dt>Code</dt><dd>{code === 'create' ? 'New repo from the site template' : code === 'repo' ? repo : 'Folder on a node'}</dd></>
      )}
      <dt>Clients</dt><dd>{clientIds.length ? clientIds.map((id) => clientLabel(clients, id)).join(', ') : 'None yet'}</dd>
      <dt>Owner</dt><dd>{owner ? clientLabel(clients, owner) : 'None — internal project'}</dd>
      {!superAdmin ? <><dt>Brief</dt><dd>{what}</dd></> : null}
    </dl>
  );
}

/** The step the wizard is on: source, details, clients, or review. */
function WizardBody({ wizard, existing, step, detailsStep, clientsStep, reviewStep }) {
  if (existing && step === 0) return <SourceStep wizard={wizard} />;
  if (step === detailsStep) return <DetailsStep wizard={wizard} existing={existing} />;
  if (step === clientsStep) return <ClientsStep wizard={wizard} />;
  if (step === reviewStep) return <ReviewStep wizard={wizard} existing={existing} />;
  return null;
}

/** The wizard's banners: a repo that needs attention, or a failed local setup. */
function SetupCallouts({ receipt, setupError, created }) {
  if (!receipt?.repoError && !setupError) return null;
  return (
    <>
      {receipt?.repoError ? <p role="status" className="aw-callout">Project created; repository setup needs attention: {String(receipt.repoError)}</p> : null}
      {setupError ? <p role="alert" className="aw-callout">{created ? 'Project created. Local setup failed; retry does not create another project. ' : ''}{setupError}</p> : null}
    </>
  );
}

/** The steps as a progress strip. */
function WizardSteps({ steps, step }) {
  if (steps.length <= 1) return null;
  return (
    <ol className="aw-wizard-steps" aria-label="Setup steps">
      {steps.map((label, index) => (
        <li key={label} data-current={index === step || undefined} data-done={index < step || undefined}>{label}</li>
      ))}
    </ol>
  );
}

/** Back: out of the wizard on the first step, otherwise one step back. */
function WizardBackButton({ busy, step, existing, created, onBack }) {
  return (
    <Button disabled={busy} onClick={onBack}>{step === 0 || !existing ? (created ? 'Open project' : 'Cancel') : 'Back'}</Button>
  );
}

/** Continue, or Create project — disabled until its step is complete. */
function WizardNextButton({ busy, step, last, created, stepReady, ready, readySource, onNext, onOpen }) {
  if (created) return <Button kind="primary" disabled={busy} onClick={() => onOpen(created)}>Open project</Button>;
  const disabled = busy || !stepReady || (step === last && !ready);
  const reason = busy ? undefined : step === 0 && !readySource ? 'Choose a folder or repository first.' : 'Fill in the name and the required fields first.';
  return (
    <Button kind="primary" disabled={disabled} disabledReason={reason} onClick={onNext}>
      {busy ? 'Saving…' : step < last ? 'Continue' : 'Create project'}
    </Button>
  );
}

/** The wizard's title, by the kind of project being added. */
const wizardTitle = (existing) => (existing ? 'Add an existing project' : 'New project');

/** The wizard's subtitle: where you are in an existing project's steps. */
const wizardSubtitle = (existing, step, steps) => (existing ? `Step ${step + 1} of ${steps.length} · ${steps[step]}` : 'Create the project, then choose where to develop it.');

export function ProjectModal({ onClose, initialClients = [] }) {
  const { api, act, host, open, data, notify } = useAdminCtx();
  const [step, setStep] = useState(0);
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [edited, setEdited] = useState(false);
  const [kind, setKind] = useState('existing');
  const canFolder = Boolean(host?.projectConfigureLocal);
  const superAdmin = Boolean(data.access?.superAdmin);
  const [code, setCode] = useState(canFolder ? 'folder' : 'repo');
  const [repo, setRepo] = useState('');
  const [what, setWhat] = useState('');
  const [goal, setGoal] = useState('');
  const [receipt, setReceipt] = useState(null);
  const [localPath, setLocalPath] = useState('');
  const [busy, setBusy] = useState(false);
  const [setupError, setSetupError] = useState(null);
  const [clientIds, setClientIds] = useState(() => [...initialClients]);
  const [ownerId, setOwnerId] = useState(null);
  // Radio semantics: the owner is one of the selected clients — the first by
  // default; unchecking the owner hands it to the next one in line.
  const owner = ownerOf(clientIds, ownerId);
  const [clientQuery, setClientQuery] = useState('');
  const submission = useRef(null);
  const busyRef = useRef(false);
  if (!submission.current) submission.current = createProjectSubmission(
    (input) => act(async () => {
      const request = projectCreationRequest(input, data.access);
      const result = await api('POST', request.path, request.body);
      setReceipt(result);
      if (result.repoError) notify?.(`Project created; repository setup needs attention: ${result.repoError}`, 'error');
      return result.project ?? result;
    }),
    (project, input) => input.localPath ? host.projectConfigureLocal({ projectId: project.id, path: input.localPath }) : Promise.resolve(),
    { requireSlug: superAdmin },
  );
  const created = submission.current.project;
  const existing = kind === 'existing';
  const steps = WIZARD_STEPS[kind] ?? WIZARD_STEPS.existing;
  const last = steps.length - 1;
  const detailsStep = steps.indexOf('Details');
  const clientsStep = steps.indexOf('Clients');
  const reviewStep = steps.indexOf('Review');
  const taken = { slug: slugTaken(data.projects, slug), repo: repoTaken(data.projects, repo) };
  const readyName = nameReady(name, slug, taken.slug, superAdmin);
  const readyBrief = briefReady(what, goal, superAdmin);
  const readySource = sourceReady(code, localPath, repo, taken.repo, existing);
  const ready = projectReady(readyName, readyBrief, readySource, code, taken.repo);
  const stepReady = wizardStepReady({ step, existing, detailsStep, readyName, readyBrief, readySource });
  const go = (project) => { onClose(); open(`p:${project.id}`); };
  const detect = (value, fromRepo) => {
    const cleaned = sourceSegment(value, fromRepo);
    if (!cleaned) return;
    if (!name.trim()) setName(prettified(cleaned));
    if (!edited && !slug.trim()) setSlug(slugify(cleaned));
  };
  const submit = async () => {
    if (busyRef.current || !ready) return;
    busyRef.current = true; setBusy(true); setSetupError(null);
    try {
      const project = await submission.current(submissionInput({ name, slug, kind, code, repo, what, goal, localPath, owner }));
      if (!project) return;
      await assignClients(api, clientIds, project.id, notify);
      go(project);
    } catch (error) { setSetupError(errorText(error)); }
    finally { busyRef.current = false; setBusy(false); }
  };
  const next = () => { if (step < last) setStep(step + 1); else void submit(); };
  const back = () => (step === 0 || !existing ? onClose() : setStep(step - 1));
  const chooseKind = (value) => { setKind(value); setCode(value === 'new' ? 'create' : canFolder ? 'folder' : 'repo'); setStep(0); };
  const onName = (e) => { setName(e.target.value); if (!edited) setSlug(slugify(e.target.value)); };
  const onSlug = (e) => { setEdited(true); setSlug(e.target.value.toLowerCase()); };
  const onNewWebsite = () => { setKind('new'); setCode('create'); setStep(0); };
  const wizard = {
    superAdmin, canFolder, host, notify, detect, busy,
    kind, chooseKind, name, onName, slug, onSlug, slugTaken: taken.slug,
    what, setWhat, goal, setGoal,
    code, setCode, chooseCode: (value) => { setCode(value); setStep(0); },
    repo, setRepo, repoTaken: taken.repo,
    localPath, setLocalPath,
    clients: data.clients ?? [], clientQuery, setClientQuery, clientIds, setClientIds, owner, setOwnerId,
    onNewWebsite,
  };
  return (
    <Modal kind="create"
      title={wizardTitle(existing)}
      subtitle={wizardSubtitle(existing, step, steps)}
      onClose={() => !busyRef.current && onClose()}
      actions={
        <>
          <WizardBackButton busy={busy} step={step} existing={existing} created={created} onBack={back} />
          <WizardNextButton busy={busy} step={step} last={last} created={created} stepReady={stepReady} ready={ready} readySource={readySource} onNext={next} onOpen={go} />
        </>
      }
    >
      <SetupCallouts receipt={receipt} setupError={setupError} created={created} />
      <WizardSteps steps={steps} step={step} />
      <fieldset disabled={busy || Boolean(created)} className="aw-formset">
        <WizardBody wizard={wizard} existing={existing} step={step} detailsStep={detailsStep} clientsStep={clientsStep} reviewStep={reviewStep} />
      </fieldset>
    </Modal>
  );
}


/** What the standalone page shows: a project, a ticket, an allowed view, or a denial. */
function DestinationView({ destination, access }) {
  if (destination.startsWith('p:')) return <ProjectView key={destination} id={destination.slice(2)} />;
  if (destination.startsWith('t:')) return <TicketView key={destination} id={Number(destination.slice(2))} active />;
  if (workbenchAllowed(destination, access)) return <View name={destination} />;
  return <p className="aw-empty">This destination requires administrator access.</p>;
}

/** The modal to open, unless it is a project the user may not create. */
const allowedModal = (modal, access) => (modal?.kind === 'project' && !access?.canUseWorkbench ? null : modal);

/** The standalone page's modals and its confirmation. */
function ProjectLayers({ modal, access, question, onCloseModal, onCloseQuestion }) {
  return (
    <>
      <ShellModal modal={allowedModal(modal, access)} onClose={onCloseModal} />
      {question ? <Confirm ask={question} onClose={onCloseQuestion} /> : null}
    </>
  );
}

/** The project cockpit outside the workbench, with real navigation and dialogs. */
export function ProjectPage({ api, id, host = null, files = null }) {
  const [data, reload] = useAdminData(api);
  const [navigation, setNavigation] = useState({ id, destination: `p:${id}` });
  const destination = navigation.id === id ? navigation.destination : `p:${id}`;
  const [modal, setModal] = useState(null);
  const [question, setQuestion] = useState(null);
  const [boardProject, setBoardProject] = useState(id);
  const open = useCallback((key) => {
    if (key.startsWith('p:') && host?.openProject) return host.openProject(key.slice(2));
    if (key.startsWith('t:') && host?.openTicket) return host.openTicket(Number(key.slice(2)));
    setNavigation({ id, destination: key });
  }, [host, id]);
  const openTicket = useCallback((target) => open(`t:${target}`), [open]);
  const onNotify = useCallback((text, kind) => host?.notify?.(text, kind), [host]);
  const { notify, act, setStatus, toast, dismissToast } = useWorkbenchActions({ api, reload, setAsk: setQuestion, onNotify });
  const value = { api, files, host, platform: host ? 'dsh' : 'web', data, reload, open, openTicket, notify, act, setStatus, ask: setQuestion, setModal, boardProject, setBoardProject };
  return <div className={cx('aw', host && 'aw--dsh', 'aw--scroll')}>
    <InjectedStyles id="aw-app-styles" css={STYLES} />
    <AdminContext.Provider value={value}>
      <DestinationView destination={destination} access={data.access} />
      <Toast toast={toast} onDismiss={dismissToast} />
      <ProjectLayers modal={modal} access={data.access} question={question} onCloseModal={() => setModal(null)} onCloseQuestion={() => setQuestion(null)} />
    </AdminContext.Provider>
  </div>;
}


/**
 * The AdminContext a standalone ticket host has to supply, gathered once so the
 * details pane and the whole page cannot answer differently — through the same
 * actions the shell uses. `files` is how the host saves attachments (a download);
 * `host.upload` is how it sends them, and a host without one gets no attach
 * control. Questions open the same in-page `Confirm` the workbench uses:
 * `window.confirm` cannot be trusted in a desktop host (Electron may answer it
 * without showing anything, which once queued a ticket nobody confirmed).
 */
function useTicketContext({ api, data, reload, host, files }) {
  const [question, setQuestion] = useState(null);
  const ask = useCallback((next) => setQuestion(next), []);
  const dialog = question ? <Confirm ask={question} onClose={() => setQuestion(null)} /> : null;
  const onNotify = useCallback((text, kind) => host?.notify?.(text, kind), [host]);
  const { notify, act, setStatus, toast, dismissToast } = useWorkbenchActions({ api, reload, setAsk: ask, onNotify });
  const value = useMemo(
    () => ({
      api,
      files: files ?? null,
      data,
      reload,
      platform: 'dsh',
      host,
      open: () => {},
      openTicket: (target) => host?.openTicket?.(target),
      setStatus,
      act,
      notify,
      ask,
      setModal: () => {},
      boardProject: 'all',
      setBoardProject: () => {},
    }),
    [api, files, data, reload, host, setStatus, act, notify, ask],
  );
  return { value, toast, dismissToast, dialog };
}

/**
 * The ticket's details panel on its own, for a host that shows one ticket
 * outside the workbench — a side pane. It renders the same `TicketDetails`
 * component the admin ticket view does, with the same data and the same styles,
 * so the two cannot drift.
 */
export function TicketSidePanel({ api, host = null, ticketId, page = false }) {
  const [data, reloadData] = useAdminData(api);
  const [{ ticket, messages, runs, land, loading }, reloadTicket] = useTicket(api, ticketId);
  const meter = useMeter(api, ticket, Boolean(ticket));
  const reload = useCallback(() => {
    void reloadData();
    void reloadTicket();
  }, [reloadData, reloadTicket]);

  // The host as given: the pane offers what its host can do (Git Graph, the
  // Admin copy of the ticket) and nothing it cannot.
  const { value, toast, dismissToast, dialog } = useTicketContext({ api, data, reload, host, files: null });

  // The theme lives on `.aw` (every `--aw-*` variable is defined there). Without
  // it the panel renders with no accent, no panel background and the wrong ink —
  // which is exactly how it looked in the conversation's side pane. Block
  // layout, because `.aw` is also the app shell's grid. As a page, the host
  // scrolls and this only sets the frame.
  const scope = page ? 'aw--page' : 'aw--scroll';
  if (loading && !ticket) {
    return (
      <div className={cx('aw', scope)}>
        <InjectedStyles id="aw-app-styles" css={STYLES} />
        <Skeleton variant="ticket" label="Loading ticket…" />
      </div>
    );
  }
  if (!ticket) {
    return (
      <div className={cx('aw', scope)}>
        <InjectedStyles id="aw-app-styles" css={STYLES} />
        <p className="aw-muted aw-unavailable">That ticket is not available.</p>
      </div>
    );
  }
  return (
    <div className={cx('aw aw--dsh', scope)}>
      <InjectedStyles id="aw-app-styles" css={STYLES} />
      <AdminContext.Provider value={value}>
        <TicketDetails ticket={ticket} runs={runs} land={land} meter={meter} reload={reload} messages={messages} page={page} />
        <Toast toast={toast} onDismiss={dismissToast} />{dialog}
      </AdminContext.Provider>
    </div>
  );
}

/**
 * The whole ticket — its thread, the composer, the review card, the runs and
 * the details column — on its own, for a host that shows a ticket outside the
 * workbench: the Harness conversation's Ticket view. Same `TicketView`, data
 * hooks, provider and styles as the workbench page, so the two cannot drift.
 */
export function TicketPage({ api, host = null, files = null, ticketId, part = 'thread', autoMeter = true, chrome = true, thread = true }) {
  // A host with a narrow conversation shows the details as a tab of their own
  // (`part: 'details'`) rather than as a column that squeezes the thread.
  if (part === 'details') return <TicketSidePanel api={api} host={host} ticketId={ticketId} page />;
  return <TicketThread api={api} host={host} files={files} ticketId={ticketId} autoMeter={autoMeter} chrome={chrome} thread={thread} />;
}

/**
 * One client's page on its own, for a host that gives each client a place of
 * its own (the Harness sidebar). A ticket opens through `host.openTicket`.
 */
export function ClientPage({ api, host = null, files = null, clientId }) {
  const [data, reloadData] = useAdminData(api);
  const reload = useCallback(() => {
    void reloadData();
  }, [reloadData]);
  const { value, toast, dismissToast, dialog } = useTicketContext({ api, data, reload, host, files });
  return (
    <div className="aw aw--dsh aw--scroll">
      <InjectedStyles id="aw-app-styles" css={STYLES} />
      <AdminContext.Provider value={value}>
        {data.error ? <p className="aw-empty">{errorText(data.error)}</p> : <ClientView id={clientId} />}
        <Toast toast={toast} onDismiss={dismissToast} />{dialog}
      </AdminContext.Provider>
    </div>
  );
}

function TicketThread({ api, host, files, ticketId, autoMeter, chrome = true, thread = true }) {
  const [data, reloadData] = useAdminData(api);
  const reload = useCallback(() => {
    void reloadData();
  }, [reloadData]);
  const { value, toast, dismissToast, dialog } = useTicketContext({ api, data, reload, host, files });
  // `.aw` scopes the panel's variables; block layout, because `.aw` is also the
  // app shell's grid. The page scrolls inside the tab, not the conversation.
  return (
    <div className="aw aw--dsh aw--scroll">
      <InjectedStyles id="aw-app-styles" css={STYLES} />
      <AdminContext.Provider value={value}>
        <TicketView id={ticketId} active={autoMeter} details={false} chrome={chrome} thread={thread} />
        <Toast toast={toast} onDismiss={dismissToast} />{dialog}
      </AdminContext.Provider>
    </div>
  );
}
