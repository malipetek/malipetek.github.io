// node --test fleet/models.test.mjs
//
// Per-node model discovery and `overrides.models`: what each executor offers,
// how an admin's choice is applied, and how a bad choice fails safe.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { applyModelOverride, cleanModelOverrides, knownModels } from './executors.mjs';
import { executorCatalog, health, MODELS_BUDGET_CHARS } from './health.mjs';

test('knownModels: config declaration wins, then known defaults', () => {
  assert.deepEqual(knownModels('dsh-go', { provider: 'opencode-go', model: 'deepseek-v4.1-flash' }), {
    models: ['opencode-go/deepseek-v4.1-flash'],
    source: 'config',
  });
  assert.deepEqual(knownModels('dsh-claude', { model: 'opus' }), { models: ['opus'], source: 'known' });
  assert.deepEqual(knownModels('dsh-devin', {}), { models: ['swe-2-high'], source: 'known' });
  assert.deepEqual(knownModels('claude', { model: 'claude-opus-4-5' }), { models: ['claude-opus-4-5'], source: 'config' });
  assert.deepEqual(knownModels('devin', {}), { models: [], source: 'none' });
  // A declared catalog is authoritative, whatever the defaults say.
  assert.deepEqual(knownModels('claude', { model: 'x', models: ['a/b', { id: 'c/d' }, 'bad id!', 'a/b'] }), {
    models: ['a/b', 'c/d'],
    source: 'config',
  });
});

test('applyModelOverride: each executor shape', () => {
  // Plain CLIs and the standalone devin ACP take a bare model id; an open
  // catalog (the executor cannot enumerate) accepts any well-formed id.
  for (const name of ['claude', 'opencode', 'devin']) {
    const r = applyModelOverride(name, { bin: 'x' }, 'some-model-1', { models: [], open: true });
    assert.equal(r.applied, true);
    assert.equal(r.config.model, 'some-model-1');
  }
  // dsh-* ACP agents take the model into their overlay config.
  const dshClaude = applyModelOverride('dsh-claude', { model: 'opus' }, 'claude-opus-4-5', { models: ['claude-opus-4-5'] });
  assert.equal(dshClaude.applied, true);
  assert.equal(dshClaude.config.model, 'claude-opus-4-5');
  // dsh native: provider/model splits both; a bare id keeps the provider.
  const ex = { provider: 'opencode-go', model: 'deepseek-v4.1-flash' };
  const catalog = { models: ['opencode-go/deepseek-v4.1-flash', 'deepseek-official/deepseek-flash'] };
  const pair = applyModelOverride('dsh-go', ex, 'deepseek-official/deepseek-flash', catalog);
  assert.deepEqual([pair.config.provider, pair.config.model], ['deepseek-official', 'deepseek-flash']);
  const bare = applyModelOverride('dsh-go', ex, 'deepseek-v4.1-flash', { models: ['opencode-go/deepseek-v4.1-flash'] });
  assert.equal(bare.applied, true);
  assert.equal(bare.config.provider, 'opencode-go');
  assert.equal(bare.config.model, 'deepseek-v4.1-flash');
});

test('applyModelOverride: bad or unoffered choices keep the configured model', () => {
  const ex = { provider: 'opencode-go', model: 'deepseek-v4.1-flash' };
  // A closed catalog rejects ids it does not list.
  const other = applyModelOverride('dsh-go', ex, 'deepseek-official/deepseek-flash', { models: ['opencode-go/deepseek-v4.1-flash'] });
  assert.equal(other.applied, false);
  assert.equal(other.reason, 'not-offered');
  assert.equal(other.config, ex);
  // Malformed ids never apply, open catalog or not.
  for (const bad of ['', 'has space', 'semi;colon', 'x'.repeat(130), 42, 'foo/', 'a//b', '/a', 'a/b/']) {
    const r = applyModelOverride('claude', {}, bad, { models: [], open: true });
    assert.equal(r.applied, false, JSON.stringify(bad));
    assert.equal(r.reason, 'invalid');
  }
  const r = applyModelOverride('claude', {}, 'not-in-list', { models: ['opus'] });
  assert.equal(r.applied, false);
  assert.equal(r.reason, 'not-offered');
});

test('cleanModelOverrides: only known executors and model-shaped ids survive', () => {
  assert.deepEqual(cleanModelOverrides(null), {});
  assert.deepEqual(cleanModelOverrides('x'), {});
  assert.deepEqual(cleanModelOverrides(['claude']), {});
  assert.deepEqual(
    cleanModelOverrides({ claude: 'opus', madeup: 'x', 'dsh-go': 'opencode-go/x', devin: 'bad id', opencode: 'a//b' }),
    { claude: 'opus', 'dsh-go': 'opencode-go/x' },
  );
});

/** A fake executor binary: answers --version and `models` from a script. */
function fakeBin(dir, name, { version = 'fake 1.0', models = null } = {}) {
  const file = join(dir, name);
  const lines = [`#!/bin/sh`, `case "$1" in`, `  --version) echo "${version}" ;;`];
  if (models) lines.push(`  models) printf '${models.map((m) => `${m}\\n`).join('')}' ;;`);
  lines.push(`esac`);
  writeFileSync(file, lines.join('\n') + '\n');
  chmodSync(file, 0o755);
  return file;
}

