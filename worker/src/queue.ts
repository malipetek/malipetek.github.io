/*
 * The work queue: nodes, leases, and why an item is waiting.
 *
 * A node is a machine that runs work — this MacBook, the G500, later a
 * Cloudflare sandbox. It heartbeats every half minute with what it can do
 * (capabilities, executors, the project folders it holds, how many runs it will
 * hold at once), and claims one approved item at a time. A claim is a lease: the
 * node renews it on every heartbeat, and a run whose node goes quiet expires and
 * its item goes back to the queue.
 *
 * Everything that used to be invisible gets a name here. "No node is online",
 * "the node that has this folder is asleep", "nothing has the capability this
 * needs" — `queueView` says which, and the cron in cloudflare.ts mails Ali once
 * when an item has waited too long for a node that is not coming.
 */
import { now, sha256, type Env } from './shared.ts';
import { aiCents, billOf, HOURLY_USD, money } from '../../src/lib/pricing.js';
import { priorRuns, type PriorRun } from './runs.ts';
import {
  consecutiveFailedRunsSinceHuman,
  LOOP_BREAKER_LIMIT,
  parseHouseRules,
  parseProtectedAreas,
  parseWorkPacket,
  projectMonthlySpendCents,
  type ProtectedArea,
  type WorkPacket,
} from './factory.ts';
import { withFiles, type FileMeta } from './files.ts';
import { requiresFor } from './solutions.ts';
import { takeNodeCommands } from './maintenance.ts';
import { portalLinks } from './links.ts';
import { ensureProjectTenant } from './grants.ts';
import { activeContextForScope, recordContextUsage } from './context.ts';
import { evaluateBudget, getBreakerState } from './meter.ts';
import { enqueueAgentEventSafely } from './agentEvents.ts';

/**
 * What a ticket has cost so far, in cents, as SQL over `t` — the same rounding
 * as `priceOf` (time and AI each rounded up to the cent). Bind HOURLY_USD at the
 * SQL placeholder inside the expression.
 *
 * A first preview's budget caps the AI run only: its limit is `first_preview`,
 * and Ali's time on it is not billed, so the time part is left out.
 */
const SPENT_CENTS_SQL = `(CASE WHEN t.first_preview = 1
  THEN (t.ai_micro_usd + 9999) / 10000
  ELSE (t.human_seconds * ? * 100 + 3599) / 3600 + (t.ai_micro_usd + 9999) / 10000 END)`;

