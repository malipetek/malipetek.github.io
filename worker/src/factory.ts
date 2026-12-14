/*
 * Software Factory Phase 1: house rules, protected areas ("frozen corners"),
 * project monthly spend caps with threshold alerts, structured work packets,
 * and the loop breaker.
 *
 * The pure cleaners/parsers are shared by the portal routes, the queue and the
 * reviewer, so a rule means the same thing everywhere it is enforced.
 */
import { now, type Env } from './shared.ts';
import { aiCents, billOf } from '../../src/lib/pricing.js';

export interface ProtectedArea {
  path: string;
  note?: string;
}

export interface WorkPacket {
  why: string;
  doneChecks: string[];
  protectedAreas: string[];
  outcome?: string;
}

/** Consecutive failures with no new human input that pause a ticket. */
export const LOOP_BREAKER_LIMIT = 2;

const MAX_RULES = 30;
const MAX_RULE_CHARS = 280;
const MAX_AREAS = 24;
const MAX_AREA_PATH = 160;
const MAX_AREA_NOTE = 200;
const MIN_BUDGET_CENTS = 100;
const MAX_BUDGET_CENTS = 100_000_000;

/** Validated house rules, or null when the input is not an array at all. */
export function cleanHouseRules(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const rule = item.trim().slice(0, MAX_RULE_CHARS).trim();
    if (!rule || seen.has(rule.toLowerCase())) continue;
    seen.add(rule.toLowerCase());
    out.push(rule);
    if (out.length >= MAX_RULES) break;
  }
  return out;
}

/** House rules off the database (a JSON string), tolerating anything. */
export function parseHouseRules(raw: unknown): string[] {
  if (Array.isArray(raw)) return cleanHouseRules(raw) || [];
  if (typeof raw !== 'string') return [];
  try {
    return cleanHouseRules(JSON.parse(raw)) || [];
  } catch {
    return [];
  }
}

/** Validated protected areas, or null when the input is not an array at all. */
export function cleanProtectedAreas(raw: unknown): ProtectedArea[] | null {
  if (!Array.isArray(raw)) return null;
  const out: ProtectedArea[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    let path = '';
    let note: string | undefined;
    if (typeof item === 'string') {
      path = item.trim();
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const value = item as { path?: unknown; note?: unknown };
      path = typeof value.path === 'string' ? value.path.trim() : '';
      note = typeof value.note === 'string' ? value.note.trim().slice(0, MAX_AREA_NOTE) : undefined;
      if (note === '') note = undefined;
    } else {
      continue;
    }
    path = path.slice(0, MAX_AREA_PATH).trim();
    if (!path || seen.has(path.toLowerCase())) continue;
    seen.add(path.toLowerCase());
    out.push(note === undefined ? { path } : { path, note });
    if (out.length >= MAX_AREAS) break;
  }
  return out;
}

/** Protected areas off the database, tolerating anything. */
export function parseProtectedAreas(raw: unknown): ProtectedArea[] {
  if (Array.isArray(raw)) return cleanProtectedAreas(raw) || [];
  if (typeof raw !== 'string') return [];
  try {
    return cleanProtectedAreas(JSON.parse(raw)) || [];
  } catch {
    return [];
  }
}

/**
 * The monthly spend cap in cents. null clears it; an integer in range sets it;
 * anything else is rejected (false) so the caller can report a bad input.
 */
export function cleanMonthlyBudget(raw: unknown): number | null | false {
  if (raw === null || raw === '' || raw === undefined) return null;
  const value = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  if (Number.isInteger(value) && value >= MIN_BUDGET_CENTS && value <= MAX_BUDGET_CENTS) return value;
  return false;
}

/** Observable outcomes requested with a ticket: one trimmed line each, or false. */
export function requestChecks(raw: unknown): string[] | false {
  if (raw === undefined) return [];
  if (typeof raw !== 'string' || raw.length > 2400) return false;
  const checks = raw.split(/\r\n?|\n/).map(line => line.trim()).filter(Boolean);
  return checks.length <= 8 && checks.every(check => check.length <= MAX_RULE_CHARS) ? checks : false;
}

