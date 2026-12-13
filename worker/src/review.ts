/*
 * Pre-review: a cheap agent reads the finished run before Ali does.
 *
 * The reviewer sees the client's request, the run's own summary, the changed
 * files, the actual unified diff (clipped past ~12k chars) and the project's
 * build result. It answers with a
 * one-line verdict and a few points, which the admin ticket page and the finish
 * mail show instead of making Ali reconstruct the change.
 *
 * It never approves anything. A wrong "pass" is still Ali's to catch; this
 * only makes the common case one screen instead of a diff.
 */
import { now, type Env } from './shared.ts';
import type { RunReport } from './runs.ts';
import {
  isCrossFamily,
  modelFamily,
  REVIEWER_WORKERS_AI,
  REVIEWER_WORKERS_AI_FOR_OPENAI,
  parseHouseRules,
  parseProtectedAreas,
  parseWorkPacket,
  protectedAreasTouched,
} from './factory.ts';
import { ensureProjectTenant } from './grants.ts';
import { routeChange, type ReviewRoute } from './changePolicy.ts';

export type Verdict = 'pass' | 'attention' | 'fail' | 'skip';

export interface ReviewEvidence {
  independentReview: {
    required: boolean;
    independent: boolean;
    code?: 'independent_review_required';
    executorModel: string | null;
    reviewerModel: string | null;
    message?: string;
  };
  diff: {
    truncated: boolean;
    totalDiffChars: number;
  };
}

export interface Review {
  runId: number;
  verdict: Verdict;
  headline: string;
  points: string[];
  buildOk: boolean | null;
  buildOutput: string;
  model: string | null;
  /** True when the reviewer's model family differs from the executor's. */
  independent: boolean;
  /** True when the diff shown to the reviewer was bounded rather than whole. */
  truncated: boolean;
  /** Size of the complete unified diff, before review bounding. */
  totalDiffChars: number;
  /** Structured evidence downstream release gates can act on without parsing prose. */
  evidence: ReviewEvidence;
  /** Phase 1 deterministic review policy decision (E4). */
  route?: ReviewRoute;
  createdAt: number;
}

interface ReviewRow {
  run_id: number;
  verdict: Verdict;
  headline: string;
  points: string;
  build_ok: number | null;
  build_output: string | null;
  model: string | null;
  evidence?: string | null;
  created_at: number;
}

const MAX_HEADLINE = 240;
const MAX_POINT = 300;
const MAX_POINTS = 6;

/** The brief the reviewer answers. Kept short: it is a cheap model, not a judge. */
export function reviewPrompt(): string {
  return [
    'You pre-review one completed coding run for a solo contractor. He will read your answer instead of the diff.',
    'You get the client request, what the run says it did, the changed-file summary, the project build result,',
    'and — when the run attached it — the actual unified diff.',
    'The diff is the ground truth: verify the claims in the run summary against the actual diff,',
    'never trust the summary alone. When no diff was attached, say so instead of guessing.',
    'Decide only what the evidence supports. Do not invent files, tests or behaviour that is not described.',
    '',
    'Verdicts:',
    '- "pass": the run addresses the request, the build passed (or there is no build), and nothing looks risky.',
    '- "attention": probably done, but one named thing must be checked before approving.',
    '- "fail": clearly not done, broken, or unrelated changes.',
    '',
    'Be strict about: the request not being addressed, a failed build, unrelated or destructive changes,',
    'secrets in the diff, and claims with no evidence. Be forgiving about wording and style.',
    '',
    'Write for someone who will not open the code: name the screens and behaviour they would notice,',
    'not file names or function names. The headline says what changed, in plain English, or the one',
    'thing to check. Points are short, concrete checks ("Try opening a document and saving it").',
    '',
    'Reply with JSON only:',
    '{"verdict":"pass|attention|fail","headline":"one short sentence Ali can act on","points":["up to 4 short checks"]}',
    'The headline must say what was done, or the one thing to check. Write plainly, in English.',
  ].join('\n');
}

