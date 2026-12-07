/* One ticket: the thread and the agent's runs in the middle, its properties on the right. */
import { useEffect, useMemo, useRef, useState } from 'react';
import { ACCEPT, checkPicked, sizeText } from '../../../src/lib/attachments.js';
import { isEnglish, localeInfo } from '../../../src/lib/locales.js';
import { useAdmin, useMeter, useTicket } from './store.js';
import { AskSuperagentButton } from './superagent-ask.jsx';
import {
  ATTENTION,
  AGENTS,
  MINE_LABEL,
  PRIORITIES,
  RUN_AGAIN,
  agentOptions,
  STATUSES,
  STATUS_LABEL,
  ago,
  billOf,
  clientWaiting,
  clock,
  errorText,
  listOf,
  money,
  predict,
  usd,
  when,
} from './format.js';
import { Button, Chips, Dot, ErrorNote, Field, Modal, Resizer, Segmented, Skeleton, StatusPill, Tag, cx } from './ui.jsx';
import { RecordedEvidence, ReviewButton } from './review.jsx';
import { createSubmission } from './submit-state.js';
import { sortedRuns } from './run-evidence.js';
import { createStepRequest } from './request-state.js';
import { MentionRecipients } from './mention-recipients.jsx';
import { createMentionDelivery } from './mention-delivery.js';
import { assistantBadge, assistantBadgeTitle } from './ticket-assistant.mjs';
import { SendBackDialog } from './send-back.jsx';
import { ProjectPicker } from './project-picker.jsx';

/** The obvious next moves for each status; anything else is in the Status select. */
const PRIMARY = {
  new: [
    ['approved', 'Approve', 'primary'],
    ['declined', 'Decline', 'ghost'],
  ],
  approved: [['new', 'Hold', 'ghost']],
  review: [
    ['done', 'Mark done', 'primary'],
    ['approved', RUN_AGAIN, 'ghost'],
  ],
  done: [['approved', RUN_AGAIN, 'ghost']],
  declined: [['new', 'Reopen', 'ghost']],
};

/**
 * The ticket page. `details` is the right-hand column: the workbench shows it
 * beside the thread, and a host with a narrow conversation gives it a tab of
 * its own instead — the status moves then move up into the header, because
 * that column is where they lived.
 */
export function TicketView({ id, active, details = true, chrome = true, thread = true }) {
  const { api } = useAdmin();
  const [data, reload] = useTicket(api, id);
  const { ticket, runs, land, error, loading } = data;
  const meter = useMeter(api, ticket, active);
  // The waiting banner's Reply button aims the composer: reply mode, then focus.
  const [replyAt, setReplyAt] = useState(0);
  if (loading && !ticket) return <Skeleton variant="ticket" label={`Loading #${id}…`} />;
  if (!ticket) {
    return (
      <div className="aw-view">
        <ErrorNote error={error} onRetry={reload} />
      </div>
    );
  }
  return (
    <div className={cx('aw-ticket', !details && 'aw-ticket--solo')}>
      {details ? (
        <Resizer host=".aw-ticket" cssVar="--aw-details-w" def={300} min={200} max={640} invert storage="aw.details.w" className="aw-resize--details" />
      ) : null}
      <TicketMain data={data} meter={meter} chrome={chrome} thread={thread} details={details} reload={reload} replyAt={replyAt} onReply={() => setReplyAt(Date.now())} />
      <AsideDetails ticket={ticket} runs={runs} land={land} meter={meter} reload={reload} messages={data.messages} details={details} thread={thread} />
    </div>
  );
}

/** The right-hand details column, when this layout gives it one. */
function AsideDetails({ ticket, runs, land, meter, reload, messages, details, thread }) {
  if (!details || !thread) return null;
  return <TicketDetails ticket={ticket} runs={runs} land={land} meter={meter} reload={reload} messages={messages} />;
}

/** The middle column: banners, head, review and evidence, then the thread. */
function TicketMain({ data, meter, chrome, thread, details, reload, replyAt, onReply }) {
  const { ticket, messages, runs, review, screenshots, land, error, fetchedAt } = data;
  return (
    <div className="aw-ticket__main">
      <TicketBanners ticket={ticket} error={error} fetchedAt={fetchedAt} reload={reload} />
      <TicketHeader ticket={ticket} chrome={chrome} thread={thread} details={details} runs={runs} land={land} messages={messages} reload={reload} onReply={onReply} />
      {thread ? null : (
        // The thread already lives in the host's chat; this is the ticket's controls.
        <TicketDetails ticket={ticket} runs={runs} land={land} meter={meter} reload={reload} messages={messages} page />
      )}
      <ReviewCard
        review={review}
        ticket={ticket}
        runs={runs}
        latestRunId={sortedRuns(runs)[0]?.id}
        screenshots={reviewScreenshots(screenshots, review)}
      />
      <RunsEvidence runs={runs} screenshots={screenshots} review={review} />
      {thread ? <TicketThread ticket={ticket} messages={messages} runs={runs} reload={reload} replyAt={replyAt} /> : null}
    </div>
  );
}

function TicketThread({ ticket, messages, runs, reload, replyAt }) {
  return (
    <>
      <Timeline key={`timeline-${ticket.id}`} ticket={ticket} messages={messages} runs={runs} />
      <Composer key={ticket.id} ticket={ticket} onSent={reload} replyAt={replyAt} />
    </>
  );
}

/** Stale-data and loop-breaker warnings above the head. */
function TicketBanners({ ticket, error, fetchedAt, reload }) {
  return (
    <>
      {error ? <RefreshBanner error={error} fetchedAt={fetchedAt} reload={reload} /> : null}
      {ticket.loopBroken ? (
        <div className="aw-banner aw-banner--warn" role="alert">
          <span className="aw-banner__text">Loop breaker tripped: 2 consecutive runs failed without new input. Add guidance before running again.</span>
        </div>
      ) : null}
    </>
  );
}

function RefreshBanner({ error, fetchedAt, reload }) {
  return (
    <div className="aw-banner aw-banner--warn" role="alert">
      <span className="aw-banner__text">Refresh failed. Showing ticket evidence last fetched {fetchedAt ? new Date(fetchedAt).toLocaleString() : 'at an unknown time'}. {errorText(error)}</span> <Button size="sm" onClick={reload}>Retry refresh</Button>
    </div>
  );
}

/**
 * The ticket's head: crumbs, title, the waiting-for-reply banner and — when
 * the details column is elsewhere — the status moves.
 */
function TicketHeader({ ticket, chrome, thread, details, runs, land, messages, reload, onReply }) {
  if (!chrome && !thread && !clientWaiting(ticket)) return null;
  return (
    <header className="aw-ticket__head">
      {chrome ? <TicketCrumbs ticket={ticket} /> : null}
      {chrome ? <TicketTitle ticket={ticket} /> : null}
      <WaitingBanner ticket={ticket} thread={thread} reload={reload} onReply={onReply} />
      {details || !thread ? null : (
        <div className="aw-ticket__quick">
          <TicketActions ticket={ticket} runs={runs} land={land} reload={reload} messages={messages} />
        </div>
      )}
    </header>
  );
}

/** Who filed it, where, and when: id, project, client (or own work), opened. */
function TicketCrumbs({ ticket }) {
  const isClient = ticket.kind !== 'system';
  // Who filed it: a person in the portal, or the client's assistant over MCP.
  const via = assistantBadge(ticket);
  return (
    <div className="aw-ticket__crumbs">
      <span className="aw-mono">#{ticket.id}</span>
      <span>{ticket.project_name ?? 'no project'}</span>
      <span>
        {isClient ? <ClientMail ticket={ticket} /> : MINE_LABEL}
        {via ? <>{' '}<Tag title={assistantBadgeTitle(ticket)}>{via}</Tag></> : null}
      </span>
      <span>opened {when(ticket.created_at)}</span>
      <LocaleNote ticket={ticket} isClient={isClient} />
    </div>
  );
}

