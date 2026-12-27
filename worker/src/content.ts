/*
 * The content cycle: a fleet agent writes the week's X and LinkedIn posts.
 *
 * A cycle ticket is filed on a node like any approved system ticket, with a
 * brief instead of a request. The agent reads the launch kit in the worktree
 * and the recent posts the brief lists, then answers with a small block at the
 * end of its summary:
 *
 *   <<<OUTBOX
 *   {"posts":[{"channel":"x","text":"…"}, …]}
 *   OUTBOX>>>
 *
 * The outbox is the only thing this module trusts, and it trusts it only as
 * far as `cleanPost` says: right channel, right length, no model names, no
 * invented claims. Whatever passes is scheduled on the next Tuesday, Thursday
 * and Saturday, and shows up in the marketing desk like a hand-written post.
 *
 * The posts in the store are the memory. Every brief lists the last dozen, so
 * the agent does not repeat an angle it cannot see; nothing lives in a file
 * the agent writes, because each run starts from a fresh worktree.
 */
import { now, type Env } from './shared.ts';
import { mailAli, siteUrl } from './portal.ts';

const DAY = 86_400;
const MINUTE = 60;

const chunk = <T>(list: T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
};

/** The repo whose worktree the agent works in. */
export const CYCLE_PROJECT = 'ptechsolutions';
/** How many posts one cycle writes. */
export const CYCLE_POSTS = 3;
/** A cycle ticket younger than this is not joined by another. */
const RETRY_AFTER = DAY;
/** A cycle that queued posts is not repeated for a week. */
const WEEKLY = 6 * DAY + 12 * 3600;
/** Scheduled posts that already fill the next week mean there is work left to do. */
const STOCK = 3;

/** Local publishing slots, one per post, in the order they are handed out. */
export const CONTENT_SLOTS = [
  { weekday: 2, hour: 9, minute: 30 }, // Tuesday
  { weekday: 4, hour: 9, minute: 30 }, // Thursday
  { weekday: 6, hour: 10, minute: 0 }, // Saturday
] as const;

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Unix seconds → a short local label such as `Tue 3 Nov 09:30`. */
export function slotLabel(at: number, offsetMinutes: number): string {
  const local = at + offsetMinutes * MINUTE;
  const day = Math.floor(local / DAY);
  const rem = local - day * DAY;
  const hour = String(Math.floor(rem / 3600)).padStart(2, '0');
  const minute = String(Math.floor((rem % 3600) / 60)).padStart(2, '0');
  return `${WEEKDAYS[((day + 4) % 7 + 7) % 7]} ${dayLabel(at, offsetMinutes)} ${hour}:${minute}`;
}

