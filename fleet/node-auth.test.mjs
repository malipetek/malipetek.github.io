/*
 * B7 fleet auth migration tests: per-run rtk_ tokens on run-scoped calls, the
 * node's ntk_ on node-scoped calls, the mediated connector proxy, and the
 * executor environment never carrying the node's long-lived credential.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { api, canonicalRepo, fetchCredentials, postRunResult, runTokenFor, stepSink } from './node.mjs';
import { connectorProxyEnv, createRunConnectorProxyClient, invokeConnectorProxy } from './connector-proxy.mjs';
import { connectorProxySection } from './prompt.mjs';
import { runEnv } from './executors.mjs';

/** A tiny portal double: records every request, answers 200 `{}` unless scripted. */
async function portalDouble(handler) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const entry = {
        method: req.method,
        path: req.url,
        auth: req.headers.authorization ?? '',
        body: body ? JSON.parse(body) : null,
      };
      seen.push(entry);
      const answer = handler?.(entry) ?? { status: 200, json: {} };
      res.writeHead(answer.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer.json ?? {}));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    seen,
    endpoint: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const config = (endpoint) => ({ endpoint, token: 'ntk_node_long_lived', nodeId: 'testnode' });

test('run-scoped requests bear the rtk_ run token, node-scoped ones the ntk_ node token', async () => {
  const portal = await portalDouble();
  try {
    const cfg = config(portal.endpoint);
    // Node-scoped: claim and heartbeat always use the node's own credential.
    await api(cfg, 'POST', '/node/claim', { nodeId: 'testnode' });
    await api(cfg, 'POST', '/node/heartbeat', { node: {}, running: [] });

    // Run-scoped: the steps sink carries the claim's ephemeral run token.
    const sink = stepSink(cfg, 42, 'rtk_ephemeral_run');
    sink.push('node', 'hello');
    await sink.close();

    // Legacy server (no runToken in the claim): fall back to the node token.
    const legacy = stepSink(cfg, 43, undefined);
    legacy.push('node', 'legacy');
    await legacy.close();

    // The credentials fetch is run-scoped too.
    await fetchCredentials(cfg, { runId: 42, runToken: 'rtk_ephemeral_run' }, { id: 1 });
    await fetchCredentials(cfg, { runId: 44 }, { id: 1 });

    const at = (method, path) => portal.seen.find((r) => r.method === method && r.path.startsWith(path));
    assert.equal(at('POST', '/node/claim').auth, 'Bearer ntk_node_long_lived');
    assert.equal(at('POST', '/node/heartbeat').auth, 'Bearer ntk_node_long_lived');
    assert.equal(at('POST', '/node/runs/42/steps').auth, 'Bearer rtk_ephemeral_run');
    assert.equal(at('POST', '/node/runs/43/steps').auth, 'Bearer ntk_node_long_lived');
    assert.equal(at('GET', '/node/runs/42/credentials').auth, 'Bearer rtk_ephemeral_run');
    assert.equal(at('GET', '/node/runs/44/credentials').auth, 'Bearer ntk_node_long_lived');
  } finally {
    await portal.close();
  }
});

test('runTokenFor prefers the claim token and falls back for legacy claims', () => {
  const cfg = config('http://example.invalid');
  assert.equal(runTokenFor(cfg, { runToken: 'rtk_x' }), 'rtk_x');
  assert.equal(runTokenFor(cfg, {}), 'ntk_node_long_lived');
  assert.equal(runTokenFor(cfg, { runToken: '' }), 'ntk_node_long_lived');
  assert.equal(runTokenFor(cfg, null), 'ntk_node_long_lived');
});

test('invokeConnectorProxy posts the run token and the operation, and reads 200/403 cleanly', async () => {
  const portal = await portalDouble((req) => {
    if (req.body?.operation === 'orders.refund') return { status: 403, json: { status: 'blocked', reason: 'policy' } };
    return { status: 200, json: { status: 'ok', result: { orders: [] } } };
  });
  try {
    const args = {
      endpoint: portal.endpoint,
      runId: 7,
      nodeId: 'testnode',
      runToken: 'rtk_run_scoped',
      connectorId: 'shopify',
      operation: 'orders.list',
      input: { limit: '5' },
      dryRun: true,
    };
    const out = await invokeConnectorProxy(args);
    assert.equal(out.ok, true);
    assert.equal(out.result.orders.length, 0);

    const sent = portal.seen.find((r) => r.path === '/node/runs/7/connector-proxy');
    assert.equal(sent.method, 'POST');
    assert.equal(sent.auth, 'Bearer rtk_run_scoped');
    assert.equal(sent.body.connectorId, 'shopify');
    assert.equal(sent.body.operation, 'orders.list');
    assert.deepEqual(sent.body.input, { limit: '5' });
    assert.equal(sent.body.dryRun, true);
    // The Worker's wire names ride along so either vocabulary is understood.
    assert.equal(sent.body.bindingId, 'shopify');
    assert.deepEqual(sent.body.params, { limit: '5' });

    // A policy block is a clean answer, never a thrown error.
    const blocked = await invokeConnectorProxy({ ...args, operation: 'orders.refund' });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.blocked, true);
    assert.equal(blocked.httpStatus, 403);
    assert.equal(blocked.status, 'blocked');

    // The tiny bridge client is bound to the same run and exposes only run-scoped material.
    const client = createRunConnectorProxyClient(args);
    assert.equal(client.url, `${portal.endpoint}/node/runs/7/connector-proxy`);
    assert.equal(client.token, 'rtk_run_scoped');
    const viaClient = await client.invoke({ connectorId: 'shopify', operation: 'orders.list' });
    assert.equal(viaClient.ok, true);
  } finally {
    await portal.close();
  }
});

