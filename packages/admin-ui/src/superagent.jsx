/**
 * Superagent — the conversation surface over the same system the forms edit.
 *
 * Laid out like the app's chat: the thread fills the panel, the briefing reads
 * as the assistant's opening turn, and the composer sits at the foot. The
 * conversation itself is a Harness session: starting one hands the brief to the
 * main view, where every tool call and approval card already lives.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ago, needsYou } from './format.js';
import { superagentBrief, superagentEmailBrief, superagentEmailTitle, superagentTitle } from './superagent-brief.js';
import { useAdmin } from './store.js';
import { Button, Dot, Empty, Icon, UiStyles } from './ui/index.js';

/** What the agent can do, in the words the tool descriptions use. */
const ABILITIES = [
  { icon: 'inbox', title: 'Read the work', detail: 'Tickets with their threads, the queue, nodes, running runs and cost.' },
  { icon: 'ticket', title: 'Move a ticket', detail: 'Approve, decline, set status, reply to the client, write a private note.' },
  { icon: 'board', title: 'Do the work', detail: 'Claim an approved ticket, work it in a worktree, report the run.' },
  { icon: 'folder', title: 'Change a project', detail: 'Create it, set its folder on this machine, clone it, publish its site.' },
  { icon: 'clients', title: 'Handle clients', detail: 'Invite them, attach projects, turn email copies on or off.' },
];

const EXAMPLES = [
  'What is stuck, and why?',
  'Create a project for a new bakery client',
  'Which previews are waiting to be published?',
  'Move this week’s reviews to done',
];

/** `3 tickets stalled`, `1 ticket stalled` — the count reads as a sentence. */
const counted = (list, one, more) => `${list.length} ${list.length === 1 ? one : more}`;

/**
 * What the system is saying, before anyone asks. The same rule as Needs you,
 * so the panel and the inbox never disagree, and each line jumps to the view
 * that can act on it.
 */
function briefingOf(data) {
  const n = needsYou(data);
  const running = data.running ?? [];
  return [
    n.stalled.length ? { tone: 'bad', text: counted(n.stalled, 'ticket stalled', 'tickets stalled'), go: 'inbox' } : null,
    n.waiting.length ? { tone: 'warn', text: counted(n.waiting, 'client waiting on a reply', 'clients waiting on a reply'), go: 'inbox' } : null,
    n.new.length ? { tone: 'warn', text: counted(n.new, 'request to approve or decline', 'requests to approve or decline'), go: 'inbox' } : null,
    n.stuck.length ? { tone: 'bad', text: counted(n.stuck, 'approved ticket no node can take', 'approved tickets no node can take'), go: 'work' } : null,
    n.review.length ? { tone: 'info', text: counted(n.review, 'ticket in review', 'tickets in review'), go: 'inbox' } : null,
    n.offline.length ? { tone: 'bad', text: counted(n.offline, 'node offline', 'nodes offline'), go: 'fleet' } : null,
    running.length ? { tone: 'ok', text: counted(running, 'run going', 'runs going'), go: 'fleet' } : null,
  ].filter(Boolean);
}

/** The first line of a conversation's title. */
const firstLine = (text) => String(text ?? '').split('\n')[0];

/**
 * Start (or reopen) the conversation an emailed request runs in. A request
 * another session already claimed opens that session instead of starting one.
 */
async function startInboxConversation({ api, superagent, row, claimed, onStarted }) {
  const target = claimed?.item ?? row;
  if (claimed?.claimed === false && target.session_id) {
    superagent.open(target.session_id);
    return;
  }
  const sessionId = await superagent.start({
    brief: superagentEmailBrief(target),
    title: superagentEmailTitle(target),
  });
  await api('PATCH', `/admin/superagent/inbox/${row.id}`, { sessionId });
  onStarted(sessionId);
}

