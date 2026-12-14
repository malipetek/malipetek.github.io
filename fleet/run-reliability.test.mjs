import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertNoGeneratedAdditions, boundedGitDiff, checkpointSteps, clipReportTextTail, ensureWorktreeExcludes, executionMs, missingLeakScanBlocks, retryCheckpoint, saveCheckpoint } from './run-reliability.mjs';

test('executionMs preserves legacy timeout and bounds token runs five minutes early', () => {
  const now = 1_000_000;
  const config = { timeoutMinutes: 30 };
  assert.equal(executionMs(config, {}, now), 30 * 60_000);
  assert.equal(executionMs(config, { runToken: 'rtk' }, now), 25 * 60_000);
  assert.equal(executionMs({ timeoutMinutes: 60 }, { runToken: 'rtk', runExpiresAt: now / 1000 + 1800 }, now), 25 * 60_000);
  assert.equal(executionMs({ timeoutMinutes: 10 }, { runToken: 'rtk', runExpiresAt: now / 1000 + 1800 }, now), 10 * 60_000);
  assert.equal(executionMs(config, { runToken: 'rtk', runExpiresAt: now / 1000 - 1 }, now), 0);
});

function repoFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'run-reliability-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-c', 'user.email=x@y', '-c', 'user.name=x', ...args], { cwd: repo, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'source.txt'), 'source\n');
  git('add', 'source.txt');
  git('commit', '-qm', 'init');
  return { repo, git };
}

test('linked worktree excludes generated paths while preserving existing rules and real source', (t) => {
  const { repo, git } = repoFixture(t);
  writeFileSync(join(repo, '.gitignore'), '');
  const wt = join(repo, '..', 'linked');
  git('worktree', 'add', '-q', '--detach', wt, 'main');
  const exclude = execFileSync('git', ['rev-parse', '--git-path', 'info/exclude'], { cwd: wt, encoding: 'utf8' }).trim();
  const excludePath = resolveTestPath(wt, exclude);
  mkdirSync(join(excludePath, '..'), { recursive: true });
  writeFileSync(excludePath, '# existing rule\nexisting-tmp\n');
  ensureWorktreeExcludes(wt);
  assert.equal(readFileSync(excludePath, 'utf8').includes('existing-tmp\n'), true);
  mkdirSync(join(wt, 'nested', 'node_modules'), { recursive: true });
  mkdirSync(join(wt, '.pnpm-store', 'v3', 'files'), { recursive: true });
  mkdirSync(join(wt, '.review'));
  mkdirSync(join(wt, '.malipetek-files'));
  writeFileSync(join(wt, 'nested', 'node_modules', 'cache.js'), 'x');
  writeFileSync(join(wt, '.pnpm-store', 'v3', 'files', 'fixture'), 'x');
  writeFileSync(join(wt, '.review', 'after.png'), 'x');
  writeFileSync(join(wt, '.malipetek-files', 'a.png'), 'x');
  writeFileSync(join(wt, 'real.ts'), 'x');
  const status = execFileSync('git', ['status', '--porcelain'], { cwd: wt, encoding: 'utf8' });
  assert.deepEqual(status.trim().split('\n').filter(Boolean), ['?? real.ts']);
});

function resolveTestPath(cwd, path) {
  return path.startsWith('/') ? path : join(cwd, path);
}

