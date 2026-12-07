/*
 * Structured system events — one taxonomy for every status line in a thread.
 *
 * System messages (`ticket_messages.author = 'system'`) were written as English
 * prose, and the portal re-parsed that prose with a regex per locale
 * (`systemText` in boardUi.ts). That cannot hold for 35 locales: a translator
 * changing "Moved to" breaks the parser, and every new line needs new regexes.
 *
 * So the server owns the shape and the UI owns only the words:
 *
 *   code    a closed enum (SystemEventCode) the UI switches on
 *   params  the values the sentence needs (a status, a URL, an amount)
 *
 * `formatSystemEvent` writes a new line, `parseSystemEvent` reads either a new
 * structured line or one of the legacy English lines already in the database,
 * and returns the same `{ code, params }` for both. Every brittle match lives
 * here, once, behind tests — never in a component.
 *
 * This module is pure: no env, no database, no clock.
 */

/**
 * Every kind of system line a thread can carry.
 *
 * - `status_changed`     the ticket moved (params: status, label, total?)
 * - `preview_ready`      a change reached the preview (params: url?)
 * - `first_preview_ready` the free first preview is up (params: url?)
 * - `published`          a change went live (params: actor, unreviewed?)
 * - `rolled_back`        production moved back (params: actor, deploy?)
 * - `proposal_approved`  a proposal became work
 * - `proposal_dismissed` a proposal was declined
 * - `run_started`        an agent run began (params: runId?)
 * - `run_failed`         a run failed or the loop breaker tripped (params: streak?)
 * - `intake_ready`       the setup assistant finished (params: text?)
 * - `custom`             anything else; params.text is the original line
 */
export const SYSTEM_EVENT_CODES = [
  'status_changed',
  'preview_ready',
  'first_preview_ready',
  'published',
  'rolled_back',
  'proposal_approved',
  'proposal_dismissed',
  'run_started',
  'run_failed',
  'intake_ready',
  'custom',
] as const;

export type SystemEventCode = (typeof SYSTEM_EVENT_CODES)[number];

/** A value a sentence can interpolate. Nested data is not allowed. */
export type SystemEventParam = string | number | boolean;

export interface SystemEvent {
  code: SystemEventCode;
  params: Record<string, SystemEventParam>;
}

/**
 * The marker a structured line starts with. Chosen to be impossible to mistake
 * for prose and cheap to test, so `parseSystemEvent` is one `startsWith`.
 */
export const SYSTEM_EVENT_PREFIX = '[[p6event]]';

/** Longest string param kept; a runaway value must not bloat every poll. */
const MAX_PARAM_CHARS = 500;

/** The six stored statuses, in the order the v1 label map declares them. */
const STATUS_BY_LABEL: Readonly<Record<string, string>> = Object.freeze({
  'waiting for a developer': 'new',
  approved: 'approved',
  'in progress': 'in_progress',
  'in review': 'review',
  done: 'done',
  declined: 'declined',
});

export function isSystemEventCode(value: unknown): value is SystemEventCode {
  return typeof value === 'string' && (SYSTEM_EVENT_CODES as readonly string[]).includes(value);
}

/**
 * The i18n key a renderer uses for a code: `card.sys.event.<code>`.
 *
 * The catalogues gain those keys with the phase that renders them; a missing
 * key falls back to `custom`, which always renders `params.text`.
 */
export function systemEventKey(code: SystemEventCode): string {
  return `card.sys.event.${code}`;
}

/** Keep only flat, JSON-safe values, and bound the strings. */
function cleanParams(value: unknown): Record<string, SystemEventParam> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, SystemEventParam> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof raw === 'string') out[key] = raw.slice(0, MAX_PARAM_CHARS);
    else if (typeof raw === 'number' && Number.isFinite(raw)) out[key] = raw;
    else if (typeof raw === 'boolean') out[key] = raw;
  }
  return out;
}

/**
 * A stored body for a new system line. Throws on a code outside the taxonomy:
 * a typo must fail in the test suite, not become a `custom` line in production.
 */
export function formatSystemEvent(
  code: SystemEventCode,
  params: Record<string, SystemEventParam> = {},
): string {
  if (!isSystemEventCode(code)) throw new Error(`unknown_system_event_code: ${String(code)}`);
  return `${SYSTEM_EVENT_PREFIX}${JSON.stringify({ code, params: cleanParams(params) })}`;
}

/** Is this stored body a structured event rather than a legacy prose line? */
export function isStructuredSystemEvent(body: string): boolean {
  return typeof body === 'string' && body.trimStart().startsWith(SYSTEM_EVENT_PREFIX);
}

/**
 * Read a system line, structured or legacy, as `{ code, params }`.
 *
 * Never throws: an unreadable line is a `custom` event carrying its text, so a
 * broken row still renders exactly as it was stored.
 */
