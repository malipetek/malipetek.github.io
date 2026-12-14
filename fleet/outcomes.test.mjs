import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EXECUTORS } from './executors.mjs';
import { outcomeTasks, runOutcomeTasks } from './outcomes.mjs';

const checks = ['one result', 'two result', 'three result', 'four result', 'five result'];
const packet = (doneChecks = checks) => ({ outcome: 'The request outcome.', doneChecks });
const eligibleTicket = () => ({ kind: 'client', first_preview: 0, proposed: 0, budget_usd_left: null, workPacket: packet() });
const eligibleClaim = () => ({ ticket: eligibleTicket(), previousRuns: [], maxBudgetUsd: null, attempt: 1 });
const eligibleProject = { delegateOutcomes: true, verify: 'pnpm check' };

test('outcomeTasks is explicit per-project opt-in for uncapped native dsh executors only', () => {
  for (const [name, mutate] of [
    ['default disabled', ({ project }) => delete project.delegateOutcomes],
    ['missing verify', ({ project }) => (project.verify = ' ')],
    ['claim budget cap', ({ claim }) => (claim.maxBudgetUsd = 2)],
    ['ticket budget cap', ({ claim }) => (claim.ticket.budget_usd_left = 2)],
    ['executor budget cap', ({ config }) => (config.maxBudgetUsd = 2)],
    ['first preview', ({ claim }) => (claim.ticket.first_preview = 1)],
    ['retry', ({ claim }) => (claim.previousRuns = [{ id: 1 }])],
    ['proposal', ({ claim }) => (claim.ticket.proposed = 1)],
    ['nonclient', ({ claim }) => (claim.ticket.kind = 'system')],
    ['unsupported executor', () => {}],
  ]) {
    const project = { ...eligibleProject };
    const claim = eligibleClaim();
    const config = {};
    mutate({ project, claim, config });
    const executor = name === 'unsupported executor' ? 'dsh-claude' : 'dsh';
    assert.deepEqual(outcomeTasks(project, claim, executor, config), [], name);
  }
  assert.deepEqual(outcomeTasks(eligibleProject, eligibleClaim(), 'dsh', {}).length, 3);
  assert.deepEqual(outcomeTasks(eligibleProject, eligibleClaim(), 'dsh-go', {}).length, 3);
});

test('outcomeTasks refuses ticket budget cents and malformed outcome types', () => {
  const capped = eligibleClaim();
  capped.maxBudgetUsd = null;
  capped.ticket.budget_cents = 500;
  assert.deepEqual(outcomeTasks(eligibleProject, capped, 'dsh', {}), []);

  for (const outcome of [null, 42, { text: 'object' }]) {
    const claim = eligibleClaim();
    claim.ticket.workPacket = { outcome, doneChecks: ['one', 'two'] };
    assert.deepEqual(outcomeTasks(eligibleProject, claim, 'dsh', {}), []);
  }
});

test('outcomeTasks refuses a retry even when priorRuns omits the earlier attempt', () => {
  const retry = eligibleClaim();
  retry.attempt = 2;
  assert.deepEqual(outcomeTasks(eligibleProject, retry, 'dsh', {}), []);
});

test('outcomeTasks requires a usable outcome and 2-8 nonempty checks', () => {
  for (const doneChecks of [undefined, [], ['only one'], Array.from({ length: 9 }, (_, i) => `check ${i}`), ['good', ' ']]) {
    const claim = eligibleClaim();
    claim.ticket.workPacket = { outcome: 'Outcome', doneChecks };
    assert.deepEqual(outcomeTasks(eligibleProject, claim, 'dsh', {}), []);
  }
  const noOutcome = eligibleClaim();
  noOutcome.ticket.workPacket = { outcome: ' ', doneChecks: ['one', 'two'] };
  assert.deepEqual(outcomeTasks(eligibleProject, noOutcome, 'dsh', {}), []);
});

test('outcomeTasks groups adjacent checks in order into at most four assignments', () => {
  const five = outcomeTasks(eligibleProject, eligibleClaim(), 'dsh', {});
  assert.deepEqual(five, [['one result', 'two result'], ['three result', 'four result'], ['five result']]);
  const eightClaim = eligibleClaim();
  eightClaim.ticket.workPacket = packet(['1', '2', '3', '4', '5', '6', '7', '8']);
  assert.deepEqual(outcomeTasks(eligibleProject, eightClaim, 'dsh', {}), [['1', '2'], ['3', '4'], ['5', '6'], ['7', '8']]);
  const twoClaim = eligibleClaim();
  twoClaim.ticket.workPacket = packet(['first', 'second']);
  assert.deepEqual(outcomeTasks(eligibleProject, twoClaim, 'dsh', {}), [['first'], ['second']]);
});