/** AI spend on client work since midnight UTC, in micro-dollars. A running run counts once it reports. */
export async function clientAiSpentToday(env: Env, t = now()): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT COALESCE(SUM(r.cost_micro_usd), 0) AS micro
       FROM ticket_runs r JOIN tickets t ON t.id = r.ticket_id
      WHERE r.started_at >= ? AND t.kind = 'client'`,
  )
    .bind(t - (t % 86_400))
    .first<{ micro: number }>();
  return row?.micro ?? 0;
}

/** What the default cap leaves a client request with no budget, in cents; null when no cap applies. */
export function requestCapLeft(item: { kind: string; budget_cents: number | null; ai_micro_usd: number }, capUsd: number): number | null {
  if (item.kind !== 'client' || item.budget_cents !== null || capUsd <= 0) return null;
  return Math.round(capUsd * 100) - Math.ceil(item.ai_micro_usd / 10_000);
}

/** The budget left, in cents, or null when the client set none. */
export function budgetLeft(item: {
  budget_cents: number | null;
  human_seconds: number;
  ai_micro_usd: number;
  first_preview?: number | boolean;
}): number | null {
  if (item.budget_cents === null) return null;
  // A first preview's limit caps the AI run only: Ali's time is not billed, so
  // it is not charged against the limit, but the AI spend still comes off it.
  const spent = item.first_preview
    ? aiCents(item.ai_micro_usd)
    : billOf({ humanSeconds: item.human_seconds, aiMicroUsd: item.ai_micro_usd }).totalCents;
  return item.budget_cents - spent;
}

/** A node that has not heartbeated for this long is offline. Nodes beat every 30s. */
export const ONLINE_SECONDS = 90;
/** A claim lasts this long unless the node renews it. */
export const LEASE_SECONDS = 180;
/** An admin claim (an agent in the Harness) has no heartbeat, so it gets longer. */
export const ADMIN_LEASE_SECONDS = 4 * 3600;
/** A cancelled run gets this long to report before the reaper takes it. */
const CANCEL_GRACE_SECONDS = 60;
/* ——————————————————————— settings ——————————————————————— */

/**
 * System-wide settings, editable from both admin views. Defaults live here; the
 * `settings` table holds only what Ali changed.
 */
export const SETTING_DEFAULTS = {
  /** An approved item no node can take is mailed to Ali after this many minutes. 0 = never. */
  stallMinutes: 30,
  /** After this many expired leases an item goes to review instead of round again. */
  maxAttempts: 3,
  /** Mail Ali when a run finishes. Off leaves the admin views as the only signal. */
  notifyRunFinished: true,
  /**
   * Autopilot approval: a client request with attention 'auto' and its own
   * budget at or below this cap (cents) starts without Ali. 0 turns it off.
   */
  autoApproveCents: 2500,
  /**
   * Hold every client request (first previews too) until Ali releases it to
   * the fleet. The client is never told: their request reads as queued.
   * Off = `autoApproveCents` decides what starts by itself.
   */
  reviewBeforeStart: true,
  /** The most AI one client request may cost when it has no budget of its own, in dollars. 0 = no cap. */
  requestAiCapUsd: 5,
  /** The most AI all client work may cost in one UTC day, in dollars. No client run starts past it. 0 = no cap. */
  dailyAiCapUsd: 50,
  /** Priority a new system task gets when the form does not say. */
  defaultPriority: 0,
  /** The domain hosted sites live under: `<site>.<domain>`, `<site>--preview.<domain>`. */
  sitesDomain: 'ptechsolutions.dev',
  /**
   * A client may publish their own preview to production (and roll it back).
   * They carry the responsibility: every publish is recorded with who, how,
   * and which changes went live unreviewed (site_publishes). Off = only Ali.
   */
  clientPublish: true,
  /**
   * The first preview: the first request of a new project starts by itself,
   * free to the client, with its AI run capped at this many dollars. 0 turns
   * the whole thing off. A client's own limit (users.first_preview_limit_usd)
   * wins over this one.
   */
  first_preview_limit_usd: 2,
  /** Stop PTech Admin claiming portal attention events. The queue keeps them for later. */
  agentEventsPaused: false,
  /**
   * Billing is live: the balance floor applies and a deposit link shows.
   * Off (the default) only tracks charges; nothing is owed.
   */
  billingActive: false,
  /** Stripe Payment Link the client is sent to when their balance is due. Empty hides the button. */
  depositUrl: '',
};
export type Settings = typeof SETTING_DEFAULTS;

/** A dollar cap between 0 and `max`, to the cent. */
const usdCap = (v: unknown, max: number) =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max ? Math.round(v * 100) / 100 : undefined;

const SETTING_RULES: { [K in keyof Settings]: (v: unknown) => Settings[K] | undefined } = {
  stallMinutes: (v) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 1440 ? v : undefined),
  maxAttempts: (v) => (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 10 ? v : undefined),
  notifyRunFinished: (v) => (typeof v === 'boolean' ? v : undefined),
  autoApproveCents: (v) =>
    typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 10_000_000 ? v : undefined,
  reviewBeforeStart: (v) => (typeof v === 'boolean' ? v : undefined),
  requestAiCapUsd: (v) => usdCap(v, 1000),
  dailyAiCapUsd: (v) => usdCap(v, 100_000),
  defaultPriority: (v) => (typeof v === 'number' && Number.isInteger(v) && Math.abs(v) <= 100 ? v : undefined),
  sitesDomain: (v) =>
    typeof v === 'string' && /^(?=.{3,100}$)([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(v.trim().toLowerCase())
      ? v.trim().toLowerCase()
      : undefined,
  clientPublish: (v) => (typeof v === 'boolean' ? v : undefined),
  first_preview_limit_usd: (v) =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1000 ? Math.round(v * 100) / 100 : undefined,
  agentEventsPaused: (v) => (typeof v === 'boolean' ? v : undefined),
  billingActive: (v) => (typeof v === 'boolean' ? v : undefined),
  depositUrl: (v) =>
    typeof v === 'string' && (v.trim() === '' || /^https:\/\/\S+$/i.test(v.trim())) ? v.trim() : undefined,
};

export async function getSettings(env: Env): Promise<Settings> {
  const { results } = await env.DB.prepare('SELECT key, value FROM settings').all<{ key: string; value: string }>();
  const out: Record<string, unknown> = { ...SETTING_DEFAULTS };
  for (const row of results ?? []) {
    const rule = SETTING_RULES[row.key as keyof Settings];
    if (!rule) continue;
    try {
      const value = rule(JSON.parse(row.value));
      if (value !== undefined) out[row.key] = value;
    } catch {
      /* a bad row reads as the default */
    }
  }
  return out as Settings;
}

/** Save the settings in `patch` that pass their rule. Returns the keys it rejected. */
export async function saveSettings(env: Env, patch: Record<string, unknown>): Promise<string[]> {
  const rejected: string[] = [];
  const statements = [];
  for (const [key, raw] of Object.entries(patch)) {
    const rule = SETTING_RULES[key as keyof Settings];
    const value = rule ? rule(raw) : undefined;
    if (value === undefined) {
      rejected.push(key);
      continue;
    }
    statements.push(
      env.DB.prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).bind(key, JSON.stringify(value), now()),
    );
  }
  if (!rejected.length && statements.length) await env.DB.batch(statements);
  return rejected;
}

/**
 * Capabilities the admin views offer as buttons. Nodes may report others; the
 * views add whatever any node reports to this list.
 */
export const CAPABILITY_CATALOG = [
  { id: 'os:macos', label: 'macOS', hint: 'Xcode, iOS simulators, Apple tooling' },
  { id: 'os:linux', label: 'Linux', hint: 'the G500, servers' },
  { id: 'xcode', label: 'Xcode', hint: 'iOS / macOS builds' },
  { id: 'android', label: 'Android SDK', hint: 'Android builds and emulators' },
  { id: 'docker', label: 'Docker', hint: 'containers' },
  { id: 'gpu', label: 'GPU', hint: 'local models, rendering' },
  { id: 'always-on', label: 'Always on', hint: 'never sleeps — long jobs' },
  { id: 'sandbox', label: 'Cloud sandbox', hint: 'Cloudflare, later' },
  { id: 'everyapp-cli', label: 'EveryApp CLI', hint: 'pinned everyapp CLI, Node ≥ 22.18, git and pnpm' },
];
export const EXECUTOR_CATALOG = [
  { id: 'dsh-go', label: 'Flash', hint: 'the Harness on OpenCode Go, DeepSeek v4.1 flash; the default' },
  { id: 'dsh-claude', label: 'Opus', hint: 'the Harness driving Claude Code (Opus); for hard work' },
  { id: 'dsh', label: 'DeepSeek', hint: 'the Harness on the DeepSeek account' },
  { id: 'dsh-devin', label: 'SWE-2', hint: 'the Harness driving Devin (SWE-2, free)' },
  { id: 'dsh-opencode', label: 'OpenCode (ACP)', hint: 'OpenCode driven over ACP; pinned tickets only' },
  { id: 'claude', label: 'Claude Code CLI', hint: 'outside the Harness; pinned tickets only' },
  { id: 'opencode', label: 'OpenCode CLI', hint: 'outside the Harness; pinned tickets only' },
  { id: 'devin', label: 'Devin CLI', hint: 'outside the Harness; pinned tickets only' },
];

export const EXECUTORS = ['claude', 'opencode', 'dsh', 'devin', 'dsh-claude', 'dsh-opencode', 'dsh-devin', 'dsh-go'] as const;
/**
 * Work with no pinned executor takes the first of these the node runs, and the
 * node falls back down the same order on a usage limit (fleet/executors.mjs).
 * All of it goes through the Harness, so every run has a conversation: OpenCode
 * Go's flash first, the DeepSeek account next, Opus last. Hard work is pinned
 * to dsh-claude on the ticket.
 */
export const SYSTEM_ORDER = ['dsh-go', 'dsh', 'dsh-claude'];
/** The executor a claim falls back to when a node reports none. */
export const CLIENT_EXECUTOR = 'dsh-go';
/** Client work takes the same order: Ali approves every request before it runs. */
export const CLIENT_ORDER = SYSTEM_ORDER;

const MAX_LIST = 32;
const TOKEN_RE = /^[a-z0-9][a-z0-9:._-]{0,47}$/;

/* ——————————————————————— small parsers ——————————————————————— */

/** A bounded list of short lowercase tokens: capabilities, executors, slugs. */
export function cleanList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const token = item.trim().toLowerCase();
    if (TOKEN_RE.test(token)) out.add(token);
    if (out.size >= MAX_LIST) break;
  }
  return [...out];
}

function parseList(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  try {
    return cleanList(JSON.parse(raw));
  } catch {
    return [];
  }
}

/** A pinned executor, or null for "let the node choose". undefined = invalid. */
export function cleanExecutorPin(value: unknown): string | null | undefined {
  if (value === null || value === '' || value === undefined) return null;
  return typeof value === 'string' && (EXECUTORS as readonly string[]).includes(value) ? value : undefined;
}

/* ——————————————————————— nodes ——————————————————————— */

export interface NodeReport {
  id: string;
  hostname: string;
  os: string;
  capabilities: string[];
  executors: string[];
  slugs: string[];
  slots: number;
  version: string;
  /** JSON, bounded. Whatever the node says about itself; the views render it. */
  health: string;
}

const MAX_HEALTH_CHARS = 16_000;

/**
 * An oversized health report loses only its executor model catalogs, never the
 * whole report: pop ids off the largest `models` arrays (keeping each
 * executor's effective `model`, `ok`/`version`, and raising `modelsTotal` so
 * the views can say "N more") until the JSON fits. Anything still too big —
 * a pathological non-model payload — falls back to the error stub.
 */
function trimHealthModels(health: Record<string, unknown>): Record<string, unknown> {
  const executors = health.executors;
  if (!executors || typeof executors !== 'object' || Array.isArray(executors)) return health;
  const out: Record<string, unknown> = { ...health };
  const trimmed: Record<string, Record<string, unknown>> = {};
  const shown = new Map<string, number>();
  for (const [name, entry] of Object.entries(executors as Record<string, unknown>)) {
    const e = entry && typeof entry === 'object' ? { ...(entry as Record<string, unknown>) } : entry;
    trimmed[name] = e as Record<string, unknown>;
    const models = (e as { models?: unknown })?.models;
    if (Array.isArray(models)) {
      (e as { models: unknown[] }).models = [...models];
      shown.set(name, models.length);
    }
  }
  out.executors = trimmed;
  const fits = () => JSON.stringify(out).length <= MAX_HEALTH_CHARS;
  while (!fits()) {
    let biggest: { name: string; models: unknown[] } | null = null;
    for (const [name, e] of Object.entries(trimmed)) {
      const models = e.models as unknown[] | undefined;
      if (Array.isArray(models) && models.length && (!biggest || models.length > biggest.models.length)) {
        biggest = { name, models };
      }
    }
    if (!biggest) break;
    biggest.models.pop();
    const e = trimmed[biggest.name];
    e.modelsTotal = Math.max(Number(e.modelsTotal) || 0, shown.get(biggest.name) ?? 0);
  }
  return out;
}

/** Node settings Ali may set from an admin view. */
export interface NodeOverrides {
  slots?: number;
  capabilities?: string[];
  executors?: string[];
  /** Mail Ali when this node has been offline this many minutes. 0 or absent = never. */
  alertOfflineMinutes?: number;
  /**
   * Per-executor model choice for Fleet work: executor id → model id
   * (`provider/model` for the dsh native executors, a bare id elsewhere). The
   * node applies it on the next heartbeat; a model the node does not offer
   * falls back to the configured one and says so in its health report.
   */
  models?: Record<string, string>;
}

/**
 * A model id in override syntax — the same shape the fleet node accepts.
 * Every `/`-separated segment must be non-empty, so `foo/`, `a//b` and `/a`
 * never split into an empty model at run time.
 */
