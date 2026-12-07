/**
 * Tests for the client half (`client.js`) of `@malipetek/dsh-external-agents`.
 *
 * Loads the browser bundle directly under Node by providing a minimal
 * `window.__ModuleLoader__` shim, then verifies:
 *  - conversation event registration and disposal
 *  - native tool classification (bash, read, edit + diffs, write, grep, glob, web, generic)
 *  - `SimplePartialArguments` contract required by `dsh-client-ui-tool` & `dsh-client-ui-chat`
 *  - `anchorSeq` ordering inside the Turn Process disclosure (above the response, never in it)
 *  - live vs settled node shapes and turn-close auto-settlement
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const clientSource = readFileSync(join(here, '..', 'client.js'), 'utf8');

function loadClientModule() {
  let registered = null;
  const fakeWindow = {
    __ModuleLoader__: {
      load(spec) {
        registered = spec;
      },
    },
  };
  new Function('window', clientSource)(fakeWindow);
  assert.ok(registered, 'client.js calls window.__ModuleLoader__.load');
  assert.equal(registered.id, '@malipetek/dsh-external-agents');
  return registered.factory();
}

test('client plugin registers its conversation event definition and cleans up on dispose', () => {
  const mod = loadClientModule();
  assert.deepEqual(mod.inject, ['uiConversation']);

  let registeredDef = null;
  let disposed = false;
  const cleanups = [];
  const ctx = {
    uiConversation: {
      events: {
        register(def) {
          registeredDef = def;
          return () => { disposed = true; };
        },
      },
    },
    effect(fn) {
      cleanups.push(fn());
    },
  };

  mod.apply(ctx);
  assert.ok(registeredDef, 'event definition registered');
  assert.equal(registeredDef.kind, 'external-agents-tool');
  assert.equal(registeredDef.target, 'chat');
  assert.equal(typeof registeredDef.match['plugin:dsh-external-agents/tool'], 'function');

  for (const fn of cleanups) fn();
  assert.equal(disposed, true);
});

test('normalizeExternalTool maps ACP tools onto native DSH tool cards', () => {
  const { normalizeExternalTool } = loadClientModule()._internals;

  // Bash / Terminal: always sets non-empty description so DSH renders the terminal card.
  const bash = normalizeExternalTool({
    title: 'Terminal',
    kind: 'execute',
    rawInput: { command: 'cd /repo && ls -la' },
  });
  assert.equal(bash.name, 'bash');
  assert.equal(bash.args.command, 'cd /repo && ls -la');
  assert.equal(bash.args.description, 'cd /repo && ls -la');

  // Read file: sets file_path and meta.path for clickable path & file context menu.
  const read = normalizeExternalTool({
    title: 'Read /repo/README.md',
    kind: 'read',
    rawInput: { file_path: '/repo/README.md' },
  });
  assert.equal(read.name, 'read');
  assert.equal(read.args.file_path, '/repo/README.md');
  assert.equal(read.meta.path, '/repo/README.md');

  // Edit file: synthesizes diff card metadata from old_string / new_string.
  const edit = normalizeExternalTool({
    title: 'Edit src/app.js',
    kind: 'edit',
    rawInput: { file_path: '/repo/src/app.js', old_string: 'a', new_string: 'b' },
  });
  assert.equal(edit.name, 'edit');
  assert.equal(edit.args.file_path, '/repo/src/app.js');
  assert.deepEqual(edit.meta.diffs, [{ path: '/repo/src/app.js', oldText: 'a', newText: 'b' }]);

  // Write file
  const write = normalizeExternalTool({
    title: 'Write src/new.ts',
    rawInput: { file_path: '/repo/src/new.ts', content: 'export const x = 1;' },
  });
  assert.equal(write.name, 'write');
  assert.equal(write.args.file_path, '/repo/src/new.ts');

  // Grep & Glob
  const grep = normalizeExternalTool({ title: 'Grep', kind: 'search', rawInput: { pattern: 'TODO', path: 'src' } });
  assert.equal(grep.name, 'grep');
  assert.equal(grep.args.pattern, 'TODO');

  const glob = normalizeExternalTool({ title: 'Glob', rawInput: { pattern: '**/*.ts' } });
  assert.equal(glob.name, 'glob');
  assert.equal(glob.args.pattern, '**/*.ts');

  // Web fetch & Web search
  const fetch = normalizeExternalTool({ title: 'WebFetch', kind: 'fetch', rawInput: { url: 'https://example.com' } });
  assert.equal(fetch.name, 'web_fetch');
  assert.equal(fetch.args.url, 'https://example.com');

  const webSearch = normalizeExternalTool({ title: 'WebSearch', rawInput: { query: 'dsh acp' } });
  assert.equal(webSearch.name, 'web_search');
  assert.equal(webSearch.args.query, 'dsh acp');

  // Generic MCP tool
  const mcp = normalizeExternalTool({ title: 'delegate', rawInput: { task: 'check tests', tier: 'fast' } });
  assert.equal(mcp.name, 'delegate');
  assert.deepEqual(mcp.args, { task: 'check tests', tier: 'fast' });
});

