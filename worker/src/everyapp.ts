/*
 * EveryApp as a Software Factory runtime (Phase 6.2).
 *
 * A client's EveryApp Gateway is one Worker (`every-app-gateway`) + D1 + R2
 * in *their* Cloudflare account. It signs people in, holds every key and
 * serves the apps' tools at `https://<gateway>/mcp`. PTech holds no EveryApp
 * credential: no `epat_` token, no app setting, no provider key.
 *
 * This module turns `everyapp status --json` into facts the rest of PTech
 * already understands, and adds the few routes that move those facts:
 *
 *   summarizeStatus(events)          NDJSON events → EveryAppReport (names only, links hidden)
 *   summarizeEveryAppStatus(r, now)  a verdict; a report older than 24 h is `warn`, never `ok`
 *   deriveEveryAppSteps(facts, ...)  the five onboarding steps; settings are a handoff, never a form
 *   probeHealth(host)                GET https://<host>/health
 *
 * Where the facts live (no new table, no new column):
 *   projects.deploy_target                       the gateway + default app (hosting.ts EveryAppTarget)
 *   project_integration_checks (id,'everyapp')   the last status report, ≤ 24 KB
 *   project_integration_checks (id,'everyapp-mcp') the last tool sync (everyappConnector.ts)
 *   artifacts                                    one row per app, adopted or deployed
 *   connectors / connector_bindings / queued_writes   the Gateway's /mcp, its grant and its queued writes
 */
import { Hono, type Context } from 'hono';
import { appendJournal } from './changePolicy.ts';
import { cloudflareAccess, connectionRow, grantedAccounts, projectGrantError } from './cfaccess.ts';
import { detectEveryApp, listDomains, listWorkers, parseDeployTarget, readDeployTarget, type DeployTarget, type EveryAppTarget } from './hosting.ts';
import { assertProjectAccess, authenticateNode } from './nodeAuth.ts';
import { json, now, randomToken, sha256, type Env, type HonoEnv } from './shared.ts';
import { parseSolutions, runtimeFor } from './solutions.ts';
import type {
  OnboardingCheckFacts,
  OnboardingFacts,
  OnboardingStep,
  OnboardingStepAction,
  OnboardingViewer,
  StepState,
} from './onboarding.ts';

/* ——————————————————————— the report ——————————————————————— */

export type SettingKind = 'provider' | 'capability' | 'secret' | 'setting' | 'ai-default' | 'remote-mcp';

/** One thing an app or the Gateway needs. Names only: a value never enters PTech. */
export type Setting = {
  kind: SettingKind;
  id: string;
  label: string;
  holder: 'gateway' | 'app';
  names: string[];
  need: { kind: 'required' | 'optional' };
  set: boolean | null;
  blocking: boolean;
};

export type EveryAppAppStatus = {
  id: string;
  status: string;
  publicRoutes: string[];
  setup: { ready: boolean; unmet: Setting[]; settings: Setting[]; features: unknown[] };
};

export type EveryAppFix = { code: string; severity: string; message: string; run?: string | null };
export type EveryAppNext = { code: string; command?: string; url?: string; note: string };

export type EveryAppReport = {
  /** Unix seconds the report describes. */
  probedAt: number;
  source: 'status' | 'health' | 'cached';
  gatewayUrl: string | null;
  gatewayOwner: 'claimed' | 'none' | null;
  release: 'ok' | 'outdated' | 'behind' | 'changed' | null;
  access: boolean | null;
  tls: 'ready' | 'pending' | null;
  /** The last `/health` answer, when one was probed. */
  health?: boolean | null;
  apps: EveryAppAppStatus[];
  fixes: EveryAppFix[];
  next: EveryAppNext[];
};

/** A report older than this is `cached`: it can warn, never say `ok` or `done`. */
export const EVERYAPP_STALE_AFTER_SEC = 24 * 60 * 60;
/** `project_integration_checks.integration` for the status report and for the tool sync. */
export const EVERYAPP_CHECK = 'everyapp';
export const EVERYAPP_MCP_CHECK = 'everyapp-mcp';
const MAX_DETAIL_BYTES = 24 * 1024;

const GATEWAY_BLOCKING_FIXES = new Set(['GATEWAY_NOT_INSTALLED', 'GATEWAY_NOT_UPLOADED', 'NO_OWNER', 'GATEWAY_CHANGED', 'BINDINGS_DIFFER']);
export const APP_SETTLING_FIXES = new Set(['APP_BINDING', 'CERT_PENDING', 'DEPLOY_RUNNING']);
const KEY_NEXT_CODES = new Set(['AI_KEY', 'PROVIDER_KEY']);
export const LIVE_APP_STATUSES = new Set(['live', 'active']);

/**
 * Text from a report, made safe to store, log or show: the one-use owner link
 * (a password valid 24 h) and any `epat_` token are replaced. A gateway owner
 * gets that link in their own terminal, never from PTech.
 */
