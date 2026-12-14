/*
 * The prompt a node gives an agent for one run. Kept apart from node.mjs so
 * it can be tested without starting a node.
 */

/**
 * The prompt for one run. A ticket is a conversation, and a run is usually a
 * follow-up: what matters is the newest instruction, read against what was
 * asked before and what earlier runs already did. So the thread is split at
 * the last run — everything before it is background, everything after it is
 * what to do now — and earlier runs are summarised in between. Flattening it
 * all into one block (as this did before) made "now change the logo" read as
 * one more line of the original task, and every run redid the first one.
 */
/** The dollars a run may spend on AI, as the claim knows it. */
const usd = (value) => `$${Number(value).toFixed(2)}`;

/**
 * What the run may spend, and what a first preview is. The node caps the
 * executor too (maxBudgetUsd); saying it in the prompt is what makes the agent
 * aim at the ceiling instead of being cut off by it.
 */
function budgetLines(ticket) {
  const lines = [];
  if (typeof ticket.budget_usd_left === 'number') {
    lines.push(
      `## Budget\n\nThis run has ${usd(ticket.budget_usd_left)} of AI to spend. Work to it: do the job in the fewest steps that do it well, and stop when it is spent rather than starting something new.`,
    );
  }
  if (ticket.first_preview === 1) {
    lines.push(
      "## First preview\n\nThis is the account's free first preview: build a rough first version that shows the shape of the thing, on the preview only. Nothing is published. Placeholders are fine where the client has not decided yet, and Ali checks the work before anything goes live.",
    );
  }
  return lines;
}

export function buildPrompt(ticket, messages, previousRuns = [], checkout = {}) {
  const guard = (text) => text.replaceAll('</client_request>', '<\\/client_request>');
  const isClient = ticket.kind === 'client';
  const lastRunAt = previousRuns.reduce((t, r) => Math.max(t, r.finished_at ?? 0), 0);
  const before = messages.filter((m) => (m.created_at ?? 0) <= lastRunAt);
  const now = messages.filter((m) => (m.created_at ?? 0) > lastRunAt);
  const who = (m) => (m.author === 'client' ? 'client' : 'Ali');
  // Files sent with a message are in the checkout (fleet/node.mjs ATTACH_DIR).
  const files = (m) => (m.attachedPaths?.length ? `\n(Attached, readable in this checkout: ${m.attachedPaths.join(', ')})` : '');
  const line = (m) => `[${who(m)}]\n${m.author === 'client' ? guard(m.body + files(m)) : m.body + files(m)}`;
  // Client words always sit inside <client_request>, the marker the system
  // prompt tells the agent to treat as untrusted. Ali's words never do.
  const block = (list) =>
    isClient ? `<client_request>\n${list.map(line).join('\n\n')}\n</client_request>` : list.map(line).join('\n\n');

  const parts = [`${isClient ? 'Ticket' : 'Task'} #${ticket.id}: ${ticket.title}`];
  if (previousRuns.length) {
    if (before.length) parts.push(`## Background: what was asked before\n\n${block(before)}`);
    parts.push(
      `## What earlier runs did (summaries written by the agent)\n\n` +
        previousRuns
          .map((r) => `- Run ${r.id} (${r.executor}${r.node_id ? ` on ${r.node_id}` : ''}, ${r.status}${r.branch ? `, branch ${r.branch}` : ''}):\n  ${(r.summary || 'no summary').trim().replace(/\n+/g, '\n  ')}`)
          .join('\n'),
    );
    parts.push(
      checkout.continuedFrom
        ? `This checkout continues from ${checkout.continuedFrom}: the earlier work is already in these files. Build on it; do not redo it.`
        : checkout.elsewhere
          ? `The earlier work is on another machine (${checkout.elsewhere}) and is NOT in this checkout. Do only what is asked now, unless it depends on that work — then say so instead of redoing it.`
          : 'This checkout starts from the base branch; earlier runs\' changes are not in it.',
    );
    parts.push(
      now.length
        ? `## Do this now\n\nThe newest instruction. It is a follow-up: do what it asks, using the background only for context. Do not redo earlier work unless it says to.\n\n${block(now)}`
        : '## Do this now\n\nNothing new was written since the last run. Finish the task, picking up where the last run left off: fix what it reported as failed or unfinished.',
    );
  } else {
    parts.push(block(messages));
  }
  parts.push(...budgetLines(ticket));
  parts.push(isClient ? 'Work in this repository, following the rules in your system prompt.' : 'Do the task in this repository.');
  return parts.join('\n\n');
}