test('a 403 on credentials falls back to mediated mode without crashing or leaking the ntk_', async () => {
  // The portal refusing raw secrets is a clean denial, not an error.
  const denied = await fetchCredentials(
    config('http://example.invalid'),
    { runId: 9, runToken: 'rtk_run' },
    { id: 3 },
    async () => ({ status: 403, ok: false, json: async () => ({ error: 'credentials_isolated_for_untrusted_run' }) }),
    () => {},
  );
  assert.equal(denied.denied, true);
  assert.deepEqual(denied.env, {});
  assert.deepEqual(denied.integrations, []);

  // Mediated mode exposes only the run-scoped pair, and only with a run token.
  const cfg = config('https://portal.example/api');
  const env = connectorProxyEnv(cfg, { runId: 9, runToken: 'rtk_run' });
  assert.equal(env.PTECH_CONNECTOR_PROXY_URL, 'https://portal.example/api/node/runs/9/connector-proxy');
  assert.equal(env.PTECH_RUN_TOKEN, 'rtk_run');
  assert.equal(connectorProxyEnv(cfg, { runId: 9 }), null);
  assert.equal(connectorProxyEnv(cfg, {}), null);

  // The executor environment carries the ephemeral pair but never the node's
  // long-lived credential — by name or by value — even when the node process
  // itself was started with it in the environment.
  const savedNode = process.env.NODE_TOKEN;
  const savedRunner = process.env.RUNNER_TOKEN;
  process.env.NODE_TOKEN = 'ntk_node_long_lived';
  process.env.RUNNER_TOKEN = 'legacy_shared_secret';
  try {
    const child = runEnv(env);
    assert.equal(child.PTECH_RUN_TOKEN, 'rtk_run');
    assert.equal(child.PTECH_CONNECTOR_PROXY_URL, env.PTECH_CONNECTOR_PROXY_URL);
    assert.equal('NODE_TOKEN' in child, false);
    assert.equal('RUNNER_TOKEN' in child, false);
    assert.ok(!Object.values(child).includes('ntk_node_long_lived'), 'the ntk_ value must appear in no child env var');
    assert.ok(!Object.values(child).includes('legacy_shared_secret'));
    assert.match(child.DSH_PASS_ENV, /PTECH_RUN_TOKEN/);
    assert.match(child.DSH_PASS_ENV, /PTECH_CONNECTOR_PROXY_URL/);
    // process.env itself is never changed.
    assert.equal(process.env.NODE_TOKEN, 'ntk_node_long_lived');
  } finally {
    if (savedNode === undefined) delete process.env.NODE_TOKEN;
    else process.env.NODE_TOKEN = savedNode;
    if (savedRunner === undefined) delete process.env.RUNNER_TOKEN;
    else process.env.RUNNER_TOKEN = savedRunner;
  }

  // The prompt tells the agent how the mediated path works, and only then.
  const section = connectorProxySection(true);
  assert.match(section, /PTECH_CONNECTOR_PROXY_URL/);
  assert.match(section, /never print, echo, log or commit/i);
  assert.equal(connectorProxySection(false), '');
});

test('the node module imports without starting a node', async () => {
  // Reaching this line at all is the proof: the import at the top of this
  // file neither claimed work nor exited the process.
  assert.equal(typeof api, 'function');
  assert.equal(typeof stepSink, 'function');
});

test('canonicalRepo normalizes HTTPS, token-embedded HTTPS, SSH, .git, slash, and case identically', () => {
  assert.equal(
    canonicalRepo('https://x-access-token:ghs_secret@github.com/Malipetek/petekkoleji.com.tr.git/'),
    'github.com/malipetek/petekkoleji.com.tr',
  );
  assert.equal(
    canonicalRepo('git@github.com:petekkoleji/petekkoleji.com.git'),
    'github.com/petekkoleji/petekkoleji.com',
  );
  assert.equal(
    canonicalRepo('https://github.com/PetekKoleji/petekkoleji.com'),
    'github.com/petekkoleji/petekkoleji.com',
  );
  assert.notEqual(
    canonicalRepo('https://github.com/malipetek/petekkoleji.com.tr'),
    canonicalRepo('https://github.com/petekkoleji/petekkoleji.com'),
  );
});

test('an HTTP 413 result is retried once without the diff, preserving cost and branch; other statuses are not retried', async () => {
  const portal = await portalDouble((req) => (req.body.diff ? { status: 413, json: { error: 'too_large' } } : { status: 200, json: {} }));
  try {
    const cfg = config(portal.endpoint);
    const report = { ok: true, summary: 'large', diff: 'x'.repeat(100), diffStat: 'big', costUsd: 0.25, branch: 'ticket-1-run2', verify: { ok: true } };
    const out = await postRunResult(cfg, 77, report, 'rtk_run');
    assert.equal(out.retried, true);
    const calls = portal.seen.filter((r) => r.path === '/node/runs/77/result');
    assert.equal(calls.length, 2);
    assert.equal(calls[1].body.ok, false);
    assert.equal(calls[1].body.summary, 'Report exceeded upload limit; review the saved branch.');
    assert.equal(calls[1].body.diff, '');
    assert.equal(calls[1].body.diffStat, 'Full diff omitted: upload limit.');
    assert.equal(calls[1].body.verify, undefined);
    assert.equal(calls[1].body.costUsd, 0.25);
    assert.equal(calls[1].body.branch, 'ticket-1-run2');
  } finally {
    await portal.close();
  }

  const forbidden = await portalDouble(() => ({ status: 403, json: { error: 'lease_lost' } }));
  try {
    await assert.rejects(postRunResult(config(forbidden.endpoint), 78, { ok: false, summary: 'x', diff: 'large' }), /403/);
    assert.equal(forbidden.seen.length, 1);
  } finally {
    await forbidden.close();
  }
});