export function redactOwnerLink(text: string): string {
  return String(text)
    .replace(/https?:\/\/[^\s"'<>]*(?:setup|claim|owner|invite)[^\s"'<>]*/gi, '[owner link hidden]')
    .replace(/\bepat_[A-Za-z0-9_-]+/g, '[token hidden]');
}

const str = (v: unknown, max = 400): string => (typeof v === 'string' ? redactOwnerLink(v).slice(0, max) : '');
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const SETTING_NAME = /^[A-Za-z][A-Za-z0-9_.:-]{0,80}$/;
const SETTING_KINDS: readonly SettingKind[] = ['provider', 'capability', 'secret', 'setting', 'ai-default', 'remote-mcp'];

/** A Setting with every field we keep named and nothing else: no `value` ever survives. */
function normalizeSetting(raw: unknown): Setting | null {
  const s = obj(raw);
  const id = str(s.id ?? s.name, 120);
  if (!id) return null;
  const kind = SETTING_KINDS.includes(s.kind as SettingKind) ? (s.kind as SettingKind) : 'setting';
  const names = arr(s.names ?? (typeof s.name === 'string' ? [s.name] : []))
    .filter((n): n is string => typeof n === 'string' && SETTING_NAME.test(n))
    .slice(0, 20);
  const need = obj(s.need).kind === 'optional' || s.required === false ? 'optional' : 'required';
  return {
    kind,
    id,
    label: str(s.label, 160) || id,
    holder: s.holder === 'app' ? 'app' : 'gateway',
    names: names.length ? names : SETTING_NAME.test(id) ? [id] : [],
    need: { kind: need },
    set: typeof s.set === 'boolean' ? s.set : null,
    blocking: s.blocking === true || (s.blocking === undefined && need === 'required'),
  };
}

function normalizeApp(raw: unknown): EveryAppAppStatus | null {
  const a = obj(raw);
  const id = str(a.id ?? a.appId, 60);
  if (!/^[a-z][a-z0-9-]{0,59}$/.test(id)) return null;
  const setup = obj(a.setup);
  const settings = arr(setup.settings).map(normalizeSetting).filter((x): x is Setting => x !== null).slice(0, 60);
  const unmet = arr(setup.unmet).map(normalizeSetting).filter((x): x is Setting => x !== null).slice(0, 60);
  return {
    id,
    status: str(a.status, 40) || 'unknown',
    publicRoutes: arr(a.publicRoutes).filter((r): r is string => typeof r === 'string').map((r) => r.slice(0, 200)).slice(0, 40),
    setup: {
      ready: setup.ready === true && unmet.every((u) => !u.blocking),
      unmet,
      settings,
      features: arr(setup.features).slice(0, 40).map((f) => (typeof f === 'string' ? f.slice(0, 80) : str(obj(f).id, 80))),
    },
  };
}

const oneOf = <T extends string>(v: unknown, allowed: readonly T[]): T | null => (allowed.includes(v as T) ? (v as T) : null);

/**
 * A status object (`done.data.status`, or the object itself) as a report.
 * Tolerant of the flat and the nested (`gateway: {...}`) shapes; anything it
 * does not know is dropped, so an unknown field can never smuggle a value in.
 */
export function normalizeReport(raw: unknown, probedAt: number = now()): EveryAppReport {
  const s = obj(raw);
  const gw = obj(s.gateway);
  const url = str(gw.url ?? s.gatewayUrl, 300);
  const owner = gw.owner ?? s.gatewayOwner;
  const access = gw.access ?? s.access;
  return {
    probedAt: Number.isFinite(Number(s.probedAt)) && Number(s.probedAt) > 0 ? Math.floor(Number(s.probedAt)) : probedAt,
    source: oneOf(s.source, ['status', 'health', 'cached'] as const) ?? 'status',
    gatewayUrl: /^https:\/\/[a-z0-9.-]+\/?$/i.test(url) ? url.replace(/\/+$/, '') : null,
    gatewayOwner: owner === true ? 'claimed' : owner === false ? 'none' : oneOf(owner, ['claimed', 'none'] as const),
    release: oneOf(gw.release ?? s.release, ['ok', 'outdated', 'behind', 'changed'] as const),
    access: typeof access === 'boolean' ? access : access === 'on' ? true : access === 'off' ? false : null,
    tls: oneOf(gw.tls ?? s.tls, ['ready', 'pending'] as const),
    health: typeof s.health === 'boolean' ? s.health : null,
    apps: arr(s.apps).map(normalizeApp).filter((x): x is EveryAppAppStatus => x !== null).slice(0, 50),
    fixes: arr(s.fixes)
      .map((f) => obj(f))
      .filter((f) => typeof f.code === 'string')
      .map((f) => ({ code: str(f.code, 60).toUpperCase(), severity: str(f.severity, 20) || 'error', message: str(f.message), run: str(f.run, 200) || null }))
      .slice(0, 40),
    next: arr(s.next)
      .map((n) => obj(n))
      .filter((n) => typeof n.code === 'string')
      .map((n) => ({
        code: str(n.code, 60).toUpperCase(),
        ...(str(n.command, 200) ? { command: str(n.command, 200) } : {}),
        ...(str(n.url, 300) && !/owner link hidden/.test(str(n.url, 300)) ? { url: str(n.url, 300) } : {}),
        note: str(n.note ?? n.message),
      }))
      .slice(0, 40),
  };
}

/**
 * The `--json` protocol: one event per line; `done` carries the result.
 * Accepts the raw NDJSON text or parsed events. Null when no `done` arrived.
 */
export function summarizeStatus(events: string | object[], probedAt: number = now()): EveryAppReport | null {
  const list: unknown[] = typeof events === 'string'
    ? events.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } })
    : events;
  let done: Record<string, unknown> | null = null;
  for (const e of list) {
    const ev = obj(e);
    if (ev.type === 'done' || ev.event === 'done') done = ev;
  }
  if (!done) return null;
  const data = obj(done.data);
  return normalizeReport(data.status ?? data, probedAt);
}

/** Gateway-held keys the apps or the Gateway still need: names only, deduplicated. */
export function missingGatewaySecrets(report: EveryAppReport | null): string[] {
  if (!report) return [];
  const names = new Set<string>();
  for (const app of report.apps) {
    for (const s of [...app.setup.unmet, ...app.setup.settings]) {
      if (s.holder === 'gateway' && s.blocking && s.set !== true) for (const n of s.names.length ? s.names : [s.id]) names.add(n);
    }
  }
  return [...names].sort();
}

/** The keys a person still has to type into the Gateway, with the command for each. */
export function secretHandoffCommands(report: EveryAppReport | null): string[] {
  if (!report) return [];
  const commands = new Set<string>();
  for (const app of report.apps) {
    for (const s of [...app.setup.unmet, ...app.setup.settings]) {
      if (s.holder !== 'gateway' || !s.blocking || s.set === true) continue;
      if (s.kind === 'provider' || s.kind === 'ai-default') commands.add(`everyapp provider add ${s.id}`);
      else for (const n of s.names.length ? s.names : [s.id]) commands.add(`everyapp secret set ${n}`);
    }
  }
  for (const n of report.next) if (KEY_NEXT_CODES.has(n.code) && n.command && /^everyapp /.test(n.command)) commands.add(n.command);
  return [...commands];
}

