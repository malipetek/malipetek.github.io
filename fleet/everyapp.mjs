/*
 * The fleet's EveryApp adapter (Phase 6.2).
 *
 * A run on an EveryApp target talks to the client's Gateway only through the
 * pinned `everyapp` CLI, with the project owner's Cloudflare grant the run was
 * given (CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID). PTech holds no
 * EveryApp value: no `epat_` token, no app setting, no provider key.
 *
 *   preflight()     Node ≥ 22.18 (not Bun), git, pnpm, and `everyapp@<pin> --version`
 *   status()        `everyapp status --json --account-id <id>`   (read; adoption is this)
 *   deploy()        `everyapp deploy --json`                      (the only deploy command)
 *   reportStatus()  POST <endpoint>/node/projects/:id/everyapp/status
 *   runEveryApp()   preflight → status → deploy → status → report, in that order
 *
 * The safety property is `assertSafeArgv`: every argv is checked against an
 * allowlist BEFORE spawn, and is never passed through a shell. Anything that
 * deletes, takes over DNS or mail, turns Access off, or asks to be authorized
 * ends the run with a reason a person reads — it is never retried.
 */
import { run as defaultRun } from './executors.mjs';

/** The pinned CLI. Never `latest`: the CLI migrates the Gateway's D1 and old code is refused (GATEWAY_DOWNGRADE). */
export const EVERYAPP_VERSION = '0.4.3';
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const MIN_NODE = [22, 18];

export class EveryAppRefused extends Error {
  constructor(reason, detail = '') {
    super(detail ? `${reason}: ${detail}` : reason);
    this.name = 'EveryAppRefused';
    this.reason = reason;
  }
}

/* ——————————————————————— the argv gate ——————————————————————— */

/** Commands a run may spawn, by first word; each maps to the subcommands it may take (null = none required). */
const ALLOWED = {
  '--version': null,
  status: null,
  deploy: null,
  setup: null,
  install: null,
  docs: null,
  configure: null,
  secret: ['list'],
  provider: ['list'],
  mcp: ['list'],
  workspace: ['list', 'status', 'show'],
};

/** Flags that delete, take over, or weaken protection. A person says yes to these, never a run. */
const FORBIDDEN_FLAGS = [
  '--purge',
  '--yes',
  '-y',
  '--force',
  '--force-dns',
  '--enable-email-routing',
  '--replace-mx',
  '--no-access',
  '--register-providers',
];
const FORBIDDEN_FLAG_PREFIXES = ['--allow-delete-'];
const FORBIDDEN_WORDS = new Set(['teardown', 'delete', 'remove', 'rm', 'restore', 'reset', 'set', 'add', 'off', 'transfer']);
/** One argv element: plain words, flags, ids, branches, paths. No shell syntax, no whitespace, no quoting. */
const SAFE_ARG = /^[A-Za-z0-9@%._:/=,+-]{1,200}$/;
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;

/**
 * Throw `EveryAppRefused` unless `argv` (the arguments after `everyapp`) is
 * on the allowlist. Pure; runs before any spawn.
 *
 * @param {string[]} argv
 * @param {{ fromEnv?: string[] }} [options] env names `--from-env` may name:
 *   only values the project already holds legitimately (a vendor key the
 *   client stored), never one PTech invented or one from a chat.
 */