/** `3 Nov`, for titles and lists. */
export function dayLabel(at: number, offsetMinutes: number): string {
  const date = new Date(Math.floor((at + offsetMinutes * MINUTE) / DAY) * DAY * 1000);
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]}`;
}

/** The next local slots after `from` that nothing is scheduled in, oldest first. */
export function nextSlots(
  from: number,
  count: number,
  offsetMinutes: number,
  taken: ReadonlySet<number> = new Set(),
): number[] {
  const out: number[] = [];
  const day = Math.floor((from + offsetMinutes * MINUTE) / DAY);
  for (let offset = 0; out.length < count && offset <= 7 * (count + 1); offset += 1) {
    const index = day + offset;
    const weekday = ((index + 4) % 7 + 7) % 7;
    for (const slot of CONTENT_SLOTS) {
      if (slot.weekday !== weekday) continue;
      const at = index * DAY + slot.hour * 3600 + slot.minute * MINUTE - offsetMinutes * MINUTE;
      if (at > from && !taken.has(at)) out.push(at);
      if (out.length === count) break;
    }
  }
  return out;
}

export interface OutboxPost {
  channel: 'x' | 'linkedin';
  text: string;
}

export type CleanPost = { ok: true; text: string } | { ok: false; reason: string };

const BANNED = [
  { pattern: /\bai[- ]powered\b/i, reason: 'says “AI-powered”' },
  // The reader's own tools (ChatGPT, Claude, Claude Code) may be named: the
  // audience is people vibe coding with them. The companies and the models
  // behind our own agents may not.
  { pattern: /\b(openai|anthropic|deepseek|gemini|copilot)\b/i, reason: 'names a model or provider' },
  { pattern: /\b(we|our|i|my)\b[^.?!\n]{0,30}\b(claude|chatgpt)\b/i, reason: 'names the model behind our agents' },
  { pattern: /\bgpt-?\d/i, reason: 'names a model or provider' },
  { pattern: /\b(guarantee[ds]?|risk[- ]free)\b/i, reason: 'makes a guarantee' },
  { pattern: /\b(10x|100x)\b/i, reason: 'claims a multiplier' },
];

/*
 * Machine tells (marketing/style/README.md). Only the ones precise enough to
 * reject on sight; everything fuzzier (fragment triads, quotable closers) is
 * left to the rewrite pass the brief asks for. Exported for the tests.
 */
export const SLOP: { pattern: RegExp; reason: string }[] = [
  { pattern: /\u2014/, reason: 'uses an em dash' },
  {
    // A sentence that opens with "Not ...", or "is not a/the/about ...", then
    // pivots. Plain negation ("you do not need a call, but you can") is fine.
    pattern:
      /(?:^|[.!?]\s+|\n)not [^.!?\n]{1,60}?[,;:\u2013]\s*(?:but|it'?s|it is|they'?re|they are)\b|\b(?:is|are|was|were|'s|'re) not (?:a|an|the|about|only|merely)\b[^.!?\n]{1,60}?[,;:\u2013]\s*(?:but|it'?s|it is|they'?re|they are)\b/i,
    reason: 'uses a "not X, but Y" contrast',
  },
  { pattern: /\b(it'?s|it is|this is|that'?s|that is) not [^.!?\n]{1,60}\.\s*(it'?s|it is|this is|that'?s|that is)\b/i, reason: 'uses an "it\'s not X. It\'s Y." contrast' },
  { pattern: /\bnot just\b/i, reason: 'says "not just"' },
  {
    pattern: /\b(here'?s|here is) (what|the thing|why|how|the deal|the kicker)\b|\bthe (truth|reality|uncomfortable truth) is\b|\blet that sink in\b|\bmake no mistake\b|\bfull stop\b/i,
    reason: 'clears its throat ("here\'s what", "the truth is"...)',
  },
  {
    // "Foster" and "landscape" stay in the unslop guidance: they can also be
    // a surname or an ordinary word, so this hard gate cannot reject them.
    pattern: /\b(delve|tapestry|testament|game[- ]?changer|seamless(ly)?|leverag(e|es|ing)|unlock(s|ing)?|elevate[sd]?|empower(s|ing)?|supercharg\w*|robust|pivotal|ever[- ]evolving|in today'?s|in a world where|at its core|additionally|crucial|enhanc\w*|showcas\w*|underscor\w*|vibrant)\b/i,
    reason: 'uses stock AI vocabulary',
  },
  {
    pattern:
      /\b(?:it is|it's) (?:important|worth) (?:to note|noting)\b|\bneedless to say\b|\b(?:in conclusion|to sum up)\b|\b(?:i hope this helps|let me know if you (?:have|need|want))\b|\b(?:let'?s|let us) (?:dive in|dive into|unpack|explore)\b|(?:^|\n)\s*(?:great|excellent) question\b/i,
    reason: 'uses a chatbot line or canned transition',
  },
  {
    pattern: /\b(?:serves? as|stands? as|boasts?)\b|\b(?:plays?|played) a (?:crucial|pivotal) role\b/i,
    reason: 'uses an inflated copula or stock phrase',
  },
  {
    pattern: /\b(the question i (hear|get) (most|all the time)|people (always|often|keep) ask|clients (tell|ask) me)\b/i,
    reason: 'invents an audience',
  },
  {
    // The voice is shown, never announced (marketing/style/voice.md).
    pattern:
      /\b(?:i'?m|i am) (?:(?:really|just|not) )?(?:bad|terrible|awful|not good|no good) at (?:sales|selling|marketing|writing|this)\b|\bi'?m not (?:a|much of a) (?:marketer|salesman|sales ?person|writer)\b|\bto be (?:honest|frank|blunt)\b|\bi'?ll (?:just )?(?:say it|be) (?:plainly|straight|blunt|honest|frank)\b|\bthis (?:isn'?t|is not) a (?:sales )?pitch\b/i,
    reason: 'announces its own style ("I\'m bad at sales", "to be honest")',
  },
];

/*
 * Links: one, and only to ptechsolutions.net — the guide engine's whole point
 * is that a post can point at a guide we published. Every other URL is a
 * reason to refuse the post.
 */
const LINK_RE = /https?:\/\/[^\s<>"')\]]+/g;
const ALLOWED_LINK = 'https://ptechsolutions.net/';

/** One post, or the reason it cannot go out as written. */
export function cleanPost(raw: unknown, channel: 'x' | 'linkedin'): CleanPost {
  if (typeof raw !== 'string') return { ok: false, reason: 'not text' };
  const text = raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!text) return { ok: false, reason: 'empty' };
  if (text.includes('<<<OUTBOX') || text.includes('OUTBOX>>>')) return { ok: false, reason: 'contains the outbox marker' };
  const links = text.match(LINK_RE) ?? [];
  if (links.some((link) => !link.startsWith(ALLOWED_LINK))) return { ok: false, reason: 'links outside ptechsolutions.net' };
  if (links.length > 1) return { ok: false, reason: 'more than one link' };
  const limit = channel === 'x' ? 280 : 3_000;
  // X counts every URL as 23 characters however long it is; count it that way.
  const length = channel === 'x' ? text.replace(LINK_RE, 'x'.repeat(23)).length : text.length;
  if (length > limit) return { ok: false, reason: `${length} characters, ${channel} allows ${limit}` };
  for (const rule of BANNED) if (rule.pattern.test(text)) return { ok: false, reason: rule.reason };
  for (const rule of SLOP) if (rule.pattern.test(text)) return { ok: false, reason: `reads as machine-written: ${rule.reason}` };
  const hashtags = text.match(/#[A-Za-z0-9_]+/g) ?? [];
  if (hashtags.length > 2) return { ok: false, reason: `${hashtags.length} hashtags` };
  return { ok: true, text };
}

/**
 * Did this post open the way a recent one did? The first four words,
 * lowercased and stripped of punctuation, are the opener; "Vibe contracting
 * is a/the/…" was the tell the desk kept repeating. `others` is the recent
 * posts' texts plus the earlier posts of the same batch.
 */
const openerOf = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 4)
    .join(' ');

export function repeatsOpener(text: string, others: readonly string[]): boolean {
  const opener = openerOf(text);
  if (!opener) return false;
  return others.some((other) => openerOf(other) === opener);
}

/** The posts in an agent's summary, or null when the block is missing or unreadable. */
export function parseOutbox(summary: string): OutboxPost[] | null {
  const start = summary.lastIndexOf('<<<OUTBOX');
  if (start < 0) return null;
  const end = summary.indexOf('OUTBOX>>>', start + 9);
  if (end < 0) return null;
  const raw = summary
    .slice(start + 9, end)
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```$/, '')
    .trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const posts = (parsed as { posts?: unknown })?.posts;
  if (!Array.isArray(posts)) return null;
  return posts.filter(
    (post): post is OutboxPost =>
      Boolean(post) &&
      (post.channel === 'x' || post.channel === 'linkedin') &&
      typeof post.text === 'string',
  );
}

