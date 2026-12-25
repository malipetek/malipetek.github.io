/*
 * Software Factory Phase 2 — Frontline Team Intake.
 *
 * A client team member with the Reporter role can only *propose* work: from
 * the portal, from a meeting transcript drop, or from a bound Slack channel.
 * Proposals land as zero-spend tickets (`proposed = 1`) that are never
 * auto-approved and never claimed by a node until a human approves them.
 * Replies drafted for reporters pass a judge first, and Slack inbound is
 * verified against the channel's signing secret.
 *
 * The pure parsers/guards are exported so Track 2B (routes/UI) imports the
 * same rules the worker enforces.
 */
import { now, type Env } from './shared.ts';
import { runTypedModelStep } from './eventBus.ts';
import { buildDefaultWorkPacket, type ProtectedArea } from './factory.ts';
import { matchesRunWhen, parseWatchmenConfig } from './watchmen.ts';

export type ProjectRole = 'owner' | 'approver' | 'reporter';
export type ProposalSource = 'team' | 'meeting' | 'watchman' | 'slack';

interface FrontlineModelContext {
  tenantId?: string | null;
  projectId?: string | null;
  artifactId?: string | null;
  stepId?: string | null;
  fetchImpl?: typeof fetch;
}

const MAX_TITLE_CHARS = 120;
const MAX_REPORTER_CHARS = 80;
const MAX_TRANSCRIPT_CHARS = 32_000;
const MAX_PROPOSALS = 8;
const FALLBACK_PROPOSALS = 6;

/** A project_role off a request body: 'approver' or 'reporter', else null. */
export function cleanProjectRole(raw: unknown): 'approver' | 'reporter' | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toLowerCase();
  return value === 'approver' || value === 'reporter' ? value : null;
}

/** A proposal_source off a request body, else null. */
export function cleanProposalSource(raw: unknown): ProposalSource | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toLowerCase();
  return value === 'team' || value === 'meeting' || value === 'watchman' || value === 'slack' ? value : null;
}

/**
 * The caller's role on a project: the owner wins, otherwise the attached
 * user_projects row decides. null when the user is not attached at all.
 */
export async function projectRoleFor(env: Env, userId: string, projectId: string): Promise<ProjectRole | null> {
  const project = await env.DB.prepare('SELECT owner_user_id FROM projects WHERE id = ?')
    .bind(projectId)
    .first<{ owner_user_id: string | null }>();
  if (!project) return null;
  if (project.owner_user_id === userId) return 'owner';
  const row = await env.DB.prepare('SELECT project_role FROM user_projects WHERE user_id = ? AND project_id = ?')
    .bind(userId, projectId)
    .first<{ project_role: string }>();
  if (!row) return null;
  return row.project_role === 'reporter' ? 'reporter' : 'approver';
}

/** True when the caller is a reporter on this project: they file proposals and follow work, and change nothing else. */
export async function isReporterOn(env: Env, user: { id: string; role: string }, projectId: string): Promise<boolean> {
  return user.role !== 'admin' && (await projectRoleFor(env, user.id, projectId)) === 'reporter';
}

/**
 * True when the user is only ever a reporter: attached to at least one
 * project, owns none, and every attachment says reporter.
 */
export async function isReporterOnly(env: Env, userId: string): Promise<boolean> {
  const rows = await env.DB.prepare('SELECT project_role FROM user_projects WHERE user_id = ?')
    .bind(userId)
    .all<{ project_role: string }>();
  const attached = rows.results ?? [];
  if (!attached.length) return false;
  const owned = await env.DB.prepare('SELECT count(*) AS n FROM projects WHERE owner_user_id = ?')
    .bind(userId)
    .first<{ n: number }>();
  if ((owned?.n ?? 0) > 0) return false;
  return attached.every((row) => row.project_role === 'reporter');
}

/* ——————————————————— meeting transcript drop ——————————————————— */

export interface ExtractedProposal {
  title: string;
  quote: string;
  summary: string;
  doneChecks: string[];
}

