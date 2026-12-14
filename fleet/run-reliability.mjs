/*
 * Run reliability helpers: token-bounded execution, generated-file staging
 * guards, bounded report diffs, and quiet-period checkpoint pulses. Kept out
 * of node.mjs so each failure mode is testable without claiming work.
 */
import { execFile, execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const GENERATED = ['.pnpm-store', 'node_modules'];
const ROOT_GENERATED = ['.review', '.malipetek-files'];

/** Milliseconds a run may execute: configured ceiling, or its token minus five minutes. */
export function executionMs(config, claim, now = Date.now()) {
  const configured = config.timeoutMinutes * 60000;
  if (!claim.runToken) return configured;
  const expires = Number.isFinite(claim.runExpiresAt) ? claim.runExpiresAt * 1000 : now + 1800000;
  return Math.max(0, Math.min(configured, expires - now - 300000));
}

const HEX40 = /^[0-9a-f]{40}$/;

async function gitOut(dir, args) {
  try {
    const { stdout } = await execFileAsync('git', args, { cwd: dir, encoding: 'utf8' });
    return { ok: true, stdout: stdout.trim() };
  } catch {
    return { ok: false, stdout: '' };
  }
}

async function commonGitDir(dir) {
  const out = await gitOut(dir, ['rev-parse', '--git-common-dir']);
  return out.ok ? resolve(dir, out.stdout) : null;
}

function validIds(ticketId, runId) {
  return Number.isInteger(ticketId) && Number.isInteger(runId) && ticketId > 0 && runId > 0;
}

function validRef(ticketId, runId, branch) {
  if (!validIds(ticketId, runId) || typeof branch !== 'string') return false;
  return branch === `ticket-${ticketId}-run${runId}`;
}

function validHex(sha) {
  return HEX40.test(sha ?? '');
}

/** Persist this node's explicit recovery point, never credentials or transcript. */
export async function saveCheckpoint(dir, { ticket, runId, nodeId, base, head, branch }) {
  try {
    if (!validIds(ticket?.id, runId) || !validHex(base) || !validHex(head) || !validRef(ticket?.id, runId, branch)) return null;
    const common = await commonGitDir(dir);
    if (!common) return null;
    const folder = resolve(common, 'fleet-checkpoints');
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const file = resolve(folder, `${runId}.json`);
    const data = { ticketId: ticket.id, kind: ticket.kind, slug: ticket.slug, nodeId, runId, base, head, branch };
    writeFileSync(file, `${JSON.stringify(data)}\n`, { mode: 0o600 });
    return data;
  } catch {
    return null;
  }
}

function cleanCheckpoint(raw) {
  try {
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    return data;
  } catch {
    return null;
  }
}

async function readCheckpoint(repo, id) {
  const common = await commonGitDir(repo);
  if (!common || !Number.isInteger(id) || id <= 0) return null;
  try {
    return cleanCheckpoint(readFileSync(resolve(common, 'fleet-checkpoints', `${id}.json`), 'utf8'));
  } catch {
    return null;
  }
}

function identityMatches(data, ticket, last, nodeId) {
  return data.ticketId === ticket.id && data.kind === ticket.kind && data.slug === ticket.slug && data.nodeId === nodeId && data.runId === last.id;
}

function refsMatch(data, base, last) {
  return data.base === base && validHex(data.head) && (!last.commit_sha || last.commit_sha === data.head);
}

function matchingCheckpoint(data, ticket, last, nodeId, base) {
  return Boolean(data) && identityMatches(data, ticket, last, nodeId) && refsMatch(data, base, last) && validRef(ticket.id, last.id, data.branch);
}

async function branchMatches(repo, data, base) {
  const resolved = await gitOut(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${data.branch}^{commit}`]);
  if (!resolved.ok || resolved.stdout !== data.head) return false;
  const ancestor = await gitOut(repo, ['merge-base', '--is-ancestor', base, data.head]);
  return ancestor.ok;
}

function retryCandidate(ticket, last, nodeId, base, remote) {
  return Boolean(last) && ticket?.kind === 'client' && !ticket.first_preview && last.status === 'failed' && last.node_id === nodeId && Number.isInteger(last.id) && validHex(base) && (!remote || remote === base);
}

/**
 * Select only the explicit unfinished checkpoint this node wrote for the latest
 * failed attempt. A failed branch is never treated as successful history.
 */
export async function retryCheckpoint(repo, { ticket, previousRuns, nodeId, base, remote }) {
  const last = Array.isArray(previousRuns) ? previousRuns.at(-1) : null;
  if (!retryCandidate(ticket, last, nodeId, base, remote)) return null;
  const data = await readCheckpoint(repo, last.id);
  if (!matchingCheckpoint(data, ticket, last, nodeId, base)) return null;
  return (await branchMatches(repo, data, base)) ? data : null;
}

/**
 * A client credential scan is mandatory once credentials were injected. If the
 * run stopped before that scan, its unverified changes must not be committed,
 * checkpointed, diffed or shared.
 */
export function missingLeakScanBlocks(guard, signal) {
  return Boolean(guard?.active && signal?.aborted);
}

const generatedPath = (path) => {
  const parts = String(path).split('/');
  return GENERATED.some((part) => parts.includes(part)) || ROOT_GENERATED.some((part) => parts[0] === part);
};

function nullSeparated(stdout) {
  return String(stdout).split('\0').filter(Boolean);
}

function trackedAtBase(dir, base, path) {
  try {
    execFileSync('git', ['cat-file', '-e', `${base}:${path}`], { cwd: dir, stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Fail closed when dependency/cache/review/attachment material was force-added
 * or committed, even if a later commit removed it. Names never enter the error.
 */
export function assertNoGeneratedAdditions(dir, base) {
  const pathspecs = [':(glob)**/.pnpm-store/**', ':(glob)**/node_modules/**', '.review/', '.malipetek-files/'];
  const added = [];
  for (const args of [
    ['diff', '--cached', '--no-renames', '--name-only', '-z', '--diff-filter=A', 'HEAD', '--', ...pathspecs],
    ['log', '--format=', '--no-renames', '--name-only', '-z', '--diff-filter=A', `${base}..HEAD`, '--', ...pathspecs],
  ]) {
    try {
      added.push(...nullSeparated(execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })));
    } catch {
      throw new Error('Generated-file safety check could not complete; refusing to commit or share.');
    }
  }
  if (added.some((path) => generatedPath(path) && !trackedAtBase(dir, base, path))) {
    throw new Error('Generated dependency, cache, review, or attachment files were added; refusing to commit or share them.');
  }
}

/** Add the node's generated paths to the worktree's real info/exclude file. */
export function ensureWorktreeExcludes(dir, extraDirs = ['.review', '.malipetek-files']) {
  const shown = execFileSync('git', ['rev-parse', '--git-path', 'info/exclude'], { cwd: dir, encoding: 'utf8' }).trim();
  const exclude = resolve(dir, shown);
  const current = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
  const lines = current.split('\n');
  const wanted = ['.pnpm-store/', 'node_modules/', ...extraDirs.map((name) => `/${name}/`)].filter((line) => !lines.includes(line));
  if (!wanted.length) return;
  mkdirSync(dirname(exclude), { recursive: true });
  appendFileSync(exclude, `${current && !current.endsWith('\n') ? '\n' : ''}${wanted.join('\n')}\n`);
}

/** Clip report text after redaction and mark that clipping honestly. */
export function clipReportText(text, max) {
  const clean = String(text ?? '');
  if (clean.length <= max) return clean;
  const mark = '\n… truncated …';
  return `${clean.slice(0, Math.max(0, max - mark.length))}${mark}`;
}

/** Clip to the trailing end, where command failures usually name their cause. */
export function clipReportTextTail(text, max) {
  const clean = String(text ?? '');
  if (clean.length <= max) return clean;
  const mark = '… truncated …\n';
  return `${mark}${clean.slice(-Math.max(0, max - mark.length))}`;
}

async function boundedGit(dir, args) {
  try {
    const { stdout } = await execFileAsync('git', args, { cwd: dir, encoding: 'utf8', maxBuffer: 1024 * 1024 });
    return { text: stdout, limited: false };
  } catch (error) {
    if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return { text: '', limited: true };
    throw new Error('git diff could not be read safely');
  }
}

/** Stat and diff for a report, never buffered beyond 1 MiB per git process. */
export async function boundedGitDiff(dir, base, redact = (text) => text) {
  const common = ['diff', '--no-ext-diff', '--no-textconv'];
  const [stat, diff] = await Promise.all([
    boundedGit(dir, [...common, '--stat', `${base}..HEAD`]),
    boundedGit(dir, [...common, `${base}..HEAD`]),
  ]);
  const cleanStat = clipReportText(redact(stat.text), 4000);
  return {
    diffStat: stat.limited
      ? 'Full diffstat omitted: output exceeded the local report limit.'
      : diff.limited
        ? clipReportText(`Full diff omitted: output exceeded the local report limit.\n${cleanStat}`, 4000)
        : cleanStat,
    diff: diff.limited ? '' : clipReportText(redact(diff.text), 40000),
    omitted: stat.limited || diff.limited,
  };
}

/**
 * Pulse while a run is quiet. Real activity moves the clock; checkpoint pulses
 * themselves do not, because they are written through the original sink.
 */
export function checkpointSteps(steps, signal, { intervalMs = 5 * 60_000, now = () => Date.now(), timers = { setInterval, clearInterval } } = {}) {
  const started = now();
  let lastActivity = started;
  const wrapped = {
    ...steps,
    push(kind, text) {
      lastActivity = now();
      return steps.push(kind, text);
    },
  };
  const timer = timers.setInterval(() => {
    if (signal?.aborted) return;
    const at = now();
    const elapsed = Math.floor((at - started) / 60000);
    const quiet = Math.floor((at - lastActivity) / 60000);
    steps.push('node', `Execution checkpoint: ${elapsed} min elapsed; ${quiet} min since last activity`);
  }, intervalMs);
  timer?.unref?.();
  return { steps: wrapped, stop: () => timers.clearInterval(timer) };
}
