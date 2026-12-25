/*
 * Catch-all email decision model (Cloudflare Workers AI — Clef / System One).
 *
 * Uses the Worker's built-in `env.AI` binding (`@cf/cloudflare/clef` by default,
 * also compatible with `@cf/cloudflare/clef-flash` and `typesafe/jev` on Workers AI)
 * — zero external API keys required.
 *
 * All question wording, criteria, thresholds and the deterministic routing
 * truth table live in this one module so routing behavior is auditable in a
 * single place.
 *
 * Design:
 *   - Judgments from Clef, decisions in code. Clef evaluates atomic, concrete
 *     questions about the inbound email in one parallel System One call.
 *   - Deterministic code maps calibrated probabilities + sender verification
 *     state into one of five channels:
 *       1. ticket          — verified portal client/admin asking for project work
 *       2. marketing       — outreach reply, opt-out, or DMARC report
 *       3. forward_ops     — technical/ops/billing/hosting or unverified work request → Ali
 *       4. forward_general — general business mail or ambiguous cases → Akif catch-all
 *       5. drop_spam       — strictly high-confidence unsolicited junk from unknown senders
 *   - Fail-safe: a missing AI binding or any inference error/timeout NEVER drops
 *     or bounces mail — it falls back deterministically to forwarding.
 */
import { isAutomatedReport } from './marketing.ts';
import { primaryAdminEmail, type Env } from './shared.ts';

export const DEFAULT_EMAIL_TRIAGE_MODEL = '@cf/cloudflare/clef';
export const DEFAULT_CATCHALL_FORWARD_EMAIL = 'mapetek@gmail.com';
const TRIAGE_TIMEOUT_MS = 15_000;
const MAX_CANDIDATE_PROJECTS = 12;

export const THRESHOLDS = {
  yes: 0.7,
  portalWorkYes: 0.5,
  no: 0.3,
  spamDrop: 0.9,
  spamActionMax: 0.2,
} as const;

/** Local parts that belong to technical/ops even when the decision model is unavailable. */
export const OPS_LOCAL_PARTS = new Set([
  'ops',
  'admin',
  'dev',
  'tech',
  'security',
  'billing',
  'support',
  'portal',
  'github',
  'cloudflare',
  'postmaster',
  'hostmaster',
  'abuse',
  'alerts',
  'noreply',
  'no-reply',
  'intercom',
]);

export interface TriageProject {
  id: string;
  slug: string;
  name: string;
  repo: string | null;
  brief: string | null;
}

export interface TriageUser {
  id: string;
  email: string;
  locale: string;
  role: string;
}

export interface CatchAllTriageInput {
  recipientLocal: string;
  envelopeFrom: string;
  headerFrom: string;
  verified: boolean;
  isAdminSender?: boolean;
  subject: string;
  body: string;
  isForwarded: boolean;
  attachmentNames: string[];
  user: TriageUser | null;
  isMarketingContact: boolean;
  candidateProjects: TriageProject[];
}

export interface EmailTriageVerdict {
  workRequest: number;
  outreachReply: number;
  technicalOrOps: number;
  unsolicitedSpam: number;
  mentionsProject: number | null;
  projectSlug: string | null;
  projectConfidence: number | null;
  /** The model's pick among our email targets: an inbox address, or 'ticket'. */
  target?: string | null;
  targetConfidence?: number | null;
  model: string;
}

export type CatchAllChannel = 'superagent' | 'ticket' | 'marketing' | 'forward_ops' | 'forward_general' | 'drop_spam';

export interface CatchAllDecision {
  channel: CatchAllChannel;
  target?: string;
  projectId?: string | null;
  reason: string;
  mode: 'deterministic' | 'workers_ai' | 'fallback';
  verdict?: EmailTriageVerdict;
  error?: string;
}