const MODEL_ID_RE = /^(?=.{1,120}$)[A-Za-z0-9][A-Za-z0-9._:@+-]*(\/[A-Za-z0-9][A-Za-z0-9._:@+-]*)*$/;

/** An executor→model map, or null when any entry is malformed. */
function cleanModelOverrides(value: unknown): Record<string, string> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out: Record<string, string> = {};
  for (const [name, id] of Object.entries(value)) {
    if (!(EXECUTORS as readonly string[]).includes(name)) return null;
    if (typeof id !== 'string' || !MODEL_ID_RE.test(id)) return null;
    out[name] = id;
  }
  return out;
}

/** Validate an overrides patch. null values clear a setting. */
export function cleanOverrides(body: unknown, current: NodeOverrides): NodeOverrides | null {
  const raw = (body ?? {}) as Record<string, unknown>;
  const out: NodeOverrides = { ...current };
  if ('slots' in raw) {
    if (raw.slots === null) delete out.slots;
    else if (typeof raw.slots === 'number' && Number.isInteger(raw.slots) && raw.slots >= 1 && raw.slots <= 8) out.slots = raw.slots;
    else return null;
  }
  if ('capabilities' in raw) {
    if (raw.capabilities === null) delete out.capabilities;
    else if (Array.isArray(raw.capabilities)) out.capabilities = cleanList(raw.capabilities);
    else return null;
  }
  if ('executors' in raw) {
    if (raw.executors === null) delete out.executors;
    else if (Array.isArray(raw.executors)) out.executors = cleanList(raw.executors).filter((e) => (EXECUTORS as readonly string[]).includes(e));
    else return null;
  }
  if ('alertOfflineMinutes' in raw) {
    const v = raw.alertOfflineMinutes;
    if (v === null || v === 0) delete out.alertOfflineMinutes;
    else if (typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= 10080) out.alertOfflineMinutes = v;
    else return null;
  }
  if ('models' in raw) {
    if (raw.models === null) delete out.models;
    else {
      const models = cleanModelOverrides(raw.models);
      if (!models) return null;
      out.models = models;
    }
  }
  return out;
}

function parseObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string') return {};
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

/** Read a node's self-description off a heartbeat body. null when it has no usable id. */
export function cleanNodeReport(body: unknown): NodeReport | null {
  const raw = (body ?? {}) as Record<string, unknown>;
  const id = typeof raw.id === 'string' ? raw.id.trim().toLowerCase() : '';
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(id)) return null;
  const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const slots = typeof raw.slots === 'number' && Number.isInteger(raw.slots) ? Math.min(Math.max(raw.slots, 1), 8) : 1;
  return {
    id,
    hostname: str(raw.hostname, 80),
    os: str(raw.os, 20).toLowerCase(),
    capabilities: cleanList(raw.capabilities),
    executors: cleanList(raw.executors).filter((e) => (EXECUTORS as readonly string[]).includes(e)),
    slugs: cleanList(raw.slugs),
    slots,
    version: str(raw.version, 40),
    health: (() => {
      if (!raw.health || typeof raw.health !== 'object') return '{}';
      const text = JSON.stringify(trimHealthModels(raw.health as Record<string, unknown>));
      return text.length <= MAX_HEALTH_CHARS ? text : JSON.stringify({ error: 'health report too large' });
    })(),
  };
}

export interface NodeRow {
  id: string;
  hostname: string;
  os: string;
  capabilities: string;
  executors: string;
  slugs: string;
  slots: number;
  version: string;
  draining: number;
  last_seen_at: number;
  created_at: number;
  health: string;
  overrides: string;
  offline_alerted_at: number | null;
}

/** Project slugs a scoped credential may act on, intersected with the folders this physical node reports. */
async function slugsInProjectScope(env: Env, slugs: string[], allowedProjectIds: string[] | null): Promise<string[]> {
  if (allowedProjectIds === null) return slugs;
  if (!slugs.length || !allowedProjectIds.length) return [];
  const { results } = await env.DB.prepare(
    `SELECT id, slug FROM projects WHERE slug IN (${slugs.map(() => '?').join(',')})`,
  )
    .bind(...slugs)
    .all<{ id: string; slug: string }>();
  const allowed = new Set(allowedProjectIds);
  const visible = new Set((results ?? []).filter((row) => allowed.has(row.id)).map((row) => row.slug));
  return slugs.filter((slug) => visible.has(slug));
}

/**
 * Renew the leases of the runs a node says it holds, and answer which of them
 * to stop: cancelled ones, and ones the queue no longer gives it.
 *
 * The heartbeat does this too, but a node also calls it on its own short timer
 * (POST /node/runs/renew), so a slow heartbeat (a health report, a land, a
 * build) never lets a working run's lease lapse.
 */
export async function renewRuns(env: Env, nodeId: string, running: number[], allowedProjectIds: string[] | null = null): Promise<number[]> {
  const t = now();
  const runScopeClause = allowedProjectIds !== null
    ? `AND r.ticket_id IN (SELECT t.id FROM tickets t WHERE t.project_id IN (SELECT value FROM json_each(?)))`
    : '';
  // SQLite accepts an UPDATE target alias but does not resolve alias-qualified
  // outer columns in its WHERE clause, so the update form stays unqualified.
  const updateRunScopeClause = allowedProjectIds !== null
    ? `AND ticket_id IN (SELECT t.id FROM tickets t WHERE t.project_id IN (SELECT value FROM json_each(?)))`
    : '';
  const runScopeBinds = allowedProjectIds !== null ? [JSON.stringify(allowedProjectIds)] : [];
  const ids = running.filter((id) => Number.isInteger(id) && id > 0).slice(0, 16);
  if (ids.length) {
    await env.DB.prepare(
      `UPDATE ticket_runs SET lease_expires_at = ?
        WHERE node_id = ? AND status = 'running' AND cancel_requested = 0
          AND id IN (${ids.map(() => '?').join(',')})
          ${updateRunScopeClause}`,
    ).bind(t + LEASE_SECONDS, nodeId, ...ids, ...runScopeBinds).run();
  }
  const [cancelled, lost] = await Promise.all([
    env.DB.prepare(
      `SELECT r.id FROM ticket_runs r
        WHERE r.node_id = ? AND r.status = 'running' AND r.cancel_requested = 1
          ${runScopeClause}`,
    )
      .bind(nodeId, ...runScopeBinds)
      .all<{ id: number }>(),
    // Runs the node thinks it holds but the queue no longer gives it: stop them.
    ids.length
      ? env.DB.prepare(
          `SELECT r.id FROM ticket_runs r
            WHERE r.id IN (${ids.map(() => '?').join(',')})
              AND (r.node_id IS NOT ? OR r.status <> 'running')
              ${runScopeClause}`,
        )
          .bind(...ids, nodeId, ...runScopeBinds)
          .all<{ id: number }>()
      : Promise.resolve({ results: [] as { id: number }[] }),
  ]);
  return [...(cancelled.results ?? []), ...(lost.results ?? [])].map((r) => r.id);
}

/**
 * Record a heartbeat and renew the leases of the runs the node says it holds.
 *
 * A run is only renewed for the node that owns it and only while it is still
 * running and not cancelled — so a node that comes back from sleep cannot
 * resurrect a run the reaper already handed to someone else.
 *
 * @returns whether the node is draining, and which of its runs to stop.
 */