export function assertSafeArgv(argv, { fromEnv = [] } = {}) {
  if (!Array.isArray(argv) || argv.length === 0) throw new EveryAppRefused('argv_empty');
  for (const arg of argv) {
    if (typeof arg !== 'string' || !SAFE_ARG.test(arg)) throw new EveryAppRefused('argv_unsafe', 'an argument holds shell syntax, whitespace or is too long');
  }
  const [command, sub] = argv;
  if (!Object.prototype.hasOwnProperty.call(ALLOWED, command)) throw new EveryAppRefused('command_not_allowed', command);
  const subs = ALLOWED[command];
  if (subs && !subs.includes(sub)) throw new EveryAppRefused('command_not_allowed', `${command} ${sub ?? ''}`.trim());
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const flag = arg.split('=')[0].toLowerCase();
    if (FORBIDDEN_FLAGS.includes(flag) || FORBIDDEN_FLAG_PREFIXES.some((p) => flag.startsWith(p))) {
      throw new EveryAppRefused('needs_a_person', `${flag} deletes, takes over or weakens protection; a person says yes to it`);
    }
    if (i > 0 && !arg.startsWith('-') && FORBIDDEN_WORDS.has(arg.toLowerCase()) && argv[i - 1] !== '--branch') {
      throw new EveryAppRefused('needs_a_person', `\`${arg}\` changes or removes something; a person runs it`);
    }
    if (flag === '--from-env') {
      const name = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : argv[i + 1];
      if (!ENV_NAME.test(name ?? '') || !fromEnv.includes(name)) throw new EveryAppRefused('from_env_not_allowed', name ?? '');
    }
  }
  return argv;
}

/** `cf`/`wrangler` deploys are refused on an EveryApp target: `everyapp deploy` is the only deploy. */
export function assertNoDirectDeploy(cmd, args = []) {
  const bin = String(cmd).split('/').pop();
  const words = [bin, ...args.map(String)];
  if ((bin === 'wrangler' || bin === 'cf') && words.some((w) => /^(deploy|publish|versions|pages)$/.test(w))) {
    throw new EveryAppRefused('direct_deploy_refused', `${bin} deploy on an EveryApp target; use everyapp deploy`);
  }
  if ((bin === 'npx' || bin === 'pnpm') && words.some((w) => /^wrangler(@|$)/.test(w)) && words.includes('deploy')) {
    throw new EveryAppRefused('direct_deploy_refused', 'wrangler deploy on an EveryApp target; use everyapp deploy');
  }
}

/* ——————————————————————— the --json protocol ——————————————————————— */

/** NDJSON → events. Lines that are not JSON objects are skipped. */
export function parseEvents(stdout) {
  const events = [];
  for (const line of String(stdout ?? '').split('\n')) {
    const text = line.trim();
    if (!text.startsWith('{')) continue;
    try {
      const event = JSON.parse(text);
      if (event && typeof event === 'object' && !Array.isArray(event)) events.push(event);
    } catch {
      /* not an event */
    }
  }
  return events;
}

const typeOf = (e) => e.type ?? e.event;

/**
 * What a finished command means: `done` is success; exit 2 means a person
 * must act (the last `action_required`); any `authorize: true` event ends
 * the run with no rerun, whatever the exit code.
 */
export function outcome(events, code) {
  const authorize = events.find((e) => typeOf(e) === 'action_required' && (e.data?.authorize === true || e.authorize === true));
  if (authorize) {
    return {
      ok: false,
      state: 'failed',
      reason: 'needs_a_person',
      message: String(authorize.data?.message ?? authorize.message ?? 'This step needs the person’s yes (for example replacing a DNS record).'),
      rerun: null,
      retry: false,
    };
  }
  const done = [...events].reverse().find((e) => typeOf(e) === 'done');
  if (done && (code === 0 || code === null || code === undefined)) return { ok: true, state: 'done', data: done.data ?? {}, retry: false };
  const action = [...events].reverse().find((e) => typeOf(e) === 'action_required');
  if (code === 2 || action) {
    return {
      ok: false,
      state: 'needs_person',
      reason: String(action?.data?.code ?? action?.code ?? 'action_required'),
      message: String(action?.data?.message ?? action?.message ?? 'A person must act before this can continue.'),
      // The command the person runs, shown to them; the run never reruns it itself.
      rerun: typeof action?.data?.rerun === 'string' ? action.data.rerun : null,
      retry: false,
    };
  }
  const error = [...events].reverse().find((e) => typeOf(e) === 'error');
  return { ok: false, state: 'error', reason: String(error?.data?.code ?? error?.code ?? `exit_${code}`), message: String(error?.data?.message ?? error?.message ?? ''), retry: false };
}