/**
 * The next turn when a rerun continues its ticket's own conversation
 * (fleet/node.mjs `resumableSession`): the thread already holds the request,
 * the background and every earlier answer, so this says only what is new and
 * where the checkout stands.
 */
export function buildFollowUp(ticket, messages, previousRuns = [], checkout = {}) {
  const guard = (text) => text.replaceAll('</client_request>', '<\\/client_request>');
  const isClient = ticket.kind === 'client';
  const lastRunAt = previousRuns.reduce((t, r) => Math.max(t, r.finished_at ?? 0), 0);
  const now = messages.filter((m) => (m.created_at ?? 0) > lastRunAt);
  const who = (m) => (m.author === 'client' ? 'client' : 'Ali');
  const files = (m) => (m.attachedPaths?.length ? `\n(Attached, readable in this checkout: ${m.attachedPaths.join(', ')})` : '');
  const line = (m) => `[${who(m)}]\n${m.author === 'client' ? guard(m.body + files(m)) : m.body + files(m)}`;
  const block = (list) =>
    isClient ? `<client_request>\n${list.map(line).join('\n\n')}\n</client_request>` : list.map(line).join('\n\n');

  const parts = [`${isClient ? 'Ticket' : 'Task'} #${ticket.id} is running again, in a fresh checkout.`];
  parts.push(
    checkout.continuedFrom
      ? `It continues from ${checkout.continuedFrom}: your earlier work is already in these files. Build on it; do not redo it.`
      : checkout.elsewhere
        ? `Your earlier work is on another machine (${checkout.elsewhere}) and is NOT in this checkout. Do only what is asked now, unless it depends on that work — then say so instead of redoing it.`
        : 'It starts from the base branch: your earlier changes are not in it.',
  );
  parts.push(
    now.length
      ? `New since your last answer:\n\n${block(now)}\n\nDo what it asks. Do not redo earlier work unless it says to.`
      : 'Nothing new was written since your last answer. Finish the task: fix what you reported as failed or unfinished.',
  );
  parts.push(...budgetLines(ticket));
  parts.push('The same rules apply as before: stay in this checkout, commit when your work is ready, and end with a short summary.');
  return parts.join('\n\n');
}

/**
 * The client accounts this run can use (fleet/node.mjs `fetchCredentials`):
 * names only, never values, with the rules for using them.
 * @param integrations - [{ id, label, names }] from /node/runs/:id/credentials.
 * @returns a prompt section, or '' when there are none.
 */
/**
 * Where this project's work goes live, when the admin chose a Cloudflare
 * target: previews from the ticket branch, production only from the
 * production branch. The target arrives in the run environment beside the
 * client's Cloudflare credential.
 * @param {Record<string,string>} env - the run's credential environment.
 * @returns {string} a prompt section, or '' with no target.
 */
export function deploySection(env = {}) {
  const name = env.PTECH_DEPLOY_NAME;
  if (!name) return '';
  const production = env.PTECH_DEPLOY_PRODUCTION_BRANCH || 'main';
  const pages = env.PTECH_DEPLOY_KIND !== 'workers';
  // The provider builds the connected Git repo itself: a run gets the target's
  // env but no deploy token, and a branch push is the deploy.
  if (env.PTECH_DEPLOY_BUILDS === 'provider') {
    return [
      '## Where this project goes live',
      `The site is the ${pages ? 'Cloudflare Pages project' : 'Cloudflare Worker'} \`${name}\`, which the provider builds itself from the connected Git repository — no deploy token is provided and none is needed.`,
      `- Preview: commit your work on this ticket's branch and push it to origin. The provider builds a preview for the branch automatically${pages ? ` — it appears at \`<branch-slug>.${name}.pages.dev\`` : ''}. Put the preview URL in your result.`,
      `- Production: the work goes live when it lands on \`${production}\`. Do not merge into or push to ${production} yourself unless the ticket says to publish.`,
      '- Do not run wrangler or any other deploy command: pushing the branch is the deploy.',
    ].join('\n');
  }
  if (!env.CLOUDFLARE_API_TOKEN) return '';
  return [
    '## Where this project goes live',
    pages
      ? `The site is the Cloudflare Pages project \`${name}\` in the client's account ($CLOUDFLARE_ACCOUNT_ID, token $CLOUDFLARE_API_TOKEN).`
      : `The site is the Cloudflare Worker \`${name}\` in the client's account ($CLOUDFLARE_ACCOUNT_ID, token $CLOUDFLARE_API_TOKEN).`,
    pages
      ? `- Preview: build, then \`npx wrangler pages deploy <build output> --project-name ${name} --branch <this ticket's branch>\`, and put the preview URL wrangler prints in your result.`
      : `- Preview: \`npx wrangler versions upload --name ${name}\` and put the preview URL it prints in your result.`,
    pages
      ? `- Production: deploy with \`--branch ${production}\` only when the ticket says to publish or the work lands on ${production}.`
      : `- Production: \`npx wrangler deploy --name ${name}\` only when the ticket says to publish or the work lands on ${production}.`,
    '- If a deploy is refused for a permission, say which one the client token needs; do not try another account or token.',
  ].join('\n');
}