/** A validated work packet, null to clear, false when the input is unusable. */
export function cleanWorkPacket(raw: unknown): WorkPacket | null | false {
  if (raw === null) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const value = raw as { why?: unknown; doneChecks?: unknown; protectedAreas?: unknown; outcome?: unknown };
  const why = typeof value.why === 'string' ? value.why.trim().slice(0, 1000) : '';
  if (!why) return false;
  if (!Array.isArray(value.doneChecks)) return false;
  const doneChecks: string[] = [];
  for (const item of value.doneChecks) {
    if (typeof item !== 'string') return false;
    const check = item.trim().slice(0, MAX_RULE_CHARS);
    if (check) doneChecks.push(check);
    if (doneChecks.length >= 8) break;
  }
  if (!Array.isArray(value.protectedAreas)) return false;
  const protectedAreas: string[] = [];
  for (const item of value.protectedAreas) {
    if (typeof item !== 'string') return false;
    const area = item.trim().slice(0, MAX_AREA_PATH);
    if (area) protectedAreas.push(area);
    if (protectedAreas.length >= 16) break;
  }
  const packet: WorkPacket = { why, doneChecks, protectedAreas };
  if (value.outcome !== undefined) {
    if (typeof value.outcome !== 'string') return false;
    const outcome = value.outcome.trim().slice(0, 1500);
    if (outcome) packet.outcome = outcome;
  }
  return packet;
}

/** A work packet off the database, tolerating anything. */
export function parseWorkPacket(raw: unknown): WorkPacket | null {
  if (raw && typeof raw === 'object') return cleanWorkPacket(raw) || null;
  if (typeof raw !== 'string') return null;
  try {
    return cleanWorkPacket(JSON.parse(raw)) || null;
  } catch {
    return null;
  }
}

/**
 * The packet a ticket gets when nobody wrote one: why the work exists, what
 * done looks like in plain English, and the project's frozen corners.
 */