interface RecentPost {
  channel: string;
  body: string;
  status: string;
  at: number;
}

/**
 * The desk's UTC offset, read here so this module does not import the router
 * (the router imports it). Same default and bounds as the marketing settings.
 */
async function readOffset(env: Env): Promise<number> {
  const row = await env.DB.prepare(`SELECT value FROM settings WHERE key = 'marketing_utc_offset'`)
    .first<{ value: string }>();
  try {
    const value = Number(JSON.parse(row?.value ?? '180'));
    return Number.isInteger(value) && value >= -720 && value <= 840 ? value : 180;
  } catch {
    return 180;
  }
}

/** The desk's voice notes, read the same way and for the same reason as the offset. */
/** Desk setting: written posts wait as drafts until Ali approves them. On unless switched off. */
async function readPostApproval(env: Env): Promise<boolean> {
  const row = await env.DB.prepare(`SELECT value FROM settings WHERE key = 'marketing_post_approval'`).first<{ value: string }>();
  try {
    return JSON.parse(row?.value ?? 'true') !== false;
  } catch {
    return true;
  }
}

/** Desk setting: hours a cycle's posts wait as drafts before they schedule themselves. */
async function readPostHold(env: Env): Promise<number> {
  const row = await env.DB.prepare(`SELECT value FROM settings WHERE key = 'marketing_post_hold_hours'`).first<{ value: string }>();
  try {
    const value = Number(JSON.parse(row?.value ?? '24'));
    return Number.isInteger(value) && value >= 0 && value <= 168 ? value : 24;
  } catch {
    return 24;
  }
}