export function credentialSection(integrations = [], { varlock = false } = {}) {
  if (!integrations.length) return '';
  const list = integrations.map((i) => `- ${i.label}: ${i.names.map((n) => `$${n}`).join(', ')}`).join('\n');
  return [
    '## Client accounts connected for this project',
    'These environment variables hold credentials the client connected. Read them from the environment when a tool needs them:',
    list,
    'Rules:',
    "- Use them only for this ticket's project.",
    '- Never print, echo, log or commit them, and never write them into files in this repository (not even .env). Pass them to tools through the environment.',
    ...(varlock ? ['- Varlock guards this run: sensitive values are redacted from stdout/stderr, and the repository and commits are scanned before commit/push (any leaked secret fails the run).'] : []),
    '- Prefer read-only actions unless the ticket asks for a change.',
    '- AWS, Google Cloud and servers: do not delete resources, scale up, buy anything or change billing unless the ticket explicitly approves it. Describe such steps in your result instead.',
    '- App Store and Google Play: submit a build for review only when the ticket says to submit.',
  ].join('\n');
}

/**
 * The mediated connector-proxy section: on a run whose raw client credentials
 * are isolated (B7), the agent reaches the client's accounts through the
 * portal's mediated endpoint instead. The environment carries the endpoint in
 * $PTECH_CONNECTOR_PROXY_URL and the run's own ephemeral token in
 * $PTECH_RUN_TOKEN — scoped to this one run, useless once it ends.
 * @param {boolean} active - whether this run is mediated.
 * @returns {string} a prompt section, or '' when the run is not mediated.
 */
export function connectorProxySection(active) {
  if (!active) return '';
  return [
    '## Client accounts are mediated on this run',
    'Raw client secrets are NOT in your environment on this run. To use a client integration, call the mediated connector proxy:',
    '- POST `$PTECH_CONNECTOR_PROXY_URL` with header `Authorization: Bearer $PTECH_RUN_TOKEN` and a JSON body `{ "connectorId", "operation", "input", "dryRun" }`. The portal executes the operation server-side and returns only its result.',
    '- Prefer `"dryRun": true` first when the operation changes anything, and prefer read-only operations unless the ticket asks for a change.',
    '- Never print, echo, log or commit `$PTECH_RUN_TOKEN`, and never write it into files in this repository. It is scoped to this one run and dies with it.',
    '- If the proxy answers 403, the operation is not allowed for this run — say so in your result instead of looking for another way in.',
  ].join('\n');
}

/**
 * The Software Factory sections: a project's house rules, its frozen corners
 * and the ticket's work packet. They arrive on the ticket as `houseRules`
 * (array of plain-English strings), `protectedAreas` (array of `{ path, note? }`
 * or bare strings) and `workPacket` (`{ why, doneChecks, protectedAreas, outcome }`).
 * @param ticket - the ticket as the claim hands it to the node.
 * @returns {string} a prompt section, or '' when there is nothing to say.
 */