export type EveryAppVerdict = 'ok' | 'warn' | 'error' | 'unknown';

export type EveryAppSummary = {
  verdict: EveryAppVerdict;
  stale: boolean;
  /** Seconds since the report was made; null with no report. */
  ageSec: number | null;
  reasons: string[];
  gateway: { url: string | null; owner: EveryAppReport['gatewayOwner']; release: EveryAppReport['release'] };
  apps: { id: string; status: string; ready: boolean }[];
  /** Gateway-held keys still unset — names only. */
  missingSecrets: string[];
};

/**
 * One verdict for a report. Pure. `nowSec` is the clock (unix seconds).
 * A report older than 24 h is never `ok`: the best it can say is `warn`.
 */
export function summarizeEveryAppStatus(report: EveryAppReport | null, nowSec: number = now()): EveryAppSummary {
  if (!report) {
    return { verdict: 'unknown', stale: false, ageSec: null, reasons: ['everyapp_status_unknown'], gateway: { url: null, owner: null, release: null }, apps: [], missingSecrets: [] };
  }
  const ageSec = Math.max(0, nowSec - report.probedAt);
  const stale = ageSec > EVERYAPP_STALE_AFTER_SEC;
  const reasons: string[] = [];
  let level = 0; // 0 ok, 1 warn, 2 error
  const raise = (to: number, reason: string) => { level = Math.max(level, to); reasons.push(reason); };
  if (!report.gatewayUrl) raise(2, 'everyapp_gateway_missing');
  if (report.gatewayOwner !== 'claimed') raise(1, 'everyapp_gateway_owner_unclaimed');
  if (report.release && report.release !== 'ok') raise(2, `everyapp_release_${report.release}`);
  else if (!report.release) raise(1, 'everyapp_release_unknown');
  if (report.health === false) raise(2, 'everyapp_unreachable');
  for (const fix of report.fixes) {
    const sev = fix.severity.toLowerCase();
    raise(sev === 'error' || sev === 'critical' ? 2 : 1, `fix:${fix.code}`);
  }
  for (const app of report.apps) {
    if (!LIVE_APP_STATUSES.has(app.status.toLowerCase())) raise(1, `app_not_live:${app.id}`);
    else if (!app.setup.ready) raise(1, `app_needs_setup:${app.id}`);
  }
  const missingSecrets = missingGatewaySecrets(report);
  if (missingSecrets.length) raise(1, 'everyapp_gateway_secrets_missing');
  if (stale) raise(1, 'everyapp_status_stale');
  return {
    verdict: level === 2 ? 'error' : level === 1 ? 'warn' : 'ok',
    stale,
    ageSec,
    reasons,
    gateway: { url: report.gatewayUrl, owner: report.gatewayOwner, release: report.release },
    apps: report.apps.map((a) => ({ id: a.id, status: a.status, ready: LIVE_APP_STATUSES.has(a.status.toLowerCase()) && a.setup.ready })),
    missingSecrets,
  };
}

/** GET https://<host>/health. True only for a 2xx inside 5 s. */
export async function probeHealth(host: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  const clean = String(host).replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!/^[a-z0-9.-]+$/i.test(clean)) return false;
  try {
    const res = await fetchImpl(`https://${clean}/health`, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(5_000) });
    return res.status >= 200 && res.status < 300;
  } catch {
    return false;
  }
}

/** The check row for a report: `ok` only when the verdict is, `detail` ≤ 24 KB. */
export function checkRowFromReport(report: EveryAppReport, nowSec: number = now()): { ok: 0 | 1; detail: string } {
  const verdict = summarizeEveryAppStatus(report, nowSec).verdict;
  let copy: EveryAppReport = report;
  let detail = JSON.stringify(copy);
  if (detail.length > MAX_DETAIL_BYTES) {
    copy = { ...copy, apps: copy.apps.map((a) => ({ ...a, setup: { ...a.setup, settings: [], features: [] } })) };
    detail = JSON.stringify(copy);
  }
  if (detail.length > MAX_DETAIL_BYTES) {
    copy = { ...copy, fixes: copy.fixes.slice(0, 5), next: copy.next.slice(0, 5), apps: copy.apps.slice(0, 10) };
    detail = JSON.stringify(copy);
  }
  return { ok: verdict === 'ok' ? 1 : 0, detail: detail.slice(0, MAX_DETAIL_BYTES) };
}

/** The stored report, back from its check row. `probedAt` is the row's `checked_at`. */
export function reportFromCheck(row: OnboardingCheckFacts | null | undefined): EveryAppReport | null {
  if (!row?.detail) return null;
  try {
    return normalizeReport(JSON.parse(row.detail), row.checked_at);
  } catch {
    return null;
  }
}

/* ——————————————————————— onboarding steps ——————————————————————— */

export const EVERYAPP_STEP_IDS = ['everyapp:gateway', 'everyapp:access', 'everyapp:app', 'everyapp:secrets', 'everyapp:mcp'] as const;

const act = (id: string, label: string, kind: OnboardingStepAction['kind'], target?: string): OnboardingStepAction =>
  target === undefined ? { id, label, kind } : { id, label, kind, target };

const DOCS = 'https://everyapp.com/docs/agent';

function base(id: string, title: string, summary: string, docsPage: string): Omit<OnboardingStep, 'state' | 'actor' | 'detail' | 'required'> {
  return {
    id,
    kind: 'everyapp',
    title,
    summary,
    visual: 'everyapp',
    steps: [],
    deepLink: null,
    deepLinkLabel: null,
    docsUrl: `${DOCS}/${docsPage}.md`,
    quickQuestions: [],
    canSkip: false,
  };
}

/** One level down for a cached report: `done` becomes `warning`; everything else stays. */
function stalen(state: StepState, stale: boolean): StepState {
  return stale && state === 'done' ? 'warning' : state;
}

export type EveryAppStepContext = {
  target: EveryAppTarget | null;
  viewer: Exclude<OnboardingViewer, 'client'>;
};