/**
 * Which slot each released draft gets. A draft whose slot is still in the
 * future keeps it (it is simply absent from the result); one whose slot
 * already passed — or that never had one — moves to the next free content
 * slot, so a backlog of stale drafts does not all fire at once. `taken` is
 * every slot a scheduled post or a still-held draft already owns.
 */
export function heldPostSlots(input: {
  drafts: readonly { id: number; scheduledAt: number | null }[];
  taken: ReadonlySet<number>;
  t: number;
  offsetMinutes: number;
}): Map<number, number> {
  const out = new Map<number, number>();
  const passed = input.drafts
    .filter((draft) => draft.scheduledAt === null || draft.scheduledAt <= input.t)
    .sort((a, b) => a.id - b.id);
  const fresh = nextSlots(input.t, passed.length, input.offsetMinutes, input.taken);
  passed.forEach((draft, index) => {
    const slot = fresh[index];
    if (slot !== undefined) out.set(draft.id, slot);
  });
  return out;
}

/**
 * The cron's half of post approval: a cycle's drafts that have waited out the
 * hold schedule themselves, so a week of posts does not pile up unread. A
 * slot that already passed moves to the next free content slot rather than
 * firing late all at once. Hold 0 means Ali approves every post, like before.
 */
export async function releaseHeldPosts(env: Env, t = now()): Promise<number> {
  const hold = await readPostHold(env);
  if (!hold) return 0;
  const { results: drafts } = await env.DB.prepare(
    `SELECT id, scheduled_at FROM marketing_messages
      WHERE channel IN ('x', 'linkedin') AND status = 'draft' AND kind = 'auto' AND created_at <= ?
      ORDER BY id`,
  )
    .bind(t - hold * 3600)
    .all<{ id: number; scheduled_at: number | null }>();
  if (!drafts?.length) return 0;

  const offset = await readOffset(env);
  const { results: busy } = await env.DB.prepare(
    `SELECT scheduled_at FROM marketing_messages
      WHERE channel IN ('x', 'linkedin') AND status IN ('scheduled', 'draft') AND scheduled_at > ?`,
  )
    .bind(t)
    .all<{ scheduled_at: number }>();
  const taken = new Set((busy ?? []).map((row) => row.scheduled_at));
  const slots = heldPostSlots({
    drafts: drafts.map((row) => ({ id: row.id, scheduledAt: row.scheduled_at })),
    taken,
    t,
    offsetMinutes: offset,
  });

  const updates = drafts.map((row) =>
    env.DB.prepare(
      `UPDATE marketing_messages SET status = 'scheduled', scheduled_at = COALESCE(?, scheduled_at), updated_at = ?
        WHERE id = ? AND status = 'draft'`,
    ).bind(slots.get(row.id) ?? null, t, row.id),
  );
  for (const batch of chunk(updates, 50)) await env.DB.batch(batch);
  await event(env, 'auto_approved', `${drafts.length} post${drafts.length === 1 ? '' : 's'} released after the ${hold}h hold`);
  return drafts.length;
}

async function readVoiceNotes(env: Env): Promise<string> {
  const row = await env.DB.prepare(`SELECT value FROM settings WHERE key = 'marketing_voice_notes'`)
    .first<{ value: string }>();
  try {
    const raw: unknown = JSON.parse(row?.value ?? '""');
    return typeof raw === 'string' ? raw.trim().slice(0, 800) : '';
  } catch {
    return '';
  }
}

/** The audit trail row the desk's recent-events list reads. */
async function event(env: Env, kind: string, detail: string): Promise<void> {
  await env.DB.prepare('INSERT INTO marketing_events (message_id, contact_id, kind, detail, created_at) VALUES (NULL, NULL, ?, ?, ?)')
    .bind(kind, detail.slice(0, 2000), now())
    .run();
}