const clip = (text: unknown, max: number) => (typeof text === 'string' ? text.replace(/\s+/g, ' ').trim().slice(0, max) : '');

/** Parse the model's JSON, tolerating a code fence or prose around it. Null when it is not usable. */
export function parseReview(content: string): Pick<Review, 'verdict' | 'headline' | 'points'> | null {
  const cleaned = content.trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
  let data: unknown;
  try {
    data = JSON.parse(cleaned);
  } catch {
    // Cheap models sometimes wrap the JSON in a sentence; take the object itself.
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try {
      data = JSON.parse(cleaned.slice(start, end + 1));
    } catch {
      return null;
    }
  }
  if (!data || typeof data !== 'object') return null;
  const raw = data as { verdict?: unknown; headline?: unknown; points?: unknown };
  const verdict = typeof raw.verdict === 'string' ? raw.verdict.trim().toLowerCase() : raw.verdict;
  if (verdict !== 'pass' && verdict !== 'attention' && verdict !== 'fail') return null;
  const headline = clip(raw.headline, MAX_HEADLINE);
  if (!headline) return null;
  const points = Array.isArray(raw.points)
    ? raw.points.map((p) => clip(p, MAX_POINT)).filter(Boolean).slice(0, MAX_POINTS)
    : [];
  return { verdict, headline, points };
}

/** A heading's body from the run's Markdown report ("**How to test**" … next heading). */
function reportSection(text: string, heading: string): string {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => new RegExp(`^\\s*(?:\\*\\*|#+\\s*)?${heading}\\s*:?\\s*(?:\\*\\*)?\\s*$`, 'i').test(line));
  if (start < 0) return '';
  const body: string[] = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^\s*(?:\*\*|#{1,3}\s)/.test(lines[i]) && lines[i].trim()) break;
    body.push(lines[i]);
  }
  return body.join('\n').trim();
}

/** The first sentence a person can read: markdown stripped, no file lists. */
function plainFirstSentence(text: string): string {
  const clean = text
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/[*_`>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const sentence = clean.split(/(?<=[.!?])\s/)[0] ?? clean;
  return clip(sentence, MAX_HEADLINE);
}

/**
 * A review with no model behind it, built from the run's own report so the
 * ticket still says what happened instead of "review unavailable". It is a
 * starting point for the human read, never a pass.
 */
export function fallbackReview(report: RunReport, reason: string): Pick<Review, 'verdict' | 'headline' | 'points'> {
  const headline = plainFirstSentence(report.summary) || 'The run finished; read its report and diff before approving.';
  const points: string[] = [];
  if (report.verify) {
    points.push(
      report.verify.ok === true
        ? `Build passed (${report.verify.command}).`
        : report.verify.ok === false
          ? `Build FAILED (${report.verify.command}).`
          : `Build was not run (${report.verify.command}).`,
    );
  } else {
    points.push('No build gate is configured for this project.');
  }
  const changed = report.diffStat.trim().split('\n').filter(Boolean).at(-1);
  if (changed) points.push(`Changed: ${changed}`);
  const steps = reportSection(report.summary, 'How to test')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^\d+[.)]\s+/.test(line))
    .slice(0, 2)
    .map((line) => `Try: ${line.replace(/^\d+[.)]\s+/, '')}`);
  points.push(...steps);
  const notChecked = reportSection(report.summary, 'Not checked');
  if (notChecked) points.push(`Not checked: ${notChecked.split('\n')[0].replace(/^[-*]\s*/, '')}`);
  points.push(`No reviewer answered (${reason}); this summary is built from the run's own report, so check the diff before approving.`);
  return {
    verdict: report.verify?.ok === false ? 'fail' : 'attention',
    headline,
    points: points.slice(0, MAX_POINTS),
  };
}

export interface PreparedReviewDiff {
  text: string;
  truncated: boolean;
  totalDiffChars: number;
}