function ClientMail({ ticket }) {
  return (
    <>
      {ticket.client_name ? `${ticket.client_name} · ` : ''}
      <a className="aw-mailto" href={`mailto:${ticket.client_email}`}>
        {ticket.client_email}
      </a>
    </>
  );
}

/** The client's language, when their messages reach us machine-translated. */
function LocaleNote({ ticket, isClient }) {
  if (!isClient || !ticket.client_locale || isEnglish(ticket.client_locale)) return null;
  return (
    <span title="Their messages are machine-translated for you; your replies reach them translated.">
      writes in {localeInfo(ticket.client_locale)?.english ?? ticket.client_locale}
    </span>
  );
}

function TicketTitle({ ticket }) {
  return <h2 title={ticket.title_en ? `Original: ${ticket.title}` : undefined}>{ticket.title_en || ticket.title}</h2>;
}

/** The client wrote last; reply from the composer or mark it answered. */
function WaitingBanner({ ticket, thread, reload, onReply }) {
  const { api, act } = useAdmin();
  if (!clientWaiting(ticket)) return null;
  return (
    <div className="aw-banner aw-banner--warn">
      <Dot state="warn" /> The client wrote {ago(ticket.client_waiting_since)} ago and is waiting for an answer.
      <span className="aw-toolbar__fill" />
      {thread ? (
        <Button size="sm" onClick={onReply}>
          Reply
        </Button>
      ) : null}
      <Button
        size="sm"
        kind="ghost"
        onClick={() => act(() => api('POST', `/admin/tickets/${ticket.id}/answered`), 'Marked: no reply needed.').then(reload, () => undefined)}
      >
        No reply needed
      </Button>
    </div>
  );
}

/** The shots the reviewed run produced. */
const reviewScreenshots = (screenshots, review) =>
  screenshots.filter((shot) => review?.runId != null && String(shot.runId) === String(review.runId));

/** Older runs' evidence and diffs, folded behind a count. */
function RunsEvidence({ runs, screenshots, review }) {
  if (!runs.length) return null;
  return (
    <details className="aw-evidence-more">
      <summary>Evidence &amp; diff · {runs.length} run{runs.length === 1 ? '' : 's'}</summary>
      <RecordedEvidence runs={runs} screenshots={screenshots} review={review} />
    </details>
  );
}

/**
 * What can be done with the ticket now: its status moves, stopping the live
 * run, landing the work, reviewing it. At the top of the sticky details
 * column, so it stays in reach however far the thread scrolls.
 */
function TicketActions({ ticket, runs, land, reload, messages = null }) {
  const { setStatus } = useAdmin();
  const [sendingBack, setSendingBack] = useState(false);
  const live = runs.find((r) => r.status === 'running');
  const move = (s) => {
    // Finished work goes back with something new for the agent to act on: the
    // dialog asks for it, and the portal refuses a requeue with nothing new.
    if (s === 'approved' && (ticket.status === 'review' || ticket.status === 'done')) {
      setSendingBack(true);
      return;
    }
    return setStatus(ticket, s).then(reload);
  };
  // Land only finished work: a review, decline or abandoned run still has a
  // decision to make, and landing is what publishes.
  const canLand = Boolean(ticket.project_id) && ticket.status === 'done' && runs.length > 0;
  return (
    <div className="aw-ticket__actions">
      <StatusPill status={ticket.status} />
      <ProposedTag ticket={ticket} />
      <ApproveProposalButton ticket={ticket} reload={reload} />
      {(PRIMARY[ticket.status] ?? []).map(([s, label, kind]) => (
        <Button key={s} kind={kind} size="sm" onClick={() => void move(s)}
          title={label === RUN_AGAIN ? 'Send it back with a note on what should change. The agent resumes its last run and reads what was added since.' : undefined}>
          {label}
        </Button>
      ))}
      <StopRunButton live={live} reload={reload} />
      <LiveRunNote live={live} />
      <LandButton ticket={ticket} canLand={canLand} reload={reload} />
      <AskSuperagentButton
        scope={`t:${ticket.id}`}
        label={`#${ticket.id} ${ticket.title_en || ticket.title}`}
        ask="What is the state of this ticket, and what does it need next?"
        title="Start a conversation that can read this ticket and its runs"
      />
      <LandState land={land} canLand={canLand} />
      {sendingBack ? (
        <SendBackDialog ticket={ticket} messages={messages} runs={runs} onClose={() => setSendingBack(false)} onDone={reload} />
      ) : null}
    </div>
  );
}

/** A proposal is not real work until approved; say where it came from. */
function ProposedTag({ ticket }) {
  if (!ticket.proposed) return null;
  const parts = [ticket.proposalSource, ticket.reporterName].filter(Boolean);
  const title =
    [
      ticket.proposalSource ? `Source: ${ticket.proposalSource}` : null,
      ticket.reporterName ? `Reported by ${ticket.reporterName}` : null,
    ].filter(Boolean).join(' · ') || 'Extracted from meeting notes; not real work until approved.';
  return (
    <Tag tone="warn" title={title}>
      Proposed{parts.map((part) => ` · ${part}`)}
    </Tag>
  );
}

/** The proposed ticket's one move: approve it into real work. */
function ApproveProposalButton({ ticket, reload }) {
  const { api, act } = useAdmin();
  if (!ticket.proposed) return null;
  return (
    <Button
      kind="primary"
      size="sm"
      title="Turn this extracted proposal into real work: its proposal flag is cleared and it is approved."
      onClick={() => void act(() => api('PATCH', `/admin/tickets/${ticket.id}`, { status: 'approved', proposed: false }), `Proposal #${ticket.id} approved as work.`).then(reload, () => undefined)}
    >
      Approve proposal
    </Button>
  );
}

/** Stop the live run; it goes to review with its partial work on the branch. */
function StopRunButton({ live, reload }) {
  const { api, act, ask } = useAdmin();
  if (!live || live.cancel_requested) return null;
  return (
    <Button
      kind="danger"
      size="sm"
      onClick={() =>
        ask({
          title: 'Stop this run?',
          text: 'The agent stops now; its partial work stays on the branch.',
          confirm: 'Stop run',
          danger: true,
          run: () =>
            act(() => api('POST', `/admin/runs/${live.id}/cancel`), 'Stopping the run; it goes to review.').then(reload, () => undefined),
        })
      }
    >
      Stop run
    </Button>
  );
}

/** What the live run is doing: executor, node, elapsed. */
function LiveRunNote({ live }) {
  if (!live) return null;
  return (
    <span className="aw-running">
      <span className="aw-live" /> {live.cancel_requested ? 'stopping' : `${live.executor} on ${live.node_id ?? 'Harness'} · ${ago(live.started_at)}`}
    </span>
  );
}

/** Land on main publishes the work branch; only finished work can land. */
function LandButton({ ticket, canLand, reload }) {
  const { api, act, ask } = useAdmin();
  if (!canLand) return null;
  return (
    <Button
      size="sm"
      kind="ghost"
      title="Push this ticket's work branch onto the project's main line"
      onClick={() =>
        ask({
          title: 'Land on main?',
          text: `Pushes the work branch for #${ticket.id} onto ${ticket.project_slug ?? 'the project'}'s main line. If the project deploys from main, this publishes it. Git only accepts a fast-forward.`,
          confirm: 'Land on main',
          run: () =>
            act(() => api('POST', `/admin/tickets/${ticket.id}/land`), 'A node picks it up on its next heartbeat.').then(
              reload,
              () => undefined,
            ),
        })
      }
    >
      Land on main
    </Button>
  );
}

