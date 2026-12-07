import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EVERYAPP_VERSION,
  EveryAppRefused,
  appReady,
  assertNoDirectDeploy,
  assertSafeArgv,
  deploy,
  everyapp,
  outcome,
  parseEvents,
  preflight,
  reportStatus,
  runEveryApp,
  status,
  summaryForTicket,
} from './everyapp.mjs';

const ACCOUNT = 'a'.repeat(32);
const nd = (...events) => events.map((e) => JSON.stringify(e)).join('\n');
const STATUS_OK = nd(
  { type: 'progress', message: 'reading' },
  { type: 'done', data: { status: { gateway: { url: 'https://apps.client.example', owner: 'claimed', release: 'ok' }, apps: [{ id: 'crm', status: 'live', setup: { ready: true } }] } } },
);
const STATUS_EMPTY = nd({ type: 'done', data: { status: { gateway: null, apps: [] } } });
const DEPLOY_OK = nd({ type: 'done', data: { apps: [{ id: 'crm', release: 'r42', url: 'https://apps.client.example/crm' }] } });

/** A fake spawn: records every call, answers from a table keyed by the everyapp command. */
function fakeRun(answers = {}) {
  const calls = [];
  const run = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    if (cmd === 'git' || cmd === 'pnpm') return { code: 0, stdout: '1.0.0\n', stderr: '' };
    const argv = args.slice(2);
    const key = argv[0];
    const answer = answers[key] ?? { code: 0, stdout: key === '--version' ? `everyapp ${EVERYAPP_VERSION}\n` : '' };
    const next = Array.isArray(answer) ? answer.shift() : answer;
    return { stderr: '', ...next };
  };
  return { run, calls };
}

const NODE_OK = { node: '22.18.0' };

test('assertSafeArgv allows reads and deploys, and refuses every destructive or takeover flag before spawn', () => {
  for (const argv of [
    ['status', '--json', '--account-id', ACCOUNT],
    ['deploy', '--json'],
    ['--version'],
    ['secret', 'list', '--json'],
    ['provider', 'list'],
    ['mcp', 'list'],
    ['workspace', 'list'],
    ['install', 'crm', '--json'],
    ['deploy', '--json', '--branch', 'reset'],
  ]) assert.deepEqual(assertSafeArgv(argv), argv);

  const refused = (argv, reason, opts) => {
    assert.throws(() => assertSafeArgv(argv, opts), (err) => err instanceof EveryAppRefused && err.reason === reason, JSON.stringify(argv));
  };
  for (const flag of ['--purge', '--yes', '-y', '--force-dns', '--allow-delete-durable-object-data', '--allow-delete-d1', '--enable-email-routing', '--replace-mx', '--no-access', '--register-providers', '--yes=true']) {
    refused(['deploy', '--json', flag], 'needs_a_person');
  }
  refused(['teardown'], 'command_not_allowed');
  refused(['db', 'restore', 'backup-1'], 'command_not_allowed');
  refused(['secret', 'set', 'OPENAI_API_KEY'], 'command_not_allowed');
  refused(['provider', 'add', 'openai'], 'command_not_allowed');
  refused(['access', 'off'], 'command_not_allowed');
  refused(['install', 'crm', 'delete'], 'needs_a_person');
  refused([], 'argv_empty');
  refused(['status', '--json', '$(curl evil)'], 'argv_unsafe');
  refused(['status', '--json;rm', '-rf'], 'argv_unsafe');
  refused(['status', 'a b'], 'argv_unsafe');
  refused(['status', '`id`'], 'argv_unsafe');
  refused(['deploy', '--from-env', 'OPENAI_API_KEY'], 'from_env_not_allowed');
  assert.deepEqual(assertSafeArgv(['configure', 'crm', '--from-env', 'STRIPE_KEY'], { fromEnv: ['STRIPE_KEY'] }), ['configure', 'crm', '--from-env', 'STRIPE_KEY']);
});

test('a refused argv never spawns; the CLI is always the pinned version, never through a shell', async () => {
  const { run, calls } = fakeRun();
  await assert.rejects(everyapp(['deploy', '--purge'], { run }), EveryAppRefused);
  assert.equal(calls.length, 0, 'nothing spawned');
  await everyapp(['status', '--json', '--account-id', ACCOUNT], { run });
  assert.equal(calls[0].cmd, 'npx');
  assert.deepEqual(calls[0].args, ['--yes', `everyapp@${EVERYAPP_VERSION}`, 'status', '--json', '--account-id', ACCOUNT]);
  await assert.rejects(everyapp(['status'], { run, version: 'latest' }), (err) => err.reason === 'version_not_pinned');
  assert.throws(() => assertNoDirectDeploy('wrangler', ['deploy']), (err) => err.reason === 'direct_deploy_refused');
  assert.throws(() => assertNoDirectDeploy('npx', ['wrangler@4', 'deploy']), (err) => err.reason === 'direct_deploy_refused');
  assert.throws(() => assertNoDirectDeploy('/usr/local/bin/cf', ['deploy']), (err) => err.reason === 'direct_deploy_refused');
  assert.doesNotThrow(() => assertNoDirectDeploy('git', ['push']));
});

test('preflight refuses Bun, old Node, a missing git/pnpm and a CLI that is not the pin', async () => {
  assert.deepEqual(await preflight({ run: fakeRun().run, versions: NODE_OK }), { ok: true, problems: [] });
  assert.match((await preflight({ run: fakeRun().run, versions: { node: '22.17.1' } })).problems.join(), /Node 22\.18/);
  assert.match((await preflight({ run: fakeRun().run, versions: { ...NODE_OK, bun: '1.2.0' } })).problems.join(), /Bun/);
  assert.match((await preflight({ run: fakeRun({ '--version': { code: 0, stdout: 'everyapp 0.0.1' } }).run, versions: NODE_OK })).problems.join(), /expected/);
  const noGit = async (cmd) => (cmd === 'git' ? { code: 127, stdout: '' } : { code: 0, stdout: `everyapp ${EVERYAPP_VERSION}` });
  assert.match((await preflight({ run: noGit, versions: NODE_OK })).problems.join(), /git is not installed/);
  assert.match((await preflight({ run: fakeRun().run, versions: NODE_OK, version: 'latest' })).problems.join(), /pinned/);
});