const BASE_QUESTIONS = {
  work_request: {
    type: 'noul',
    instructions:
      'Does this email ask for work, a bug fix, a change, a feature, support, or action on a client website, app, or software project (including when a team member forwards a client request)?',
    criteria: {
      true: 'Describes a task, bug, site edit, design tweak, deployment issue, or client request that should be tracked as a project work ticket, or forwards a client message asking for work',
      false:
        'General business correspondence, sales or marketing outreach, a routine billing receipt/invoice, an account verification code, a newsletter, spam, or personal conversation with no project work task',
    },
  },
  outreach_reply: {
    type: 'noul',
    instructions:
      'Is this email a reply to cold outreach or a marketing email, a prospective lead responding to an outreach campaign, or a request to unsubscribe or opt out from outreach?',
    criteria: {
      true: 'Replies to cold outreach or a marketing pitch, asks to be removed/unsubscribed/opted out, or responds to sales outreach about building or improving their website',
      false:
        'An existing client support or project request, internal team message, vendor or SaaS notification, billing receipt, or unrelated business mail',
    },
  },
  technical_or_ops: {
    type: 'noul',
    instructions:
      'Is this email technical, engineering, infrastructure, hosting, domain/DNS, GitHub, Cloudflare, developer-account, portal, security, or software billing/ops mail meant for the lead engineer?',
    criteria: {
      true: 'Hosting, DNS, SSL, Cloudflare, GitHub, Apple Developer, Google Play, Stripe or SaaS developer billing/invoices, security alerts, server or Worker alerts, bug reports, or technical vendor notices',
      false:
        'General business inquiries, partnerships, non-technical administrative mail, or general correspondence for the business side',
    },
  },
  unsolicited_spam: {
    type: 'noul',
    instructions:
      'Is this email clearly unsolicited spam, phishing, mass promotional junk, or a scam with no legitimate business or account relationship?',
    criteria: {
      true: 'Obvious unsolicited spam blast, SEO or backlink solicitation spam, phishing attempt, crypto/gambling promo, or mass marketing junk',
      false:
        'A real human inquiry, client or partner email, transactional receipt, invoice, verification code, security alert, or reply from a contacted prospect',
    },
  },
} as const;

/** Sanitize strings for System One JSON payloads: no control chars, no lone surrogates. */
export function printable(value: unknown, maxLen?: number): string {
  const raw = String(value ?? '');
  const wellFormed =
    typeof (raw as string & { toWellFormed?: () => string }).toWellFormed === 'function'
      ? (raw as string & { toWellFormed: () => string }).toWellFormed()
      : raw;
  const clean = wellFormed
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return typeof maxLen === 'number' ? clean.slice(0, maxLen) : clean;
}

export function opsForwardEmail(env: Env): string {
  return (env.OPS_FORWARD_EMAIL ?? '').trim().toLowerCase() || primaryAdminEmail(env) || 'malipetek@gmail.com';
}

export function catchAllForwardEmail(env: Env): string {
  return (env.CATCHALL_FORWARD_EMAIL ?? '').trim().toLowerCase() || DEFAULT_CATCHALL_FORWARD_EMAIL;
}

/**
 * Fast deterministic routes that need zero inference tokens:
 *   1. DMARC aggregate reports → marketing desk (logs dmarc_report quietly)
 *   2. Verified known marketing contact (who is not a portal user) → marketing desk
 */
export function preTriageCatchAll(input: CatchAllTriageInput): CatchAllDecision | null {
  if (isAutomatedReport({ headerFrom: input.headerFrom || input.envelopeFrom, subject: input.subject })) {
    return {
      channel: 'marketing',
      reason: 'dmarc_automated_report',
      mode: 'deterministic',
    };
  }
  if (input.verified && input.isMarketingContact && !input.user) {
    return {
      channel: 'marketing',
      reason: 'known_marketing_contact',
      mode: 'deterministic',
    };
  }
  return null;
}