/** The last dozen social posts, oldest first — what the agent must not repeat. */
async function recentPosts(env: Env): Promise<RecentPost[]> {
  const { results } = await env.DB.prepare(
    `SELECT channel, body, status, COALESCE(sent_at, scheduled_at, created_at) AS at
       FROM marketing_messages WHERE channel IN ('x', 'linkedin')
      ORDER BY at DESC, id DESC LIMIT 12`,
  ).all<RecentPost>();
  return (results ?? []).reverse();
}

/** Up to five newest guides the SEO desk knows about, for the brief's link slot. */
async function recentGuides(env: Env): Promise<{ title: string; url: string }[]> {
  const row = await env.DB.prepare(`SELECT value FROM settings WHERE key = 'seo_guides'`).first<{ value: string }>();
  try {
    const parsed = JSON.parse(row?.value ?? '[]') as unknown;
    const list = Array.isArray(parsed) ? parsed : ((parsed as { guides?: unknown })?.guides ?? []);
    if (!Array.isArray(list)) return [];
    return list
      .map((guide) => {
        const row = guide as { title?: unknown; url?: unknown; published?: unknown };
        return {
          title: typeof row.title === 'string' ? row.title.slice(0, 120) : '',
          url: typeof row.url === 'string' ? row.url : '',
          published: typeof row.published === 'string' ? row.published : '',
        };
      })
      .filter((guide) => guide.title && guide.url.startsWith('https://ptechsolutions.net/'))
      .sort((a, b) => b.published.localeCompare(a.published))
      .slice(0, 5)
      .map(({ title, url }) => ({ title, url }));
  } catch {
    return [];
  }
}

function history(posts: RecentPost[], offsetMinutes: number): string {
  if (!posts.length) return 'Nothing has gone out yet. These are the first posts.';
  return posts
    .map((post, index) => {
      const label = `${post.channel === 'x' ? 'X' : 'LinkedIn'}, ${post.status === 'sent' ? 'published' : post.status} ${dayLabel(post.at, offsetMinutes)}`;
      return `${index + 1}. [${label}]\n${post.body.split('\n').map((line) => `   ${line}`).join('\n')}`;
    })
    .join('\n\n');
}