/* Lines that look actionable: bullets, TODOs, speaker turns, or cue words. */
const BULLET_RE = /^\s*(?:[-*•]|\d+[.)])\s+/;
const SPEAKER_RE = /^[A-Za-z][A-Za-z .'-]{0,40}:\s+\S/;
const CUE_RE = /\b(TODO|need|needs|fix|should|broken|customers|clients|add|change|update)\b/i;

function proposalFromLine(line: string): ExtractedProposal {
  const quote = line.trim().slice(0, 500);
  const text = quote.replace(BULLET_RE, '').replace(SPEAKER_RE, '').trim();
  const title = (text.length <= 110 ? text : `${text.slice(0, 107).trimEnd()}...`).slice(0, 110);
  const summary = text.slice(0, 280);
  return {
    title: title || quote.slice(0, 110),
    quote,
    summary: summary || quote.slice(0, 280),
    doneChecks: [`The change does what "${(title || quote).slice(0, 200)}" asks`, 'The project builds and the preview still works'],
  };
}

/**
 * The deterministic extractor for when no LLM key is set: actionable lines
 * and bullets, up to 6 distinct items, quoting the staff's exact words.
 */
export function fallbackExtractProposals(transcript: string): ExtractedProposal[] {
  const out: ExtractedProposal[] = [];
  const seen = new Set<string>();
  for (const raw of transcript.split('\n')) {
    const line = raw.trim();
    if (line.length < 8) continue;
    if (!BULLET_RE.test(line) && !SPEAKER_RE.test(line) && !CUE_RE.test(line)) continue;
    const key = line.toLowerCase().replace(/\s+/g, ' ');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(proposalFromLine(line));
    if (out.length >= FALLBACK_PROPOSALS) break;
  }
  return out;
}

/** One model-proposed item, bounded; null when unusable. */
function cleanProposal(raw: unknown): ExtractedProposal | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as { title?: unknown; quote?: unknown; summary?: unknown; doneChecks?: unknown };
  const title = typeof value.title === 'string' ? value.title.trim().slice(0, 110) : '';
  const quote = typeof value.quote === 'string' ? value.quote.trim().slice(0, 500) : '';
  if (!title || !quote) return null;
  const summary = typeof value.summary === 'string' ? value.summary.trim().slice(0, 280) : title;
  const doneChecks: string[] = [];
  if (Array.isArray(value.doneChecks)) {
    for (const item of value.doneChecks) {
      if (typeof item !== 'string') continue;
      const check = item.trim().slice(0, 280);
      if (check) doneChecks.push(check);
      if (doneChecks.length >= 4) break;
    }
  }
  if (!doneChecks.length) doneChecks.push(`The change does what "${title.slice(0, 200)}" asks`, 'The project builds and the preview still works');
  return { title, quote, summary, doneChecks };
}

/**
 * Extract 1–8 concrete website/product improvement proposals from a meeting
 * transcript, quoting the staff's exact words. DeepSeek JSON mode when a key
 * is set; the deterministic line parser otherwise (and on any failure).
 */