/** The assistant's opening turn: what the system is saying right now. */
function BriefingTurn({ briefing, open, ask }) {
  return (
    <article className="aw-sa__turn">
      <span className="aw-sa__avatar"><Icon name="spark" size={14} /></span>
      <div className="aw-sa__body">
        <span className="aw-sa__who">Superagent</span>
        {briefing === null ? (
          <p className="aw-muted">Reading the system…</p>
        ) : briefing.length === 0 ? (
          <p>Nothing needs you. No stalled work, no requests waiting, every node online. Ask for an outcome below.</p>
        ) : (
          <>
            <p>Right now:</p>
            <ul className="aw-sa__lines">
              {briefing.map((line) => (
                <li key={line.text}>
                  <button type="button" className="aw-sa__line" onClick={() => open(line.go)}>
                    <Dot state={line.tone} />
                    <span>{line.text}</span>
                    <Icon name="chevron" size={14} />
                  </button>
                </li>
              ))}
            </ul>
            <div className="aw-sa__actions">
              <Button size="sm" onClick={() => ask(`Right now: ${briefing.map((line) => line.text).join(', ')}. What is stuck, and why?`)}>
                Ask about this
              </Button>
            </div>
          </>
        )}
      </div>
    </article>
  );
}

/** The emailed requests waiting for the Superagent, when there are any. */
function InboxTurn({ inbox, superagent, available, busyId, onRun, onDismiss }) {
  if (!inbox.length) return null;
  return (
    <article className="aw-sa__turn">
      <span className="aw-sa__avatar"><Icon name="inbox" size={14} /></span>
      <div className="aw-sa__body">
        <span className="aw-sa__who">Emailed to Superagent</span>
        <ul className="aw-sa__recent">
          {inbox.map((row) => (
            <InboxRow key={row.id} row={row} superagent={superagent} available={available} busyId={busyId} onRun={onRun} onDismiss={onDismiss} />
          ))}
        </ul>
      </div>
    </article>
  );
}

/** One emailed request: open its conversation, or start or dismiss it. */
function InboxRow({ row, superagent, available, busyId, onRun, onDismiss }) {
  const isPending = row.status === 'pending';
  const canOpen = Boolean(row.session_id && superagent?.open);
  const canRun = isPending && available;
  return (
    <li className="aw-sa__inbox-item">
      <button
        type="button"
        className="aw-sa__recent-row"
        disabled={!canOpen && !canRun}
        onClick={() => {
          if (canOpen) superagent.open(row.session_id);
          else if (canRun) void onRun(row);
        }}
      >
        <span className="aw-sa__recent-title">
          <Dot state={isPending ? 'warn' : 'ok'} />{' '}
          {row.subject}
          {row.project_name ? ` · ${row.project_name}` : ''}
        </span>
        <span className="aw-muted">
          {row.sender_email} · {ago(row.created_at)} ago
        </span>
      </button>
      <InboxRunButtons row={row} canRun={canRun} isPending={isPending} busyId={busyId} onRun={onRun} onDismiss={onDismiss} />
    </li>
  );
}

/** An emailed request's actions: run it, or dismiss it. */
function InboxRunButtons({ row, canRun, isPending, busyId, onRun, onDismiss }) {
  return (<>
    {canRun ? (
      <Button size="sm" disabled={busyId === row.id} onClick={() => void onRun(row)}>
        {busyId === row.id ? 'Starting…' : 'Run'}
      </Button>
    ) : null}
    {isPending ? (
      <Button size="sm" disabled={busyId === row.id} onClick={() => void onDismiss(row)}>
        Dismiss
      </Button>
    ) : null}
  </>);
}

/** Earlier conversations, newest first. */
function RecentTurn({ recent, recentTotal, onOpen }) {
  if (!recent.length) return null;
  return (
    <article className="aw-sa__turn">
      <span className="aw-sa__avatar"><Icon name="list" size={14} /></span>
      <div className="aw-sa__body">
        <span className="aw-sa__who">Earlier conversations</span>
        <ul className="aw-sa__recent">
          {recent.map((row) => (
            <li key={row.id}>
              <button type="button" className="aw-sa__recent-row" onClick={() => onOpen(row.id)}>
                <span className="aw-sa__recent-title">{firstLine(row.title).replace(/^Superagent · /, '')}</span>
                {row.running ? <span className="aw-sa__live"><Dot state="ok" />working now</span> : <span className="aw-muted">{ago(Math.floor(row.updatedAt / 1000))} ago</span>}
              </button>
            </li>
          ))}
        </ul>
        {recentTotal > recent.length ? (
          <p className="aw-muted aw-sa__note">Newest {recent.length} of {recentTotal}. The Superagent workspace lists the rest.</p>
        ) : null}
      </div>
    </article>
  );
}

/** Where a started conversation opened. */
function StartedNote({ started, host }) {
  if (!started) return null;
  return (
    <p className="aw-callout" role="status">
      Started in a conversation{host?.superagent?.open ? ' — opened in the main view' : '. Find it in the session list'}.
    </p>
  );
}