export function buildDefaultWorkPacket(args: {
  title: string;
  body?: string;
  protectedAreas?: (ProtectedArea | string)[];
}): WorkPacket {
  const title = args.title.trim();
  const body = (args.body ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
  const why = body ? `${title} — ${body}` : title;
  return {
    why: why.slice(0, 1000),
    doneChecks: [`The change does what "${title.slice(0, 200)}" asks`, 'The project builds and the preview still works'],
    protectedAreas: (args.protectedAreas ?? [])
      .map((area) => (typeof area === 'string' ? area : area.path))
      .filter((path) => typeof path === 'string' && path.trim())
      .map((path) => path.trim().slice(0, MAX_AREA_PATH))
      .slice(0, 16),
  };
}

/** Normalize a path for comparison: lowercase, no leading ./ or /. */
function normalizePath(path: string): string {
  return path.trim().toLowerCase().replace(/^\.?\//, '');
}

/**
 * The protected areas a git diffstat touches. A file matches an area when the
 * area is the file itself, a directory prefix of it, or a path segment in it.
 */
export function protectedAreasTouched(diffStat: string, areas: (ProtectedArea | string)[]): string[] {
  const files: string[] = [];
  for (const line of diffStat.split('\n')) {
    const pipe = line.indexOf('|');
    if (pipe === -1) continue;
    const file = normalizePath(line.slice(0, pipe));
    if (file) files.push(file);
  }
  const touched: string[] = [];
  for (const area of areas) {
    const raw = typeof area === 'string' ? area : area.path;
    const target = normalizePath(raw);
    if (!target) continue;
    const hit = files.some((file) => {
      if (file === target || file.startsWith(`${target}/`)) return true;
      return file.split('/').includes(target);
    });
    if (hit && !touched.includes(raw)) touched.push(raw);
  }
  return touched;
}

export type ModelFamily = 'claude' | 'deepseek' | 'openai' | 'gemini' | 'devin' | 'other';

/** Which family a model or executor name belongs to, for cross-review pairing. */
export function modelFamily(name: string | null | undefined): ModelFamily {
  const n = (name ?? '').toLowerCase();
  if (!n) return 'other';
  if (/claude|opus|sonnet|haiku|anthropic/.test(n)) return 'claude';
  if (/deepseek|dsh-go|dsh$/.test(n)) return 'deepseek';
  if (/gpt|o1|o3|codex|openai/.test(n)) return 'openai';
  if (/gemini|google/.test(n)) return 'gemini';
  if (/devin|swe-/.test(n)) return 'devin';
  return 'other';
}

/**
 * Default pre-review models on Workers AI (no OpenRouter), from another family
 * than the executor. Model ids are retired over time (gpt-4o-mini was, and every
 * review then failed); keep these on models the Workers AI catalogue lists.
 */
export const REVIEWER_WORKERS_AI = '@cf/openai/gpt-oss-120b';
export const REVIEWER_WORKERS_AI_FOR_OPENAI = '@cf/deepseek-ai/deepseek-v4.1-flash-1017';

/** True when the reviewer is a different family than the executor — the strong case. */
export function isCrossFamily(executorOrModel: string | null | undefined, reviewerModel: string | null | undefined): boolean {
  const a = modelFamily(executorOrModel);
  const b = modelFamily(reviewerModel);
  return a !== 'other' && b !== 'other' && a !== b;
}

/** `YYYY-MM` in UTC, the key a monthly cap and its alerts reset on. */
export function currentMonthKey(unixSec = now()): string {
  const d = new Date(unixSec * 1000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** Unix seconds at the UTC start of the month `unixSec` falls in. */
export function monthStartUnix(unixSec = now()): number {
  const d = new Date(unixSec * 1000);
  return Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000);
}

interface ProjectRow {
  name: string;
  monthly_budget_cents: number | null;
  monthly_alert_month: string | null;
  monthly_alert_pct: number;
}

/**
 * What a project has spent in the current UTC month, in cents: AI runs at
 * cost, plus billed human time on tickets touched this month (a first
 * preview's time is never billed).
 */
export async function projectMonthlySpendCents(env: Env, projectId: string, unixSec = now()): Promise<number> {
  const monthStart = monthStartUnix(unixSec);
  const [ai, human] = await Promise.all([
    env.DB.prepare(
      `SELECT COALESCE(SUM(r.cost_micro_usd), 0) AS micro
         FROM ticket_runs r JOIN tickets t ON t.id = r.ticket_id
        WHERE t.project_id = ? AND r.started_at >= ?`,
    )
      .bind(projectId, monthStart)
      .first<{ micro: number }>(),
    env.DB.prepare(
      `SELECT human_seconds FROM tickets
        WHERE project_id = ? AND first_preview = 0 AND updated_at >= ?`,
    )
      .bind(projectId, monthStart)
      .all<{ human_seconds: number }>(),
  ]);
  const aiTotal = aiCents(ai?.micro ?? 0);
  const timeTotal = (human.results ?? []).reduce(
    (sum, row) => sum + billOf({ humanSeconds: row.human_seconds, aiMicroUsd: 0 }).timeCents,
    0,
  );
  return aiTotal + timeTotal;
}

/**
 * Crossed a threshold nobody was told about? Records the alert so each of
 * 50/80/100% fires once per month, and returns what to mail; null when the cap
 * is unset, uncrossed, or already reported.
 */
export async function checkMonthlyBudgetAlert(
  env: Env,
  projectId: string,
  unixSec = now(),
): Promise<{ threshold: 50 | 80 | 100; spentCents: number; capCents: number; projectName: string; month: string } | null> {
  const project = await env.DB.prepare(
    'SELECT name, monthly_budget_cents, monthly_alert_month, monthly_alert_pct FROM projects WHERE id = ?',
  )
    .bind(projectId)
    .first<ProjectRow>();
  if (!project || !project.monthly_budget_cents || project.monthly_budget_cents <= 0) return null;

  const month = currentMonthKey(unixSec);
  const alreadyAlertedPct = project.monthly_alert_month === month ? project.monthly_alert_pct : 0;
  const spentCents = await projectMonthlySpendCents(env, projectId, unixSec);
  const cap = project.monthly_budget_cents;
  let crossed: 50 | 80 | 100 | null = null;
  for (const threshold of [100, 80, 50] as const) {
    if (threshold > alreadyAlertedPct && spentCents * 100 >= cap * threshold) {
      crossed = threshold;
      break;
    }
  }
  if (crossed === null) return null;

  await env.DB.prepare('UPDATE projects SET monthly_alert_month = ?, monthly_alert_pct = ? WHERE id = ?')
    .bind(month, crossed, projectId)
    .run();
  return { threshold: crossed, spentCents, capCents: cap, projectName: project.name, month };
}

/**
 * How many finished runs in a row failed since the last thing a human said on
 * the ticket. The loop breaker trips at LOOP_BREAKER_LIMIT.
 */
export async function consecutiveFailedRunsSinceHuman(env: Env, ticketId: number): Promise<number> {
  const human = await env.DB.prepare(
    `SELECT MAX(created_at) AS last_at FROM ticket_messages WHERE ticket_id = ? AND author IN ('client', 'ali')`,
  )
    .bind(ticketId)
    .first<{ last_at: number | null }>();
  const lastHumanAt = human?.last_at ?? 0;
  const { results } = await env.DB.prepare(
    `SELECT status, started_at FROM ticket_runs
      WHERE ticket_id = ? AND status IN ('ok', 'failed') ORDER BY id DESC`,
  )
    .bind(ticketId)
    .all<{ status: string; started_at: number }>();
  let streak = 0;
  for (const run of results ?? []) {
    if (run.started_at < lastHumanAt) break;
    if (run.status === 'ok') break;
    streak += 1;
  }
  return streak;
}