export async function heartbeat(
  env: Env,
  node: NodeReport,
  running: number[],
  allowedProjectIds: string[] | null = null,
) {
  const t = now();
  const visibleSlugs = await slugsInProjectScope(env, node.slugs, allowedProjectIds);
  const statements = [
    env.DB.prepare(
      `INSERT INTO nodes (id, hostname, os, capabilities, executors, slugs, slots, version, health, last_seen_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET hostname = excluded.hostname, os = excluded.os,
         capabilities = excluded.capabilities, executors = excluded.executors, slugs = excluded.slugs,
         slots = excluded.slots, version = excluded.version, health = excluded.health,
         last_seen_at = excluded.last_seen_at, offline_alerted_at = NULL`,
    ).bind(
      node.id,
      node.hostname,
      node.os,
      JSON.stringify(node.capabilities),
      JSON.stringify(node.executors),
      JSON.stringify(node.slugs),
      node.slots,
      node.version,
      node.health,
      t,
      t,
    ),
  ];
  // A node holding a project's folder has cloned it: an old clone failure no longer applies.
  if (visibleSlugs.length) {
    statements.push(
      env.DB.prepare(
        `UPDATE projects SET repo_error = NULL
          WHERE repo_error IS NOT NULL AND repo IS NOT NULL AND repo <> ''
            AND slug IN (${visibleSlugs.map(() => '?').join(',')})`,
      ).bind(...visibleSlugs),
    );
  }
  await env.DB.batch(statements);
  const [row, cancel] = await Promise.all([
    env.DB.prepare('SELECT draining, overrides FROM nodes WHERE id = ?').bind(node.id).first<{ draining: number; overrides: string }>(),
    renewRuns(env, node.id, running, allowedProjectIds),
  ]);
  // Work the admin asked to land on its main line, for the projects this node
  // holds. The node does the git; the Worker has no repo credentials.
  const { results: land } = visibleSlugs.length
    ? await env.DB.prepare(
        `SELECT t.id AS ticket_id, t.kind, p.slug, p.repo, p.github_installation_id
           FROM tickets t JOIN projects p ON p.id = t.project_id
          WHERE t.land_requested_at IS NOT NULL AND t.status <> 'in_progress'
            AND p.slug IN (${visibleSlugs.map(() => '?').join(',')})
          ORDER BY t.land_requested_at LIMIT 5`,
      )
        .bind(...visibleSlugs)
        .all<{ ticket_id: number; kind: string; slug: string; repo: string | null; github_installation_id: number | null }>()
    : { results: [] as { ticket_id: number; kind: string; slug: string; repo: string | null; github_installation_id: number | null }[] };
  // A client's agent asked for a preview build of the change it sent, on a
  // hosted-site project this node holds. The node applies the files, pushes,
  // builds and deploys — same result contract as land.
  const { results: builds } = visibleSlugs.length
    ? await env.DB.prepare(
        `SELECT t.id AS ticket_id, p.slug, s.slug AS site
           FROM tickets t JOIN projects p ON p.id = t.project_id
           JOIN sites s ON s.project_id = p.id AND s.is_primary = 1 AND s.state = 'ready'
          WHERE t.build_requested_at IS NOT NULL AND p.slug IN (${visibleSlugs.map(() => '?').join(',')})
          ORDER BY t.build_requested_at LIMIT 5`,
      )
        .bind(...visibleSlugs)
        .all<{ ticket_id: number; slug: string; site: string }>()
    : { results: [] as { ticket_id: number; slug: string; site: string }[] };
  // Previews Ali asked to rebuild, for sites this node holds. Taken here, so
  // one node builds each request.
  const { results: rebuilds } = visibleSlugs.length
    ? await env.DB.prepare(
        `UPDATE sites SET rebuild_requested_at = NULL
          WHERE rebuild_requested_at IS NOT NULL AND state = 'ready'
            AND project_id IN (SELECT id FROM projects WHERE slug IN (${visibleSlugs.map(() => '?').join(',')}))
          RETURNING slug AS site, (SELECT slug FROM projects WHERE id = sites.project_id) AS slug`,
      )
        .bind(...visibleSlugs)
        .all<{ site: string; slug: string }>()
    : { results: [] as { site: string; slug: string }[] };
  // A fingerprint of the project list: when it changes (a project, a repo URL,
  // a GitHub installation, or a repo to make) the node re-reads /node/projects
  // now instead of in ten minutes.
  // The project-list fingerprint must describe only what this credential may
  // see: a scoped token's /node/projects is filtered, so its change signal is too.
  const shape = await (async () => {
    if (allowedProjectIds !== null) {
      if (!allowedProjectIds.length) return { n: 0, repos: 0, wanted: 0, allocating: 0, repoSig: '' };
      const inScope = allowedProjectIds.map(() => '?').join(',');
      const [summary, repoRows] = await Promise.all([
        env.DB.prepare(
          `SELECT count(*) AS n,
                  coalesce(sum(repo IS NOT NULL AND repo <> ''), 0) AS repos,
                  coalesce(sum(repo_wanted = 1 AND repo_error IS NULL AND (repo IS NULL OR repo = '')), 0) AS wanted,
                  (SELECT count(*) FROM sites s WHERE s.state = 'allocating' AND s.project_id IN (${inScope})) AS allocating
             FROM projects WHERE id IN (${inScope})`,
        )
          .bind(...allowedProjectIds, ...allowedProjectIds)
          .first<{ n: number; repos: number; wanted: number; allocating: number }>(),
        env.DB.prepare(
          `SELECT slug, repo, github_installation_id FROM projects WHERE id IN (${inScope}) ORDER BY slug`,
        )
          .bind(...allowedProjectIds)
          .all<{ slug: string; repo: string | null; github_installation_id: number | null }>(),
      ]);
      const rawSig = (repoRows.results ?? []).map((r) => `${r.slug}|${r.repo ?? ''}|${r.github_installation_id ?? ''}`).join('\n');
      const repoSig = rawSig ? (await sha256(rawSig)).slice(0, 12) : '';
      return summary ? { ...summary, repoSig } : null;
    }
    const [summary, repoRows] = await Promise.all([
      env.DB.prepare(
        `SELECT count(*) AS n,
                coalesce(sum(repo IS NOT NULL AND repo <> ''), 0) AS repos,
                coalesce(sum(repo_wanted = 1 AND repo_error IS NULL AND (repo IS NULL OR repo = '')), 0) AS wanted,
                (SELECT count(*) FROM sites WHERE state = 'allocating') AS allocating
           FROM projects`,
      ).first<{ n: number; repos: number; wanted: number; allocating: number }>(),
      env.DB.prepare('SELECT slug, repo, github_installation_id FROM projects ORDER BY slug').all<{
        slug: string;
        repo: string | null;
        github_installation_id: number | null;
      }>(),
    ]);
    const rawSig = (repoRows.results ?? []).map((r) => `${r.slug}|${r.repo ?? ''}|${r.github_installation_id ?? ''}`).join('\n');
    const repoSig = rawSig ? (await sha256(rawSig)).slice(0, 12) : '';
    return summary ? { ...summary, repoSig } : null;
  })();

  return {
    projects: shape ? `${shape.n}:${shape.repos}:${shape.wanted}:${shape.allocating}:${shape.repoSig}` : '',
    draining: row?.draining === 1,
    cancel,
    leaseSeconds: LEASE_SECONDS,
    land: (land ?? []).map((item) => ({
      ticketId: item.ticket_id,
      slug: item.slug,
      shared: `malipetek/${item.kind === 'client' ? 'ticket' : 'task'}-${item.ticket_id}`,
      // The token that was minted for a run expires within the hour. A land
      // can be asked for much later, so the node needs the project's current
      // repo and auth mode to mint a fresh one before fetching the work branch.
      repo: item.repo ?? null,
      githubApp: Boolean(item.github_installation_id),
    })),
    builds: (builds ?? []).map((item) => ({ ticketId: item.ticket_id, slug: item.slug, site: item.site })),
    rebuilds: rebuilds ?? [],
    // Applied by the node on receipt, and reported back as its effective config
    // on the next beat — so what the views show is what the node is doing.
    overrides: parseObject(row?.overrides),
    // Maintenance asked of this machine (update, clean, recheck). Only the
    // machine's own credential gets them, never a project-scoped one.
    commands: allowedProjectIds === null ? await takeNodeCommands(env, node.id) : [],
  };
}