test('SimplePartialArguments satisfies every method read by DSH tool and chat UIs', () => {
  const { SimplePartialArguments } = loadClientModule()._internals;
  const args = SimplePartialArguments.fromObject({ file_path: '/repo/README.md', count: 3 });
  assert.equal(args.isSealed, true);
  assert.equal(args.invalid, false);
  assert.equal(args.closed(), true);
  assert.deepEqual(args.keys(), ['file_path', 'count']);
  assert.equal(args.has('file_path'), true);
  assert.equal(args.has('missing'), false);
  assert.equal(args.complete('file_path'), true);
  assert.equal(args.text('file_path'), '/repo/README.md');
  assert.equal(args.text('count'), undefined);
  assert.equal(args.value('count'), 3);
  assert.equal(args.textPrefix('file_path', 5), '/repo');
  assert.equal(args.stringLength('file_path'), 15);
  assert.equal(args.stringExceeds('file_path', 10), true);
  assert.equal(args.stringExceeds('file_path', 20), false);
  assert.equal(args.refresh(), false);
  assert.equal(args.settle(), args);
});

test('buildViewNode places settled tool calls strictly between turn-process and assistant answer', () => {
  const { externalToolDefinition } = loadClientModule()._internals;

  // Live turn: anchorSeq is raw seq, root is running (`phase: 'start'`).
  const openTurn = { turn: 5, status: 'open', start: { seq: 100 }, steps: [], data: new Map() };
  const openLoc = { kind: 'step', turn: openTurn, step: { step: 1 } };
  const startMatch = {
    event: {
      type: 'plugin:dsh-external-agents/tool',
      seq: 102,
      time: 1000,
      data: { callId: 't1', phase: 'start', status: 'in_progress', kind: 'execute', title: 'Bash', rawInput: { command: 'ls' } },
    },
    role: 'start',
    location: openLoc,
  };
  const liveState = externalToolDefinition.start({}, startMatch);
  const liveNode = externalToolDefinition.buildViewNode({
    key: 'external-agents-tool:t1',
    id: 't1',
    state: liveState,
    start: startMatch,
    matches: [startMatch],
  });
  assert.equal(liveNode.kind, 'tool-call');
  assert.equal(liveNode.anchorSeq, 102);
  assert.equal(liveNode.data.root.phase, 'start');
  assert.equal(liveNode.data.root.name, 'bash');

  // Settled turn: turn-process sits at 106 - 0.1 = 105.9; answer sits at 106.
  const turnData = new Map([['turn-process', { controlAnchorSeq: 106, answerAnchorSeq: 106, processStartSeq: 100 }]]);
  const closedTurn = {
    turn: 5,
    status: 'closed',
    start: { seq: 100 },
    end: { seq: 108, data: { reason: { kind: 'stop' } } },
    steps: [{ step: 1, data: new Map([['assistant-step', { finalNode: { seq: 106 } }]]) }],
    data: turnData,
  };
  const closedLoc = { kind: 'step', turn: closedTurn, step: { step: 1 } };

  const match1 = { ...startMatch, location: closedLoc };
  const match2 = {
    event: {
      type: 'plugin:dsh-external-agents/tool',
      seq: 104,
      time: 1500,
      data: { callId: 't2', phase: 'result', status: 'completed', kind: 'read', title: 'Read README.md', rawInput: { file_path: '/repo/README.md' }, output: '# Hello' },
    },
    role: 'start',
    location: closedLoc,
  };

  // Even though t1 never got a separate result event, closing the turn auto-settles it.
  const settledNode1 = externalToolDefinition.buildViewNode({
    key: 'external-agents-tool:t1',
    id: 't1',
    state: liveState,
    start: match1,
    matches: [match1],
  });
  const settledNode2 = externalToolDefinition.buildViewNode({
    key: 'external-agents-tool:t2',
    id: 't2',
    state: externalToolDefinition.start({}, match2),
    start: match2,
    matches: [match2],
  });

  const turnProcessSeq = 106 - 0.1;
  assert.equal(settledNode1.data.root.kind, 'tool-result', 'auto-settled on turn close');
  assert.equal(settledNode2.data.root.kind, 'tool-result');
  assert.equal(settledNode2.data.root.content[0].text, '# Hello');
  assert.ok(settledNode1.anchorSeq > turnProcessSeq, `tool 1 (${settledNode1.anchorSeq}) after turn-process (${turnProcessSeq})`);
  assert.ok(settledNode2.anchorSeq > settledNode1.anchorSeq, 'chronological order preserved');
  assert.ok(settledNode2.anchorSeq < 106, `tool 2 (${settledNode2.anchorSeq}) before answer (106)`);
  assert.ok(settledNode1.anchorSeq >= 100, 'inside turn process window (>= processStartSeq)');
});