export async function extractMeetingProposals(
  env: Env,
  args: {
    projectName: string;
    transcript: string;
    meetingTitle?: string;
    protectedAreas?: (ProtectedArea | string)[];
  } & FrontlineModelContext,
): Promise<ExtractedProposal[]> {
  const transcript = args.transcript.slice(0, MAX_TRANSCRIPT_CHARS);
  const fallback = () => fallbackExtractProposals(transcript);

  const areas = (args.protectedAreas ?? [])
    .map((a) => (typeof a === 'string' ? a : a.path))
    .filter((p) => typeof p === 'string' && p.trim())
    .slice(0, 16);
  const systemPrompt =
    'You read a team meeting transcript about the website/project named below and extract concrete improvement proposals. ' +
    'Answer with JSON only: {"proposals":[{"title","quote","summary","doneChecks":["...", "..."]}]}. ' +
    'Rules: 1 to 8 proposals; each is a specific, actionable change to the website or product — never a vague aspiration; ' +
    'the quote field is the staff member\'s exact words from the transcript that motivate it; ' +
    'title is at most 110 characters; doneChecks are 2 plain checks a reviewer can verify. ' +
    'Skip small talk, scheduling, and anything not about the website or product.';
  const userPrompt = [
    `Project: ${args.projectName}`,
    args.meetingTitle ? `Meeting: ${args.meetingTitle}` : '',
    areas.length ? `Protected areas (never propose changes here):\n${areas.map((a) => `- ${a}`).join('\n')}` : '',
    '',
    'Transcript:',
    transcript,
  ]
    .filter((line) => line !== '')
    .join('\n');

  if (args.tenantId && env.DB) {
    try {
      const result = await runTypedModelStep(env, {
        tenantId: args.tenantId,
        projectId: args.projectId ?? null,
        artifactId: args.artifactId ?? null,
        stepId: args.stepId ?? null,
        stepType: 'extract',
        systemPrompt,
        input: userPrompt,
        fetchImpl: args.fetchImpl,
      });
      if (result.ok) {
        const list = (result.output as { proposals?: unknown })?.proposals;
        if (Array.isArray(list)) {
          const out: ExtractedProposal[] = [];
          for (const item of list) {
            const proposal = cleanProposal(item);
            if (proposal) out.push(proposal);
            if (out.length >= MAX_PROPOSALS) break;
          }
          if (out.length) return out;
        }
      } else {
        console.warn('frontline_gateway_extract_failed', result.error);
      }
    } catch (error) {
      console.warn('frontline_gateway_extract_failed', String(error));
    }
    return fallback();
  }

  if (!env.DEEPSEEK_API_KEY) return fallback();

  const base = (env.DEEPSEEK_API_BASE || 'https://api.deepseek.com').replace(/\/+$/, '');
  try {
    const res = await (args.fetchImpl ?? fetch)(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${env.DEEPSEEK_API_KEY}` },
      body: JSON.stringify({
        model: env.DEEPSEEK_MODEL || 'deepseek-chat',
        temperature: 0.2,
        max_tokens: 2000,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content: systemPrompt,
          },
          {
            role: 'user',
            content: userPrompt,
          },
        ],
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      console.warn('frontline_extract_failed', res.status, (await res.text()).slice(0, 200));
      return fallback();
    }
    const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    const content = data.choices?.[0]?.message?.content ?? '';
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      return fallback();
    }
    const list = (parsed as { proposals?: unknown })?.proposals;
    if (!Array.isArray(list)) return fallback();
    const out: ExtractedProposal[] = [];
    for (const item of list) {
      const proposal = cleanProposal(item);
      if (proposal) out.push(proposal);
      if (out.length >= MAX_PROPOSALS) break;
    }
    return out.length ? out : fallback();
  } catch (error) {
    console.warn('frontline_extract_failed', String(error));
    return fallback();
  }
}

/* ——————————————————— judge-guarded replies ——————————————————— */

export interface JudgeVerdict {
  ok: boolean;
  confidence: 'high' | 'low';
  note: string;
}

/* What the deterministic guardrail refuses: secrets and ungrounded hedging. */
const LEAK_RE = /sk-[A-Za-z0-9]|Bearer\s+\S|TODO:/;
const HEDGE_RE = /\bI guess\b|probably not sure/i;

/**
 * Verify a drafted reply to a team member before it is posted. With a
 * DeepSeek key the model checks grounding against project context and house
 * rules; without one (local, tests) a deterministic guardrail rejects secret
 * leaks and obvious ungrounded hedging.
 */
export async function judgeTeamReply(
  env: Env,
  args: { projectName: string; houseRules?: string[]; brief?: string; draft: string } & FrontlineModelContext,
): Promise<JudgeVerdict> {
  const draft = args.draft.trim();
  if (!draft) return { ok: false, confidence: 'low', note: 'Empty reply' };

  const systemPrompt =
    'You judge a drafted reply to a client team member before it is posted. Answer with JSON only: ' +
    '{"ok":boolean,"confidence":"high"|"low","note":"one sentence"}. ok is true only when the reply is factual, ' +
    'grounded in the project context and house rules given, and contains no hallucinated promises, prices, dates, ' +
    'credentials or secrets. When unsure, ok=false with confidence "low".';
  const userPrompt = [
    `Project: ${args.projectName}`,
    args.houseRules?.length ? `House rules:\n${args.houseRules.map((r) => `- ${r}`).join('\n')}` : '',
    args.brief ? `Project brief:\n${args.brief.slice(0, 1500)}` : '',
    '',
    'Draft reply:',
    draft.slice(0, 4000),
  ]
    .filter((line) => line !== '')
    .join('\n');

  if (args.tenantId && env.DB) {
    try {
      const result = await runTypedModelStep(env, {
        tenantId: args.tenantId,
        projectId: args.projectId ?? null,
        artifactId: args.artifactId ?? null,
        stepId: args.stepId ?? null,
        stepType: 'judge',
        systemPrompt,
        input: userPrompt,
        fetchImpl: args.fetchImpl,
      });
      if (result.ok) {
        const parsed = result.output as { ok?: unknown; confidence?: unknown; note?: unknown };
        return {
          ok: parsed?.ok === true,
          confidence: parsed?.confidence === 'high' ? 'high' : 'low',
          note: typeof parsed?.note === 'string' ? parsed.note.trim().slice(0, 300) : '',
        };
      }
      console.warn('frontline_gateway_judge_failed', result.error);
      return { ok: false, confidence: 'low', note: 'Judge unavailable' };
    } catch (error) {
      console.warn('frontline_gateway_judge_failed', String(error));
      return { ok: false, confidence: 'low', note: 'Judge errored' };
    }
  }

  if (!env.DEEPSEEK_API_KEY) {
    if (LEAK_RE.test(draft)) return { ok: false, confidence: 'low', note: 'Draft leaks a secret or internal marker' };
    if (HEDGE_RE.test(draft)) return { ok: false, confidence: 'low', note: 'Draft is ungrounded guesswork' };
    return { ok: true, confidence: 'high', note: 'Passed deterministic guardrails' };
  }

  const base = (env.DEEPSEEK_API_BASE || 'https://api.deepseek.com').replace(/\/+$/, '');
  try {
    const res = await (args.fetchImpl ?? fetch)(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${env.DEEPSEEK_API_KEY}` },
      body: JSON.stringify({
        model: env.DEEPSEEK_MODEL || 'deepseek-chat',
        temperature: 0,
        max_tokens: 300,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content: systemPrompt,
          },
          {
            role: 'user',
            content: userPrompt,
          },
        ],
      }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      console.warn('frontline_judge_failed', res.status, (await res.text()).slice(0, 200));
      return { ok: false, confidence: 'low', note: `Judge unavailable (DeepSeek ${res.status})` };
    }
    const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    const content = data.choices?.[0]?.message?.content ?? '';
    let parsed: { ok?: unknown; confidence?: unknown; note?: unknown };
    try {
      parsed = JSON.parse(content);
    } catch {
      return { ok: false, confidence: 'low', note: 'Judge answered unparseable JSON' };
    }
    return {
      ok: parsed.ok === true,
      confidence: parsed.confidence === 'high' ? 'high' : 'low',
      note: typeof parsed.note === 'string' ? parsed.note.trim().slice(0, 300) : '',
    };
  } catch (error) {
    console.warn('frontline_judge_failed', String(error));
    return { ok: false, confidence: 'low', note: 'Judge errored' };
  }
}