function diffSections(diff: string): { path: string; text: string }[] {
  const lines = diff.split('\n');
  const starts: number[] = [];
  for (let i = 0; i < lines.length; i += 1) if (lines[i].startsWith('diff --git ')) starts.push(i);
  return starts.map((start, index) => {
    const end = index + 1 < starts.length ? starts[index + 1] : lines.length;
    const header = lines[start];
    const match = header.match(/^diff --git a\/(.+?) b\/(.+)$/);
    return { path: match?.[2] ?? header.slice('diff --git '.length), text: lines.slice(start, end).join('\n') };
  });
}

/**
 * The diff as the reviewer gets it. A long diff keeps the complete file list
 * in a summary header, then gives each file a bounded share of the hunk budget
 * instead of silently dropping every file after the 12k cut.
 */
export function prepareDiffForReview(diff: string, maxChars = 12_000): PreparedReviewDiff {
  const trimmed = diff.trim();
  if (!trimmed) return { text: '(no diff provided — only file summary available)', truncated: false, totalDiffChars: 0 };
  if (trimmed.length <= maxChars) return { text: trimmed, truncated: false, totalDiffChars: diff.length };

  const sections = diffSections(trimmed);
  const notice = `\n... [diff truncated: ${maxChars} of ${trimmed.length} chars shown]`;
  if (!sections.length) {
    return { text: `${trimmed.slice(0, maxChars)}${notice}`, truncated: true, totalDiffChars: diff.length };
  }

  const header = [
    `Diff file summary (${sections.length} file${sections.length === 1 ? '' : 's'}; hunks below are bounded):`,
    ...sections.map((section, index) => `${index + 1}. ${section.path}`),
    '',
  ].join('\n');
  const budget = Math.max(0, maxChars - header.length - notice.length);
  const perFile = Math.max(120, Math.floor(budget / sections.length));
  const parts: string[] = [];
  let used = 0;
  for (const section of sections) {
    const remaining = budget - used;
    if (remaining <= 0) break;
    const cap = Math.min(remaining, perFile);
    let chunk = section.text;
    if (chunk.length > cap) {
      const marker = '\n... [file hunk truncated]';
      chunk = cap > marker.length ? `${chunk.slice(0, cap - marker.length)}${marker}` : chunk.slice(0, cap);
    }
    parts.push(chunk);
    used += chunk.length + 2;
  }
  return {
    text: `${header}${parts.join('\n\n')}${notice}`,
    truncated: true,
    totalDiffChars: diff.length,
  };
}

/** Backward-compatible string form of prepareDiffForReview. */
export function formatDiffForReview(diff: string, maxChars = 12_000): string {
  return prepareDiffForReview(diff, maxChars).text;
}

/** A reviewer: an OpenAI-compatible endpoint, or a model on the Worker's own Workers AI binding. */
export type ReviewerTarget =
  | { kind: 'http'; base: string; apiKey: string; model: string; independent: boolean; session?: boolean }
  | { kind: 'workers-ai'; model: string; independent: boolean };

/**
 * Who can review the run, best first. We do not use OpenRouter. OpenCode Go is
 * the cheap flat-plan reviewer the fleet already runs on; REVIEW_API_KEY is an
 * explicit override; then DeepSeek and Workers AI. Cross-family targets come
 * first so an independent read is tried before a same-family one.
 */