test('generated additions fail closed from the index and from add-then-remove history without leaking names', (t) => {
  const { repo, git } = repoFixture(t);
  const base = git('rev-parse', 'HEAD').toString().trim();
  mkdirSync(join(repo, '.pnpm-store', 'v3'), { recursive: true });
  writeFileSync(join(repo, '.pnpm-store', 'v3', 'fixture'), 'x');
  git('add', '-f', '.pnpm-store/v3/fixture');
  assert.throws(() => assertNoGeneratedAdditions(repo, base), /generated|cache|dependency/i);
  try {
    assertNoGeneratedAdditions(repo, base);
  } catch (error) {
    assert.equal(error.message.includes('fixture'), false);
  }
  git('reset', '-q');
  rmSync(join(repo, '.pnpm-store'), { recursive: true, force: true });

  mkdirSync(join(repo, 'node_modules'), { recursive: true });
  writeFileSync(join(repo, 'node_modules', 'cache.js'), 'x');
  git('add', '-f', 'node_modules/cache.js');
  git('commit', '-qm', 'add cache');
  git('rm', '-q', 'node_modules/cache.js');
  git('commit', '-qm', 'remove cache');
  assert.throws(() => assertNoGeneratedAdditions(repo, base), /generated|cache|dependency/i);
});

test('checkpointSteps reports elapsed and quiet minutes without counting its own pulse as activity', () => {
  let now = 0;
  let tick;
  const timers = { setInterval: (fn) => ((tick = fn), 1), clearInterval: () => {} };
  const pushed = [];
  const signal = { aborted: false };
  const checkpoint = checkpointSteps({ push: (kind, text) => pushed.push([kind, text]) }, signal, { intervalMs: 300000, now: () => now, timers });
  now = 60_000;
  checkpoint.steps.push('tool', 'real activity');
  now = 10 * 60_000;
  tick();
  assert.deepEqual(pushed.at(-1), ['node', 'Execution checkpoint: 10 min elapsed; 9 min since last activity']);
  now = 15 * 60_000;
  tick();
  assert.deepEqual(pushed.at(-1), ['node', 'Execution checkpoint: 15 min elapsed; 14 min since last activity']);
  checkpoint.stop();
});


test('missingLeakScanBlocks only when required credentials scan never ran', () => {
  assert.equal(missingLeakScanBlocks({ active: true }, { aborted: true }), true);
  assert.equal(missingLeakScanBlocks({ active: false }, { aborted: true }), false);
  assert.equal(missingLeakScanBlocks({ active: true }, { aborted: false }), false);
  assert.equal(missingLeakScanBlocks(null, { aborted: true }), false);
});

test('boundedGitDiff omits an oversize diff honestly instead of buffering it unbounded', async (t) => {
  const { repo, git } = repoFixture(t);
  const base = git('rev-parse', 'HEAD').toString().trim();
  writeFileSync(join(repo, 'large.txt'), `x${'x'.repeat(1_200_000)}\n`);
  git('add', 'large.txt');
  git('commit', '-qm', 'large');
  const out = await boundedGitDiff(repo, base, (text) => text.replaceAll('secret', '[redacted]'));
  assert.equal(out.omitted, true);
  assert.equal(out.diff, '');
  assert.match(out.diffStat, /omitted|local report limit/i);
});

test('boundedGitDiff clips a normal over-40k diff after redaction and marks truncation', async (t) => {
  const { repo, git } = repoFixture(t);
  const base = git('rev-parse', 'HEAD').toString().trim();
  writeFileSync(join(repo, 'medium.txt'), `secret ${'x'.repeat(45_000)}\n`);
  git('add', 'medium.txt');
  git('commit', '-qm', 'medium');
  const out = await boundedGitDiff(repo, base, (text) => text.replaceAll('secret', '[redacted]'));
  assert.equal(out.omitted, false);
  assert.equal(out.diff.length <= 40_000, true);
  assert.match(out.diff, /truncated/);
  assert.match(out.diff, /\[redacted\]/);
  assert.doesNotMatch(out.diff, /secret/);
});

test('clipReportTextTail preserves the trailing failure details within the cap', () => {
  const out = clipReportTextTail(`start${'x'.repeat(5000)}final failure detail`, 4000);
  assert.equal(out.length <= 4000, true);
  assert.match(out, /final failure detail$/);
  assert.match(out, /truncated/);
});