/* ——————————————————————— the reaper ——————————————————————— */

/**
 * Close every run whose lease has lapsed and put its item back.
 *
 * Called on every claim, every admin queue read, and from the cron, so nothing
 * depends on any one of them running. A cancelled run goes to review (Ali asked
 * for it to stop, so it must not simply run again); an item that has expired
 * `maxAttempts` times (a setting) also goes to review rather than round the loop
 * for ever.
 *
 * @returns how many runs it closed.
 */
export async function reapExpired(env: Env): Promise<number> {
  const t = now();
  const { maxAttempts } = await getSettings(env);
  const { results } = await env.DB.prepare(
    `SELECT r.id, r.ticket_id, r.node_id, r.attempt, r.cancel_requested, t.status AS ticket_status,
            EXISTS (SELECT 1 FROM ticket_runs n WHERE n.ticket_id = r.ticket_id AND n.status = 'running' AND n.id > r.id) AS superseded
       FROM ticket_runs r JOIN tickets t ON t.id = r.ticket_id
      WHERE r.status = 'running' AND r.lease_expires_at IS NOT NULL AND r.lease_expires_at < ?
      LIMIT 20`,
  )
    .bind(t)
    .all<{ id: number; ticket_id: number; node_id: string | null; attempt: number; cancel_requested: number; ticket_status: string; superseded: number }>();
  if (!results?.length) return 0;

  const statements = [];
  for (const run of results) {
    const where = run.node_id ? `on ${run.node_id}` : 'in the Harness';
    const toReview = run.cancel_requested === 1 || run.attempt >= maxAttempts;
    const why =
      run.cancel_requested === 1
        ? `Run ${run.id} ${where} was cancelled and did not report back.`
        : `Run ${run.id} ${where} stopped reporting (lease expired, attempt ${run.attempt}).`;
    statements.push(
      env.DB.prepare(
        `UPDATE ticket_runs SET status = 'failed', summary = ?, finished_at = ? WHERE id = ? AND status = 'running'`,
      ).bind(why, t, run.id),
    );
    // Only move the item if it is still the one this run held: not when Ali
    // moved it on, and not when a newer run has taken it since.
    if (run.ticket_status === 'in_progress' && !run.superseded) {
      const next = toReview ? 'review' : 'approved';
      statements.push(
        env.DB.prepare(`UPDATE tickets SET status = ?, updated_at = ? WHERE id = ? AND status = 'in_progress'`).bind(
          next,
          t,
          run.ticket_id,
        ),
        env.DB.prepare(
          `INSERT INTO ticket_messages (ticket_id, author, body, internal, created_at) VALUES (?, 'system', ?, 1, ?)`,
        ).bind(
          run.ticket_id,
          `${why} ${toReview ? (run.cancel_requested === 1 ? 'Moved to review.' : `Gave up after ${run.attempt} attempts; moved to review.`) : 'Back in the queue.'}`,
          t,
        ),
      );
    }
  }
  await env.DB.batch(statements);
  return results.length;
}

/* ——————————————————————— claim ——————————————————————— */

export interface NodeClaim {
  ticket: {
    id: number;
    title: string;
    kind: string;
    source: string;
    priority: number;
    attention: string;
    budget_cents: number | null;
    /** This run builds the account's free first preview: its budget caps the AI, and nothing is billed. */
    first_preview: number;
    /** What is left of the budget in dollars, for the prompt: the agent is told its ceiling. */
    budget_usd_left?: number | null;
    slug: string;
    project_name: string;
    /** The project's authoritative repository URL at claim time so nodes never run on a stale clone. */
    repo?: string | null;
    /** Whether the project's repository is reached through the GitHub App installation. */
    githubApp?: boolean;
    /** The project's standing rules the run must follow. */
    houseRules?: string[];
    /** The project's frozen corners: paths a run must not change casually. */
    protectedAreas?: ProtectedArea[];
    /** The structured brief for this ticket, when one was written. */
    workPacket?: WorkPacket | null;
  };
  /** With `files`: fetch each from GET /node/tickets/:id/files/:fileId while the run holds the ticket. */
  messages: { id: number; author: string; body: string; internal: number; created_at: number; files?: FileMeta[] }[];
  /** Earlier runs on this ticket, oldest first: what they did and where. */
  previousRuns: PriorRun[];
  runId: number;
  executor: string;
  /** The ticket pins no executor: the node's router may pick Flash or Opus. */
  auto: boolean;
  attempt: number;
  leaseSeconds: number;
  /** The most this run may spend on AI, when the client set a budget: what is left of it. */
  maxBudgetUsd?: number;
  /** The project's primary hosted site, when it has one: the preview to photograph. */
  site?: { slug: string; previewUrl: string | null };
}

/**
 * What a ticket needs from a node: its own requirements plus its project's.
 * A project's solutions (an iOS app needs macOS and Xcode) bind every ticket
 * on it, however the ticket was filed.
 */
export function ticketRequires(ticketRequires: string | null, projectSolutions: string | null): string[] {
  let solutions: unknown = [];
  try { solutions = JSON.parse(projectSolutions ?? '[]'); } catch { /* none */ }
  return [...new Set([...parseList(ticketRequires ?? '[]'), ...requiresFor(solutions)])];
}

/** The projects among `slugs` whose solutions need a capability the node lacks. */
async function projectsBeyond(env: Env, slugs: string, capabilities: string): Promise<string> {
  const { results } = await env.DB.prepare('SELECT id, solutions FROM projects WHERE slug IN (SELECT value FROM json_each(?))')
    .bind(slugs)
    .all<{ id: string; solutions: string | null }>();
  const has = new Set(parseList(capabilities));
  return JSON.stringify((results ?? []).filter((p) => ticketRequires(null, p.solutions).some((r) => !has.has(r))).map((p) => p.id));
}

/**
 * Lease the best approved item this node can take.
 *
 * Eligible means: its project is one the node holds a folder for, every
 * capability it requires is one the node has, its pinned executor (if any) is
 * one the node runs, and — when the client set a budget — some of it is left. Best
 * means highest priority, then longest waiting. The pick and the
 * flip are one statement, so two nodes can never take the same item.
 *
 * @returns the claim, or null with a reason a human can read.
 */