export function pickReviewerTargets(env: Env, executorOrModel: string | null | undefined): ReviewerTarget[] {
  const targets: ReviewerTarget[] = [];
  if (env.REVIEW_API_KEY) {
    targets.push({
      kind: 'http',
      base: (env.REVIEW_API_BASE || 'https://api.openai.com/v1').replace(/\/+$/, ''),
      apiKey: env.REVIEW_API_KEY,
      model: env.REVIEW_MODEL || 'gpt-6.1-terra',
      independent: false,
    });
  }
  if (env.OPENCODE_GO_API_KEY) {
    targets.push({
      kind: 'http',
      base: (env.OPENCODE_GO_REVIEW_BASE || 'https://opencode.ai/inference/go/v1').replace(/\/+$/, ''),
      apiKey: env.OPENCODE_GO_API_KEY,
      model: env.OPENCODE_GO_REVIEW_MODEL || 'deepseek-v4.1-flash',
      // The Go endpoint routes on this header; without it the request is a 400.
      session: true,
      independent: false,
    });
  }
  if (env.DEEPSEEK_API_KEY) {
    targets.push({
      kind: 'http',
      base: (env.DEEPSEEK_API_BASE || 'https://api.deepseek.com').replace(/\/+$/, ''),
      apiKey: env.DEEPSEEK_API_KEY,
      model: env.DEEPSEEK_MODEL || 'deepseek-chat',
      independent: false,
    });
  }
  if (env.AI) {
    targets.push({
      kind: 'workers-ai',
      model:
        env.REVIEW_WORKERS_AI_MODEL ||
        (modelFamily(executorOrModel) === 'openai' ? REVIEWER_WORKERS_AI_FOR_OPENAI : REVIEWER_WORKERS_AI),
      independent: false,
    });
  }
  const scored = targets.map((target) => ({ ...target, independent: isCrossFamily(executorOrModel, target.model) }));
  return [...scored.filter((t) => t.independent), ...scored.filter((t) => !t.independent)];
}

/** The best single reviewer, or null when none is configured. */
export function pickReviewerTarget(env: Env, executorOrModel: string | null | undefined): ReviewerTarget | null {
  return pickReviewerTargets(env, executorOrModel)[0] ?? null;
}

/** The text a Workers AI chat model answered, whatever shape it came back in. */
export function workersAiText(out: unknown): string {
  if (typeof out === 'string') return out;
  if (!out || typeof out !== 'object') return '';
  const o = out as Record<string, unknown>;
  if (typeof o.response === 'string') return o.response;
  if (o.response && typeof o.response === 'object') return JSON.stringify(o.response);
  const choice = (o.choices as { message?: { content?: unknown } }[] | undefined)?.[0]?.message?.content;
  if (typeof choice === 'string') return choice;
  if (typeof o.output_text === 'string') return o.output_text;
  if (Array.isArray(o.output)) {
    const texts: string[] = [];
    for (const item of o.output as { type?: string; content?: { text?: unknown }[] }[]) {
      if (item?.type && item.type !== 'message') continue;
      for (const c of item?.content ?? []) if (typeof c?.text === 'string') texts.push(c.text);
    }
    return texts.join('\n');
  }
  return '';
}

/** Ask the chosen reviewer; returns its raw text answer. Throws on transport errors. */
async function askReviewer(
  env: Env,
  target: ReviewerTarget,
  system: string,
  user: string,
  doFetch: typeof fetch,
): Promise<{ ok: true; text: string } | { ok: false; reason: string }> {
  const messages = [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
  if (target.kind === 'workers-ai') {
    if (!env.AI) return { ok: false, reason: 'the Workers AI binding is missing' };
    const options = env.AI_GATEWAY_ID ? { gateway: { id: env.AI_GATEWAY_ID } } : undefined;
    const run = (input: Record<string, unknown>) =>
      Promise.race([
        env.AI!.run(target.model as never, input as never, options as never) as Promise<unknown>,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 45_000)),
      ]);
    let out: unknown;
    try {
      out = await run({ messages, max_tokens: 1200, temperature: 0 });
    } catch {
      // Responses-style models (gpt-oss) take `input` instead of `messages`.
      out = await run({ input: messages, max_output_tokens: 1200, reasoning: { effort: 'low' } });
    }
    return { ok: true, text: workersAiText(out) };
  }
  const res = await doFetch(`${target.base}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${target.apiKey}`,
      ...(target.session ? { 'x-opencode-session': crypto.randomUUID() } : {}),
    },
    body: JSON.stringify({
      model: target.model,
      temperature: 0,
      // Reasoning models spend tokens before the answer; 500 cut the JSON mid-object.
      max_tokens: 1600,
      response_format: { type: 'json_object' },
      messages,
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    console.warn('review_failed', res.status, (await res.text()).slice(0, 200));
    return { ok: false, reason: `the reviewer endpoint returned HTTP ${res.status}` };
  }
  const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
  return { ok: true, text: data.choices?.[0]?.message?.content ?? '' };
}