/**
 * The five EveryApp steps, inserted after `hosting`. Pure.
 *
 * Three rules hold by construction:
 *   1. A setting is never a PTech value: `secrets` and `app` offer only a
 *      command for the person to run in their own terminal (`kind: 'action'`
 *      carrying the command); no step ever offers `enter_credentials`.
 *   2. Staleness is visible: a report older than 24 h drops `done` to
 *      `warning` with `everyapp_status_stale` and a Refresh action.
 *   3. `live` means the registry and Cloudflare agree: the copy says
 *      "deployed", never "answering".
 */
export function deriveEveryAppSteps(facts: OnboardingFacts, viewerIn: OnboardingViewer, targetIn?: DeployTarget | null): OnboardingStep[] {
  const viewer = viewerIn === 'client' ? 'owner' : viewerIn;
  const readOnly = viewer === 'trusted_dev';
  const canAct = !readOnly;
  const nowSec = facts.now ?? now();
  const resolved = targetIn === undefined ? readDeployTarget(facts.project.deploy_target) : targetIn;
  const target = resolved?.provider === 'everyapp' ? resolved : null;
  const checks = facts.checks ?? [];
  const report = reportFromCheck(checks.find((c) => c.integration === EVERYAPP_CHECK));
  const mcpCheck = checks.find((c) => c.integration === EVERYAPP_MCP_CHECK) ?? null;
  const summary = summarizeEveryAppStatus(report, nowSec);
  const stale = summary.stale;
  const refresh = act('everyapp_refresh', 'Refresh status', 'action', 'everyapp/refresh');
  const fixCodes = new Set(report?.fixes.map((f) => f.code) ?? []);
  const ownerSees = viewer === 'owner';
  const actionsIf = (list: OnboardingStepAction[]) => (canAct ? list : []);
  const staleNote = stale ? ` This was last checked ${Math.round((summary.ageSec ?? 0) / 3600)} h ago, so it may have changed.` : '';
  const steps: OnboardingStep[] = [];

  // gateway
  {
    let state: StepState;
    let reasonCode: string | null;
    let detail: string;
    let actor: OnboardingStep['actor'] = 'you';
    let actions: OnboardingStepAction[] = [];
    let blockedBy: string | null = null;
    const unknownErrors = report?.fixes.filter((f) => !GATEWAY_BLOCKING_FIXES.has(f.code) && f.code.startsWith('GATEWAY_') && f.severity === 'error') ?? [];
    if (!target) {
      state = 'todo';
      reasonCode = 'everyapp_no_gateway';
      detail = 'No gateway is recorded for this project yet. Adopt the one already in your Cloudflare account, or ask PTech to set one up.';
      actions = [act('everyapp_adopt_gateway', 'Find my gateway', 'modal', 'everyapp-gateways')];
    } else if (!report) {
      state = 'todo';
      reasonCode = 'everyapp_status_unknown';
      detail = `Gateway ${target.gatewayDomain} is recorded, but its status has not been read yet.`;
      actions = [refresh];
    } else if (fixCodes.has('GATEWAY_NOT_INSTALLED') || fixCodes.has('GATEWAY_NOT_UPLOADED') || !report.gatewayUrl) {
      state = 'todo';
      reasonCode = 'everyapp_gateway_not_installed';
      detail = `The gateway on ${target.gatewayDomain} is not installed yet.`;
      actions = [refresh];
    } else if (fixCodes.has('NO_OWNER') || report.gatewayOwner !== 'claimed') {
      // Only the person who opens the one-time setup link becomes the gateway owner.
      if (ownerSees) {
        state = 'todo';
        reasonCode = 'everyapp_gateway_owner_unclaimed';
        detail = 'Your gateway has no owner yet. Run `everyapp setup` in your own terminal and open the one-time link it prints. PTech never sees or sends that link.';
        actions = [act('everyapp_claim_owner', 'Open the setup link', 'action', 'everyapp setup')];
      } else {
        state = 'blocked';
        reasonCode = 'everyapp_gateway_owner_unclaimed';
        actor = 'owner';
        blockedBy = 'gateway_owner';
        detail = 'Waiting for the gateway owner to open their one-time setup link.';
      }
    } else if (report.release === 'behind' || report.release === 'outdated' || fixCodes.has('GATEWAY_OUTDATED')) {
      state = 'error';
      reasonCode = 'everyapp_gateway_outdated';
      detail = 'The gateway runs an older release than the apps need. The next `everyapp deploy` brings it up to date.';
      actions = [refresh];
    } else if (report.release === 'changed' || fixCodes.has('GATEWAY_CHANGED') || fixCodes.has('BINDINGS_DIFFER')) {
      state = 'error';
      reasonCode = 'everyapp_gateway_changed';
      detail = 'The gateway Worker was changed outside `everyapp deploy`. Nothing is overwritten until a person decides.';
      actions = [refresh];
    } else if (report.health === false) {
      state = 'error';
      reasonCode = 'everyapp_unreachable';
      detail = `${report.gatewayUrl} did not answer its health check.`;
      actions = [refresh];
    } else if (report.release !== 'ok' || unknownErrors.length) {
      // An answer we cannot read is never `done`.
      state = 'warning';
      reasonCode = unknownErrors.length ? `everyapp_fix_${unknownErrors[0].code.toLowerCase()}` : 'everyapp_release_unknown';
      detail = unknownErrors[0]?.message || 'The gateway answered, but its release could not be confirmed.';
      actions = [refresh];
    } else {
      state = stalen('done', stale);
      reasonCode = stale ? 'everyapp_status_stale' : null;
      detail = `Gateway deployed at ${report.gatewayUrl}${target.adopted ? ' (adopted as it was; nothing changed in your account)' : ''}.${staleNote}`;
      actions = stale ? [refresh] : [];
    }
    steps.push({
      ...base('everyapp:gateway', 'Your private app gateway', 'One sign-in and one place for keys, in your own Cloudflare account.', 'setup'),
      required: true,
      state,
      actor: readOnly ? 'owner' : actor,
      blockedBy,
      reasonCode,
      actions: actionsIf(actions),
      detail,
    });
  }

  // access
  {
    let state: StepState;
    let reasonCode: string | null = null;
    let detail: string;
    let actions: OnboardingStepAction[] = [];
    const off = target?.access === 'off';
    if (off) {
      state = 'skipped';
      reasonCode = 'everyapp_access_off';
      detail = 'Cloudflare Access is off for this gateway: that was a recorded decision.';
    } else if (!report || !target) {
      state = 'todo';
      reasonCode = 'everyapp_status_unknown';
      detail = 'Sign-in protection is checked once the gateway status is read.';
      actions = target ? [refresh] : [];
    } else if (fixCodes.has('ACCESS_UNKNOWN') || report.access === null) {
      state = 'warning';
      reasonCode = 'everyapp_access_unknown';
      detail = 'Cloudflare did not answer whether Access protects the gateway, so this is not confirmed.';
      actions = [refresh];
    } else if (report.access === false) {
      state = 'todo';
      reasonCode = 'everyapp_access_not_on';
      detail = 'Cloudflare Access is not on yet. The gateway owner runs `everyapp access on` in their own terminal.';
      actions = [act('everyapp_configure', 'Show the command', 'action', 'everyapp access on')];
    } else if (report.tls !== 'ready') {
      state = 'warning';
      reasonCode = 'everyapp_tls_pending';
      detail = 'Access is on; the certificate for the gateway domain is still being issued.';
      actions = [refresh];
    } else {
      state = stalen('done', stale);
      reasonCode = stale ? 'everyapp_status_stale' : null;
      detail = `Cloudflare Access protects ${target.gatewayDomain}.${staleNote}`;
      actions = stale ? [refresh] : [];
    }
    steps.push({
      ...base('everyapp:access', 'Sign-in protection', 'Cloudflare Access in front of the gateway, so only your people reach it.', 'access'),
      required: !off,
      state,
      actor: readOnly ? 'owner' : 'you',
      reasonCode,
      actions: actionsIf(actions),
      detail,
    });
  }

  // app
  {
    let state: StepState;
    let reasonCode: string | null = null;
    let detail: string;
    let actions: OnboardingStepAction[] = [];
    const commands: string[] = [];
    if (!target || !report) {
      state = 'todo';
      reasonCode = target ? 'everyapp_status_unknown' : 'everyapp_no_gateway';
      detail = 'The app is checked once the gateway is recorded and its status is read.';
      actions = target ? [refresh] : [];
    } else {
      const app = report.apps.find((a) => a.id === target.appId) ?? null;
      const status = app?.status.toLowerCase() ?? '';
      if (!app || fixCodes.has('APP_NOT_UPLOADED')) {
        state = 'todo';
        reasonCode = 'everyapp_app_not_uploaded';
        detail = `App ${target.appId} is not on the gateway yet. PTech deploys it with \`everyapp deploy\` on the first change.`;
      } else if ([...APP_SETTLING_FIXES].some((c) => fixCodes.has(c)) || status === 'deploying') {
        state = 'warning';
        reasonCode = 'everyapp_app_settling';
        detail = `App ${app.id} is still settling (binding, certificate or deploy in progress).`;
        actions = [refresh];
      } else if (!app.setup.ready || status === 'needs setup' || status === 'needs_setup') {
        state = 'error';
        reasonCode = 'everyapp_app_needs_setup';
        commands.push(`everyapp configure ${app.id}`);
        detail = `App ${app.id} needs setup. Run \`everyapp configure ${app.id}\` in your own terminal; values are typed there, never into PTech.`;
        actions = [act('everyapp_configure', 'Show the setup command', 'action', commands[0])];
      } else if (LIVE_APP_STATUSES.has(status)) {
        state = stalen('done', stale);
        reasonCode = stale ? 'everyapp_status_stale' : null;
        detail = `App ${app.id} is deployed on ${target.gatewayDomain}.${staleNote}`;
        actions = stale ? [refresh] : [];
      } else {
        state = 'warning';
        reasonCode = 'everyapp_app_status_unknown';
        detail = `App ${app.id} reports “${app.status}”.`;
        actions = [refresh];
      }
    }
    steps.push({
      ...base('everyapp:app', 'Your app', 'The app runs in your account, behind the gateway’s sign-in.', 'status'),
      required: true,
      state,
      actor: readOnly ? 'owner' : 'you',
      reasonCode,
      actions: actionsIf(actions),
      detail,
      steps: commands,
    });
  }

  // secrets — the Gateway holds them; PTech names the key and hands over the command.
  {
    let state: StepState;
    let reasonCode: string | null = null;
    let detail: string;
    let actions: OnboardingStepAction[] = [];
    const missing = missingGatewaySecrets(report);
    const commands = secretHandoffCommands(report);
    let actor: OnboardingStep['actor'] = 'you';
    if (!report) {
      state = 'todo';
      reasonCode = 'everyapp_status_unknown';
      detail = 'The keys the gateway holds are checked once its status is read.';
      actions = target ? [refresh] : [];
    } else if (missing.length || commands.length) {
      state = 'todo';
      reasonCode = 'everyapp_gateway_secret_missing';
      actor = viewer === 'owner' ? 'you' : 'owner';
      const named = missing.length ? missing.join(', ') : 'an AI provider key';
      detail = `The gateway still needs: ${named}. The gateway owner types each one at a hidden prompt in their own terminal. PTech never asks for, sees or stores these values.`;
      actions = commands.slice(0, 3).map((cmd) => act('everyapp_configure', 'Show the setup command', 'action', cmd));
    } else {
      state = stalen('done', stale);
      reasonCode = stale ? 'everyapp_status_stale' : null;
      detail = `Every key the apps need is set in the gateway.${staleNote}`;
      actions = stale ? [refresh] : [];
    }
    steps.push({
      ...base('everyapp:secrets', 'Keys, kept in your gateway', 'Keys live in your gateway, typed by you in your terminal, never sent to PTech.', 'secrets'),
      required: true,
      state,
      actor: readOnly ? 'owner' : actor,
      reasonCode,
      actions: actionsIf(actions),
      detail,
      steps: commands,
      missingFields: missing,
    });
  }

  // mcp — optional: PTech reading the app's tools through the Gateway's own OAuth.
  {
    let state: StepState;
    let reasonCode: string | null = null;
    let detail: string;
    let actions: OnboardingStepAction[] = [];
    let toolCount = 0;
    let revoked = false;
    try {
      const d = JSON.parse(mcpCheck?.detail ?? '{}');
      toolCount = Number(d.toolCount) || 0;
      revoked = d.revoked === true;
    } catch { /* unreadable: treat as not connected */ }
    const mcpStale = mcpCheck ? nowSec - mcpCheck.checked_at > EVERYAPP_STALE_AFTER_SEC : false;
    const connect = act('everyapp_connect', 'Connect AI tools', 'action', 'everyapp/connect');
    if (!target) {
      state = 'todo';
      reasonCode = 'everyapp_no_gateway';
      detail = 'AI tools connect after the gateway is recorded.';
    } else if (!mcpCheck) {
      state = 'warning';
      reasonCode = 'everyapp_mcp_not_connected';
      detail = `PTech is not connected to ${target.gatewayDomain}/mcp. The project owner approves it once on the gateway’s own sign-in page.`;
      actions = [connect];
    } else if (revoked || mcpCheck.ok === 0) {
      state = 'error';
      reasonCode = 'everyapp_mcp_reconnect';
      detail = 'The connection to the gateway’s AI tools was revoked or expired.';
      actions = [act('everyapp_reconnect', 'Reconnect AI tools', 'action', 'everyapp/connect')];
    } else if (toolCount === 0) {
      state = 'warning';
      reasonCode = 'everyapp_mcp_no_tools';
      detail = 'Connected, but the gateway lists 0 tools.';
      actions = [act('everyapp_sync_tools', 'Sync tools', 'action', 'everyapp/sync-tools')];
    } else {
      state = stalen('done', mcpStale);
      reasonCode = mcpStale ? 'everyapp_status_stale' : null;
      detail = `Connected: ${toolCount} tool${toolCount === 1 ? '' : 's'}. Writes wait for your approval in Today.`;
      actions = [act('everyapp_sync_tools', `Tools (${toolCount})`, 'action', 'everyapp/sync-tools')];
    }
    steps.push({
      ...base('everyapp:mcp', 'AI tools (MCP)', 'Your apps’ tools reach PTech’s agents through your gateway; writes wait for your approval.', 'mcp'),
      required: false,
      state,
      actor: readOnly ? 'owner' : 'you',
      reasonCode,
      actions: actionsIf(actions),
      detail,
    });
  }

  return steps;
}

