/**
 * The ticket's detail when this session belongs to it: a run recorded the
 * session, or (`thread`) the session runs in the ticket's own chat folder.
 */
export function linkedTicketDetail(detail, ticketId, sessionId, thread = false) {
  if (typeof sessionId !== 'string' || sessionId === '' || detail?.ticket?.id !== ticketId) return null;
  if (thread) return detail;
  return Array.isArray(detail.runs) && detail.runs.some(run => run?.session_id === sessionId) ? detail : null;
}

/** One Host admin operation over the Connection route; `{ state: 'none', error }` when it cannot answer. */
export async function adminOperation(body, signal, fetcher = globalThis.fetch) {
  try {
    const response = await fetcher('/api/admin/command', {
      method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'error',
      body: JSON.stringify(body), signal,
    });
    if (response.ok) return await response.json();
    return { state: 'none', error: `http_${response.status}` };
  } catch (error) {
    return { state: 'none', error: error?.message ?? 'unavailable' };
  }
}

/**
 * The read-only briefing the operator asks for with "Brief me". A system
 * ticket (a scheduled proposal, a digest) has no client agent or ticket
 * branch, so its briefing reads the ticket alone.
 */
export function ticketBriefing(ticketId, { system = false } = {}) {
  const ask = system
    ? `Brief me on ticket #${ticketId} in a few short lines: what it proposes or reports, what it is waiting on, and what I should decide.`
    : `Brief me on ticket #${ticketId} in a few short lines: what the client asked, what their own agent changed (its work is on branch malipetek/ticket-${ticketId} in this folder's git history), and what is on the preview now.`;
  return [ask, 'Read only: change no file, run nothing that writes, and do not move the ticket. Use the admin tools and git log to read.'].join('\n');
}

/**
 * Start the chat for a ticket no local run opened, in its own folder.
 *
 * Nothing is sent to the agent: opening a ticket must not start a paid run.
 * With `docked` the host keeps the blank session in the docked chat, where
 * the ticket's activity and dock show; "Brief me" sends the briefing on
 * request. A host without docks hides a blank session, so there (only) the
 * briefing still goes out as the first turn.
 * @returns {Promise<string>} the session id.
 */
export async function startTicketThread({ sessions, cwd, title, ticketId, preset = 'workspace-write', sessionId: reuse = null, docked = false, system = false }) {
  if (typeof sessions?.create !== 'function') throw new Error('This host cannot start a conversation.');
  // A blank session already in the folder (an earlier open that never got its
  // first turn) is reused rather than left behind.
  const sessionId = reuse ?? await sessions.create({ cwd });
  const reference = sessions.retain(sessionId, { source: 'workspaceOperation' });
  try {
    await reference.ready;
    const session = reference.binding.session;
    if (preset && typeof session.command === 'function') await session.command(`/permission ${preset}`).catch(() => undefined);
    if (!docked && ticketId != null && typeof session.prompt === 'function') {
      const result = await session.prompt([{ type: 'text', text: ticketBriefing(ticketId, { system }) }], 'queue');
      if (result?.ok === false) throw new Error(result.error?.message ?? 'The conversation rejected the briefing.');
    }
    if (title && typeof session.rename === 'function') await session.rename(title).catch(() => undefined);
  } finally {
    reference.release?.();
  }
  return sessionId;
}

/** Send the read-only briefing into an open ticket chat, on the operator's request. */
export async function briefTicket({ sessions, sessionId, ticketId, system = false }) {
  if (typeof sessions?.retain !== 'function') throw new Error('This host cannot reach the conversation.');
  const reference = sessions.retain(sessionId, { source: 'workspaceOperation' });
  try {
    await reference.ready;
    const result = await reference.binding.session.prompt([{ type: 'text', text: ticketBriefing(ticketId, { system }) }], 'queue');
    if (result?.ok === false) throw new Error(result.error?.message ?? 'The conversation rejected the briefing.');
  } finally {
    reference.release?.();
  }
}

export function createTicketDetailReader({ ticketId, sessionId, api, update, thread = false }) {
  let revision = 0, disposed = false;
  return {
    async load() {
      if (disposed || !Number.isSafeInteger(ticketId) || ticketId <= 0) return;
      const current = ++revision;
      let result;
      try {
        const detail = linkedTicketDetail(await api('GET', `/admin/tickets/${ticketId}`), ticketId, sessionId, thread);
        result = { detail, error: detail ? '' : 'This session is not linked to the ticket.' };
      } catch {
        result = { detail: null, error: 'Could not load the linked ticket.' };
      }
      if (!disposed && current === revision) update(result);
    },
    dispose() { disposed = true; },
  };
}