/** Pick the last conversation back up when there is no list to choose from. */
function ContinueButton({ recent, superagent }) {
  const last = superagent?.last?.() ?? null;
  if (!last || recent.length) return null;
  return (
    <Button size="sm" onClick={() => superagent.open(last)}>
      Continue last
    </Button>
  );
}

/** The forms stay; the conversation surface only exists in the desktop app. */
function UnavailableEmpty({ available }) {
  if (available) return null;
  return (
    <Empty
      title="The superagent runs in the desktop app"
      hint="It starts a conversation with the admin tools registered by the Host, so every step is a tool call you can watch and confirm. This page keeps the forms."
    />
  );
}

/** The abilities list, folded away until asked for. */
function AbilitiesPanel() {
  return (
    <details className="aw-sa__abilities">
      <summary>What it can do</summary>
      <div className="aw-sa__ability-grid">
        {ABILITIES.map((ability) => (
          <article key={ability.title} className="aw-sa__ability">
            <Icon name={ability.icon} size={16} />
            <div>
              <strong>{ability.title}</strong>
              <p className="aw-muted">{ability.detail}</p>
            </div>
          </article>
        ))}
      </div>
    </details>
  );
}

/** The example asks, shown while the composer is empty. */
function PromptsRow({ busy, available, hasDraft, onAsk }) {
  if (hasDraft || !available) return null;
  return (
    <div className="aw-sa__prompts">
      {EXAMPLES.map((example) => (
        <button key={example} type="button" className="aw-sa__prompt" disabled={busy} onClick={() => onAsk(example)}>
          {example}
        </button>
      ))}
    </div>
  );
}

/** The composer at the foot: the ask, its scope, and the send. */
function SuperagentDock({ composerRef, draft, setDraft, busy, available, hasDraft, scope, setScope, scopes, onStart, ask }) {
  return (
    <div className="aw-sa__dock">
      <PromptsRow busy={busy} available={available} hasDraft={hasDraft} onAsk={ask} />
      <form className="aw-sa__card" onSubmit={(e) => { e.preventDefault(); void onStart(); }}>
        <textarea
          ref={composerRef}
          rows={1}
          value={draft}
          disabled={!available || busy}
          aria-label="Ask the superagent"
          placeholder={available ? 'Ask for an outcome — a ticket moved, a project set up, a preview published…' : 'The superagent runs in the desktop app'}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void onStart(); }
          }}
        />
        <div className="aw-sa__tools">
          <label className="aw-sa__scope">
            <span className="aw-sr-only">Scope</span>
            <Icon name="globe" size={14} />
            <select aria-label="Superagent scope" value={scope} onChange={(e) => setScope(e.target.value)} disabled={!available}>
              {scopes.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
            </select>
          </label>
          <span className="aw-sa__mode" title="Replies, statuses, routing and setup run on their own. Approving paid work, queueing tasks, and changing owners, client access, tokens or the vault show an approval card first.">Asks for money and access</span>
          <button
            type="submit"
            className="aw-sa__send"
            aria-label="Start conversation"
            title={available ? 'Start conversation (Enter)' : 'The superagent runs in the desktop app, where the admin tools are registered.'}
            disabled={!available || busy || !hasDraft}
          >
            <Icon name={busy ? 'refresh' : 'arrowUp'} size={16} />
          </button>
        </div>
      </form>
      <p className="aw-sa__foot">Enter to send · Shift+Enter for a new line · opens as a conversation in the main view</p>
    </div>
  );
}