export async function claimForNode(
  env: Env,
  nodeId: string,
  allowedProjectIds: string[] | null = null,
): Promise<{ claim: NodeClaim | null; reason?: string }> {
  await reapExpired(env);
  const node = await env.DB.prepare('SELECT * FROM nodes WHERE id = ?').bind(nodeId).first<NodeRow>();
  if (!node) return { claim: null, reason: 'unknown_node' };
  if (node.draining === 1) return { claim: null, reason: 'draining' };
  const busy = await env.DB.prepare(`SELECT count(*) AS n FROM ticket_runs WHERE node_id = ? AND status = 'running'`)
    .bind(nodeId)
    .first<{ n: number }>();
  if ((busy?.n ?? 0) >= node.slots) return { claim: null, reason: 'no_free_slot' };

  // A project-scoped node credential narrows the physical node's folder list:
  // holding folders for two tenants on one machine never lets its token cross
  // from one project into the other. null keeps the legacy/unscoped behavior.
  const scoped = allowedProjectIds !== null;
  if (scoped && allowedProjectIds.length === 0) return { claim: null, reason: 'project_scope_excluded' };
  const scopeClause = scoped ? `AND p.id IN (SELECT value FROM json_each(?))` : '';
  const scopeBinds = scoped ? [JSON.stringify(allowedProjectIds)] : [];

  const t = now();
  const { requestAiCapUsd, dailyAiCapUsd } = await getSettings(env);
  const dayCapHit = dailyAiCapUsd > 0 && (await clientAiSpentToday(env, t)) >= dailyAiCapUsd * 1_000_000;
  const kindClause = dayCapHit ? `AND t.kind <> 'client'` : '';
  const capMicro = requestAiCapUsd > 0 ? Math.round(requestAiCapUsd * 1_000_000) : Number.MAX_SAFE_INTEGER;
  const beyond = await projectsBeyond(env, node.slugs, node.capabilities);

  // Guardrails: a project past its monthly spend cap, or a ticket the loop
  // breaker paused, is never picked — however eligible it otherwise is.
  const { results: candidates } = await env.DB.prepare(
    `SELECT t.id, t.project_id, p.monthly_budget_cents
       FROM tickets t JOIN projects p ON p.id = t.project_id
      WHERE t.status = 'approved' AND t.bot_id IS NULL
        AND t.proposed = 0
        ${kindClause}
        AND p.slug IN (SELECT value FROM json_each(?))
        AND NOT EXISTS (SELECT 1 FROM json_each(t.requires) r
                         WHERE r.value NOT IN (SELECT value FROM json_each(?)))
        AND p.id NOT IN (SELECT value FROM json_each(?))
        AND (t.executor IS NULL OR t.executor IN (SELECT value FROM json_each(?)))
        ${scopeClause}
      ORDER BY t.priority DESC, t.updated_at LIMIT 20`,
  )
    .bind(node.slugs, node.capabilities, beyond, node.executors, ...scopeBinds)
    .all<{ id: number; project_id: string; monthly_budget_cents: number | null }>();
  const excluded = new Set<number>();
  let capBlocked = false;
  const loopHit: number[] = [];
  for (const cand of candidates ?? []) {
    if (
      cand.monthly_budget_cents !== null &&
      cand.monthly_budget_cents > 0 &&
      (await projectMonthlySpendCents(env, cand.project_id)) >= cand.monthly_budget_cents
    ) {
      excluded.add(cand.id);
      capBlocked = true;
      continue;
    }
    if ((await consecutiveFailedRunsSinceHuman(env, cand.id)) >= LOOP_BREAKER_LIMIT) {
      excluded.add(cand.id);
      loopHit.push(cand.id);
      continue;
    }
    // Phase 1 P10 guardrails: persisted circuit breakers & variable-cost budgets.
    const [projBreaker, changeBreaker] = await Promise.all([
      getBreakerState(env, 'project', cand.project_id).catch(() => null),
      getBreakerState(env, 'change', String(cand.id)).catch(() => null),
    ]);
    if (projBreaker || changeBreaker) {
      excluded.add(cand.id);
      loopHit.push(cand.id);
      continue;
    }
    const candTenant = await ensureProjectTenant(env, cand.project_id).catch(() => null);
    if (candTenant) {
      const budget = await evaluateBudget(env, {
        tenantId: candTenant,
        projectId: cand.project_id,
        changeId: String(cand.id),
        category: 'build_compute',
      }).catch(() => ({ allowed: true, action: 'allow' as const }));
      if (!budget.allowed) {
        excluded.add(cand.id);
        capBlocked = true;
      }
    }
  }
  // A loop-broken ticket stops clogging the queue: it goes to review for a human.
  if (loopHit.length) {
    const moves = [];
    for (const id of loopHit) {
      moves.push(
        env.DB.prepare(`UPDATE tickets SET status = 'review', updated_at = ? WHERE id = ? AND status = 'approved'`).bind(t, id),
        env.DB.prepare(`INSERT INTO ticket_messages (ticket_id, author, body, internal, created_at) VALUES (?, 'system', ?, 1, ?)`).bind(
          id,
          'Loop breaker: 2 consecutive runs failed without new input. Moved to review.',
          t,
        ),
      );
    }
    await env.DB.batch(moves);
  }
  const exclusion = excluded.size ? `AND t.id NOT IN (${[...excluded].map((id) => Math.floor(id)).join(',')})` : '';

  const picked = await env.DB.prepare(
    `UPDATE tickets SET status = 'in_progress', updated_at = ?, stalled_alerted_at = NULL
      WHERE status = 'approved' AND id = (
        SELECT t.id FROM tickets t JOIN projects p ON p.id = t.project_id
         WHERE t.status = 'approved' AND t.bot_id IS NULL
           AND t.proposed = 0
           ${kindClause}
           AND p.slug IN (SELECT value FROM json_each(?))
           AND NOT EXISTS (SELECT 1 FROM json_each(t.requires) r
                            WHERE r.value NOT IN (SELECT value FROM json_each(?)))
           AND p.id NOT IN (SELECT value FROM json_each(?))
           AND (t.executor IS NULL OR t.executor IN (SELECT value FROM json_each(?)))
           AND (CASE WHEN t.budget_cents IS NULL THEN t.kind <> 'client' OR t.ai_micro_usd < ?
                     ELSE ${SPENT_CENTS_SQL} < t.budget_cents END)
           ${scopeClause}
           ${exclusion}
         ORDER BY t.priority DESC, t.updated_at LIMIT 1)
      RETURNING id, kind, executor, budget_cents, human_seconds, ai_micro_usd, first_preview`,
  )
    .bind(t, node.slugs, node.capabilities, beyond, node.executors, capMicro, HOURLY_USD, ...scopeBinds)
    .first<{
      id: number;
      kind: string;
      executor: string | null;
      budget_cents: number | null;
      human_seconds: number;
      ai_micro_usd: number;
      first_preview: number;
    }>();
  if (!picked) {
    // A scoped credential polling a machine that only has out-of-scope work is
    // an authorization rejection, not merely an empty queue. The claim route
    // turns this reason into 403; unscoped and legacy callers never see it.
    const scopeExcluded = scoped
      ? Boolean(
          await env.DB.prepare(
            `SELECT 1 FROM tickets t JOIN projects p ON p.id = t.project_id
              WHERE t.status = 'approved' AND t.proposed = 0 AND t.bot_id IS NULL
                AND p.slug IN (SELECT value FROM json_each(?))
                AND p.id NOT IN (SELECT value FROM json_each(?))
              LIMIT 1`,
          )
            .bind(node.slugs, scopeBinds[0])
            .first(),
        )
      : false;
    return {
      claim: null,
      reason: dayCapHit
        ? 'daily_ai_cap_reached'
        : capBlocked
        ? 'monthly_budget_reached'
        : loopHit.length
          ? 'loop_broken'
          : scopeExcluded
            ? 'project_scope_excluded'
            : 'nothing_eligible',
    };
  }

  const executors = parseList(node.executors);
  const order = picked.kind === 'client' ? CLIENT_ORDER : SYSTEM_ORDER;
  const executor = picked.executor ?? order.find((e) => executors.includes(e)) ?? executors[0] ?? CLIENT_EXECUTOR;
  const prior = await env.DB.prepare('SELECT count(*) AS n FROM ticket_runs WHERE ticket_id = ? AND released = 0')
    .bind(picked.id)
    .first<{ n: number }>();
  const attempt = (prior?.n ?? 0) + 1;

  const [run] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO ticket_runs (ticket_id, executor, status, node_id, lease_expires_at, attempt, started_at)
       VALUES (?, ?, 'running', ?, ?, ?, ?) RETURNING id`,
    ).bind(picked.id, executor, nodeId, t + LEASE_SECONDS, attempt, t),
    env.DB.prepare(`INSERT INTO ticket_messages (ticket_id, author, body, created_at) VALUES (?, 'system', ?, ?)`).bind(
      picked.id,
      'Status changed to “In progress”.',
      t,
    ),
  ]);
  const runId = (run.results?.[0] as { id?: number } | undefined)?.id ?? 0;

  const ticketRow = await env.DB.prepare(
    `SELECT t.id, t.project_id, COALESCE(t.title_en, t.title) AS title, t.kind, t.source, t.priority, t.attention, t.budget_cents,
            t.first_preview, p.slug, p.name AS project_name, p.repo, p.github_installation_id, p.house_rules, p.protected_areas, t.work_packet
       FROM tickets t JOIN projects p ON p.id = t.project_id WHERE t.id = ?`,
  )
    .bind(picked.id)
    .first<
      NodeClaim['ticket'] & {
        project_id: string;
        repo: string | null;
        github_installation_id: number | null;
        house_rules: string;
        protected_areas: string;
        work_packet: string | null;
      }
    >();
  let resolvedHouseRules = ticketRow ? parseHouseRules(ticketRow.house_rules) : [];
  if (ticketRow) {
    const claimTenant = await ensureProjectTenant(env, ticketRow.project_id).catch(() => null);
    if (claimTenant) {
      const activeRules = await activeContextForScope(env, {
        tenantId: claimTenant,
        projectId: ticketRow.project_id,
        kind: 'rule',
        includeLegacyHouseRules: true,
      }).catch(() => []);
      if (activeRules.length > 0) {
        resolvedHouseRules = activeRules.map((item) => item.body);
        if (runId > 0) {
          await recordContextUsage(env, activeRules.map((item) => item.id), runId, t).catch(() => {});
        }
      }
    }
  }
  const ticket: NodeClaim['ticket'] | null = ticketRow
    ? {
        id: ticketRow.id,
        title: ticketRow.title,
        kind: ticketRow.kind,
        source: ticketRow.source,
        priority: ticketRow.priority,
        attention: ticketRow.attention,
        budget_cents: ticketRow.budget_cents,
        first_preview: ticketRow.first_preview,
        slug: ticketRow.slug,
        project_name: ticketRow.project_name,
        repo: ticketRow.repo ?? null,
        githubApp: Boolean(ticketRow.github_installation_id),
        houseRules: resolvedHouseRules,
        protectedAreas: parseProtectedAreas(ticketRow.protected_areas),
        workPacket: parseWorkPacket(ticketRow.work_packet),
      }
    : null;
  const { results: rows } = await env.DB.prepare(
    `SELECT id, author, COALESCE((SELECT x.body FROM message_translations x WHERE x.message_id = ticket_messages.id AND x.locale = 'en-US'), body) AS body,
            internal, created_at FROM ticket_messages
      WHERE ticket_id = ? AND author IN ('client', 'ali') ORDER BY id`,
  )
    .bind(picked.id)
    .all<NodeClaim['messages'][number]>();
  // The agent reads private notes, so it gets their files too.
  const messages = await withFiles(env, picked.id, rows ?? [], true);
  const previousRuns = await priorRuns(env, picked.id, runId);
  if (!ticket) return { claim: null, reason: 'vanished' };
  // A fresh request under the default cap keeps the executor's own $5 ceiling;
  // once some is spent (or the cap is lower) the run is told what is left.
  const capLeft = requestCapLeft(picked, requestAiCapUsd);
  const left = budgetLeft(picked) ?? (capLeft !== null && (picked.ai_micro_usd > 0 || capLeft < 500) ? capLeft : null);
  ticket.budget_usd_left = left === null ? null : Math.max(0, left / 100);
  const site = await env.DB.prepare(
    `SELECT s.slug, s.host, s.preview_deploy, s.cloudflare_preview_url
       FROM sites s JOIN tickets t ON t.project_id = s.project_id
      WHERE t.id = ? AND s.is_primary = 1 AND s.state = 'ready'`,
  )
    .bind(picked.id)
    .first<{ slug: string; host: string; preview_deploy: string | null; cloudflare_preview_url: string | null }>();
  let claimSite: NodeClaim['site'];
  if (site) {
    const { sitesDomain } = await getSettings(env);
    const hasPreview = Boolean(site.preview_deploy && site.preview_deploy !== 'placeholder');
    claimSite = {
      slug: site.slug,
      previewUrl: hasPreview
        ? site.host === 'cloudflare' && site.cloudflare_preview_url
          ? site.cloudflare_preview_url
          : `https://${site.slug}--preview.${sitesDomain}`
        : null,
    };
  }
  return {
    claim: {
      ticket,
      messages,
      previousRuns,
      runId,
      executor,
      auto: picked.executor === null,
      attempt,
      leaseSeconds: LEASE_SECONDS,
      ...(left !== null ? { maxBudgetUsd: Math.max(0.01, left / 100) } : {}),
      ...(claimSite ? { site: claimSite } : {}),
    },
  };
}