test('the --json protocol: done is success, exit 2 hands over, authorize ends the run with no rerun', () => {
  const events = parseEvents(`noise\n${STATUS_OK}\n{bad json`);
  assert.equal(events.length, 2);
  assert.equal(outcome(events, 0).ok, true);
  const handover = outcome(parseEvents(nd({ type: 'action_required', data: { code: 'LOGIN', message: 'Approve the Cloudflare login', rerun: 'everyapp setup --json' } })), 2);
  assert.equal(handover.state, 'needs_person');
  assert.equal(handover.rerun, 'everyapp setup --json');
  assert.equal(handover.retry, false);
  const authorize = outcome(parseEvents(nd({ type: 'action_required', data: { authorize: true, message: 'Replacing a DNS record needs the person’s yes', rerun: 'everyapp setup --force-dns' } })), 2);
  assert.equal(authorize.state, 'failed');
  assert.equal(authorize.reason, 'needs_a_person');
  assert.equal(authorize.rerun, null, 'never rerun an authorize event');
  assert.equal(outcome(parseEvents(nd({ type: 'error', data: { code: 'GATEWAY_DOWNGRADE' } })), 1).reason, 'GATEWAY_DOWNGRADE');
  assert.match(summaryForTicket({ ok: false, outcome: handover }), /Run `everyapp setup --json`/);
});

test('status and deploy report structured results; status needs a real account id', async () => {
  await assert.rejects(status({ accountId: 'nope', run: fakeRun().run }), (err) => err.reason === 'bad_account_id');
  const s = await status({ accountId: ACCOUNT, run: fakeRun({ status: { code: 0, stdout: STATUS_OK } }).run });
  assert.equal(s.outcome.ok, true);
  assert.equal(appReady(s.outcome, 'crm'), true);
  const d = await deploy({ run: fakeRun({ deploy: { code: 0, stdout: DEPLOY_OK } }).run });
  assert.deepEqual(d.artifacts, [{ id: 'crm', release: 'r42', url: 'https://apps.client.example/crm' }]);
});

test('runEveryApp: preflight → status → deploy → status → report, and no deploy without a gateway', async () => {
  const posts = [];
  const fetchImpl = async (url, init) => {
    posts.push({ url, init });
    return new Response(JSON.stringify({ ok: true, summary: { verdict: 'ok' } }), { status: 200 });
  };
  const { run, calls } = fakeRun({ status: [{ code: 0, stdout: STATUS_OK }, { code: 0, stdout: STATUS_OK }], deploy: { code: 0, stdout: DEPLOY_OK } });
  const result = await runEveryApp({ accountId: ACCOUNT, appId: 'crm', projectId: 'p1', endpoint: 'https://api.test/', token: 'rtk_run', run, fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(result.appReady, true);
  assert.equal(result.reported, true);
  const order = calls.filter((c) => c.cmd === 'npx').map((c) => c.args[2]);
  assert.deepEqual(order, ['--version', 'status', 'deploy', 'status']);
  assert.equal(posts[0].url, 'https://api.test/node/projects/p1/everyapp/status');
  assert.equal(posts[0].init.headers.authorization, 'Bearer rtk_run');
  assert.match(JSON.parse(posts[0].init.body).events, /"type":"done"/);
  assert.match(summaryForTicket(result), /deployed crm/);

  const empty = fakeRun({ status: { code: 0, stdout: STATUS_EMPTY } });
  const refused = await runEveryApp({ accountId: ACCOUNT, appId: 'crm', run: empty.run, fetchImpl });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'no_gateway');
  assert.ok(!empty.calls.some((c) => c.args[2] === 'deploy'), 'no deploy without a gateway');

  const authorizing = fakeRun({
    status: { code: 0, stdout: STATUS_OK },
    deploy: { code: 2, stdout: nd({ type: 'action_required', data: { authorize: true, message: 'replace MX', rerun: 'everyapp deploy --replace-mx' } }) },
  });
  const stopped = await runEveryApp({ accountId: ACCOUNT, appId: 'crm', run: authorizing.run, fetchImpl });
  assert.equal(stopped.ok, false);
  assert.equal(stopped.outcome.state, 'failed');
  assert.equal(authorizing.calls.filter((c) => c.args[2] === 'deploy').length, 1, 'never retried');
  assert.ok(!authorizing.calls.some((c) => c.args.includes('--replace-mx')));

  const old = await runEveryApp({ accountId: ACCOUNT, appId: 'crm', run: fakeRun().run, fetchImpl, version: 'latest' });
  assert.equal(old.reason, 'preflight_failed');
});

test('reportStatus posts names-only events and reads the summary back', async () => {
  let seen;
  const out = await reportStatus({
    endpoint: 'https://api.test', token: 'rtk', projectId: 'p 1', events: parseEvents(STATUS_OK), health: true,
    fetchImpl: async (url, init) => { seen = { url, init }; return new Response(JSON.stringify({ summary: { verdict: 'warn' } }), { status: 200 }); },
  });
  assert.equal(seen.url, 'https://api.test/node/projects/p%201/everyapp/status');
  assert.equal(JSON.parse(seen.init.body).health, true);
  assert.deepEqual(out, { ok: true, status: 200, summary: { verdict: 'warn' } });
});