test('executorCatalog: declared list wins, opencode probes its CLI, rest fall back', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-models-'));
  const oc = fakeBin(dir, 'oc', { models: ['prov/a', 'prov/b', 'junk line'] });
  const missing = join(dir, 'missing-bin');

  // The CLI probe lists real provider/model ids; junk lines are dropped.
  const cli = await executorCatalog('opencode', { bin: oc });
  assert.equal(cli.source, 'cli');
  assert.equal(cli.open, false);
  assert.deepEqual(cli.models, ['prov/a', 'prov/b']);

  // A declared config list is authoritative — the probe is not consulted.
  const declared = await executorCatalog('opencode', { bin: oc, models: ['only/this'] });
  assert.deepEqual(declared, { models: ['only/this'], source: 'config', open: false });

  // A missing or failing binary falls back to config/known, marked open.
  const fallback = await executorCatalog('opencode', { bin: missing, model: 'opencode/x' });
  assert.deepEqual(fallback, { models: ['opencode/x'], source: 'config', open: true });
  assert.deepEqual(await executorCatalog('claude', { bin: missing, model: 'claude-y' }), {
    models: ['claude-y'],
    source: 'config',
    open: true,
  });
});

test('health: executors report model, models and the effective override', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-health-'));
  const claude = fakeBin(dir, 'claude', { version: 'claude 2.0' });
  const oc = fakeBin(dir, 'opencode', { models: ['prov/a', 'prov/b'] });
  const config = {
    worktreeRoot: dir,
    watch: [],
    executors: {
      claude: { bin: claude, model: 'claude-opus-4-5' },
      opencode: { bin: oc, model: 'prov/a' },
      'dsh-go': { bin: join(dir, 'no-dsh'), provider: 'opencode-go', model: 'deepseek-v4.1-flash', models: ['opencode-go/deepseek-v4.1-flash'] },
    },
  };
  const state = { startedAt: Date.now(), lastError: null, version: 'test', modelOverrides: { claude: 'claude-sonnet-4-5', 'dsh-go': 'opencode-go/other-model', opencode: 'not-offered/x' } };
  const report = await health(config, state);

  // claude cannot enumerate its models: the override applies (open catalog)
  // and the report says the list is not exhaustive.
  assert.equal(report.executors.claude.model, 'claude-sonnet-4-5');
  assert.equal(report.executors.claude.ok, true);
  assert.equal(report.executors.claude.version, 'claude 2.0');
  assert.deepEqual(report.executors.claude.models, ['claude-opus-4-5']);
  assert.equal(report.executors.claude.modelsSource, 'config');
  assert.equal(report.executors.claude.modelsOpen, true);
  assert.equal(report.executors.claude.modelOverride, undefined);

  // dsh native reports provider/model; a declared closed catalog rejects an
  // unlisted pair and keeps the configured default, saying so.
  assert.equal(report.executors['dsh-go'].model, 'opencode-go/deepseek-v4.1-flash');
  assert.equal(report.executors['dsh-go'].provider, 'opencode-go');
  assert.equal(report.executors['dsh-go'].modelsOpen, undefined);
  assert.deepEqual(report.executors['dsh-go'].modelOverride, { requested: 'opencode-go/other-model', applied: false, reason: 'not-offered' });

  // opencode's catalog came from its CLI; the bad pick kept the config model.
  assert.deepEqual(report.executors.opencode.models, ['prov/a', 'prov/b']);
  assert.equal(report.executors.opencode.modelsSource, 'cli');
  assert.equal(report.executors.opencode.model, 'prov/a');
  assert.equal(report.executors.opencode.modelOverride.applied, false);

  // No overrides: the configured model is reported and nothing is rejected.
  const plain = await health(config, { ...state, modelOverrides: undefined });
  assert.equal(plain.executors.claude.model, 'claude-opus-4-5');
  assert.equal(plain.executors.claude.modelOverride, undefined);
});

test('health: serialized model lists stay under the aggregate budget', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-budget-'));
  // A chatty CLI catalog (~7 KB serialized) would push the report over the
  // Worker's cap on its own; the node trims it before sending.
  const many = Array.from({ length: 200 }, (_, i) => `prov/${'m'.repeat(28)}-${i}`);
  const oc = fakeBin(dir, 'opencode', { models: many });
  const claude = fakeBin(dir, 'claude');
  const config = {
    worktreeRoot: dir,
    watch: [],
    executors: {
      claude: { bin: claude, model: 'claude-y' },
      opencode: { bin: oc, model: many[0] },
    },
  };
  const report = await health(config, { startedAt: Date.now(), lastError: null, version: 'test' });

  const used = Object.values(report.executors).reduce((n, e) => n + JSON.stringify(e.models ?? []).length, 0);
  assert.ok(used <= MODELS_BUDGET_CHARS, `models lists use ${used} chars`);
  // The big list gave way; the small one is untouched, and nothing else moved.
  assert.ok(report.executors.opencode.models.length < many.length);
  assert.equal(report.executors.opencode.modelsTotal, many.length);
  assert.equal(report.executors.opencode.model, many[0]);
  assert.deepEqual(report.executors.claude.models, ['claude-y']);
  assert.equal(report.executors.claude.modelsTotal, undefined);
});