/* ——————————————————————— the views ——————————————————————— */

const isOnline = (node: NodeRow, t: number) => t - node.last_seen_at <= ONLINE_SECONDS;

/** Every node, with whether it is online and what it is running. */
export async function nodesView(env: Env) {
  const t = now();
  const [{ results: nodes }, { results: running }] = await Promise.all([
    env.DB.prepare('SELECT * FROM nodes ORDER BY id').all<NodeRow>(),
    env.DB.prepare(
      `SELECT r.id, r.node_id, r.ticket_id, r.executor, r.started_at, r.lease_expires_at, r.cancel_requested, t.title
         FROM ticket_runs r JOIN tickets t ON t.id = r.ticket_id WHERE r.status = 'running'`,
    ).all<{ id: number; node_id: string | null; ticket_id: number; executor: string; started_at: number; lease_expires_at: number | null; cancel_requested: number; title: string }>(),
  ]);
  return (nodes ?? []).map((node) => ({
    id: node.id,
    hostname: node.hostname,
    os: node.os,
    capabilities: parseList(node.capabilities),
    executors: parseList(node.executors),
    slugs: parseList(node.slugs),
    slots: node.slots,
    version: node.version,
    draining: node.draining === 1,
    online: isOnline(node, t),
    lastSeenAt: node.last_seen_at,
    health: parseObject(node.health),
    overrides: parseObject(node.overrides) as NodeOverrides,
    running: (running ?? []).filter((r) => r.node_id === node.id),
  }));
}

type QueueTicket = {
  id: number;
  title: string;
  kind: string;
  source: string;
  priority: number;
  requires: string;
  executor: string | null;
  updated_at: number;
  project_id: string | null;
  solutions: string | null;
  monthly_budget_cents: number | null;
  slug: string | null;
  repo: string | null;
  repo_error: string | null;
  github_installation_id: number | null;
  client_email: string;
  budget_cents: number | null;
  human_seconds: number;
  ai_micro_usd: number;
  first_preview: number;
};

/**
 * Every approved item, in claim order, with the nodes that could take it and —
 * when none can right now — the reason in words.
 */
export async function queueView(env: Env) {
  await reapExpired(env);
  const t = now();
  const [settings, spentToday, nodes, { results }] = await Promise.all([
    getSettings(env),
    clientAiSpentToday(env, t),
    nodesView(env),
    env.DB.prepare(
      `SELECT t.id, t.title, t.kind, t.source, t.priority, t.requires, t.executor, t.updated_at, t.project_id, p.solutions, p.monthly_budget_cents, p.slug, p.repo, p.repo_error, p.github_installation_id, u.email AS client_email,
              t.budget_cents, t.human_seconds, t.ai_micro_usd, t.first_preview
         FROM tickets t LEFT JOIN projects p ON p.id = t.project_id JOIN users u ON u.id = t.user_id
        WHERE t.status = 'approved' AND t.bot_id IS NULL ORDER BY t.priority DESC, t.updated_at`,
    ).all<QueueTicket>(),
  ]);

  return Promise.all(
    (results ?? []).map(async (item) => {
    const requires = ticketRequires(item.requires, item.solutions);
    // Factory guardrails outrank node mechanics: say plainly what holds the item.
    if (item.project_id && item.monthly_budget_cents !== null && item.monthly_budget_cents > 0) {
      const spent = await projectMonthlySpendCents(env, item.project_id);
      if (spent >= item.monthly_budget_cents) {
        return {
          id: item.id,
          title: item.title,
          kind: item.kind,
          source: item.source,
          priority: item.priority,
          requires,
          executor: item.executor,
          slug: item.slug,
          clientEmail: item.client_email,
          budgetCents: item.budget_cents,
          firstPreview: item.first_preview === 1,
          waitingSeconds: t - item.updated_at,
          eligible: [],
          reason: `Project monthly spend cap reached (${money(spent)} of ${money(item.monthly_budget_cents)}). Raise the project's monthly cap or wait for next month.`,
        };
      }
    }
    if ((await consecutiveFailedRunsSinceHuman(env, item.id)) >= LOOP_BREAKER_LIMIT) {
      return {
        id: item.id,
        title: item.title,
        kind: item.kind,
        source: item.source,
        priority: item.priority,
        requires,
        executor: item.executor,
        slug: item.slug,
        clientEmail: item.client_email,
        budgetCents: item.budget_cents,
        firstPreview: item.first_preview === 1,
        waitingSeconds: t - item.updated_at,
        eligible: [],
        reason: 'Loop breaker paused (2 failed runs). It needs senior engineer review or new input before it runs again.',
      };
    }
    const { eligible, reason } = explainEligibility(env, item, requires, nodes, t, settings, spentToday);
    return {
      id: item.id,
      title: item.title,
      kind: item.kind,
      source: item.source,
      priority: item.priority,
      requires,
      executor: item.executor,
      slug: item.slug,
      clientEmail: item.client_email,
      budgetCents: item.budget_cents,
      firstPreview: item.first_preview === 1,
      waitingSeconds: t - item.updated_at,
      eligible,
      reason,
    };
  }),
  );
}