function brief(posts: RecentPost[], offsetMinutes: number, voice: string, guides: { title: string; url: string }[] = []): string {
  return [
    "Write next week's X and LinkedIn posts — two for X, one for LinkedIn.",
    '',
    'Read these first, in this folder:',
    '- marketing/style/voice.md — how Ali writes, as rules. Write as him. This file wins',
    '  over any other wording about voice.',
    '- marketing/launch/social.md — cadence and the ideas already used',
    '- marketing/launch/proof.md — the only numbers you may use',
    '- marketing/kit.md — what the product is, if you need the framing',
    '- marketing/style/README.md — how to write so it does not read as machine-written,',
    '  and the three skills it points to (humanizer, stop-slop, unslop). This is mandatory.',
    ...(voice ? ['', 'The desk adds this about voice; follow it over the kit where they disagree:', voice] : []),
    '',
    'Recent posts, oldest first. Do not repeat an angle that is already here:',
    '',
    history(posts, offsetMinutes),
    '',
    ...(guides.length
      ? [
          'Guides on ptechsolutions.net that exist today. If one fits a post, that',
          'post may link to it; only ptechsolutions.net links are allowed at all:',
          ...guides.map((guide) => `- ${guide.title}: ${guide.url}`),
          '',
        ]
      : []),
    'Write:',
    '- two posts for X, each 280 characters or fewer including line breaks',
    '- one post for LinkedIn, 3,000 characters or fewer',
    '',
    'Rules:',
    '- Who reads this: owners and managers of small and medium businesses who want',
    '  changes on their website or a custom tool and do not want to wait a week for an',
    '  agency. Some of them build parts with ChatGPT or Claude themselves.',
    '- Each post is about ONE real thing: one number from proof.md, one step of how a',
    '  change goes from request to live, one decision in how the service works and why,',
    '  or one thing a reader can do themselves with their own AI tool. No two posts in',
    '  this batch and the recent posts above may share the same subject.',
    '- A post is not an ad. At most one of the three posts may name the price or link to',
    '  ptechsolutions.net/portal; the others end when the point is made. Never open with',
    '  a question list, never with the service name, never with "Vibe contracting".',
    '- The service may be called vibe contracting, at most once per post and never as',
    '  the first words. Do not define it unless the post is about what it is.',
    '- First person, in Ali\'s voice (voice.md): literal, the reasoning visible, short',
    '  lines, numbers instead of size words, no idioms, no hedges, no persuasion devices.',
    '  Never describe the writer (no "veteran programmer", no "senior engineers").',
    '- Never invent a friend, a client, a conversation or a result. A personal story only',
    '  if the desk\'s voice notes above give one.',
    '- No "AI-powered", no names of the models or providers behind our agents (the',
    '  reader\'s own ChatGPT or Claude may be named), no more than two hashtags.',
    '- Every number must appear in proof.md. If a post needs a number that is not',
    '  there, write a different post.',
    '- Each post stands alone months from now: no “this week”, no thread references,',
    '  no numbering.',
    '- Do not open two posts the same way; never open with "Vibe contracting is".',
    '- Write each post, then rewrite it the way marketing/style/README.md says: mark',
    '  the tells with marketing/style/humanizer/SKILL.md, rewrite the whole post, and',
    '  score it with the stop-slop rubric. Rewrite anything under 40/50.',
    '- After that score, read marketing/style/unslop/SKILL.md and run its checklist',
    '  as a separate final pass. This is mandatory. Fix what it marks without',
    '  changing a fact, number or link.',
    '- These get a post refused outright: an em dash, "not X, but Y" or "not just",',
    '  "here\'s what/why/the thing", "the truth is", stock AI words (delve, seamless,',
    '  leverage, unlock, elevate, robust...), and invented audiences ("the question I',
    '  hear most"). No fragment triads, no closing one-liner built to be quoted.',
    '- In the prose before the block, give each post\'s stop-slop score in one line.',
    '- Text only. Do not change or commit any files.',
    '',
    'End your reply with this block, and nothing after it:',
    '',
    '<<<OUTBOX',
    '{"posts":[{"channel":"x","text":"..."},{"channel":"x","text":"..."},{"channel":"linkedin","text":"..."}]}',
    'OUTBOX>>>',
    '',
    'Keep the prose before it to a few lines: the report keeps the first 8,000',
    'characters, and a block cut in half is a week without posts.',
    'The Worker schedules whatever parses there and ignores the rest of your reply.',
  ].join('\n');
}

export interface CycleResult {
  filed: boolean;
  id?: number;
  reason?: string;
}

/**
 * File one cycle ticket if the queue needs posts. Runs every five minutes and
 * is idempotent: one open cycle at a time, one attempt a day, one success a
 * week, and never while the next week is already stocked.
 */