/** Where the land is: in flight, or the ref it last landed on. */
function LandState({ land, canLand }) {
  if (land?.requestedAt) {
    return (
      <span className="aw-running">
        <span className="aw-live" /> landing…
      </span>
    );
  }
  if (!land?.ref) return null;
  return (
    <span className="aw-muted aw-land-ref">
      {canLand ? 'last landed on' : 'landed on'} {land.ref}
      {land.sha ? ` (${String(land.sha).slice(0, 8)})` : ''}
    </span>
  );
}

/** The verdict's tone and the word its tag shows; anything else reads as a fail. */
const VERDICT = {
  pass: ['ok', 'pass'],
  attention: ['warn', 'check'],
};

/**
 * The pre-review's one screen: verdict, why, and the build it was based on.
 * The one place the work is reviewed from — its action opens Git Graph when
 * the host has it, else the newest run's recorded diff.
 */
function ReviewCard({ review, ticket, runs, latestRunId, screenshots = [] }) {
  if (ticket.status !== 'review' || !review) return null;
  const [tone, label] = VERDICT[review.verdict] ?? ['bad', 'fail'];
  const stale = review.runId != null && String(review.runId) !== String(latestRunId);
  return (
    <section className={cx('aw-prereview', `aw-prereview--${tone}`)}>
      <header>
        <Dot state={tone} />
        <strong>Pre-review · run #{review.runId ?? 'unknown'}{stale ? ' · previous run, not the latest run' : ''}</strong>
        <Tag tone={tone}>{label}</Tag>
        <span className="aw-toolbar__fill" />
        <span className="aw-muted">
          {review.model ?? 'model'} · {ago(review.createdAt)}
        </span>
      </header>
      <p className="aw-prereview__headline">{review.headline}</p>
      <ReviewPoints points={review.points} />
      <ReviewShots screenshots={screenshots} />
      <footer>
        <BuildTag buildOk={review.buildOk} />
        <span className="aw-muted">A cheap agent's read; you still decide.</span>
        <span className="aw-toolbar__fill" />
        <ReviewButton ticket={ticket} runs={runs} />
      </footer>
    </section>
  );
}

function ReviewPoints({ points }) {
  if (!points?.length) return null;
  return (
    <ul>
      {points.map((point, i) => (
        <li key={i}>{point}</li>
      ))}
    </ul>
  );
}

function ReviewShots({ screenshots }) {
  if (!screenshots.length) return null;
  return (
    <div className="aw-shots">
      {screenshots.map((shot) => (
        <figure key={`${shot.runId}-${shot.kind}`}>
          <a href={shot.url} target="_blank" rel="noreferrer">
            <img src={shot.url} alt={`Preview ${shot.kind} the change`} loading="lazy" />
          </a>
          <figcaption>{shot.kind}</figcaption>
        </figure>
      ))}
    </div>
  );
}

function BuildTag({ buildOk }) {
  if (buildOk == null) return <Tag tone="dash">build result unknown</Tag>;
  return buildOk ? <Tag tone="ok">build passed</Tag> : <Tag tone="bad">build failed</Tag>;
}

/** Messages and runs in one stream, oldest first. */
function Timeline({ ticket, messages, runs }) {
  const items = [
    ...messages.filter((m) => m.author !== 'runner').map((m) => ({ at: m.created_at, kind: 'msg', m })),
    ...runs.map((r) => ({ at: r.started_at, kind: 'run', r })),
  ];
  // A run's report is also a runner message; show it once, on the run.
  const orphanReports = messages.filter((m) => m.author === 'runner' && !runs.some((r) => r.summary && m.body.includes(r.summary.slice(0, 60))));
  for (const m of orphanReports) items.push({ at: m.created_at, kind: 'msg', m });
  // Same second: messages before runs, then in the order they were written.
  const rank = (x) => (x.kind === 'msg' ? 0 : 1);
  const seq = (x) => (x.kind === 'msg' ? x.m.id : x.r.id);
  items.sort((a, b) => a.at - b.at || rank(a) - rank(b) || seq(a) - seq(b));
  const latest = items[items.length - 1];
  return (
    <ol className="aw-timeline">
      {items.map((item) =>
        item.kind === 'run' ? (
          <RunCard key={`r${item.r.id}`} run={item.r} latest={item === latest} />
        ) : item.m.author === 'system' ? (
          <li key={`m${item.m.id}`} className="aw-event">
            <span>{item.m.body}</span>
            <time>{when(item.m.created_at)}</time>
          </li>
        ) : (
          <Message key={`m${item.m.id}`} ticket={ticket} m={item.m} latest={item === latest} />
        ),
      )}
    </ol>
  );
}

/** Long enough that it should start folded: about six lines or more. */
const isLong = (text) => (text ?? '').length > 320 || (text ?? '').split('\n').length > 6;

/**
 * Fold state for a long message or report. Long ones start folded, except the
 * newest item, which is usually the one being read. A click that ends a text
 * selection does not toggle.
 */
function useFold(text, latest) {
  const long = isLong(text);
  const [open, setOpen] = useState(!long || latest);
  const toggle = () => {
    if (!long || window.getSelection?.()?.toString()) return;
    setOpen((o) => !o);
  };
  return { long, open, toggle };
}

function FoldChevron({ fold }) {
  if (!fold.long) return null;
  return (
    <button
      type="button"
      className={cx('aw-fold__chev', fold.open && 'is-open')}
      aria-expanded={fold.open}
      aria-label={fold.open ? 'Fold' : 'Unfold'}
      onClick={(e) => {
        e.stopPropagation();
        fold.toggle();
      }}
    >
      ▸
    </button>
  );
}

function FoldMore({ fold, text }) {
  if (!fold.long) return null;
  const lines = (text ?? '').split('\n').length;
  return (
    <button type="button" className="aw-link aw-fold__more" onClick={fold.toggle}>
      {fold.open ? 'Show less' : `Show all${lines > 6 ? ` (${lines} lines)` : ''}`}
    </button>
  );
}

/** One message. Long ones fold; click the header to toggle. */
function Message({ ticket, m, latest }) {
  const [original, setOriginal] = useState(false);
  const [ruleOpen, setRuleOpen] = useState(false);
  const translated = m.original !== undefined;
  const body = translated && original ? m.original : m.body;
  const fold = useFold(body, latest);
  return (
    <li className={cx('aw-msg', `aw-msg--${m.author}`, m.internal === 1 && 'is-private')}>
      <header className={cx(fold.long && 'aw-fold')} onClick={fold.toggle}>
        <FoldChevron fold={fold} />
        <MessageAuthor ticket={ticket} m={m} />
        <MessageTags m={m} />
        <TranslatedToggle m={m} translated={translated} original={original} onToggle={() => setOriginal((o) => !o)} />
        <time>{when(m.created_at)}</time>
      </header>
      <MessageBody ticket={ticket} m={m} body={body} fold={fold} onRule={() => setRuleOpen(true)} />
      {ruleOpen ? <HouseRuleModal ticket={ticket} source={m.body ?? ''} onClose={() => setRuleOpen(false)} /> : null}
    </li>
  );
}

/** The message under its header: body, judge note, files, the house-rule move. */
function MessageBody({ ticket, m, body, fold, onRule }) {
  return (
    <>
      {body ? <div className={cx('aw-msg__body', fold.long && !fold.open && 'is-clipped')}>{body}</div> : null}
      {m.judgeHeld && m.judgeNote ? <p className="aw-muted">Judge: {m.judgeNote}</p> : null}
      {fold.long ? <FoldMore fold={fold} text={body} /> : null}
      {m.files?.length ? <FileChips ticketId={ticket.id} files={m.files} /> : null}
      <HouseRuleButton ticket={ticket} m={m} onOpen={onRule} />
    </>
  );
}