function toReview(row: ReviewRow): Review {
  let points: string[] = [];
  try {
    const parsed = JSON.parse(row.points);
    if (Array.isArray(parsed)) points = parsed.filter((p): p is string => typeof p === 'string').slice(0, MAX_POINTS);
  } catch {
    /* a corrupt row reads as no points */
  }
  const stored = parseEvidence(row.evidence);
  return {
    runId: row.run_id,
    verdict: row.verdict,
    headline: row.headline,
    points,
    buildOk: row.build_ok === null ? null : row.build_ok === 1,
    buildOutput: row.build_output ?? '',
    model: row.model,
    independent: stored?.independentReview.independent ?? false,
    truncated: stored?.diff.truncated ?? false,
    totalDiffChars: stored?.diff.totalDiffChars ?? 0,
    evidence: stored ?? {
      independentReview: {
        required: true,
        independent: false,
        code: 'independent_review_required',
        executorModel: null,
        reviewerModel: row.model,
        message: 'Stored review predates independent-review evidence; human sign-off is required.',
      },
      diff: { truncated: false, totalDiffChars: 0 },
    },
    createdAt: row.created_at,
  };
}

/** The stored evidence, when the row has it and it has the shape the UI reads. */
function parseEvidence(raw: string | null | undefined): ReviewEvidence | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const data = JSON.parse(raw) as Partial<ReviewEvidence>;
    const review = data?.independentReview;
    const diff = data?.diff;
    if (!review || typeof review.independent !== 'boolean') return null;
    if (!diff || typeof diff.truncated !== 'boolean' || typeof diff.totalDiffChars !== 'number') return null;
    return {
      independentReview: {
        required: review.required !== false,
        independent: review.independent,
        ...(review.code ? { code: review.code } : {}),
        executorModel: typeof review.executorModel === 'string' ? review.executorModel : null,
        reviewerModel: typeof review.reviewerModel === 'string' ? review.reviewerModel : null,
        ...(typeof review.message === 'string' ? { message: review.message } : {}),
      },
      diff: { truncated: diff.truncated, totalDiffChars: diff.totalDiffChars },
    };
  } catch {
    return null;
  }
}

/** The newest review on a ticket, for the admin page. */
export async function latestReview(env: Env, ticketId: number): Promise<Review | null> {
  const row = await env.DB.prepare(
    'SELECT * FROM run_reviews WHERE ticket_id = ? ORDER BY created_at DESC LIMIT 1',
  )
    .bind(ticketId)
    .first<ReviewRow>();
  return row ? toReview(row) : null;
}

/** One line for the finish mail. */
export function reviewLine(review: Review | null): string {
  if (!review) return '';
  const tag = review.verdict === 'pass' ? 'PASS' : review.verdict === 'attention' ? 'CHECK' : 'FAIL';
  const build = review.buildOk === null ? '' : review.buildOk ? ' · build passed' : ' · BUILD FAILED';
  return `Pre-review: ${tag} — ${review.headline}${build}`;
}

/**
 * Ask a reviewer model for a verdict and store it. Never throws: a missing key,
 * a timeout or a bad answer leaves the run without a review, which the UI says.
 * The reviewer is chosen cross-family when a configured target allows it; a
 * same-family review can never return a silent "pass".
 */