export async function ensureContentCycle(env: Env, t = now(), options: { force?: boolean } = {}): Promise<CycleResult> {
  const project = await env.DB.prepare('SELECT id FROM projects WHERE slug = ?').bind(CYCLE_PROJECT).first<{ id: string }>();
  if (!project) return { filed: false, reason: 'no_project' };

  const open = await env.DB.prepare(
    `SELECT id FROM tickets WHERE marketing_cycle = 1 AND status IN ('approved', 'in_progress') LIMIT 1`,
  ).first<{ id: number }>();
  if (open) return { filed: false, reason: 'open_cycle', id: open.id };

  if (!options.force) {
    const recent = await env.DB.prepare(
      `SELECT id FROM tickets WHERE marketing_cycle > 0 AND created_at > ? ORDER BY created_at DESC LIMIT 1`,
    )
      .bind(t - RETRY_AFTER)
      .first<{ id: number }>();
    if (recent) return { filed: false, reason: 'recent_cycle', id: recent.id };

    const queued = await env.DB.prepare(
      `SELECT id FROM tickets WHERE marketing_cycle = 2 AND created_at > ? ORDER BY created_at DESC LIMIT 1`,
    )
      .bind(t - WEEKLY)
      .first<{ id: number }>();
    if (queued) return { filed: false, reason: 'weekly_cycle', id: queued.id };

    const stock = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM marketing_messages
        WHERE channel IN ('x', 'linkedin') AND status IN ('scheduled', 'draft') AND scheduled_at > ?`,
    )
      .bind(t)
      .first<{ n: number }>();
    // Drafts waiting for approval count as stock: an unread week must not pile up another.
    if ((stock?.n ?? 0) >= STOCK) return { filed: false, reason: 'stocked' };
  }

  const admin = await env.DB.prepare(`SELECT id FROM users WHERE role = 'admin' ORDER BY created_at LIMIT 1`).first<{ id: string }>();
  if (!admin) return { filed: false, reason: 'no_admin' };

  const offset = await readOffset(env);
  const voice = await readVoiceNotes(env);
  const posts = await recentPosts(env);
  const guides = await recentGuides(env);
  const first = nextSlots(t, 1, offset)[0] ?? t;
  const title = `Social posts for the week of ${dayLabel(first, offset)}`;

  const ticket = await env.DB.prepare(
    `INSERT INTO tickets (user_id, project_id, title, status, kind, source, priority, requires, executor, attention, marketing_cycle, created_at, updated_at)
     VALUES (?, ?, ?, 'approved', 'system', 'dsh', 0, '[]', NULL, 'auto', 1, ?, ?) RETURNING id`,
  )
    .bind(admin.id, project.id, title, t, t)
    .first<{ id: number }>();
  if (!ticket) return { filed: false, reason: 'insert_failed' };

  await env.DB.prepare(`INSERT INTO ticket_messages (ticket_id, author, body, internal, created_at) VALUES (?, 'ali', ?, 1, ?)`)
    .bind(ticket.id, brief(posts, offset, voice, guides), t)
    .run();
  return { filed: true, id: ticket.id };
}

export interface CycleFinish {
  handled: boolean;
  queued: number;
  slots: number[];
  reason?: string;
}

/** Note something on the cycle ticket, then leave it where finishRun put it. */
async function note(env: Env, ticketId: number, body: string): Promise<void> {
  await env.DB.prepare(`INSERT INTO ticket_messages (ticket_id, author, body, internal, created_at) VALUES (?, 'system', ?, 1, ?)`)
    .bind(ticketId, body, now())
    .run();
}

/**
 * Turn a cycle run's summary into scheduled posts. Called after finishRun has
 * closed the run, so the ticket already reads “In review”; a cycle that queued
 * its posts moves to done, one that did not stays there for Ali to see.
 */
export async function finishContentCycle(env: Env, ticketId: number, summary: string, ok: boolean): Promise<CycleFinish> {
  const ticket = await env.DB.prepare('SELECT id, marketing_cycle FROM tickets WHERE id = ?')
    .bind(ticketId)
    .first<{ id: number; marketing_cycle: number }>();
  if (!ticket || ticket.marketing_cycle !== 1) return { handled: false, queued: 0, slots: [] };

  if (!ok) {
    await note(env, ticketId, 'The run failed, so no posts were queued. The cycle tries again tomorrow.');
    await event(env, 'cycle_failed', `#${ticketId}: run failed`);
    return { handled: true, queued: 0, slots: [], reason: 'run_failed' };
  }

  const posts = parseOutbox(summary);
  if (!posts) {
    await note(env, ticketId, 'The reply had no readable outbox block, so no posts were queued. The cycle tries again tomorrow.');
    await event(env, 'cycle_failed', `#${ticketId}: no outbox`);
    return { handled: true, queued: 0, slots: [], reason: 'no_outbox' };
  }

  // The last dozen posts are the opener memory, plus each earlier post of
  // this batch: three posts that open the same way is the tell being fixed.
  const recent = await recentPosts(env);
  const openers = recent.map((post) => post.body);
  const valid: OutboxPost[] = [];
  const skipped: string[] = [];
  for (const post of posts) {
    const clean = cleanPost(post.text, post.channel);
    if (clean.ok && repeatsOpener(clean.text, openers)) {
      skipped.push(`${post.channel}: repeats the opening of a recent post`);
      continue;
    }
    if (clean.ok) {
      valid.push({ channel: post.channel, text: clean.text });
      openers.push(clean.text);
    } else skipped.push(`${post.channel}: ${clean.reason}`);
  }
  if (valid.length > CYCLE_POSTS) valid.length = CYCLE_POSTS;

  if (!valid.length) {
    await note(
      env,
      ticketId,
      `No post in the outbox passed the checks, so nothing was queued.${skipped.length ? `\n\n- ${skipped.join('\n- ')}` : ''}\n\nThe cycle tries again tomorrow.`,
    );
    await event(env, 'cycle_failed', `#${ticketId}: nothing usable`);
    return { handled: true, queued: 0, slots: [], reason: 'no_valid_posts' };
  }

  const offset = await readOffset(env);
  const t = now();
  // Two cycles can finish before a post goes out; a second cycle must not
  // stack its posts on slots the first one already booked.
  const booked = await env.DB.prepare(
    `SELECT scheduled_at FROM marketing_messages
      WHERE channel IN ('x', 'linkedin') AND status IN ('scheduled', 'draft') AND scheduled_at > ?`,
  )
    .bind(t)
    .all<{ scheduled_at: number }>();
  const taken = new Set(booked.results.map((row) => row.scheduled_at));
  const slots = nextSlots(t, valid.length, offset, taken);
  // With approval on, a post holds its slot as a draft; approving it schedules it there.
  const approval = await readPostApproval(env);
  const hold = approval ? await readPostHold(env) : 0;
  await env.DB.batch(
    valid.map((post, index) =>
      env.DB.prepare(
        `INSERT INTO marketing_messages
           (channel, kind, contact_id, campaign, step, to_email, subject, body, status, scheduled_at, created_at, updated_at)
         VALUES (?, 'auto', NULL, 'auto', ?, NULL, NULL, ?, ?, ?, ?, ?)`,
      ).bind(post.channel, index, post.text, approval ? 'draft' : 'scheduled', slots[index] ?? t, t, t),
    ),
  );

  const plan = valid
    .map((post, index) => `${post.channel === 'x' ? 'X' : 'LinkedIn'} — ${slotLabel(slots[index] ?? t, offset)}`)
    .join('\n');
  await env.DB.batch([
    env.DB.prepare(`UPDATE tickets SET status = 'done', marketing_cycle = 2, updated_at = ? WHERE id = ?`).bind(t, ticketId),
    env.DB.prepare(`INSERT INTO ticket_messages (ticket_id, author, body, internal, created_at) VALUES (?, 'system', ?, 1, ?)`).bind(
      ticketId,
      [
        `Queued ${valid.length} post${valid.length === 1 ? '' : 's'}:`,
        plan,
        '',
        approval
          ? hold > 0
            ? `They wait in Admin → Marketing → Posts; each goes out automatically at its slot ${hold}h after it was written unless you cancel it in the desk.`
            : 'They wait in Admin → Marketing → Posts for approval; an approved post goes out in its slot.'
          : 'They are in Admin → Marketing → Posts, and the publisher picks them up at their time.',
        ...(skipped.length ? ['', `Left out:\n- ${skipped.join('\n- ')}`] : []),
      ].join('\n'),
      t,
    ),
    env.DB.prepare(`INSERT INTO ticket_messages (ticket_id, author, body, created_at) VALUES (?, 'system', ?, ?)`).bind(
      ticketId,
      'Status changed to “Done”.',
      t,
    ),
  ]);
  await event(env, 'cycle', `#${ticketId}: ${valid.length} post(s) ${approval ? 'drafted for approval' : 'queued'}`);
  await mailAli(env, {
    subject: approval
      ? `${valid.length} post${valid.length === 1 ? '' : 's'} to approve`
      : `${valid.length} post${valid.length === 1 ? '' : 's'} queued`,
    text: [
      approval
        ? hold > 0
          ? 'The content cycle wrote these. Each goes out automatically at its slot unless you cancel it in the desk.'
          : 'The content cycle wrote these. Nothing goes out until you approve it in the desk.'
        : 'The content cycle queued these. They go out at their time unless you cancel them.',
      '',
      ...valid.flatMap((post, index) => [
        `${post.channel === 'x' ? 'X' : 'LinkedIn'}, ${slotLabel(slots[index] ?? t, offset)}:`,
        post.text,
        '',
      ]),
      `${siteUrl(env)}/portal/admin#marketing`,
    ].join('\n'),
  });
  return { handled: true, queued: valid.length, slots };
}