/** Who wrote the message, in the reader's words. */
function MessageAuthor({ ticket, m }) {
  return <strong>{m.author === 'ali' ? 'You' : m.author === 'client' ? ticket.client_name ?? ticket.client_email ?? 'Client' : m.author}</strong>;
}

/** The header's marks: private, emailed, the client's vote, a judge hold. */
function MessageTags({ m }) {
  return (
    <>
      {m.internal === 1 ? <Tag tone="warn">private · agent reads it</Tag> : m.author === 'ali' ? <Tag tone="client">emailed</Tag> : null}
      {m.feedback === 1 ? <Tag tone="ok" title="The client marked this helpful">👍</Tag> : null}
      {m.feedback === -1 ? <Tag tone="bad" title="The client marked this unhelpful">👎</Tag> : null}
      {m.judgeHeld ? <Tag tone="warn" title={m.judgeNote || 'The judge held this message back.'}>Held by Judge</Tag> : null}
    </>
  );
}

/** A machine-translated message's original-language toggle. */
function TranslatedToggle({ m, translated, original, onToggle }) {
  if (!translated) return null;
  return (
    <button
      type="button"
      className="aw-link"
      title="Machine-translated. The agents read the English."
      onClick={(e) => {
        e.stopPropagation();
        onToggle();
      }}
    >
      {original ? 'show English' : `translated from ${localeInfo(m.translatedFrom)?.english ?? m.translatedFrom ?? 'their language'} · show original`}
    </button>
  );
}

/** An unhelpful answer can become a house rule the project's runs read first. */
function HouseRuleButton({ ticket, m, onOpen }) {
  if (m.feedback !== -1 || !ticket.project_id) return null;
  return (
    <p><Button size="sm" kind="ghost" title="The client marked this unhelpful — turn it into a house rule every run on this project reads first." onClick={onOpen}>Add as House Rule</Button></p>
  );
}

/**
 * Turn an unhelpful answer into a project house rule: the project's existing
 * rules are read from the inventory, this one is appended, and one PATCH
 * writes the full list back so nothing already there is lost.
 */
function HouseRuleModal({ ticket, source, onClose }) {
  const { api, act, data } = useAdmin();
  const firstLine = (source ?? '').split('\n').map(line => line.trim()).find(Boolean) ?? '';
  const [rule, setRule] = useState(firstLine.slice(0, 240));
  const [busy, setBusy] = useState(false);
  const save = () => {
    const text = rule.trim();
    if (!text || busy) return;
    setBusy(true);
    const project = (data.projects ?? []).find(p => String(p.id) === String(ticket.project_id));
    const existing = Array.isArray(project?.houseRules) ? project.houseRules : [];
    void act(
      () => api('PATCH', `/admin/projects/${encodeURIComponent(ticket.project_id)}`, { houseRules: [...existing, text] }),
      'House rule added to the project.',
    ).then(() => onClose(), () => setBusy(false));
  };
  return (
    <Modal
      kind="create"
      title="Add as House Rule"
      subtitle="Every run on this project reads its house rules first. The existing rules stay; this one is appended."
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={busy || !rule.trim()} title={!rule.trim() ? 'Write the rule first.' : undefined} onClick={save}>
            {busy ? 'Saving…' : 'Save rule'}
          </Button>
        </>
      }
    >
      <Field label="Rule" hint="One plain-English rule, e.g. “Never quote a delivery date without a run behind it”.">
        <textarea rows={3} maxLength={500} value={rule} onChange={event => setRule(event.target.value)} />
      </Field>
    </Modal>
  );
}