/** Safe fallback when Workers AI is unbound or inference errors/times out. */
export function fallbackCatchAllRoute(input: CatchAllTriageInput, env: Env, reason: string, error?: string): CatchAllDecision {
  if (input.verified && input.isAdminSender) {
    return {
      channel: 'superagent',
      projectId: null,
      reason: `${reason}:admin_superagent`,
      mode: 'fallback',
      error,
    };
  }
  const local = input.recipientLocal.trim().toLowerCase();
  if (OPS_LOCAL_PARTS.has(local)) {
    return {
      channel: 'forward_ops',
      target: opsForwardEmail(env),
      reason: `${reason}:ops_alias`,
      mode: 'fallback',
      error,
    };
  }
  return {
    channel: 'forward_general',
    target: catchAllForwardEmail(env),
    reason: `${reason}:general_default`,
    mode: 'fallback',
    error,
  };
}

/**
 * `@cf/cloudflare/clef` requires an inner `model` selector (`"clef"` or `"clef-flash"`),
 * whereas `typesafe/jev*` on Workers AI takes `{ state, questions }` directly.
 */
function innerModelSelector(modelId: string): string | undefined {
  if (modelId === '@cf/cloudflare/clef') return 'clef';
  if (modelId === '@cf/cloudflare/clef-flash') return 'clef-flash';
  if (modelId === '@cf/cloudflare/clef-omni') return 'clef-omni';
  return undefined;
}

/** Build the Workers AI System One input payload for one catch-all email. */
export function buildDecisionModelInput(
  input: CatchAllTriageInput,
  modelId = DEFAULT_EMAIL_TRIAGE_MODEL,
  targets: { ali: string; akif: string } = { ali: 'malipetek@gmail.com', akif: 'mapetek@gmail.com' },
) {
  const projects =
    input.verified && (input.user || input.isAdminSender)
      ? input.candidateProjects.slice(0, MAX_CANDIDATE_PROJECTS)
      : [];
  const includeProjectMatch = projects.length >= 2;

  const state: Record<string, string | boolean> = {
    recipient_local: printable(input.recipientLocal, 80),
    sender_email: printable(input.headerFrom || input.envelopeFrom, 160),
    sender_verified: input.verified,
    sender_role: input.isAdminSender
      ? 'admin'
      : input.user
        ? input.user.role
        : input.isMarketingContact
          ? 'marketing_contact'
          : 'unknown',
    is_forwarded: input.isForwarded,
    has_attachments: input.attachmentNames.length > 0,
    subject: printable(input.subject, 300),
    body_excerpt: printable(input.body, 2500),
  };
  // The model cannot know who our inbox targets are: state the names and
  // aliases so "muhammet" or "Ali" in the body resolves to Ali's inbox.
  state.people = [
    `Ali = Muhammet Ali Petek, the owner and lead engineer (muhammet@ptechsolutions.net, ${targets.ali}).`,
    `Akif = Mehmet Akif Petek, business and partnerships (akif@ptechsolutions.net, ${targets.akif}).`,
  ].join(' ');
  if (input.attachmentNames.length > 0) {
    state.attachment_names = printable(input.attachmentNames.slice(0, 10).join(', '), 300);
  }
  if (projects.length > 0) {
    state.projects = printable(projects.map((p) => `${p.slug}: ${p.name}`).join('; '), 1000);
  }

  const questions: Record<string, Record<string, unknown>> = { ...BASE_QUESTIONS };
  if (includeProjectMatch) {
    const projectCriteria: Record<string, string> = {};
    for (const p of projects) {
      const details = [p.name, p.repo ? `repo: ${p.repo}` : '', p.brief ? printable(p.brief, 120) : '']
        .filter(Boolean)
        .join(' — ');
      projectCriteria[p.slug] = details || p.slug;
    }
    questions.mentions_project = {
      type: 'noul',
      instructions: 'Does this email specifically refer to one of the projects listed in `state.projects`?',
      criteria: {
        true: 'Names or clearly identifies one specific project, site, domain, or repo from `state.projects`',
        false: 'Does not identify a specific listed project, refers to a brand-new project, or is ambiguous',
      },
    };
    questions.project_slug = {
      type: 'choice',
      instructions: 'Which project listed in `state.projects` is this email about?',
      criteria: projectCriteria,
    };
  }

  // The three targets a catch-all email can go to: Ali's inbox, Akif's inbox,
  // or a portal ticket. The model picks by what the message says — so a
  // registered client can still send a note that is meant for Ali.
  questions.target = {
    type: 'choice',
    instructions:
      'Who is this email for? Pick the inbox it should reach, or ticket when it is a project work request for the portal.',
    criteria: {
      [targets.ali]:
        "Ali's inbox — Ali is Muhammet Ali Petek, the owner and lead engineer. Choose this when the email is meant for Ali or Muhammet (by name or by asking for the owner), or is about technical, ops, hosting, billing or security matters.",
      [targets.akif]:
        "Akif's inbox — Akif is Mehmet Akif Petek, business and partnerships. Choose this when the email is meant for Akif by name, or is general business or partnership mail.",
      ticket:
        'Open a portal ticket — the email asks for project work: a website change, a fix, a new feature, or other work that should be done and tracked in the portal.',
    },
  };

  const selector = innerModelSelector(modelId);
  return selector ? { model: selector, state, questions } : { state, questions };
}