// A mail client appends the message it answers, so a one-word reply arrives as
// "heyo" plus a paragraph of quoted history. The chat shows the reply, not the
// quote, so cut the quoted tail here; the ticket keeps the body as sent.
const QUOTE_STARTS = [
  /^On .+ wrote:?\s*$/i,
  /^.{0,300}<[^<>\s]+@[^<>\s]+>.*\bwrote:?\s*$/i,
  /^.{0,300}<[^<>\s]+@[^<>\s]+>.*(yaz\u0131ld\u0131|yazd\u0131|yazdi):?\s*$/i,
  /^\s*-{2,}\s*Original Message\s*-{2,}/i,
  /^\s*From:\s\S+@\S+\s*$/i,
  /^_{5,}\s*$/,
];
/** A mail header line, or the "wrote:" / "şunu yazdı:" line that finishes one. */
const isAttributionLine = (line) => QUOTE_STARTS.some((pattern) => pattern.test(line));
const EMAIL_HEADER = /<[^<>\s]+@[^<>\s]+>/;
const WRITES = /(wrote|yaz\u0131ld\u0131|yazd\u0131|yazdi):?\s*$/i;

export function stripQuotedReply(body) {
  if (typeof body !== 'string') return body;
  const lines = body.split(/\r?\n/);
  let cut = -1;
  for (const [index, line] of lines.entries()) {
    if (isAttributionLine(line)) { cut = index; break; }
    // Gmail wraps the attribution over two lines: "name <mail>, 26 Kas 20:50"
    // then "tarihinde şunu yazdı:". Neither line matches on its own.
    if (EMAIL_HEADER.test(line) && WRITES.test(lines[index + 1] ?? '')) { cut = index; break; }
  }
  let end = cut === -1 ? lines.length : cut;
  while (end > 0 && lines[end - 1].trim() === '') end -= 1;
  // A trailing run of "> " lines is quoted text even with no attribution line.
  let quoted = end;
  while (quoted > 0 && /^\s*>/.test(lines[quoted - 1])) quoted -= 1;
  if (quoted < end) end = quoted;
  const kept = lines.slice(0, end).join('\n').replace(/\s+$/, '');
  return kept === '' ? body.trim() : kept;
}

function parseTicketWorkPacket(ticket) {
  let raw = ticket?.workPacket ?? ticket?.work_packet ?? null;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { return null; }
  }
  if (!raw || typeof raw !== 'object') return null;
  const why = typeof raw.why === 'string' ? raw.why.trim() : '';
  const outcome = typeof raw.outcome === 'string' ? raw.outcome.trim() : '';
  const doneChecks = Array.isArray(raw.doneChecks)
    ? raw.doneChecks.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean)
    : [];
  const protectedAreas = Array.isArray(raw.protectedAreas)
    ? raw.protectedAreas
        .map((area) => (typeof area === 'string' ? area.trim() : [area?.path, area?.note].map((s) => (typeof s === 'string' ? s.trim() : '')).filter(Boolean).join(' — ')))
        .filter(Boolean)
    : [];
  if (!why && !outcome && !doneChecks.length && !protectedAreas.length) return null;
  return { why, doneChecks, protectedAreas, outcome };
}

/**
 * Full opening text for a ticket in its chat view so the operator can read the
 * entire title, reporter/source, and work packet before deciding whether to ask
 * for a briefing or approve/decline.
 */
export function ticketOpeningText(ticket) {
  if (!ticket) return '';
  const title = (typeof ticket.title_en === 'string' && ticket.title_en.trim()) || (typeof ticket.title === 'string' && ticket.title.trim()) || '';
  const originalTitle = typeof ticket.title === 'string' ? ticket.title.trim() : '';
  const headerLines = [title ? `Ticket #${ticket.id} — ${title}` : `Ticket #${ticket.id} opened`];
  if (typeof ticket.title_en === 'string' && ticket.title_en.trim() && originalTitle && originalTitle !== ticket.title_en.trim()) {
    headerLines.push(`Original title: ${originalTitle}`);
  }
  const meta = [];
  if (typeof ticket.project_name === 'string' && ticket.project_name.trim()) meta.push(`Project: ${ticket.project_name.trim()}`);
  const reporter = (typeof ticket.reporterName === 'string' && ticket.reporterName.trim())
    || (typeof ticket.reporter_name === 'string' && ticket.reporter_name.trim())
    || '';
  if (reporter) {
    meta.push(`From: ${reporter}`);
  } else if (ticket.kind === 'system') {
    meta.push('My task');
  } else {
    const client = [ticket.client_name, ticket.client_email]
      .map((value) => (typeof value === 'string' ? value.trim() : ''))
      .filter(Boolean)
      .join(' · ');
    if (client) meta.push(`Client: ${client}`);
  }
  if (typeof ticket.status === 'string' && ticket.status.trim()) meta.push(`Status: ${ticket.status.trim()}`);
  if (meta.length) headerLines.push(meta.join(' · '));

  const sections = [headerLines.join('\n')];
  const packet = parseTicketWorkPacket(ticket);
  if (packet) {
    if (packet.why) sections.push(`Why\n${packet.why}`);
    if (packet.doneChecks.length) sections.push(`What done looks like\n${packet.doneChecks.map((check) => `- ${check}`).join('\n')}`);
    if (packet.protectedAreas.length) sections.push(`Protected areas\n${packet.protectedAreas.map((area) => `- ${area}`).join('\n')}`);
    if (packet.outcome) sections.push(`Outcome\n${packet.outcome}`);
  }
  return sections.join('\n\n');
}