/** A message's attachments. Downloadable when the host can save files. */
function FileChips({ ticketId, files: list }) {
  const { files, notify } = useAdmin();
  return (
    <ul className="aw-files">
      {list.map((f) => (
        <li key={f.id}>
          {files ? (
            <button
              type="button"
              className="aw-file"
              onClick={() =>
                files
                  .download(`/admin/tickets/${ticketId}/files/${f.id}`, f.name)
                  .then((out) => out?.path && notify(`Saved to ${out.path}`))
                  .catch((e) => notify(errorText(e), 'error'))
              }
            >
              {f.name} <span className="aw-muted">{sizeText(f.size)}</span>
            </button>
          ) : (
            <span className="aw-file" title="Open the web workbench to download">
              {f.name} <span className="aw-muted">{sizeText(f.size)}</span>
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

const STEP_POLL_MS = 3000;
const STEP_MARK = { tool: '›', text: '·', error: '!', node: '◦' };
const STEP_TIME_FORMAT =
  typeof Intl !== 'undefined'
    ? new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : null;
const formatStepTime = (at) => (STEP_TIME_FORMAT ? STEP_TIME_FORMAT.format(at * 1000) : new Date(at * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
const pageVisible = () => typeof document === 'undefined' || document.visibilityState === 'visible';

/**
 * What the agent is doing, while it does it: the node streams its tool calls,
 * messages and milestones (src/steps.ts). Shown open and polled while the run
 * is live; afterwards it folds to one line under the report, fetched on open.
 */
function RunSteps({ run, live }) {
  const { api } = useAdmin();
  const [open, setOpen] = useState(live);
  useEffect(() => { if (live) setOpen(true); }, [live]);
  const [{steps,error}, setStepsState] = useState({steps:null,error:null});
  const [retry, setRetry] = useState(0);
  const request = useMemo(() => createStepRequest(api, run.id, setStepsState), [api, run.id]);
  const listRef = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    let alive = true;
    let timer = null;
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(pull, STEP_POLL_MS);
    };
    const pull = async () => {
      if (!pageVisible()) {
        if (alive && live) schedule();
        return;
      }
      const data = await request.pull();
      // A failed live pull must not stop the polling loop.
      if (alive && (live || data?.live)) schedule();
    };
    const onVisible = () => {
      if (alive && live && pageVisible()) void pull();
    };
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
    void pull();
    return () => {
      alive = false;
      clearTimeout(timer);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
      request.invalidate();
    };
  }, [open, request, live, retry]);
  // Follow the newest step while live, unless the reader scrolled up.
  useEffect(() => {
    const el = listRef.current;
    if (live && el && el.scrollHeight - el.scrollTop - el.clientHeight < 60) el.scrollTop = el.scrollHeight;
  }, [steps, live]);
  if (!open) {
    return (
      <button type="button" className="aw-link aw-steps-toggle aw-steps-toggle--show" onClick={() => setOpen(true)}>
        Show steps
      </button>
    );
  }
  const failure = error ? <p role="alert" className="aw-error">Steps could not refresh. {errorText(error)} <Button size="sm" onClick={() => setRetry(n => n + 1)}>Retry steps</Button></p> : null;
  if (steps === null) return <>{failure}{!error ? <p className="aw-muted">Loading steps…</p> : null}</>;
  if (steps.length === 0) return <>{failure}<p className="aw-muted">{live ? 'Working… steps appear here as the agent takes them.' : 'No steps were recorded for this run.'}</p></>;
  return (
    <>
      {failure}
      <ol className="aw-steps" ref={listRef}>
        {steps.map((step) => (
          <li key={step.seq} className={`aw-step--${step.kind}`}>
            <time>{formatStepTime(step.at)}</time>
            <b className="aw-step__mark" aria-hidden="true">{STEP_MARK[step.kind] ?? '·'}</b>
            <span>{step.text}</span>
          </li>
        ))}
      </ol>
      {live ? null : (
        <button type="button" className="aw-link aw-steps-toggle" onClick={() => setOpen(false)}>
          Hide steps
        </button>
      )}
    </>
  );
}

function RunCard({ run, latest }) {
  const live = run.status === 'running';
  const summary = run.summary ?? '';
  const fold = useFold(summary, latest);
  return (
    <li className={cx('aw-run', `aw-run--${live ? 'live' : run.status}`)}>
      <header className={cx(fold.long && 'aw-fold')} onClick={fold.toggle}>
        <FoldChevron fold={fold} />
        <RunStateDot run={run} live={live} />
        <strong>Run #{run.id} · {run.executor}</strong>
        {run.model ? <span className="aw-muted">{run.model}</span> : null}
        <span className="aw-muted">on {run.node_id ?? 'the Harness'}</span>
        {run.attempt > 1 ? <Tag>attempt {run.attempt}</Tag> : null}
        <span className="aw-toolbar__fill" />
        <RunCost run={run} />
      </header>
      <RunSteps run={run} live={live} />
      <RunReport live={live} summary={summary} fold={fold} />
      <footer>
        {fold.long ? <FoldMore fold={fold} text={summary} /> : null}
        {run.diff_stat ? <code className="aw-muted">{run.diff_stat.split('\n').pop()}</code> : null}
        <RunShareTag run={run} />
        <ConversationButton run={run} />
      </footer>
    </li>
  );
}

/** Live pulse, else the finished run's verdict dot. */
function RunStateDot({ run, live }) {
  if (live) return <span className="aw-live" />;
  return <Dot state={run.status === 'ok' ? 'ok' : 'bad'} />;
}

/** What the run cost, and how long it took or has been going. */
function RunCost({ run }) {
  return (
    <span className="aw-muted">
      {usd(run.cost_micro_usd)} · {run.finished_at ? `${Math.max(1, Math.round((run.finished_at - run.started_at) / 60))}m` : `running ${ago(run.started_at)}`}
    </span>
  );
}

/** The run's report, or a placeholder while it works. */
function RunReport({ live, summary, fold }) {
  if (summary) {
    return (
      <div className={cx('aw-run__summary', fold.long && !fold.open && 'is-clipped')}>
        {summary}
      </div>
    );
  }
  if (!live) return null;
  return <p className="aw-muted">Working… the report appears here when it finishes.</p>;
}

/** Where the run's work branch ended up: pushed, bundled, or only on its node. */
function RunShareTag({ run }) {
  if (run.shared_to === 'origin') {
    return <Tag tone="ok" title="The next run starts from it on any node">pushed · {run.shared_ref}</Tag>;
  }
  if (run.shared_to === 'bundle') {
    return <Tag tone="ok" title="Saved in the portal; the next run starts from it on any node">shared as bundle</Tag>;
  }
  if (!run.branch) return null;
  return <Tag tone="dash" title="Not pushed: only that node has it">{run.branch} · only on {run.node_id ?? 'the node'}</Tag>;
}

/**
 * Open a `dsh` run's Harness session in the conversation view. The Harness
 * only (it publishes `host.conversation`): the Host finds the session on this
 * machine or imports the log the run's node uploaded, and says why when it
 * can do neither.
 */
function ConversationButton({ run }) {
  const { host } = useAdmin();
  const [state, setState] = useState({ busy: false, error: null });
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const conversation = host?.conversation;
  if (!run.session_id || !conversation?.available()) return null;
  const open = async () => {
    setState({ busy: true, error: null });
    try {
      await conversation.open({ runId: run.id, sessionId: run.session_id, sessionDir: run.session_dir });
      if (alive.current) setState({ busy: false, error: null });
    } catch (error) {
      if (alive.current) setState({ busy: false, error: errorText(error) });
    }
  };
  return (
    <>
      <button
        type="button"
        className="aw-link"
        disabled={state.busy}
        title="Open this run's Harness session in the conversation view"
        onClick={() => void open()}
      >
        {state.busy ? 'Opening conversation…' : 'Open conversation'}
      </button>
      {state.error ? <span className="aw-warn">{state.error}</span> : null}
    </>
  );
}

/** Three rows when empty, growing with the text up to twelve, then scrolling. */
function useAutosize(ref, text) {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    const style = getComputedStyle(el);
    const line = parseFloat(style.lineHeight) || 18;
    const frame = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
    const max = line * 12 + frame;
    el.style.height = `${Math.min(el.scrollHeight, max)}px`;
    el.style.overflowY = el.scrollHeight > max ? 'auto' : 'hidden';
  }, [ref, text]);
}

/** A message with attachments goes up as a form; without them it is JSON. */
function saveMessage({ api, host, ticketId, body, internal, picked }) {
  if (!picked.length) return api('POST', `/admin/tickets/${ticketId}/messages`, { body, internal });
  const form = new FormData();
  form.append('body', body);
  form.append('internal', String(internal));
  for (const file of picked) form.append('files', file);
  return host.upload(`/admin/tickets/${ticketId}/messages`, form);
}

/** What a mention delivery reported back, per recipient. */
const DELIVERY_LABEL = {
  sent: 'Email sent',
  failed: 'Email could not be sent',
  sending: 'Delivery status unknown',
  cancelled: 'Notification cancelled',
};

function MentionStatus({ job, onCheck }) {
  return (
    <div role="status" className="aw-muted">
      {mentionStatusLine(job)}
      <MentionCheck job={job} onCheck={onCheck} />
      <MentionDetails job={job} />
    </div>
  );
}

function mentionStatusLine(job) {
  if (job.status === 'checking') return `Notifying ${job.count}…`;
  if (job.error) return `Notified ${job.count} · status unknown`;
  return `Notified ${job.count}${job.result?.ok ? '' : ' · some not confirmed'}`;
}

function MentionCheck({ job, onCheck }) {
  if (job.status === 'checking' || (!job.error && job.result?.ok)) return null;
  return <Button size="sm" onClick={() => void onCheck(job)}>Check notification status</Button>;
}

function MentionDetails({ job }) {
  const deliveries = job.result?.deliveries;
  if (!deliveries?.length) return null;
  return (
    <details className="aw-notified">
      <summary>Details</summary>
      <p>Message #{job.messageId ?? 'unknown'} saved.</p>
      {deliveries.map((delivery) => (
        <p key={delivery.userId}>Recipient #{delivery.userId}: {DELIVERY_LABEL[delivery.status] ?? 'Delivery pending'}.</p>
      ))}
    </details>
  );
}

/** The send's failure, and the retry when the message saved but the queue did not. */
function SendStatus({ error, pendingQueue, busy, onRetry }) {
  return (
    <>
      {error ? (
        <p role="alert" className="aw-error">{pendingQueue ? 'Message saved. Queue failed; retry queues only, without another message. ' : 'Message was not saved. '}{errorText(error)}</p>
      ) : null}
      {pendingQueue ? <Button disabled={busy} onClick={onRetry}>{busy ? 'Queuing…' : 'Retry queue only'}</Button> : null}
    </>
  );
}

/** Attachments: the hidden input, the attach link with its picks, and clear. */
function AttachPicker({ host, busy, picked, setPicked, picker }) {
  const { notify } = useAdmin();
  if (!host?.upload) return null;
  const clear = () => {
    setPicked([]);
    if (picker.current) picker.current.value = '';
  };
  return (
    <>
      <input
        ref={picker}
        type="file"
        disabled={busy}
        multiple
        accept={ACCEPT}
        hidden
        onChange={(e) => {
          const list = [...(e.target.files ?? [])];
          const problem = checkPicked(list);
          if (problem) {
            notify(problem, 'error');
            e.target.value = '';
            return;
          }
          setPicked(list);
        }}
      />
      <button type="button" className="aw-link" disabled={busy} onClick={() => picker.current?.click()}>
        {picked.length ? `${picked.length} file${picked.length > 1 ? 's' : ''}: ${picked.map((f) => f.name).join(', ')}` : 'Attach files…'}
      </button>
      {picked.length ? (
        <button type="button" className="aw-link" disabled={busy} onClick={clear}>
          clear
        </button>
      ) : null}
    </>
  );
}

function RerunButton({ note, canRerun, disabled, onSend }) {
  if (!note || !canRerun) return null;
  return <Button disabled={disabled} onClick={onSend}>Add note and run again</Button>;
}

function SendButton({ note, busy, pendingQueue, ready, onSend }) {
  return (
    <Button
      busy={busy}
      disabled={pendingQueue || !ready}
      disabledReason={pendingQueue ? 'Retry the queue first: the note is already saved.' : 'Write something first.'}
      onClick={onSend}
    >
      {note ? 'Add note' : 'Send reply…'}
    </Button>
  );
}

/** Reply to the client, or steer the agent with a private note. */
function Composer({ ticket, onSent, replyAt = 0 }) {
  const { api, ask, notify, files: host } = useAdmin();
  const isClient = ticket.kind !== 'system';
  const [mode, setMode] = useState('note');
  const [text, setText] = useState('');
  const [picked, setPicked] = useState([]);
  const [busy, setBusy] = useState(false);
  const [sendError, setSendError] = useState(null);
  const submission = useRef(createSubmission());
  const [recipientUserIds, setRecipientUserIds] = useState([]);
  const [mentionJobs, setMentionJobs] = useState([]);
  const [mentionVersion, setMentionVersion] = useState(0);
  const picker = useRef(null);
  const body = useRef(null);
  const note = mode === 'note' || !isClient;
  const canRerun = ['review', 'done', 'approved', 'new'].includes(ticket.status);
  const ready = Boolean(text.trim() || picked.length);
  // The waiting banner's Reply button aims this composer.
  useEffect(() => {
    if (!replyAt) return;
    setMode('reply');
    body.current?.focus();
  }, [replyAt]);
  useAutosize(body, text);

  const checkMention = async (job, saved) => {
    setMentionJobs(previous => previous.map(value => value.key === job.key ? {...value,status:'checking'} : value));
    try {
      const result = await job.deliver(saved);
      setMentionJobs(previous => previous.map(value => value.key === job.key ? {...value,status:'complete',result,error:null} : value));
    } catch (error) {
      setMentionJobs(previous => previous.map(value => value.key === job.key ? {...value,status:'failed',error} : value));
    }
  };
  const queueMentionJob = (saved) => {
    const job = {key:globalThis.crypto.randomUUID(),messageId:saved?.messageId,count:recipientUserIds.length,deliver:createMentionDelivery({api,projectId:ticket.project_id,ticketId:ticket.id,recipientUserIds}),status:'checking'};
    setMentionJobs(previous => [...previous,job]);
    void checkMention(job,saved);
  };
  const send = async (rerun) => {
    if (submission.current.busy || submission.current.pendingQueue) return;
    const bodyText = text.trim();
    if (!bodyText && !picked.length) return;
    const save = () => saveMessage({ api, host, ticketId: ticket.id, body: bodyText, internal: note, picked });
    const go = async () => {
      if (submission.current.busy || submission.current.pendingQueue) return;
      setBusy(true); setSendError(null);
      try {
        await submission.current.run({save,
          queue: rerun && ticket.status !== 'approved' ? () => api('PATCH', `/admin/tickets/${ticket.id}`, {status:'approved'}) : null,
          onSaved: saved => {
            setText(''); setPicked([]); if (picker.current) picker.current.value = ''; void onSent();
            if (recipientUserIds.length) queueMentionJob(saved);
            setRecipientUserIds([]); setMentionVersion(value => value + 1);
          },
        });
        notify(rerun ? 'Note saved; agent queued.' : note ? 'Note saved.' : 'Reply sent.');
        void onSent();
      } catch (error) { setSendError(error); }
      finally { setBusy(false); }
    };
    if (!note) ask({title:'Email the client?',text:`${ticket.client_email} receives this reply.`,confirm:'Send reply',run:go});
    else await go();
  };
  const retryQueue = async () => {
    if (submission.current.busy) return;
    setBusy(true); setSendError(null);
    try { await submission.current.retryQueue(); notify('Agent queued.'); void onSent(); }
    catch (error) { setSendError(error); }
    finally { setBusy(false); }
  };

  return (
    <div className={cx('aw-composer', note && 'is-note')}>
      <div className="aw-composer__head">
        {isClient ? (
          <Segmented
            value={mode}
            disabled={busy}
            options={[
              { value: 'note', label: 'Private note' },
              { value: 'reply', label: 'Reply to client' },
            ]}
            onChange={setMode}
          />
        ) : (
          <strong>Note for the agent</strong>
        )}
        <span className="aw-muted">{note ? 'Only you and the agent see this. It is trusted guidance on the next run.' : 'Emailed to the client.'}</span>
      </div>
      <textarea
        ref={body}
        rows={3}
        value={text}
        disabled={busy}
        placeholder={note ? 'Steer the agent: what to change, what to avoid, how to check…' : 'Write to the client…'}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => { if (!e.nativeEvent?.isComposing && (e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); void send(false); } }}
      />
      <MentionRecipients key={mentionVersion} api={api} projectId={ticket.project_id} onChange={setRecipientUserIds} disabled={busy} internal={note} />
      {mentionJobs.map(job => <MentionStatus key={job.key} job={job} onCheck={checkMention} />)}
      <SendStatus error={sendError} pendingQueue={submission.current.pendingQueue} busy={busy} onRetry={retryQueue} />
      <div className="aw-composer__foot">
        <AttachPicker host={host} busy={busy} picked={picked} setPicked={setPicked} picker={picker} />
        <span className="aw-faint">⌘↵ to send</span>
        <span className="aw-toolbar__fill" />
        <RerunButton note={note} canRerun={canRerun} disabled={busy || submission.current.pendingQueue || !ready} onSend={() => void send(true)} />
        <SendButton note={note} busy={busy} pendingQueue={submission.current.pendingQueue} ready={ready} onSend={() => void send(false)} />
      </div>
    </div>
  );
}

/** Properties, cost, routing and runs. Each control saves on change. */
/**
 * The project's hosted site, where Ali checks the work: the preview a run
 * deployed, what is live, and the button that makes the preview live.
 */
export function SitePanel({ project }) {
  const sites = project?.sites ?? (project?.site ? [project.site] : []);
  if (!sites.length) return null;
  return (
    <section className="aw-site" aria-label="Sites">
      {sites.map((site) => (
        <AdminSite key={site.id} project={project} site={site} />
      ))}
    </section>
  );
}

function AdminSite({ project, site }) {
  const placeholder = site.previewDeploy === 'placeholder';
  const unpublished = site.previewDeploy && site.previewDeploy !== site.productionDeploy;
  return (
    <div className="aw-site__one">
      <span className="aw-field__label">
        Site · {site.name || project.name} · {site.state} · {site.host === 'cloudflare' ? 'Cloudflare' : 'malipetek.online'}
      </span>
      {site.cloudflare?.error ? <p className="aw-warn">Cloudflare: {site.cloudflare.error}</p> : null}
      {site.state !== 'ready' ? (
        <p className="aw-muted">{site.error ?? 'Being set up: the repo and a first page are on their way.'}</p>
      ) : (
        <ReadySite project={project} site={site} placeholder={placeholder} unpublished={unpublished} />
      )}
    </div>
  );
}

/** A ready site's links, its deploy state, and its three moves. */
function ReadySite({ project, site, placeholder, unpublished }) {
  return (
    <>
      <p className="aw-site__links">
        <a href={site.previewUrl} target="_blank" rel="noreferrer">
          Preview ↗
        </a>
        <a href={site.productionUrl} target="_blank" rel="noreferrer">
          Live ↗
        </a>
      </p>
      <PreviewState placeholder={placeholder} unpublished={unpublished} />
      {site.rebuildRequestedAt ? <p className="aw-muted">Rebuild asked for: a node builds it on its next beat.</p> : null}
      {site.rebuildError ? <p className="aw-warn">Last rebuild failed: {site.rebuildError}</p> : null}
      <RebuildButton project={project} site={site} />
      <PublishButton project={project} site={site} show={unpublished && !placeholder} />
      <DeleteSiteButton project={project} site={site} />
    </>
  );
}

/** Whether the preview matches live, and when it does not, why. */
function PreviewState({ placeholder, unpublished }) {
  const text = placeholder
    ? 'The preview is still the placeholder: no run has deployed a build yet.'
    : unpublished
      ? 'The preview has changes that are not live.'
      : 'Live matches the preview.';
  return <p className={placeholder || unpublished ? 'aw-warn' : 'aw-muted'}>{text}</p>;
}

function RebuildButton({ project, site }) {
  const { api, act, reload } = useAdmin();
  return (
    <Button
      size="sm"
      disabled={Boolean(site.rebuildRequestedAt)}
      disabledReason="A rebuild is already queued; a node takes it on its next beat."
      title="Build the preview branch as it is and deploy it, without an agent run"
      onClick={() =>
        void act(
          () => api('POST', `/admin/projects/${project.id}/site/rebuild`, { siteId: site.id }),
          'A node rebuilds the preview on its next beat.',
        ).then(reload, () => undefined)
      }
    >
      Rebuild preview
    </Button>
  );
}

function PublishButton({ project, site, show }) {
  const { api, act, ask, reload } = useAdmin();
  if (!show) return null;
  return (
    <Button
      size="sm"
      onClick={() =>
        ask({
          title: 'Publish the preview?',
          text: `${site.productionUrl} will show exactly what ${site.previewUrl} shows now. You can roll back from the project's deploys.`,
          confirm: 'Publish',
          run: () =>
            act(
              () => api('POST', `/admin/projects/${project.id}/site/publish`, { siteId: site.id }),
              'Published.',
            ).then(reload, () => undefined),
        })
      }
    >
      Publish to live
    </Button>
  );
}

function DeleteSiteButton({ project, site }) {
  const { api, act, ask, reload } = useAdmin();
  return (
    <Button
      size="sm"
      kind="ghost"
      onClick={() =>
        ask({
          title: `Delete ${site.name || project.name}?`,
          text: 'Its address and deploy history stop working. The project’s code and requests stay.',
          confirm: 'Delete site',
          danger: true,
          run: () =>
            act(
              () => api('DELETE', `/admin/projects/${project.id}/site`, { siteId: site.id }),
              'Site deleted.',
            ).then(reload, () => undefined),
        })
      }
    >
      Delete site
    </Button>
  );
}

/**
 * The work packet: why this ticket exists, what done looks like, the
 * protected areas the run never touches, and the outcome it steers to.
 * Editing writes all four parts at once; empty everywhere clears it.
 */
/** A protected area as one line: `path — note`, or just the path. */
const areaLine = (a) => (typeof a === 'string' ? a : [a?.path, a?.note].filter(Boolean).join(' — '));
const textLines = (text) => text.split('\n').map((l) => l.trim()).filter(Boolean);

/** What the form fields parse back into; empty everywhere clears the packet. */
function packetFromFields({ why, checks, areas, outcome }) {
  const doneChecks = textLines(checks);
  const protectedAreas = textLines(areas).map((line) => {
    const [path, ...rest] = line.split(' — ');
    const note = rest.join(' — ').trim();
    return note ? { path: path.trim(), note } : path.trim();
  });
  const whyText = why.trim();
  const outcomeText = outcome.trim();
  return whyText || outcomeText || doneChecks.length || protectedAreas.length
    ? { why: whyText, doneChecks, protectedAreas, outcome: outcomeText }
    : null;
}

/** The packet's four fields, edited together and written back at once. */
function WorkPacketForm({ fields, onField }) {
  return (
    <>
      <Field label="Why">
        <textarea rows={2} value={fields.why} placeholder="Why this work exists" onChange={(e) => onField('why', e.target.value)} />
      </Field>
      <Field label="What done looks like" hint="One check per line.">
        <textarea rows={3} value={fields.checks} placeholder="The checkout flow passes its tests" onChange={(e) => onField('checks', e.target.value)} />
      </Field>
      <Field label="Protected areas" hint="One per line: a path, optionally followed by “ — note”.">
        <textarea rows={3} value={fields.areas} placeholder="src/checkout — Requires senior review" onChange={(e) => onField('areas', e.target.value)} />
      </Field>
      <Field label="Outcome">
        <textarea rows={2} value={fields.outcome} placeholder="What the world looks like when this lands" onChange={(e) => onField('outcome', e.target.value)} />
      </Field>
    </>
  );
}

function PacketLines({ items, line = (x) => x }) {
  if (!items.length) return '—';
  return (
    <ul>
      {items.map((item, i) => <li key={i}>{line(item)}</li>)}
    </ul>
  );
}

/** The packet as the run sees it: why, done checks, protected areas, outcome. */
function WorkPacketView({ packet }) {
  return (
    <dl className="aw-workpacket__parts">
      <dt>Why</dt>
      <dd>{packet.why || '—'}</dd>
      <dt>What done looks like</dt>
      <dd><PacketLines items={listOf(packet.doneChecks)} /></dd>
      <dt>Protected areas</dt>
      <dd><PacketLines items={listOf(packet.protectedAreas)} line={areaLine} /></dd>
      <dt>Outcome</dt>
      <dd>{packet.outcome || '—'}</dd>
    </dl>
  );
}

function WorkPacketCard({ ticket, reload }) {
  const { api, act } = useAdmin();
  const packet = ticket.workPacket || null;
  const [fields, setFields] = useState(null);
  const editing = fields !== null;
  const onField = (key, value) => setFields((f) => ({ ...f, [key]: value }));
  const startEdit = () => {
    setFields({
      why: packet?.why ?? '',
      checks: listOf(packet?.doneChecks).join('\n'),
      areas: listOf(packet?.protectedAreas).map(areaLine).join('\n'),
      outcome: packet?.outcome ?? '',
    });
  };
  const save = () => {
    const workPacket = packetFromFields(fields);
    void act(() => api('PATCH', `/admin/tickets/${ticket.id}`, { workPacket }), workPacket ? 'Work packet saved.' : 'Work packet cleared.')
      .then(() => { setFields(null); reload(); }, () => undefined);
  };
  return (
    <section className="aw-workpacket" aria-label="Work packet">
      <div className="aw-row-h">
        <span className="aw-field__label">Work packet</span>
        {packet && !editing ? <Tag>set</Tag> : null}
        <span className="aw-toolbar__fill" />
        {editing ? (
          <>
            <Button size="sm" kind="ghost" onClick={() => setFields(null)}>Cancel</Button>
            <Button size="sm" kind="primary" onClick={save}>Save</Button>
          </>
        ) : (
          <Button size="sm" kind="ghost" onClick={startEdit}>{packet ? 'Edit' : 'Add'}</Button>
        )}
      </div>
      {editing ? (
        <WorkPacketForm fields={fields} onField={onField} />
      ) : packet ? (
        <WorkPacketView packet={packet} />
      ) : (
        <p className="aw-muted">No work packet yet — why this exists, what done looks like, the protected areas, and the outcome the next run steers to.</p>
      )}
    </section>
  );
}

export function TicketDetails({ ticket, runs, land, meter, reload, messages = null, page = false }) {
  const { api, act } = useAdmin();
  const [fixing, setFixing] = useState(false);
  const patch = (body, done) => act(() => api('PATCH', `/admin/tickets/${ticket.id}`, body), done).then(reload, () => undefined);
  const price = billOf({ humanSeconds: meter.seconds, aiMicroUsd: ticket.ai_micro_usd ?? 0, firstPreview: Boolean(ticket.first_preview) });
  return (
    <aside className={cx('aw-details', page && 'aw-details--page')} aria-label="Details">
      <TicketActions ticket={ticket} runs={runs} land={land} reload={reload} messages={messages} />
      <WorkPacketCard ticket={ticket} reload={reload} />
      <ProjectSiteFields ticket={ticket} patch={patch} />
      <Field label="Priority">
        <Segmented value={ticket.priority ?? 0} options={PRIORITIES} onChange={(v) => void patch({ priority: v }, 'Priority saved.')} />
      </Field>
      <AgentField ticket={ticket} patch={patch} />
      <RoutingNote ticket={ticket} />
      <TicketMore ticket={ticket} meter={meter} price={price} patch={patch} reload={reload} onFix={() => setFixing(true)} />
      {fixing ? (
        <TimeModal
          seconds={meter.seconds}
          onClose={() => setFixing(false)}
          onSave={(humanSeconds) => {
            setFixing(false);
            void patch({ humanSeconds }, 'Time corrected.');
          }}
        />
      ) : null}
    </aside>
  );
}

/** Where the work lands: the project it belongs to, the site it deploys to. */
function ProjectSiteFields({ ticket, patch }) {
  const { data } = useAdmin();
  const isClient = ticket.kind !== 'system';
  const sites = data.projects.find((p) => p.id === ticket.project_id)?.sites ?? [];
  return (
    <div className="aw-details__pair">
      <Field label="Project">
        <ProjectPicker
          projects={data.projects}
          value={ticket.project_id ?? null}
          clientEmail={isClient ? ticket.client_email : null}
          onChange={(projectId) => void patch({ projectId }, 'Project saved.')}
        />
      </Field>
      <Field label="Site">
        <select value={ticket.site_id ?? ''} onChange={(e) => void patch({ siteId: e.target.value || null }, 'Site saved.')}>
          <option value="">Main site</option>
          {sites.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name || s.slug}
            </option>
          ))}
        </select>
      </Field>
    </div>
  );
}