/* ——————————————————————— spawning ——————————————————————— */

function cliArgs(version, argv) {
  if (!SEMVER.test(String(version))) throw new EveryAppRefused('version_not_pinned', String(version));
  return ['--yes', `everyapp@${version}`, ...argv];
}

/**
 * Spawn the pinned CLI with a checked argv. `--yes` here is npx's own flag
 * (install without asking), placed before the package; the everyapp argv after
 * it is what `assertSafeArgv` checks.
 */
export async function everyapp(argv, { run = defaultRun, version = EVERYAPP_VERSION, bin = 'npx', cwd, env, signal, fromEnv } = {}) {
  assertSafeArgv(argv, { fromEnv });
  const result = await run(bin, cliArgs(version, argv), { cwd, env, signal });
  const events = parseEvents(result.stdout);
  return { code: result.code, events, stderr: result.stderr ?? '', outcome: outcome(events, result.code) };
}

function versionAtLeast(actual, [major, minor]) {
  const [a, b] = String(actual).replace(/^v/, '').split('.').map(Number);
  return a > major || (a === major && b >= minor);
}

/**
 * Refuse the run before any deploy unless the machine can run the pinned CLI.
 * @returns {Promise<{ ok: boolean, problems: string[] }>}
 */
export async function preflight({ run = defaultRun, version = EVERYAPP_VERSION, bin = 'npx', versions = process.versions, cwd, env } = {}) {
  const problems = [];
  if (!SEMVER.test(String(version))) problems.push(`everyapp version must be pinned, got "${version}"`);
  if (versions.bun) problems.push('Bun is not supported; run the node on Node.js');
  if (!versionAtLeast(versions.node, MIN_NODE)) problems.push(`Node ${MIN_NODE.join('.')} or newer is needed, found ${versions.node}`);
  for (const tool of ['git', 'pnpm']) {
    const out = await run(tool, ['--version'], { cwd, env }).catch(() => ({ code: 127, stdout: '' }));
    if (out.code !== 0) problems.push(`${tool} is not installed`);
  }
  if (!problems.length) {
    const out = await run(bin, cliArgs(version, ['--version']), { cwd, env }).catch(() => ({ code: 127, stdout: '' }));
    const said = String(out.stdout ?? '').trim();
    if (out.code !== 0) problems.push(`everyapp@${version} did not run`);
    else if (!said.includes(version)) problems.push(`everyapp reported "${said.slice(0, 60)}", expected ${version}`);
  }
  return { ok: problems.length === 0, problems };
}

/** `everyapp status --json` — a read. Adoption of an existing Gateway is exactly this. */
export async function status({ accountId, ...options } = {}) {
  if (!/^[0-9a-f]{32}$/.test(String(accountId ?? ''))) throw new EveryAppRefused('bad_account_id');
  return everyapp(['status', '--json', '--account-id', accountId], options);
}

/** `everyapp deploy --json` in the app worktree; artifacts are what `done` says was released. */
export async function deploy(options = {}) {
  const result = await everyapp(['deploy', '--json'], options);
  const data = result.outcome.ok ? result.outcome.data : {};
  const apps = Array.isArray(data?.apps) ? data.apps : data?.app ? [data.app] : [];
  const artifacts = apps
    .map((a) => (typeof a === 'string' ? { id: a } : a))
    .filter((a) => a && typeof a.id === 'string')
    .map((a) => ({ id: a.id, release: typeof a.release === 'string' ? a.release : null, url: typeof a.url === 'string' ? a.url : null }));
  return { ...result, artifacts };
}