type NodeView = Awaited<ReturnType<typeof nodesView>>[number];

/** Which nodes could take an item now, and if none, the most useful reason why. */
function explainEligibility(env: Env, item: QueueTicket, requires: string[], nodes: NodeView[], t: number, settings: Settings, spentToday: number) {
  if (!item.slug) {
    return {
      eligible: [],
      reason:
        item.kind === 'intake'
          ? 'An intake request: the setup assistant handles it in the portal; a node never claims it.'
          : 'No project set — it cannot be claimed until it has one. Move it to a project in the ticket.',
    };
  }
  const left = budgetLeft(item);
  if (left !== null && left <= 0) {
    return {
      eligible: [],
      reason:
        item.first_preview === 1
          ? `First preview limit reached (${money(item.budget_cents!)} of AI). It is free to the client; raise the budget to let it run again.`
          : `Budget spent (${money(item.budget_cents! - left)} of ${money(item.budget_cents!)}). Ask the client to raise it, or raise it yourself.`,
    };
  }
  const capLeft = requestCapLeft(item, settings.requestAiCapUsd);
  if (capLeft !== null && capLeft <= 0) {
    return {
      eligible: [],
      reason: `Default AI cap reached (${money(Math.round(settings.requestAiCapUsd * 100))} per request). Set a budget on the request to let it continue.`,
    };
  }
  if (item.kind === 'client' && settings.dailyAiCapUsd > 0 && spentToday >= settings.dailyAiCapUsd * 1_000_000) {
    return {
      eligible: [],
      reason: `Daily AI cap reached for client work (${money(Math.round(settings.dailyAiCapUsd * 100))}). It resumes at 00:00 UTC, or raise the cap in Settings.`,
    };
  }
  if (nodes.length === 0) return { eligible: [], reason: 'No node has ever connected. Start one: fleet/install.sh.' };

  const holders = nodes.filter((n) => n.slugs.includes(item.slug as string));
  if (holders.length === 0) {
    // Say what is actually missing: a project with no repo has nothing to clone.
    if (!item.repo && !item.github_installation_id) {
      return {
        eligible: [],
        reason: item.repo_error
          ? `${item.slug} has no repo: creating it failed (${item.repo_error}). Retry or set one in Directory.`
          : `${item.slug} has no repo yet. A node creates it shortly; if not, use Create repo in Directory.`,
      };
    }
    if (item.repo_error) {
      const permission = /permissions requested are not granted/i.test(item.repo_error);
      return {
        eligible: [],
        reason: permission
          ? `The GitHub App cannot create ${item.repo}: it lacks Administration: write. Grant that permission in the GitHub App settings, or use our account for this project. ${portalLinks(env).connections}`
          : `No node can clone ${item.repo}: ${item.repo_error}. Ask the client to connect GitHub in their portal (Connections) and allow this repo, or to add malipetek as a collaborator. ${portalLinks(env).connections}`,
      };
    }
    return { eligible: [], reason: `No node has cloned ${item.slug} yet; it clones ${item.repo} on its next sync.` };
  }

  const capable = holders.filter((n) => requires.every((r) => n.capabilities.includes(r)));
  if (capable.length === 0) return { eligible: [], reason: `No node with ${item.slug} has ${requires.join(', ')}.` };

  const needs = item.executor;
  const runnable = needs ? capable.filter((n) => n.executors.includes(needs)) : capable;
  if (runnable.length === 0) return { eligible: [], reason: `No capable node runs ${needs}.` };

  const live = runnable.filter((n) => n.online && !n.draining);
  if (live.length === 0) {
    const last = runnable.reduce((a, b) => (a.lastSeenAt > b.lastSeenAt ? a : b));
    const state = last.online ? 'draining' : `offline, last seen ${since(t - last.lastSeenAt)} ago`;
    return { eligible: [], reason: `Waiting for ${runnable.map((n) => n.id).join(' or ')} (${state}).` };
  }
  const free = live.filter((n) => n.running.length < n.slots);
  const names = live.map((n) => n.id);
  if (free.length === 0) return { eligible: names, reason: `Waiting for a free slot on ${names.join(' or ')}.` };
  return { eligible: names, reason: `Next claim by ${free.map((n) => n.id).join(' or ')}.` };
}

function since(seconds: number): string {
  if (seconds < 120) return `${seconds}s`;
  if (seconds < 7200) return `${Math.round(seconds / 60)}m`;
  if (seconds < 172800) return `${Math.round(seconds / 3600)}h`;
  return `${Math.round(seconds / 86400)}d`;
}

/**
 * Items that have waited past the `stallMinutes` setting with no node able to take them and
 * have not been reported yet. Marks them reported.
 */
export async function takeNewStalls(env: Env) {
  const { stallMinutes } = await getSettings(env);
  if (stallMinutes === 0) return [];
  const queue = await queueView(env);
  const stalled = queue.filter((item) => item.eligible.length === 0 && item.waitingSeconds >= stallMinutes * 60);
  if (!stalled.length) return [];
  const ids = stalled.map((item) => item.id);
  const { results } = await env.DB.prepare(
    `UPDATE tickets SET stalled_alerted_at = ?
      WHERE stalled_alerted_at IS NULL AND id IN (${ids.map(() => '?').join(',')}) RETURNING id`,
  )
    .bind(now(), ...ids)
    .all<{ id: number }>();
  const fresh = new Set((results ?? []).map((r) => r.id));
  const newly = stalled.filter((item) => fresh.has(item.id));
  for (const item of newly) {
    await enqueueAgentEventSafely(env, {
      key: `ticket:${item.id}:stalled:${now()}`,
      kind: 'request.stalled',
      ticketId: item.id,
      actorKind: 'automation',
      summary: `Request #${item.id} is stalled in the queue: ${String(item.title).replace(/\s+/g, ' ').slice(0, 160)}`,
      payload: { waitingSeconds: item.waitingSeconds, reason: item.reason },
    });
  }
  return newly;
}

/**
 * Nodes that asked to be watched (`alertOfflineMinutes`) and have been offline
 * longer than that, not yet reported for this outage. Marks them reported; the
 * next heartbeat clears the mark.
 */
export async function takeNewOutages(env: Env) {
  const t = now();
  const { results } = await env.DB.prepare(
    'SELECT id, last_seen_at, overrides, health FROM nodes WHERE offline_alerted_at IS NULL',
  ).all<{ id: string; last_seen_at: number; overrides: string; health: string }>();
  const due = (results ?? []).filter((node) => {
    const minutes = Number((parseObject(node.overrides) as NodeOverrides).alertOfflineMinutes ?? 0);
    return minutes > 0 && t - node.last_seen_at >= minutes * 60;
  });
  if (!due.length) return [];
  await env.DB.batch(due.map((node) => env.DB.prepare('UPDATE nodes SET offline_alerted_at = ? WHERE id = ?').bind(t, node.id)));
  return due.map((node) => ({ id: node.id, offlineSeconds: t - node.last_seen_at, lastHealth: parseObject(node.health) }));
}