export async function reviewRun(
  env: Env,
  args: { ticketId: number; runId: number; report: RunReport; fetchImpl?: typeof fetch; requireIndependentReview?: boolean },
): Promise<Review | null> {
  const executorName = args.report.model || args.report.executor;
  const targets = pickReviewerTargets(env, executorName);
  const requireIndependentReview = args.requireIndependentReview ?? true;
  if (!targets.length && !requireIndependentReview) return null;
  const doFetch = args.fetchImpl ?? fetch;

  const [ticket, messages] = await Promise.all([
    env.DB.prepare('SELECT COALESCE(title_en, title) AS title, kind, attention, project_id, work_packet FROM tickets WHERE id = ?')
      .bind(args.ticketId)
      .first<{ title: string; kind: string; attention: string; project_id: string | null; work_packet: string | null }>(),
    env.DB.prepare(
      `SELECT author, body FROM ticket_messages
        WHERE ticket_id = ? AND author IN ('client', 'ali') ORDER BY id LIMIT 3`,
    )
      .bind(args.ticketId)
      .all<{ author: string; body: string }>(),
  ]);
  if (!ticket) return null;

  const project = ticket.project_id
    ? await env.DB.prepare('SELECT house_rules, protected_areas FROM projects WHERE id = ?')
        .bind(ticket.project_id)
        .first<{ house_rules: string; protected_areas: string }>()
    : null;
  const houseRules = parseHouseRules(project?.house_rules);
  const packet = parseWorkPacket(ticket.work_packet);
  const combinedAreas = [...parseProtectedAreas(project?.protected_areas), ...(packet?.protectedAreas ?? [])];
  const touched = protectedAreasTouched(args.report.diffStat, combinedAreas);
  const preparedDiff = prepareDiffForReview(args.report.diff);

  const request = (messages.results ?? [])
    .map((m) => `${m.author === 'ali' ? 'Ali' : 'Client'}: ${m.body.slice(0, 1500)}`)
    .join('\n\n');
  const verify = args.report.verify;
  const input = [
    `Ticket: ${ticket.title}`,
    `Kind: ${ticket.kind} · attention: ${ticket.attention}`,
    '',
    'What was asked:',
    request || '(no message recorded)',
    ...(packet
      ? [
          '',
          'Work packet:',
          `Why: ${packet.why}`,
          `What done looks like:\n${packet.doneChecks.map((c) => `- ${c}`).join('\n')}`,
          packet.protectedAreas.length ? `Protected areas:\n${packet.protectedAreas.map((a) => `- ${a}`).join('\n')}` : '',
          packet.outcome ? `Expected outcome: ${packet.outcome}` : '',
        ]
      : []),
    ...(houseRules.length
      ? ['', `Project house rules (the run must not violate these):\n${houseRules.map((r) => `- ${r}`).join('\n')}`]
      : []),
    ...(combinedAreas.length
      ? ['', `Protected areas (frozen corners — changes here need senior sign-off):\n${combinedAreas.map((a) => `- ${typeof a === 'string' ? a : a.path}`).join('\n')}`]
      : []),
    '',
    'What the run reported:',
    args.report.summary.slice(0, 4000),
    '',
    args.report.diffStat ? `Changed files:\n${args.report.diffStat}` : 'No changed-file summary.',
    '',
    'Unified diff (ground truth — verify the summary against it):',
    preparedDiff.text,
    '',
    verify
      ? `Project build: ${verify.ok === true ? 'passed' : verify.ok === false ? 'FAILED' : 'not run'} (${verify.command})\n${verify.output.slice(0, 1200)}`
      : 'Project build: no verify command configured.',
  ].join('\n');

  let parsed: ReturnType<typeof parseReview> = null;
  let target: ReviewerTarget | null = null;
  let modelAnswered = false;
  let unavailableReason: string | null = targets.length ? null : 'no cross-family reviewer endpoint is configured';
  for (const candidate of targets) {
    try {
      const answer = await askReviewer(env, candidate, reviewPrompt(), input, doFetch);
      if (!answer.ok) {
        unavailableReason = answer.reason;
        continue;
      }
      const attempt = parseReview(answer.text);
      if (!attempt) {
        unavailableReason = 'the reviewer returned no usable verdict';
        continue;
      }
      parsed = attempt;
      target = candidate;
      modelAnswered = true;
      break;
    } catch (error) {
      console.warn('review_failed', String(error));
      unavailableReason = 'the reviewer endpoint could not be reached';
    }
  }
  if (!parsed) {
    if (!requireIndependentReview) return null;
    // Still say what the run did: a person reads this instead of the diff.
    parsed = fallbackReview(args.report, unavailableReason ?? 'no reviewer answered');
  }

  // Guardrails the model cannot see: frozen corners, missing diff, same-family review.
  if (touched.length > 0) {
    parsed.points.unshift(`Protected area touched: ${touched.join(', ')} — requires senior sign-off.`);
    if (parsed.verdict === 'pass') {
      parsed.verdict = 'attention';
      parsed.headline = `Protected area touched (${touched.join(', ')}) — ${parsed.headline}`.slice(0, MAX_HEADLINE);
    }
  }
  if (!args.report.diff.trim() && args.report.diffStat.trim()) {
    parsed.points.unshift('No unified diff was attached to this run — check the branch diff before approving.');
    if (parsed.verdict === 'pass') parsed.verdict = 'attention';
  }

  const independent = Boolean(target?.independent && modelAnswered);
  const independenceMessage = unavailableReason
    ? `Independent cross-family review unavailable (${unavailableReason}) — human diff sign-off required.`
    : 'Independent cross-model review unavailable (reviewer and executor share or lack distinct model family) — human diff sign-off required.';
  if (!independent) {
    // Last, not first: the person reads what the run did before the caveat.
    parsed.points.push(`independent_review_required: ${independenceMessage}`);
    if (parsed.verdict === 'pass') {
      parsed.verdict = 'attention';
      parsed.headline = `Same-family review — ${parsed.headline}`.slice(0, MAX_HEADLINE);
    }
  }
  parsed.points = parsed.points.slice(0, MAX_POINTS);

  const evidence: ReviewEvidence = {
    independentReview: {
      required: requireIndependentReview,
      independent,
      ...(!independent
        ? {
            code: 'independent_review_required' as const,
            message: independenceMessage,
          }
        : {}),
      executorModel: executorName ?? null,
      reviewerModel: target?.model ?? null,
    },
    diff: {
      truncated: preparedDiff.truncated,
      totalDiffChars: preparedDiff.totalDiffChars,
    },
  };

  const t = now();
  await env.DB.prepare(
    `INSERT INTO run_reviews (run_id, ticket_id, verdict, headline, points, build_ok, build_output, model, evidence, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(run_id) DO UPDATE SET verdict = excluded.verdict, headline = excluded.headline,
       points = excluded.points, build_ok = excluded.build_ok, build_output = excluded.build_output,
       model = excluded.model, evidence = excluded.evidence, created_at = excluded.created_at`,
  )
    .bind(
      args.runId,
      args.ticketId,
      parsed.verdict,
      parsed.headline,
      JSON.stringify(parsed.points),
      verify?.ok === undefined || verify?.ok === null ? null : verify.ok ? 1 : 0,
      verify?.output ?? null,
      target?.model ?? null,
      JSON.stringify(evidence),
      t,
    )
    .run();

  let route: ReviewRoute | undefined;
  try {
    const tenantId = ticket.project_id ? await ensureProjectTenant(env, ticket.project_id).catch(() => null) : null;
    const decision = await routeChange(env, {
      tenantId,
      projectId: ticket.project_id,
      entityType: 'ticket',
      entityId: String(args.ticketId),
      actorId: target?.model ?? null,
      facts: {
        artifactMode: 'external_target',
        touchedProtectedPaths: touched.length > 0,
        addsGrants: false,
        estimatedCostCents: Math.ceil(args.report.costUsd * 100),
        verifiersPassed: verify?.ok !== false && parsed.verdict !== 'fail',
        independentReviewPassed: independent && parsed.verdict === 'pass',
        independentReview: independent,
        requiresIndependentReview: requireIndependentReview,
        requesterRole: 'member',
        isProposed: false,
      },
    });
    route = decision.route;
  } catch {
    /* non-fatal policy routing when migrations/fixtures are partial */
  }

  return {
    runId: args.runId,
    verdict: parsed.verdict,
    headline: parsed.headline,
    points: parsed.points,
    buildOk: verify?.ok ?? null,
    buildOutput: verify?.output ?? '',
    model: target?.model ?? null,
    independent,
    truncated: preparedDiff.truncated,
    totalDiffChars: preparedDiff.totalDiffChars,
    evidence,
    route,
    createdAt: t,
  };
}