async function checkpointFixture(t) {
  const { repo, git } = repoFixture(t);
  const base = git('rev-parse', 'HEAD').toString().trim();
  git('checkout', '-q', '-b', 'ticket-1-run2');
  writeFileSync(join(repo, 'partial.txt'), 'partial\n');
  git('add', 'partial.txt');
  git('commit', '-qm', 'partial');
  const head = git('rev-parse', 'HEAD').toString().trim();
  git('checkout', '-q', 'main');
  const ticket = { id: 1, kind: 'client', slug: 'site' };
  const meta = { ticket, runId: 2, nodeId: 'node-a', base, head, branch: 'ticket-1-run2' };
  await saveCheckpoint(repo, meta);
  return { repo, git, base, head, ticket, previousRuns: [{ id: 2, status: 'failed', node_id: 'node-a', commit_sha: null }] };
}

test('retryCheckpoint accepts only the matching explicit same-node checkpoint', async (t) => {
  const fx = await checkpointFixture(t);
  const selected = await retryCheckpoint(fx.repo, { ticket: fx.ticket, previousRuns: fx.previousRuns, nodeId: 'node-a', base: fx.base, remote: null });
  assert.equal(selected?.head, fx.head);
  assert.equal(selected?.runId, 2);

  for (const [name, mutate] of [
    ['other node', (args) => (args.nodeId = 'node-b')],
    ['wrong ticket', (args) => (args.ticket = { ...args.ticket, id: 2 })],
    ['wrong slug', (args) => (args.ticket = { ...args.ticket, slug: 'other' })],
    ['changed baseline', (args) => (args.base = '0'.repeat(40))],
    ['divergent remote', (args) => (args.remote = 'f'.repeat(40))],
    ['newer successful attempt', (args) => (args.previousRuns = [...args.previousRuns, { id: 3, status: 'ok', node_id: 'node-a', commit_sha: fx.head }])],
    ['wrong recorded sha', (args) => (args.previousRuns = [{ ...args.previousRuns[0], commit_sha: 'e'.repeat(40) }])],
    ['system ticket', (args) => (args.ticket = { ...args.ticket, kind: 'system' })],
    ['first preview', (args) => (args.ticket = { ...args.ticket, first_preview: 1 })],
  ]) {
    const args = { ticket: fx.ticket, previousRuns: fx.previousRuns, nodeId: 'node-a', base: fx.base, remote: null };
    mutate(args);
    assert.equal(await retryCheckpoint(fx.repo, args), null, name);
  }
});

test('retryCheckpoint skips malformed or stale checkpoint data safely', async (t) => {
  const fx = await checkpointFixture(t);
  const common = execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd: fx.repo, encoding: 'utf8' }).trim();
  const file = join(resolveTestPath(fx.repo, common), 'fleet-checkpoints', '2.json');
  writeFileSync(file, '{broken');
  assert.equal(await retryCheckpoint(fx.repo, { ticket: fx.ticket, previousRuns: fx.previousRuns, nodeId: 'node-a', base: fx.base, remote: null }), null);
});

test('checkpoint validation rejects forged saved refs and stale moved branches', async (t) => {
  const fx = await checkpointFixture(t);
  const forged = { ticket: fx.ticket, runId: 2, nodeId: 'node-a', base: fx.base, head: fx.head, branch: 'ticket-1-run999' };
  assert.equal(await saveCheckpoint(fx.repo, forged), null);
  assert.equal(await saveCheckpoint(fx.repo, { ...forged, branch: 'main' }), null);
  assert.equal(await saveCheckpoint(fx.repo, { ...forged, branch: 'ticket-1-run2-ddd' }), null);
  const common = execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd: fx.repo, encoding: 'utf8' }).trim();
  const file = join(resolveTestPath(fx.repo, common), 'fleet-checkpoints', '2.json');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).branch, 'ticket-1-run2');

  fx.git('update-ref', 'refs/heads/ticket-1-run2', fx.base);
  assert.equal(await retryCheckpoint(fx.repo, { ticket: fx.ticket, previousRuns: fx.previousRuns, nodeId: 'node-a', base: fx.base, remote: null }), null);
});