/* ——————————————————— slack channel binding ——————————————————— */

/**
 * Verify a Slack webhook signature: fresh timestamp and a constant-time
 * compare of `v0=${hmacSha256(secret, "v0:" + timestamp + ":" + rawBody)}`.
 */
export async function verifySlackSignature(
  secret: string,
  timestamp: string,
  rawBody: string,
  signature: string,
): Promise<boolean> {
  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - ts) > 300) return false;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signed = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`v0:${timestamp}:${rawBody}`));
  const expected = `v0=${[...new Uint8Array(signed)].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
  if (expected.length !== signature.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  return diff === 0;
}

const SLACK_BURST_WINDOW_SEC = 300;

/**
 * Turn a message in a bound Slack channel into a proposed ticket on the
 * project: zero-spend, never auto-approved, with a default work packet.
 * Rapid bursts within 5 minutes fold into the open Slack proposal instead of
 * spamming duplicate tickets, and the project's "Only act when…" filter runs
 * before filing a brand-new proposal.
 */
export async function handleSlackMessage(
  env: Env,
  args: { channelId: string; userName: string; text: string },
): Promise<{ ok: true; ticketId: number; projectId: string; grouped?: boolean } | { ok: false; error: string }> {
  const channelId = args.channelId.trim().slice(0, 40);
  const text = args.text.trim().slice(0, 4000);
  if (!channelId) return { ok: false, error: 'bad_channel' };
  if (!text) return { ok: false, error: 'empty_text' };
  const project = await env.DB.prepare(
    'SELECT id, name, owner_user_id, created_by, protected_areas, watchmen_config FROM projects WHERE slack_channel_id = ?',
  )
    .bind(channelId)
    .first<{
      id: string;
      name: string;
      owner_user_id: string | null;
      created_by: string | null;
      protected_areas: string;
      watchmen_config: string | null;
    }>();
  if (!project) return { ok: false, error: 'unknown_channel' };
  const ownerId = project.owner_user_id ?? project.created_by;
  if (!ownerId) return { ok: false, error: 'no_owner' };

  const reporter = args.userName.trim().slice(0, MAX_REPORTER_CHARS) || 'Slack user';
  const firstLine = text.split('\n').map((line) => line.trim()).find(Boolean) ?? '';
  const title = (firstLine.slice(0, MAX_TITLE_CHARS) || `Slack message from ${reporter}`).slice(0, MAX_TITLE_CHARS);
  const t = now();

  const watchmen = parseWatchmenConfig(project.watchmen_config);
  if (watchmen.runWhen) {
    const verdict = await matchesRunWhen(env, watchmen.runWhen, { area: 'slack', title, detail: text });
    if (!verdict.allow) return { ok: false, error: 'filtered_by_run_when' };
  }

  // Group rapid Slack bursts (within 5 minutes) into the open Slack proposal.
  const recent = await env.DB.prepare(
    `SELECT id FROM tickets
      WHERE project_id = ? AND proposed = 1 AND proposal_source = 'slack' AND status = 'new' AND updated_at >= ?
      ORDER BY updated_at DESC LIMIT 1`,
  )
    .bind(project.id, t - SLACK_BURST_WINDOW_SEC)
    .first<{ id: number }>();
  if (recent) {
    await env.DB.prepare(`INSERT INTO ticket_messages (ticket_id, author, body, internal, created_at) VALUES (?, 'client', ?, 0, ?)`)
      .bind(recent.id, `${reporter}: ${text}`, t)
      .run();
    await env.DB.prepare('UPDATE tickets SET updated_at = ? WHERE id = ?').bind(t, recent.id).run();
    return { ok: true, ticketId: recent.id, projectId: project.id, grouped: true };
  }

  let areas: ProtectedArea[] = [];
  try {
    const parsed = JSON.parse(project.protected_areas || '[]');
    if (Array.isArray(parsed)) areas = parsed;
  } catch {
    /* tolerating anything */
  }
  const packet = buildDefaultWorkPacket({ title, body: text, protectedAreas: areas });
  const ticket = await env.DB.prepare(
    `INSERT INTO tickets (user_id, project_id, title, status, attention, kind, requires, proposed, proposal_source, reporter_name, work_packet, created_at, updated_at)
     VALUES (?, ?, ?, 'new', 'checked', 'client', '[]', 1, 'slack', ?, ?, ?, ?) RETURNING id`,
  )
    .bind(ownerId, project.id, title, reporter, JSON.stringify(packet), t, t)
    .first<{ id: number }>();
  if (!ticket) return { ok: false, error: 'insert_failed' };
  await env.DB.prepare(`INSERT INTO ticket_messages (ticket_id, author, body, internal, created_at) VALUES (?, 'client', ?, 0, ?)`)
    .bind(ticket.id, text, t)
    .run();
  return { ok: true, ticketId: ticket.id, projectId: project.id };
}