/** POST the events to the Worker, which summarizes, redacts and stores them. */
export async function reportStatus({ endpoint, token, projectId, events, health, fetchImpl = fetch }) {
  const res = await fetchImpl(`${String(endpoint).replace(/\/+$/, '')}/node/projects/${encodeURIComponent(projectId)}/everyapp/status`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ events: events.map((e) => JSON.stringify(e)).join('\n'), ...(typeof health === 'boolean' ? { health } : {}) }),
  });
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  return { ok: res.status === 200, status: res.status, summary: body?.summary ?? null };
}

/** Whether a status report says a Gateway exists. */
export function gatewayExists(statusOutcome) {
  const s = statusOutcome?.data?.status ?? statusOutcome?.data ?? {};
  return Boolean(s?.gateway?.url ?? s?.gatewayUrl);
}

/** The app is live and set up, per `status`. */
export function appReady(statusOutcome, appId) {
  const s = statusOutcome?.data?.status ?? statusOutcome?.data ?? {};
  const app = (Array.isArray(s.apps) ? s.apps : []).find((a) => a?.id === appId);
  return Boolean(app && ['live', 'active'].includes(String(app.status).toLowerCase()) && app.setup?.ready === true);
}

/** One line for the ticket: what happened and, when a person must act, what they run. */
export function summaryForTicket(result) {
  if (!result) return 'EveryApp: nothing ran.';
  if (result.ok) return `EveryApp: deployed ${result.artifacts?.map((a) => a.id).join(', ') || 'the app'}; status ${result.appReady ? 'live and set up' : 'deployed, setup pending'}.`;
  const o = result.outcome ?? {};
  if (o.state === 'needs_person' && o.rerun) return `EveryApp needs a person: ${o.message} Run \`${o.rerun}\` in your own terminal.`;
  return `EveryApp stopped (${o.reason ?? result.reason ?? 'error'}): ${o.message ?? result.message ?? ''}`.trim();
}

/**
 * One EveryApp run, in order: preflight → status → (refuse without a Gateway,
 * unless the ticket is creating it) → deploy → status → report.
 * Never sets a secret; never retries a step a person must authorize.
 */
export async function runEveryApp({
  accountId, appId, projectId, endpoint, token, createGateway = false,
  run = defaultRun, version = EVERYAPP_VERSION, bin = 'npx', cwd, env, signal, fetchImpl = fetch,
} = {}) {
  const options = { run, version, bin, cwd, env, signal };
  const pre = await preflight({ run, version, bin, cwd, env });
  if (!pre.ok) return { ok: false, reason: 'preflight_failed', message: pre.problems.join('; '), outcome: { state: 'failed', reason: 'preflight_failed', message: pre.problems.join('; ') } };

  const before = await status({ accountId, ...options });
  if (!before.outcome.ok) return { ok: false, reason: before.outcome.reason, outcome: before.outcome };
  if (!gatewayExists(before.outcome) && !createGateway) {
    return { ok: false, reason: 'no_gateway', outcome: { state: 'failed', reason: 'no_gateway', message: 'No EveryApp Gateway in this account, and this ticket does not create one.' } };
  }

  const shipped = await deploy(options);
  if (!shipped.outcome.ok) {
    if (endpoint && token && projectId) await reportStatus({ endpoint, token, projectId, events: before.events, fetchImpl }).catch(() => null);
    return { ok: false, reason: shipped.outcome.reason, outcome: shipped.outcome };
  }

  const after = await status({ accountId, ...options });
  const report = endpoint && token && projectId
    ? await reportStatus({ endpoint, token, projectId, events: after.events.length ? after.events : before.events, fetchImpl }).catch(() => null)
    : null;
  return {
    ok: after.outcome.ok,
    artifacts: shipped.artifacts,
    appReady: after.outcome.ok && appReady(after.outcome, appId),
    outcome: after.outcome,
    reported: report?.ok ?? false,
    summary: report?.summary ?? null,
  };
}