/** Which executor takes the run; the current one's hint sits under the pick. */
function AgentField({ ticket, patch }) {
  return (
    <Field label="Agent" hint={agentOptions(ticket.executor).find((a) => a.value === (ticket.executor ?? null))?.hint}>
      <select
        value={ticket.executor ?? ''}
        onChange={(e) => {
          const v = e.target.value || null;
          void patch({ executor: v }, `Agent: ${AGENTS.find((a) => a.value === v)?.label ?? v ?? 'auto'}.`);
        }}
      >
        {agentOptions(ticket.executor).map((a) => (
          <option key={String(a.value)} value={a.value ?? ''} title={a.hint}>
            {a.label}
          </option>
        ))}
      </select>
    </Field>
  );
}

/** Where the queue would run it, while the ticket is waiting to run. */
function RoutingNote({ ticket }) {
  const { data } = useAdmin();
  if (!['approved', 'new'].includes(ticket.status)) return null;
  const queued = data.queue.find((q) => q.id === ticket.id);
  const where = predict(data.nodes, { slug: ticket.project_slug, requires: listOf(ticket.requires), executor: ticket.executor, kind: ticket.kind });
  const stuck = queued && !queued.eligible.length;
  return (
    <p className={`aw-predict aw-predict--${stuck ? 'bad' : where.state}`}>
      <Dot state={stuck ? 'bad' : where.state} /> {queued?.reason ?? where.text}
    </p>
  );
}