/** The emailed requests waiting for the Superagent: load, run, dismiss. */
function useInboxItems({ api, superagent, available, setError, setStarted }) {
  const [inbox, setInbox] = useState([]);
  const [inboxBusyId, setInboxBusyId] = useState(null);

  const load = useCallback(async () => {
    try {
      const res = await api('GET', '/admin/superagent/inbox?limit=15');
      setInbox(Array.isArray(res?.items) ? res.items.filter((row) => row.status !== 'dismissed') : []);
    } catch {
      /* non-super-admin or older Worker */
    }
  }, [api]);

  useEffect(() => {
    void load();
    const onChanged = () => { void load(); };
    window.addEventListener('admin:changed', onChanged);
    return () => window.removeEventListener('admin:changed', onChanged);
  }, [load]);

  const run = async (row) => {
    if (!available || inboxBusyId !== null) return;
    setInboxBusyId(row.id);
    setError(null);
    try {
      const claimed = await api('POST', `/admin/superagent/inbox/${row.id}/claim`);
      await startInboxConversation({ api, superagent, row, claimed, onStarted: setStarted });
      await load();
    } catch (e) {
      await api('PATCH', `/admin/superagent/inbox/${row.id}`, { status: 'pending' }).catch(() => {});
      setError(e?.message ?? 'Could not start the emailed request.');
    } finally {
      setInboxBusyId(null);
    }
  };

  const dismiss = async (row) => {
    if (inboxBusyId !== null) return;
    setInboxBusyId(row.id);
    setError(null);
    try {
      await api('PATCH', `/admin/superagent/inbox/${row.id}`, { status: 'dismissed' });
      await load();
    } catch (e) {
      setError(e?.message ?? 'Could not dismiss the email.');
    } finally {
      setInboxBusyId(null);
    }
  };

  return { inbox, inboxBusyId, run, dismiss };
}

export function SuperagentView() {
  const { api, data, host, open } = useAdmin();
  const [scope, setScope] = useState('all');
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [started, setStarted] = useState(null);
  const composer = useRef(null);
  const superagent = host?.superagent ?? null;
  const available = Boolean(superagent?.start);
  const briefing = useMemo(() => (data.loaded ? briefingOf(data) : null), [data]);
  const { inbox, inboxBusyId, run: runInboxItem, dismiss: dismissInboxItem } = useInboxItems({ api, superagent, available, setError, setStarted });
  const recent = useMemo(() => {
    try { return superagent?.recent?.() ?? []; } catch { return []; }
  }, [superagent, started]);
  const recentTotal = useMemo(() => {
    try { return superagent?.recentTotal?.() ?? recent.length; } catch { return recent.length; }
  }, [superagent, started, recent.length]);

  const scopes = useMemo(() => [
    { value: 'all', label: 'All system' },
    ...(data.projects ?? []).map((p) => ({ value: `p:${p.id}`, label: p.name })),
    ...(data.clients ?? []).map((c) => ({ value: `c:${c.id}`, label: c.name || c.email })),
  ], [data.projects, data.clients]);

  const scopeLabel = scopes.find((s) => s.value === scope)?.label ?? 'All system';
  const brief = (text) => superagentBrief({ scope, label: scopeLabel, text });
  /** Put a question in the composer and leave the send to the operator. */
  const ask = (question) => {
    setDraft(question);
    composer.current?.focus();
  };

  const start = async (text = draft) => {
    const content = String(text).trim();
    if (!content || !available || busy) return;
    setBusy(true); setError(null);
    try {
      const id = await superagent.start({
        brief: brief(content),
        title: superagentTitle({ scope, label: scopeLabel, ask: content }),
      });
      setStarted(id);
      setDraft('');
    } catch (e) {
      setError(e?.message ?? 'The superagent could not start.');
    } finally { setBusy(false); }
  };

  const hasDraft = draft.trim().length > 0;

  return (
    <div className="ui-workspace aw-sa">
      <UiStyles />
      <header className="aw-sa__bar">
        <div className="aw-sa__bar-title">
          <Icon name="spark" size={16} />
          <h1>Superagent</h1>
          <span className="aw-muted">Works on its own. Asks only before paid work or access changes.</span>
        </div>
        <ContinueButton recent={recent} superagent={superagent} />
      </header>

      <div className="aw-sa__scroll" aria-live="polite">
        <div className="aw-sa__col">
          <BriefingTurn briefing={briefing} open={open} ask={ask} />
          <InboxTurn inbox={inbox} superagent={superagent} available={available} busyId={inboxBusyId} onRun={runInboxItem} onDismiss={dismissInboxItem} />
          <RecentTurn recent={recent} recentTotal={recentTotal} onOpen={(id) => superagent.open(id)} />
          <UnavailableEmpty available={available} />
          <AbilitiesPanel />
          {error ? <p className="aw-callout" role="alert">{error}</p> : null}
          <StartedNote started={started} host={host} />
        </div>
      </div>

      <SuperagentDock composerRef={composer} draft={draft} setDraft={setDraft} busy={busy} available={available} hasDraft={hasDraft} scope={scope} setScope={setScope} scopes={scopes} onStart={start} ask={ask} />
    </div>
  );
}