export function ticketActivity(detail) {
  if (!detail) return [];
  const rows = new Map();
  const { ticket } = detail;
  // `kind` picks the row's accent in the chat view; `author` fills its avatar.
  const add = (source, seconds, label, text, kind, author) => {
    const time = seconds * 1000;
    const id = `ticket:${ticket.id}:${source}`;
    if (typeof seconds === 'number' && seconds > 0 && time <= 8.64e15 && !rows.has(id)) {
      rows.set(id, { id, time, label, text, kind, ...(author ? { author } : {}) });
    }
  };
  const proposalSource = (typeof ticket.proposalSource === 'string' && ticket.proposalSource.trim())
    || (typeof ticket.proposal_source === 'string' && ticket.proposal_source.trim())
    || '';
  const openLabel = ticket.proposed ? (proposalSource ? `Proposal · ${proposalSource}` : 'Proposal') : 'Ticket status';
  add('opened', ticket.created_at, openLabel, ticketOpeningText(ticket), 'status');
  for (const message of detail.messages ?? []) {
    if (!Number.isSafeInteger(message?.id) || typeof message.body !== 'string') continue;
    const label = message.author === 'system' ? 'Ticket status'
      : message.internal ? 'Private note' : message.author === 'client' ? 'Client message'
        : message.author === 'runner' ? 'Fleet run' : 'Team reply';
    const kind = message.author === 'system' ? 'status'
      : message.internal ? 'note' : message.author === 'client' ? 'client'
        : message.author === 'runner' ? 'run' : 'team';
    // The client has an identity on the ticket; ours is always us.
    const author = kind === 'client' ? (ticket.client_email || 'Client')
      : kind === 'team' || kind === 'note' ? 'You' : undefined;
    const body = stripQuotedReply(message.body);
    const files = Array.isArray(message.files)
      ? message.files.map((file) => (typeof file?.name === 'string' ? file.name.trim() : '')).filter(Boolean)
      : [];
    const text = files.length ? [body, `Attachments: ${files.join(', ')}`].filter(Boolean).join('\n') : body;
    add(`message:${message.id}`, message.created_at, label, text, kind, author);
  }
  for (const run of detail.runs ?? []) {
    if (!Number.isSafeInteger(run?.id)) continue;
    add(`run:${run.id}:start`, run.started_at, 'Fleet run', `Run #${run.id} started`, 'run');
    add(`run:${run.id}:finish`, run.finished_at, 'Fleet run', `Run #${run.id} finished${typeof run.status === 'string' ? ` · ${run.status}` : ''}`, 'run');
  }
  return [...rows.values()].sort((a, b) => a.time - b.time || a.id.localeCompare(b.id));
}

export async function sendTicketMessage({ api, ticket, mode, text, confirm }) {
  if (!Number.isSafeInteger(ticket?.id) || ticket.id <= 0 || !text.trim() || !['note', 'reply'].includes(mode)) return false;
  const internal = mode === 'note';
  // `confirm` may answer a Promise (the in-app dialog); a plain boolean still works.
  if (!internal && (!ticket.client_email || ticket.kind === 'system' || !(await confirm(`Email this reply to ${ticket.client_email}?`)))) return false;
  await api('POST', `/admin/tickets/${ticket.id}/messages`, { body: text.trim(), internal });
  return true;
}

const workspaceStates = new Set(['ready', 'missing', 'conflict', 'unavailable', 'pending', 'unmanaged']);
export async function requestTicketWorkspace(sessionId, action, signal, fetcher = globalThis.fetch) {
  if (typeof sessionId !== 'string' || !sessionId || !['status', 'restore'].includes(action)) return { state: 'unavailable' };
  try {
    const response = await fetcher('/api/admin/command', {
      method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'error',
      body: JSON.stringify({ operation: `ticket-workspace-${action}`, sessionId }), signal,
    });
    if (response.ok) {
      const result = await response.json();
      if (workspaceStates.has(result?.state)) return {
        state: result.state, ...(typeof result.reason === 'string' ? { reason: result.reason } : {}),
      };
    }
  } catch { /* Do not retry through a Session or substitute another workspace. */ }
  return { state: 'unavailable' };
}

/**
 * Move a conversation left on the old ticket tab to Chat, once per install.
 * Earlier releases opened ticket sessions in the Task view; Chat owns the
 * ticket now. The marker keeps a later deliberate Task selection.
 * @param storage - `localStorage`-like store.
 * @param marker - the one-time flag key.
 * @returns the number of sessions moved.
 */
export function migrateTicketView(storage, marker = 'dsh.admin.ticket-view-migrated') {
  if (!storage) return 0;
  try {
    if (storage.getItem(marker) !== null) return 0;
    let moved = 0;
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (typeof key !== 'string' || !key.startsWith('dsh.conversation.')) continue;
      let state;
      try { state = JSON.parse(storage.getItem(key) ?? 'null'); } catch { continue; }
      if (state === null || typeof state !== 'object' || state.view !== 'admin-task') continue;
      storage.setItem(key, JSON.stringify({ ...state, view: 'chat' }));
      moved += 1;
    }
    storage.setItem(marker, '1');
    return moved;
  } catch { return 0; }
}