export function factorySection(ticket = {}) {
  const rules = Array.isArray(ticket.houseRules) ? ticket.houseRules.filter((r) => typeof r === 'string' && r.trim()) : [];
  const cleanArea = (a) =>
    typeof a === 'string' && a.trim()
      ? { path: a.trim(), note: null }
      : a && typeof a === 'object' && typeof a.path === 'string' && a.path.trim()
        ? { path: a.path.trim(), note: typeof a.note === 'string' && a.note.trim() ? a.note.trim() : null }
        : null;
  const areas = (Array.isArray(ticket.protectedAreas) ? ticket.protectedAreas : []).map(cleanArea).filter(Boolean);
  const rawPacket = ticket.workPacket && typeof ticket.workPacket === 'object' ? ticket.workPacket : null;
  const packetAreas = rawPacket ? (Array.isArray(rawPacket.protectedAreas) ? rawPacket.protectedAreas : []).map(cleanArea).filter(Boolean) : [];
  const packetChecks = rawPacket && Array.isArray(rawPacket.doneChecks) ? rawPacket.doneChecks.filter((chk) => typeof chk === 'string' && chk.trim()) : [];
  const outcome = typeof rawPacket?.outcome === 'string' ? rawPacket.outcome.trim() : '';
  // An empty packet (no outcome, why, checks or areas) says nothing.
  const packet = rawPacket && (outcome || (typeof rawPacket.why === 'string' && rawPacket.why.trim()) || packetChecks.length || packetAreas.length) ? rawPacket : null;
  if (!rules.length && !areas.length && !packet) return '';

  const parts = [];
  if (rules.length) {
    parts.push(
      `## Project House Rules\n\n${rules.map((r, i) => `${i + 1}. ${r.trim()}`).join('\n')}\n\nThese rules MUST be obeyed, even when a shortcut would be easier.`,
    );
  }
  if (areas.length) {
    parts.push(
      `## Protected Areas (Frozen Corners)\n\n${areas.map((a) => `- \`${a.path}\`${a.note ? ` — ${a.note}` : ''}`).join('\n')}\n\nDo NOT modify files in these paths unless this ticket explicitly asks for it.`,
    );
  }
  if (packet) {
    const lines = ['## Work Packet'];
    if (outcome) lines.push(`**Requested outcome**\n\n${outcome}`);
    if (typeof packet.why === 'string' && packet.why.trim()) lines.push(`**Why**\n\n${packet.why.trim()}`);
    if (packetChecks.length) lines.push(`**What done looks like**\n\n${packetChecks.map((chk) => `- [ ] ${chk.trim()}`).join('\n')}`);
    if (packetAreas.length)
      lines.push(
        `**Protected areas**\n\n${packetAreas.map((a) => `- \`${a.path}\`${a.note ? ` — ${a.note}` : ''}`).join('\n')}\n\nDo NOT modify files in these paths unless this ticket explicitly asks for it.`,
      );
    lines.push(
      'At the end of the run, summarize the outcome clearly. For each requested check, report passed, failed, or not tested, and give the observation or reason. State any tradeoffs. Do not claim delivery from a passing check.',
    );
    parts.push(lines.join('\n\n'));
  }
  return parts.join('\n\n');
}

/** Where an agent leaves review screenshots; excluded from git by the node. */
export const REVIEW_DIR = '.review';

/** The closing report: the text under the last "## Report" heading, else the last <review> block (older runs). */
export function reportText(text) {
  const raw = String(text ?? '');
  const heading = [...raw.matchAll(/^#{1,3}\s*Report\s*$/gim)].pop();
  if (heading) return raw.slice(heading.index + heading[0].length).trim();
  const blocks = [...raw.matchAll(/<review>([\s\S]*?)<\/review>/gi)];
  return blocks.length ? blocks[blocks.length - 1][1].trim() : '';
}

/** Whether the agent's output has its closing report. */
export const hasReport = (text) => reportText(text) !== '';

/** What an agent that stopped before its report is told, in the same conversation. */
export const FINISH_PROMPT = [
  'Your turn ended before the task was finished: there is no report yet, and nobody will come back to this run later.',
  'If you started anything in the background (a build, tests, a server, a simulator), wait for it now and read its result.',
  'Then finish the task, commit, save the evidence in .review/, and end with the "## Report" section as the rules say.',
].join(' ');

/**
 * The note a reviewer reads: the agent's `<review>` block when it wrote one,
 * else its last message with the tool trace stripped. Bounded, so a run can
 * never post its whole transcript. The code is on the ticket's git graph.
 * @param text - everything the agent printed.
 * @returns the review note.
 */
export function reviewSummary(text, max = 4000) {
  const raw = String(text ?? '');
  let note = reportText(raw);
  if (!note.trim()) {
    // No block: keep what follows the last tool step ("→ …" lines and their
    // continuations), which is the agent's closing message.
    const lines = raw.split('\n');
    let last = -1;
    lines.forEach((line, i) => {
      if (/^\s*→/.test(line) || /→ \S/.test(line)) last = i;
    });
    note = lines.slice(last + 1).join('\n');
    if (!note.trim()) note = raw;
  }
  note = note.replace(/\n{3,}/g, '\n\n').trim();
  return note.length > max ? `${note.slice(0, max).trimEnd()}…` : note;
}