/** The rare controls, folded away: the everyday loop is status, agent and priority. */
function TicketMore({ ticket, meter, price, patch, reload, onFix }) {
  const { data, setStatus } = useAdmin();
  const isClient = ticket.kind !== 'system';
  const caps = data.catalog?.capabilities ?? [];
  return (
    <details className="aw-details__more">
      <summary>More</summary>
      <Field label="Change status">
        <select value={ticket.status} onChange={(e) => void setStatus(ticket, e.target.value).then(reload)}>
          {/* Approving is its own button, with its own confirmation. */}
          {STATUSES.filter((s) => s !== 'approved' || ticket.status === 'approved').map((s) => (
            <option key={s} value={s}>
              {STATUS_LABEL[s]}
            </option>
          ))}
        </select>
      </Field>
      <SitePanel project={data.projects.find((p) => p.id === ticket.project_id)} />
      {isClient ? (
        <>
          <Field label="Attention">
            <select value={ticket.attention} onChange={(e) => void patch({ attention: e.target.value }, 'Attention saved.')}>
              {ATTENTION.map((a) => (
                <option key={a.key} value={a.key}>
                  {a.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Budget">
            <BudgetInput cents={ticket.budget_cents} onSave={(budgetCents) => void patch({ budgetCents }, 'Budget saved.')} />
          </Field>
        </>
      ) : null}
      {caps.length ? (
        <Field label="Needs">
          <Chips value={listOf(ticket.requires)} options={caps.map((c) => ({ value: c.id, label: c.label, hint: c.hint }))} onChange={(v) => void patch({ requires: v }, 'Saved.')} />
        </Field>
      ) : null}
      <CostPanel ticket={ticket} meter={meter} price={price} onFix={onFix} />
    </details>
  );
}

/** The ticket's cost: your metered time, the AI spend, and the bill. */
function CostPanel({ ticket, meter, price, onFix }) {
  return (
    <div className="aw-cost">
      <div>
        <span className="aw-field__label">Your time</span>
        <strong>{clock(meter.seconds)}</strong>
        <small className="aw-muted">{meterState(meter)}</small>
      </div>
      <div>
        <span className="aw-field__label">AI</span>
        <strong>{usd(ticket.ai_micro_usd ?? 0)}</strong>
      </div>
      <BillCell ticket={ticket} price={price} />
      <button type="button" className="aw-link" onClick={onFix}>
        Correct time…
      </button>
    </div>
  );
}

const meterState = (meter) => (!meter.open ? 'meter closed' : meter.running ? 'meter running' : 'meter paused');

function BillCell({ ticket, price }) {
  if (ticket.first_preview) {
    return (
      <div>
        <span className="aw-field__label">First preview</span>
        <strong>on us</strong>
        <small className="aw-muted">client billed {money(0)}</small>
      </div>
    );
  }
  return (
    <div>
      <span className="aw-field__label">{ticket.price_cents != null ? 'Billed' : 'So far'}</span>
      <strong>{money(ticket.price_cents ?? price.totalCents)}</strong>
    </div>
  );
}

function BudgetInput({ cents, onSave }) {
  const [value, setValue] = useState(cents == null ? '' : String(cents / 100));
  const save = () => {
    const v = value.trim();
    const next = v === '' ? null : Math.round(Number(v) * 100);
    if (next !== null && !(next >= 0)) return;
    if (next !== cents) onSave(next);
  };
  return (
    <div className="aw-inline">
      <span className="aw-muted">$</span>
      <input inputMode="decimal" value={value} placeholder="no cap" onChange={(e) => setValue(e.target.value)} onBlur={save} onKeyDown={(e) => e.key === 'Enter' && save()} />
    </div>
  );
}

function TimeModal({ seconds, onClose, onSave }) {
  const [minutes, setMinutes] = useState(String(Math.round(seconds / 6) / 10));
  const ok = Number.isFinite(Number(minutes)) && Number(minutes) >= 0;
  return (
    <Modal kind="create"
      title="Correct your time"
      subtitle="The meter missed something, or counted a break. This replaces the total."
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={!ok} disabledReason="Enter minutes as a number, 0 or more." onClick={() => onSave(Math.round(Number(minutes) * 60))}>
            Set time
          </Button>
        </>
      }
    >
      <Field label="Minutes on this ticket">
        <input inputMode="decimal" value={minutes} onChange={(e) => setMinutes(e.target.value)} />
      </Field>
    </Modal>
  );
}