/** Whether these solutions run on EveryApp, so the five steps belong in the graph. */
export function needsEveryAppSteps(solutionsJson: string | null): boolean {
  return runtimeFor(parseSolutions(solutionsJson)) === 'everyapp';
}

/* ——————————————————————— routes ——————————————————————— */

type Ctx = Context<HonoEnv>;
export const everyapp = new Hono<HonoEnv>();

const reply = (c: Ctx, data: unknown, status = 200): Response => {
  const res = json(data, status, c.req.header('origin') ?? null);
  res.headers.set('Cache-Control', 'no-store');
  return res;
};

// No `use('*')` here: this app is mounted at '/', so a wildcard middleware would
// run for every route of the Worker. The portal's /admin/* and /portal/*
// middleware already answers CORS and sessions; each handler below still
// checks its own caller.

type Person = { id: string; email: string; role: string };

/** A browser session, never an agent token and never a node token. */
async function person(c: Ctx): Promise<Person | null> {
  const header = c.req.header('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token || /^(cat_|ntk_|rtk_)/.test(token)) return null;
  return c.env.DB.prepare(
    `SELECT u.id, u.email, u.role FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?`,
  )
    .bind(await sha256(token), now())
    .first<Person>();
}

type ProjectRow = { id: string; owner_user_id: string | null; tenant_id: string | null; deploy_target: string | null; solutions: string | null };

const loadProject = (env: Env, id: string) =>
  env.DB.prepare('SELECT id, owner_user_id, tenant_id, deploy_target, solutions FROM projects WHERE id = ?').bind(id).first<ProjectRow>();

async function readBody(c: Ctx): Promise<Record<string, unknown>> {
  try {
    const raw = await c.req.json();
    return obj(raw);
  } catch {
    return {};
  }
}

/** Store a report as the project's `everyapp` check. */
export async function storeEveryAppReport(env: Env, projectId: string, report: EveryAppReport): Promise<void> {
  const row = checkRowFromReport(report);
  await env.DB.prepare(
    `INSERT INTO project_integration_checks (project_id, integration, ok, detail, checked_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(project_id, integration) DO UPDATE SET ok = excluded.ok, detail = excluded.detail, checked_at = excluded.checked_at`,
  )
    .bind(projectId, EVERYAPP_CHECK, row.ok, row.detail, report.probedAt)
    .run();
}

/**
 * 1. A fleet node reports `everyapp status --json`. Node auth scoped to the
 * project; the body is the NDJSON text (`events`) or a parsed `report`.
 */
everyapp.post('/node/projects/:id/everyapp/status', async (c) => {
  const header = c.req.header('authorization') ?? '';
  const auth = await authenticateNode(c.env, header.startsWith('Bearer ') ? header.slice(7) : '');
  if (!auth) return reply(c, { error: 'unauthorized' }, 401);
  const id = c.req.param('id');
  const project = await loadProject(c.env, id);
  if (!project) return reply(c, { error: 'not_found' }, 404);
  if (!assertProjectAccess(auth, project.id)) return reply(c, { error: 'forbidden' }, 403);
  const body = await readBody(c);
  const probedAt = now();
  const report = typeof body.events === 'string' || Array.isArray(body.events)
    ? summarizeStatus(body.events as string | object[], probedAt)
    : body.report ? normalizeReport(body.report, probedAt) : null;
  if (!report) return reply(c, { error: 'no_status' }, 400);
  if (typeof body.health === 'boolean') report.health = body.health;
  report.probedAt = probedAt;
  await storeEveryAppReport(c.env, project.id, report);
  if (project.tenant_id) {
    await appendJournal(c.env, {
      tenantId: project.tenant_id,
      entityType: 'artifact',
      entityId: `everyapp:${project.id}`,
      event: 'observed',
      actorType: 'agent',
      actorId: auth.kind === 'run' ? `run:${auth.runId}` : `node:${auth.nodeId ?? 'legacy'}`,
      payload: { action: 'everyapp_status', verdict: summarizeEveryAppStatus(report, probedAt).verdict },
    });
  }
  return reply(c, { ok: true, summary: summarizeEveryAppStatus(report, probedAt) });
});

/** The project's EveryApp state: admin, trusted developer or the project owner. */
everyapp.get('/portal/projects/:id/everyapp', async (c) => {
  const user = await person(c);
  if (!user) return reply(c, { error: 'unauthorized' }, 401);
  const project = await loadProject(c.env, c.req.param('id'));
  if (!project) return reply(c, { error: 'not_found' }, 404);
  const admin = user.role === 'admin';
  const owner = project.owner_user_id === user.id;
  const dev = !admin && !owner && Boolean(await c.env.DB.prepare(
    `SELECT 1 FROM project_memberships WHERE project_id = ? AND user_id = ? AND member_type = 'trusted_developer'`,
  ).bind(project.id, user.id).first());
  if (!admin && !owner && !dev) return reply(c, { error: 'forbidden' }, 403);
  const target = readDeployTarget(project.deploy_target);
  const check = await c.env.DB.prepare(
    'SELECT integration, ok, detail, checked_at FROM project_integration_checks WHERE project_id = ? AND integration = ?',
  ).bind(project.id, EVERYAPP_CHECK).first<OnboardingCheckFacts>();
  const report = reportFromCheck(check);
  const everyappTarget = target?.provider === 'everyapp' ? target : null;
  return reply(c, {
    target: everyappTarget ? { ...everyappTarget, ...(admin ? {} : { connectionId: undefined, accountId: undefined }) } : null,
    summary: summarizeEveryAppStatus(report),
    report,
  });
});

/**
 * Ask a fleet node for a fresh `everyapp status --json`: one open system task
 * per project. Shared by the admin refresh route and the app-scoped
 * `/factory/tenants/:tenantId/artifacts/:id/everyapp/refresh` (the report lands
 * on the same `project_integration_checks` row either way).
 */
export async function queueEveryAppStatusRefresh(
  env: Env,
  input: { projectId: string; userId: string; accountId?: string | null },
): Promise<{ ticketId: number | null; queued: boolean }> {
  const title = 'EveryApp: refresh gateway status';
  const open = await env.DB.prepare(
    `SELECT id FROM tickets WHERE project_id = ? AND kind = 'system' AND title = ? AND status IN ('new','approved','in_progress') ORDER BY id DESC LIMIT 1`,
  ).bind(input.projectId, title).first<{ id: number }>();
  if (open) return { ticketId: open.id, queued: false };
  const t = now();
  const row = await env.DB.prepare(
    `INSERT INTO tickets (user_id, project_id, title, status, kind, source, requires, attention, created_at, updated_at)
     VALUES (?, ?, ?, 'approved', 'system', 'everyapp', ?, 'auto', ?, ?) RETURNING id`,
  ).bind(input.userId, input.projectId, title, JSON.stringify(['everyapp-cli']), t, t).first<{ id: number }>();
  if (row) {
    const account = input.accountId ? ` --account-id ${input.accountId}` : '';
    await env.DB.prepare('INSERT INTO ticket_messages (ticket_id, author, body, internal, created_at) VALUES (?, ?, ?, 1, ?)')
      .bind(row.id, 'ali', `Run \`everyapp status --json${account}\` (read only) and POST the events to /node/projects/${input.projectId}/everyapp/status. Change nothing.`, t)
      .run();
  }
  return { ticketId: row?.id ?? null, queued: true };
}

/** 2. Ask a fleet node for a fresh `everyapp status --json`: one open system task per project. */
everyapp.post('/admin/projects/:id/everyapp/refresh', async (c) => {
  const user = await person(c);
  if (!user) return reply(c, { error: 'unauthorized' }, 401);
  if (user.role !== 'admin') return reply(c, { error: 'forbidden' }, 403);
  const project = await loadProject(c.env, c.req.param('id'));
  if (!project) return reply(c, { error: 'not_found' }, 404);
  const target = readDeployTarget(project.deploy_target);
  if (target?.provider !== 'everyapp') return reply(c, { error: 'not_everyapp' }, 400);
  const queued = await queueEveryAppStatusRefresh(c.env, { projectId: project.id, userId: user.id, accountId: target.accountId });
  return reply(c, { ok: true, ...queued });
});

/** A live grant the project may use that covers `accountId`, or the reason there is none. */
async function ownerGrant(env: Env, project: ProjectRow, connectionId: number, accountId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const refused = await projectGrantError(env, project.id, connectionId, accountId);
  return refused ? { ok: false, error: refused } : { ok: true };
}

/**
 * 3. Gateways already in the client's account, read with the project owner's
 * grant. GETs only; a refused listing is a named missing permission, never [].
 */
everyapp.get('/admin/everyapp/gateways', async (c) => {
  const user = await person(c);
  if (!user) return reply(c, { error: 'unauthorized' }, 401);
  if (user.role !== 'admin') return reply(c, { error: 'forbidden' }, 403);
  const project = await loadProject(c.env, c.req.query('projectId') ?? '');
  if (!project) return reply(c, { error: 'not_found' }, 404);
  const connectionId = Number(c.req.query('connection'));
  const accountId = c.req.query('account') ?? '';
  if (!Number.isInteger(connectionId) || connectionId <= 0 || !/^[0-9a-f]{32}$/.test(accountId)) return reply(c, { error: 'bad_connection' }, 400);
  const grant = await ownerGrant(c.env, project, connectionId, accountId);
  if (!grant.ok) return reply(c, { error: grant.error }, 400);
  const token = await cloudflareAccess(c.env, connectionId).catch(() => null);
  if (!token) return reply(c, { error: 'grant_lapsed' }, 400);
  const [workers, domains] = await Promise.all([listWorkers(accountId, token, fetch, { env: c.env }), listDomains(accountId, token, fetch, { env: c.env })]);
  if (!workers.ok) return reply(c, { error: workers.error, permission: workers.permission ?? null }, 502);
  if (!domains.ok) return reply(c, { error: domains.error, permission: domains.permission ?? null }, 502);
  const detected = detectEveryApp(workers.items, domains.items);
  return reply(c, { candidates: detected ? [detected] : [], ambiguous: !detected && workers.items.some((w) => w.name === 'every-app-gateway') });
});

/**
 * 4. Adopt an existing Gateway (rule 4): record the target and one artifact
 * tagged `adopted`. This is a write to PTech's own D1 only — nothing is sent
 * to Cloudflare or to the Gateway; `everyapp status --json` then verifies it.
 */
everyapp.put('/admin/projects/:id/everyapp/adopt', async (c) => {
  const user = await person(c);
  if (!user) return reply(c, { error: 'unauthorized' }, 401);
  if (user.role !== 'admin') return reply(c, { error: 'forbidden' }, 403);
  const project = await loadProject(c.env, c.req.param('id'));
  if (!project) return reply(c, { error: 'not_found' }, 404);
  const body = await readBody(c);
  const parsed = parseDeployTarget({ ...body, provider: 'everyapp', adopted: true });
  if (!parsed || 'error' in parsed) return reply(c, { error: parsed ? parsed.error : 'bad_target' }, 400);
  if (parsed.provider !== 'everyapp') return reply(c, { error: 'bad_provider' }, 400);
  const grant = await ownerGrant(c.env, project, parsed.connectionId, parsed.accountId);
  if (!grant.ok) return reply(c, { error: grant.error }, 400);
  await c.env.DB.prepare('UPDATE projects SET deploy_target = ? WHERE id = ?').bind(JSON.stringify(parsed), project.id).run();
  let artifactId: string | null = null;
  if (project.tenant_id) {
    const existing = await c.env.DB.prepare('SELECT id FROM artifacts WHERE tenant_id = ? AND slug = ?').bind(project.tenant_id, parsed.appId).first<{ id: string }>();
    const manifest = JSON.stringify({ gateway: parsed.gatewayDomain, appId: parsed.appId, adopted: true, secrets: [] });
    const t = now();
    if (existing) {
      artifactId = existing.id;
      await c.env.DB.prepare('UPDATE artifacts SET manifest_json = ?, updated_at = ? WHERE id = ?').bind(manifest, t, existing.id).run();
    } else {
      artifactId = randomToken();
      await c.env.DB.prepare(
        `INSERT INTO artifacts (id, tenant_id, project_id, slug, name, mode, app_kind, manifest_json, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'external_target', NULL, ?, 'active', ?, ?)`,
      ).bind(artifactId, project.tenant_id, project.id, parsed.appId, parsed.appId, manifest, t, t).run();
    }
    await appendJournal(c.env, {
      tenantId: project.tenant_id,
      entityType: 'artifact',
      entityId: artifactId,
      event: 'approved',
      actorType: 'human',
      actorId: user.id,
      payload: { action: 'everyapp_adopted', gateway: parsed.gatewayDomain, appId: parsed.appId, cloudflareWrites: 0 },
    });
  }
  return reply(c, { target: parsed, artifactId, cloudflareWrites: 0 });
});

/** Whoever may connect the Gateway's tools: an admin or the project owner, by session. */
async function ownerOrAdmin(c: Ctx): Promise<{ user: Person; project: ProjectRow; target: EveryAppTarget } | Response> {
  const user = await person(c);
  if (!user) return reply(c, { error: 'unauthorized' }, 401);
  const project = await loadProject(c.env, c.req.param('id') ?? '');
  if (!project) return reply(c, { error: 'not_found' }, 404);
  if (user.role !== 'admin' && project.owner_user_id !== user.id) return reply(c, { error: 'forbidden' }, 403);
  const target = readDeployTarget(project.deploy_target);
  if (target?.provider !== 'everyapp') return reply(c, { error: 'not_everyapp' }, 400);
  if (!project.tenant_id) return reply(c, { error: 'no_tenant' }, 400);
  return { user, project, target };
}

/** 5. Start the Gateway's own OAuth consent (DCR + PKCE); returns the URL the project owner opens. */
everyapp.post('/portal/projects/:id/everyapp/connect', async (c) => {
  const who = await ownerOrAdmin(c);
  if (who instanceof Response) return who;
  const { connectGateway } = await import('./everyappConnector.ts');
  try {
    const out = await connectGateway(c.env, {
      tenantId: who.project.tenant_id!,
      projectId: who.project.id,
      userId: who.user.id,
      gatewayDomain: who.target.gatewayDomain,
    });
    return reply(c, { authorizeUrl: out.authorizeUrl, connectorId: out.connectorId });
  } catch (err) {
    const code = err instanceof Error && /^[a-z0-9_:-]{1,80}$/i.test(err.message) ? err.message : 'everyapp_connect_failed';
    return reply(c, { error: code }, 400);
  }
});

/** 6. Re-read the Gateway's tools into the connector's operations. */
everyapp.post('/portal/projects/:id/everyapp/sync-tools', async (c) => {
  const who = await ownerOrAdmin(c);
  if (who instanceof Response) return who;
  const { syncEveryAppToolsForProject } = await import('./everyappConnector.ts');
  try {
    const out = await syncEveryAppToolsForProject(c.env, { tenantId: who.project.tenant_id!, projectId: who.project.id, gatewayDomain: who.target.gatewayDomain });
    return reply(c, { toolCount: out.toolCount, apps: out.apps, compact: out.compact });
  } catch (err) {
    const code = err instanceof Error && /^[a-z0-9_:-]{1,80}$/i.test(err.message) ? err.message : 'everyapp_sync_failed';
    return reply(c, { error: code }, 400);
  }
});