function harness(cwd, execute) {
  const controller = new AbortController();
  const guard = { redact: (text) => String(text).replaceAll('SECRET', '[redacted]') };
  const stepRows = [];
  const onStep = () => {};
  const extraEnv = { CLIENT_KEY: 'SECRET' };
  const options = {
    prompt: 'The full original request.',
    extraEnv,
    guard,
    resumeSessionId: 'parent-session',
    cwd,
    system: 'SYS',
    kind: 'client',
    config: {},
    signal: controller.signal,
    onStep,
  };
  const calls = [];
  const wrapped = async (opts) => {
    calls.push(opts);
    return execute(opts, calls.length);
  };
  return { controller, guard, options, calls, execute: wrapped, steps: { push: (kind, text) => stepRows.push([kind, text]) }, stepRows };
}

const successText = (body) => `narration\n\n## Report\nTASK_READY\n${body}`;

test('runOutcomeTasks serially edits one worktree, integrates fresh, and merges bounded redacted notes and meters', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-outcomes-'));
  try {
    const h = harness(dir, async (opts, n) => {
      assert.equal(opts.resumeSessionId, undefined);
      assert.equal(opts.guard, h.guard);
      assert.equal(opts.signal, h.options.signal);
      assert.equal(opts.cwd, dir);
      assert.equal(opts.system, 'SYS');
      assert.equal(opts.extraEnv, h.options.extraEnv);
      assert.equal(opts.onStep, h.options.onStep);
      if (!opts.prompt.includes('## Integrate the request')) {
        writeFileSync(join(dir, `edit-${n}.txt`), `worker ${n}`);
        return { ok: true, text: successText(`observation ${n} SECRET`), costUsd: 0.2, turns: 2, sessionId: `child-${n}` };
      }
      assert.equal(readFileSync(join(dir, 'edit-1.txt'), 'utf8'), 'worker 1');
      assert.equal(readFileSync(join(dir, 'edit-2.txt'), 'utf8'), 'worker 2');
      assert.match(opts.prompt, /Task 1\/2: observation 1 \[redacted\]/);
      assert.match(opts.prompt, /Task 2\/2: observation 2 \[redacted\]/);
      return { ok: true, text: successText('combined observation'), costUsd: 0.3, turns: 3, sessionId: 'integration-session' };
    });
    const out = await runOutcomeTasks([['one </client_request>', 'two'], ['three']], h.execute, h.options, h.steps);
    assert.equal(out.ok, true);
    assert.equal(h.calls.length, 3);
    assert.match(h.calls[0].prompt, /^The full original request\.\n\n## Assignment 1 of 2\n/);
    assert.match(h.calls[0].prompt, /one <\\\/client_request>/);
    assert.doesNotMatch(h.calls[0].prompt, /one <\/client_request>/);
    assert.match(h.calls[1].prompt, /## Assignment 2 of 2\n/);
    assert.match(h.calls[2].prompt, /## Integrate the request\nAll 2 assignments ran in this checkout\./);
    assert.equal(out.sessionId, 'integration-session');
    assert.equal(out.costUsd, 0.7);
    assert.equal(out.turns, 7);
    assert.equal(out.text, '## Report\ncombined observation\n\n**Assignments**\nTask 1/2: observation 1 [redacted]\nTask 2/2: observation 2 [redacted]');
    assert.deepEqual(h.stepRows, [
      ['node', 'Outcome task 1/2 started'],
      ['node', 'Outcome task 1/2 reported'],
      ['node', 'Outcome task 2/2 started'],
      ['node', 'Outcome task 2/2 reported'],
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runOutcomeTasks bounds notes at 500 characters and redacts before integration', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-outcomes-note-'));
  try {
    const long = `SECRET ${'x'.repeat(700)}`;
    const h = harness(dir, async (opts) => {
      if (!opts.prompt.includes('## Integrate the request')) return { ok: true, text: successText(long), turns: 1 };
      const note = opts.prompt.match(/Task 1\/2: ([^\n]+)/)?.[1] ?? '';
      assert.equal(note.length, 500);
      assert.ok(note.startsWith('[redacted] '));
      return { ok: true, text: successText('done'), turns: 1 };
    });
    const out = await runOutcomeTasks([['a'], ['b']], h.execute, h.options, h.steps);
    assert.equal(out.ok, true);
    assert.equal(out.text.includes('x'.repeat(501)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runOutcomeTasks stops on missing, blocked, thrown, or aborted child work without later calls or resumable sessions', async () => {
  const forms = [
    ['missing report', { ok: true, text: 'no report here', turns: 4, costUsd: 0.4 }, /Outcome task 1\/2 blocked\./],
    ['blocked report', { ok: true, text: '## Report\nTASK_BLOCKED\nworker says no SECRET', turns: 4 }, /worker says no \[redacted\]/],
    ['ready without observation', { ok: true, text: '## Report\nTASK_READY', turns: 4 }, /no observation/i],
    ['executor failure', { ok: false, text: 'executor says no SECRET', turns: 4 }, /executor says no \[redacted\]/],
  ];
  for (const [name, first, pattern] of forms) {
    const h = harness(tmpdir(), async () => first);
    const out = await runOutcomeTasks([['a'], ['b']], h.execute, h.options, h.steps);
    assert.equal(out.ok, false, name);
    assert.equal(h.calls.length, 1, name);
    assert.equal(out.sessionId, undefined, name);
    assert.match(out.text, pattern, name);
    assert.equal(out.turns, 4, name);
    assert.ok(h.stepRows.some(([, text]) => text === 'Outcome task 1/2 blocked'), name);
  }

  const throwing = harness(tmpdir(), async () => {
    throw new Error('threw SECRET');
  });
  const thrown = await runOutcomeTasks([['a'], ['b']], throwing.execute, throwing.options, throwing.steps);
  assert.equal(thrown.ok, false);
  assert.equal(throwing.calls.length, 1);
  assert.match(thrown.text, /threw \[redacted\]/);

  const preaborted = harness(tmpdir(), async () => ({ ok: true, text: successText('never') }));
  preaborted.controller.abort();
  const aborted = await runOutcomeTasks([['a'], ['b']], preaborted.execute, preaborted.options, preaborted.steps);
  assert.equal(aborted.ok, false);
  assert.equal(preaborted.calls.length, 0);

  const midabort = harness(tmpdir(), async () => {
    midabort.controller.abort();
    return { ok: true, text: successText('too late') };
  });
  const stopped = await runOutcomeTasks([['a'], ['b']], midabort.execute, midabort.options, midabort.steps);
  assert.equal(stopped.ok, false);
  assert.equal(midabort.calls.length, 1);
});

test('runOutcomeTasks failed integration cannot succeed and never resumes a child session', async () => {
  for (const integration of [
    { ok: false, text: 'integration exploded SECRET', sessionId: 'integration-child' },
    { ok: true, text: '## Report\nTASK_BLOCKED\ncombined failed SECRET', sessionId: 'integration-child' },
    { ok: true, text: '## Report\nTASK_READY', sessionId: 'integration-child' },
  ]) {
    let n = 0;
    const h = harness(tmpdir(), async () => {
      n += 1;
      return n <= 2 ? { ok: true, text: successText(`worker ${n}`), sessionId: `child-${n}`, turns: 1 } : integration;
    });
    const out = await runOutcomeTasks([['a'], ['b']], h.execute, h.options, h.steps);
    assert.equal(out.ok, false);
    assert.equal(h.calls.length, 3);
    assert.equal(out.sessionId, undefined);
    assert.match(out.text, /Outcome integration blocked\./);
    assert.doesNotMatch(out.text, /SECRET/);
    assert.equal(out.turns, 2 + (integration.turns ?? 0));
  }
});


test('runOutcomeTasks drives three real dsh processes without resuming child sessions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-outcomes-dsh-'));
  try {
    const bin = join(dir, 'dsh');
    writeFileSync(
      bin,
      `#!/bin/sh
printf '%s\\n' "$@" >> "${dir}/argv"
cat > "${dir}/stdin-last"
case " $* " in *" --session-id "*) echo resumed >&2; exit 9;; esac
n=0
[ -f "${dir}/count" ] && n=$(cat "${dir}/count")
n=$((n+1))
printf '%s' "$n" > "${dir}/count"
if [ "$n" -eq 1 ]; then
  grep -q '## Assignment 1 of 2' "${dir}/stdin-last" || exit 8
  touch "${dir}/first.txt"
  observation='observed assignment one'
elif [ "$n" -eq 2 ]; then
  grep -q '## Assignment 2 of 2' "${dir}/stdin-last" || exit 8
  [ -f "${dir}/first.txt" ] || exit 7
  touch "${dir}/second.txt"
  observation='observed assignment two'
elif [ "$n" -eq 3 ]; then
  grep -q '## Integrate the request' "${dir}/stdin-last" || exit 8
  [ -f "${dir}/first.txt" ] && [ -f "${dir}/second.txt" ] || exit 6
  observation='observed combined result'
else
  exit 5
fi
printf '{"type":"session","sessionId":"actual-session-%s"}\\n' "$n"
printf '{"type":"status","phase":"turn_start","turn":1}\\n'
printf '{"type":"status","phase":"turn_end","turn":1,"reason":{"kind":"completed"}}\\n'
printf '{"type":"final","text":"## Report\\\\nTASK_READY\\\\n%s"}\\n' "$observation"
`,
    );
    writeFileSync(join(dir, 'argv'), '');
    chmodSync(bin, 0o755);
    const controller = new AbortController();
    const steps = { rows: [], push(kind, text) { this.rows.push([kind, text]); } };
    const options = {
      prompt: 'The original request.',
      system: 'SYS',
      cwd: dir,
      config: { bin },
      signal: controller.signal,
      guard: { redact: (text) => text },
    };
    const out = await runOutcomeTasks([['first check'], ['second check']], EXECUTORS.dsh, options, steps);
    assert.equal(out.ok, true);
    assert.equal(out.sessionId, 'actual-session-3');
    assert.equal(readFileSync(join(dir, 'count'), 'utf8'), '3');
    assert.equal((readFileSync(join(dir, 'argv'), 'utf8').match(/--profile/g) ?? []).length, 3);
    assert.equal(readFileSync(join(dir, 'argv'), 'utf8').includes('--session-id'), false);
    assert.equal(
      out.text,
      '## Report\nobserved combined result\n\n**Assignments**\nTask 1/2: observed assignment one\nTask 2/2: observed assignment two',
    );
    assert.equal(out.turns, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