export function parseSystemEvent(body: string): SystemEvent {
  const text = typeof body === 'string' ? body : '';
  const trimmed = text.trim();
  if (!trimmed) return { code: 'custom', params: { text: '' } };

  if (trimmed.startsWith(SYSTEM_EVENT_PREFIX)) {
    const payload = trimmed.slice(SYSTEM_EVENT_PREFIX.length).trim();
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return { code: 'custom', params: { text: trimmed } };
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as { code?: unknown; params?: unknown };
      const params = cleanParams(record.params);
      if (isSystemEventCode(record.code)) return { code: record.code, params };
      // A code this build does not know yet: keep it, and keep its values.
      return {
        code: 'custom',
        params: typeof record.code === 'string' ? { ...params, code: record.code.slice(0, 80) } : params,
      };
    }
    return { code: 'custom', params: { text: trimmed } };
  }

  return parseLegacySystemEvent(trimmed);
}

/**
 * The legacy English lines, matched once.
 *
 * These are the exact strings the Worker has written since the portal existed
 * (`Status changed to “In review”. Total: $6.40.`, the first-preview line, the
 * publish line, the two proposal lines, the loop breaker). Anything else is
 * `custom` and is shown as stored.
 */
function parseLegacySystemEvent(text: string): SystemEvent {
  const moved = LEGACY_STATUS.exec(text);
  if (moved) {
    const label = moved[1].trim();
    const params: Record<string, SystemEventParam> = {
      // A label we do not know keeps the prose, never a guessed enum.
      status: STATUS_BY_LABEL[label.toLowerCase()] ?? 'unknown',
      label,
    };
    if (moved[2]) params.total = moved[2].trim();
    return { code: 'status_changed', params };
  }

  const firstPreview = LEGACY_FIRST_PREVIEW.exec(text);
  if (firstPreview) return { code: 'first_preview_ready', params: { url: firstPreview[1] } };

  const preview = LEGACY_PREVIEW.exec(text);
  if (preview) return { code: 'preview_ready', params: preview[1] ? { url: preview[1] } : {} };

  if (LEGACY_PUBLISHED_UNREVIEWED.test(text)) {
    return { code: 'published', params: { actor: LEGACY_PUBLISHED_UNREVIEWED.exec(text)![1], unreviewed: true } };
  }
  const published = LEGACY_PUBLISHED.exec(text);
  if (published) return { code: 'published', params: { actor: published[1] } };

  const rolled = LEGACY_ROLLED_BACK.exec(text);
  if (rolled) return { code: 'rolled_back', params: { actor: rolled[1], project: rolled[2], deploy: rolled[3] } };

  if (text === 'Proposal approved and added to the request queue.') return { code: 'proposal_approved', params: {} };
  if (text === 'Proposal dismissed.') return { code: 'proposal_dismissed', params: {} };

  const loop = LEGACY_LOOP_BREAKER.exec(text);
  if (loop) return { code: 'run_failed', params: { streak: Number(loop[1]), text } };
  if (LEGACY_RUN_STARTED.test(text)) {
    const runId = LEGACY_RUN_STARTED.exec(text)?.[1];
    return { code: 'run_started', params: runId ? { runId: Number(runId) } : {} };
  }
  if (LEGACY_RUN_FAILED.test(text)) return { code: 'run_failed', params: { text } };

  if (LEGACY_INTAKE_READY.test(text)) return { code: 'intake_ready', params: { text } };

  return { code: 'custom', params: { text } };
}

/* The curly quotes are what the Worker stores; straight ones are accepted too. */
const QUOTED = '[“"\'‘]?([^”"\'’\\n]{1,60})[”"\'’]?';
const LEGACY_STATUS = new RegExp(`^Status changed to\\s+${QUOTED}\\.?(?:\\s*Total:\\s*(.+?)\\.?)?$`);
const LEGACY_FIRST_PREVIEW = /^First preview ready:\s*(\S+?)\.(?:\s|$)/;
const LEGACY_PREVIEW = /^The preview has this change(?::\s*(\S+?))?\.\s*Nothing is live until it is published\./;
const LEGACY_PUBLISHED = /^Published to production by (.+?)\.\s*$/;
const LEGACY_PUBLISHED_UNREVIEWED = /^Published to production by (.+?), without a review\./;
const LEGACY_ROLLED_BACK = /^(.+?) rolled (.+?) back to deploy (\S+?)\./;
const LEGACY_LOOP_BREAKER = /^Loop breaker:\s*(\d+)\s+consecutive runs failed without new input/;
const LEGACY_RUN_STARTED = /^Run\s+(\d+)\s+started\b/;
const LEGACY_RUN_FAILED = /^The run failed\b/;
const LEGACY_INTAKE_READY = /^(?:The setup assistant finished\.|I have set that up\.)/;