function readNoul(answers: Record<string, any> | undefined, key: string): number | null {
  const val = answers?.[key]?.noul;
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

export type DecisionCallResult =
  | { ok: true; verdict: EmailTriageVerdict }
  | { ok: false; reason: string; error: string };

/** Run the Workers AI decision model (`@cf/cloudflare/clef` or `typesafe/jev`) via `env.AI`. */
export async function askDecisionModelForEmail(
  env: Env,
  input: CatchAllTriageInput,
  opts: { timeoutMs?: number } = {},
): Promise<DecisionCallResult> {
  if (!env.AI) {
    return { ok: false, reason: 'missing_ai_binding', error: 'Workers AI binding (AI) not configured' };
  }
  const modelId = (env.EMAIL_TRIAGE_MODEL ?? '').trim() || DEFAULT_EMAIL_TRIAGE_MODEL;
  const payload = buildDecisionModelInput(input, modelId, { ali: opsForwardEmail(env), akif: catchAllForwardEmail(env) });
  const timeoutMs = opts.timeoutMs ?? TRIAGE_TIMEOUT_MS;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const runPromise = (env.AI as unknown as { run(model: string, input: unknown): Promise<unknown> }).run(modelId, payload);
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Workers AI timeout after ${timeoutMs}ms`)), timeoutMs);
    });
    const raw = (await Promise.race([runPromise, timeoutPromise])) as Record<string, any> | null;
    const data = raw && typeof raw === 'object' && 'result' in raw && raw.result ? (raw.result as Record<string, any>) : raw;
    const answers = data?.answers as Record<string, any> | undefined;

    const workRequest = readNoul(answers, 'work_request');
    const outreachReply = readNoul(answers, 'outreach_reply');
    const technicalOrOps = readNoul(answers, 'technical_or_ops');
    const unsolicitedSpam = readNoul(answers, 'unsolicited_spam');
    if (workRequest === null || outreachReply === null || technicalOrOps === null || unsolicitedSpam === null) {
      return {
        ok: false,
        reason: 'workers_ai_bad_payload',
        error: 'Missing required noul answers from Workers AI decision response',
      };
    }

    const mentionsProject = readNoul(answers, 'mentions_project');
    const projectSlug = typeof answers?.project_slug?.choice === 'string' ? answers.project_slug.choice : null;
    const projectConfidence =
      typeof answers?.project_slug?.confidence === 'number' && Number.isFinite(answers.project_slug.confidence)
        ? answers.project_slug.confidence
        : null;
    const target = typeof answers?.target?.choice === 'string' ? answers.target.choice : null;
    const targetConfidence =
      typeof answers?.target?.confidence === 'number' && Number.isFinite(answers.target.confidence)
        ? answers.target.confidence
        : null;

    return {
      ok: true,
      verdict: {
        workRequest,
        outreachReply,
        technicalOrOps,
        unsolicitedSpam,
        mentionsProject,
        projectSlug,
        projectConfidence,
        target,
        targetConfidence,
        model: typeof data?.model === 'string' ? `${modelId}:${data.model}` : modelId,
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: 'workers_ai_error', error: msg.slice(0, 200) };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Pure deterministic truth table: maps calibrated probabilities + sender
 * verification state into a single concrete routing decision.
 */
export function decideCatchAllRoute(
  input: CatchAllTriageInput,
  verdict: EmailTriageVerdict,
  env: Env,
): CatchAllDecision {
  const local = input.recipientLocal.trim().toLowerCase();
  const hasContent = input.body.trim().length > 0 || input.attachmentNames.length > 0;
  const canCreateTicket = input.verified && input.user !== null && hasContent;

  const matchedProjectId = (() => {
    if (
      verdict.mentionsProject !== null &&
      verdict.mentionsProject >= THRESHOLDS.yes &&
      verdict.projectSlug
    ) {
      return input.candidateProjects.find((p) => p.slug === verdict.projectSlug)?.id ?? null;
    }
    return null;
  })();

  // 0. Verified admin emails on catch-all land directly on the Superagent,
  //    enriched with Clef's matched project and triage scores.
  if (input.verified && input.isAdminSender) {
    return {
      channel: 'superagent',
      projectId: matchedProjectId,
      reason: matchedProjectId ? 'admin_email_superagent_matched_project' : 'admin_email_superagent',
      mode: 'workers_ai',
      verdict,
    };
  }

  // 1. Outreach / marketing reply or opt-out (non-portal senders or known contacts).
  //    This changes sequence state, so it keeps its own path.
  if (
    verdict.outreachReply >= THRESHOLDS.yes &&
    verdict.unsolicitedSpam < THRESHOLDS.yes &&
    (!input.user || input.isMarketingContact)
  ) {
    return {
      channel: 'marketing',
      reason: 'decision_outreach_reply',
      mode: 'workers_ai',
      verdict,
    };
  }

  // 2. Strict spam guard: ONLY drop when unknown sender, not a marketing contact,
  //    spam >= 0.90, and every actionable signal is <= 0.20. It runs before the
  //    target pick so a spam blast never reaches someone's inbox.
  if (
    !input.user &&
    !input.isMarketingContact &&
    verdict.unsolicitedSpam >= THRESHOLDS.spamDrop &&
    verdict.workRequest <= THRESHOLDS.spamActionMax &&
    verdict.outreachReply <= THRESHOLDS.spamActionMax &&
    verdict.technicalOrOps <= THRESHOLDS.spamActionMax
  ) {
    return {
      channel: 'drop_spam',
      reason: 'decision_high_confidence_spam',
      mode: 'workers_ai',
      verdict,
    };
  }

  // 3. The model's target pick: Ali's inbox, Akif's inbox, or a ticket.
  //    Use the choice's top option directly: its `confidence` is a statistic
  //    on the shape of a three-way distribution (often 0.03–0.25) and is not
  //    a probability of being right, so it must never gate the pick.
  //    Content wins over the sender's portal account — a registered client
  //    can send a note that is meant for Ali, not a ticket.
  if (verdict.target === opsForwardEmail(env)) {
    return {
      channel: 'forward_ops',
      target: opsForwardEmail(env),
      reason: 'decision_target_ali',
      mode: 'workers_ai',
      verdict,
    };
  }
  if (verdict.target === catchAllForwardEmail(env)) {
    return {
      channel: 'forward_general',
      target: catchAllForwardEmail(env),
      reason: 'decision_target_akif',
      mode: 'workers_ai',
      verdict,
    };
  }
  if (verdict.target === 'ticket' && canCreateTicket && verdict.unsolicitedSpam < THRESHOLDS.yes) {
    const projectId =
      matchedProjectId ??
      (input.candidateProjects.length === 1 && input.user?.role === 'client' ? input.candidateProjects[0].id : null);
    return {
      channel: 'ticket',
      projectId,
      reason: projectId ? 'decision_target_ticket_matched_project' : 'decision_target_ticket',
      mode: 'workers_ai',
      verdict,
    };
  }

  // 4. Portal ticket: verified registered client asking for project work.
  //    (Also catches a ticket pick that cannot be filed yet.)
  const isPortalWork =
    verdict.workRequest >= THRESHOLDS.yes ||
    (local === 'portal' && verdict.workRequest >= THRESHOLDS.portalWorkYes && verdict.unsolicitedSpam < THRESHOLDS.no);

  if (canCreateTicket && isPortalWork && verdict.unsolicitedSpam < THRESHOLDS.yes) {
    let projectId: string | null = matchedProjectId;
    if (!projectId && input.candidateProjects.length === 1 && input.user!.role === 'client') {
      projectId = input.candidateProjects[0].id;
    }
    return {
      channel: 'ticket',
      projectId,
      reason: projectId ? 'decision_work_request_matched_project' : 'decision_work_request',
      mode: 'workers_ai',
      verdict,
    };
  }

  // 5. Lead engineer / technical & ops inbox (Ali).
  //    Also catches unverified or unknown senders asking for project work so
  //    real leads/clients emailing from an unregistered address are never lost.
  if (verdict.workRequest >= THRESHOLDS.yes && verdict.unsolicitedSpam < THRESHOLDS.yes) {
    return {
      channel: 'forward_ops',
      target: opsForwardEmail(env),
      reason: input.user ? 'decision_unverified_work_request' : 'decision_external_work_request',
      mode: 'workers_ai',
      verdict,
    };
  }

  if (verdict.technicalOrOps >= THRESHOLDS.yes && verdict.unsolicitedSpam < THRESHOLDS.yes) {
    return {
      channel: 'forward_ops',
      target: opsForwardEmail(env),
      reason: 'decision_technical_or_ops',
      mode: 'workers_ai',
      verdict,
    };
  }

  // 5. Ops/technical alias tie-breaker when probabilities are ambiguous (0.3..0.7).
  if (OPS_LOCAL_PARTS.has(local) && verdict.unsolicitedSpam < THRESHOLDS.yes) {
    return {
      channel: 'forward_ops',
      target: opsForwardEmail(env),
      reason: 'decision_ambiguous_ops_alias',
      mode: 'workers_ai',
      verdict,
    };
  }

  // 6. Default safe catch-all: general business / partnerships / ambiguous → Akif.
  return {
    channel: 'forward_general',
    target: catchAllForwardEmail(env),
    reason: 'decision_general_catchall',
    mode: 'workers_ai',
    verdict,
  };
}

/** Full catch-all email triage pipeline: deterministic fast-paths → Workers AI Clef → fail-safe. */
export async function triageCatchAllEmail(
  env: Env,
  input: CatchAllTriageInput,
  opts: { timeoutMs?: number } = {},
): Promise<CatchAllDecision> {
  const fast = preTriageCatchAll(input);
  if (fast) return fast;

  const res = await askDecisionModelForEmail(env, input, opts);
  if (!res.ok) {
    console.error(
      'email_triage_unavailable',
      JSON.stringify({
        local: input.recipientLocal,
        from: input.headerFrom || input.envelopeFrom,
        reason: res.reason,
        error: res.error,
      }),
    );
    return fallbackCatchAllRoute(input, env, res.reason, res.error);
  }
  return decideCatchAllRoute(input, res.verdict, env);
}
