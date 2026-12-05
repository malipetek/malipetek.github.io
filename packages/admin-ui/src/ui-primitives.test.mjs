/*
 * v2 foundation: tokens, state grammar, keyboard/width behaviour, and the
 * server-rendered markup contract of every primitive in ui/.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TOKENS, TOKEN_NAMES, TOKENS_CSS, TYPE, SIZE } from './ui/tokens.js';
import { UI_CSS } from './ui/css.js';
import { resolveState, STATE_MAP } from './ui/state.js';
import { tableKeyAction, clampWidth, readWidth, resizeKey } from './ui/behavior.js';

const src = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

test('tokens: one --ui-* set, host-mapped first, scale and geometry per 06 §7', () => {
  assert.ok(TOKEN_NAMES.every((n) => n.startsWith('--ui-')));
  assert.ok(!/--aw-|!important/.test(TOKENS_CSS));
  assert.deepEqual(Object.values(TYPE), [11, 12, 13, 15, 18]);
  assert.equal(TOKENS['--ui-row-h'], '34px');
  assert.equal(TOKENS['--ui-r-sm'], '4px');
  assert.equal(TOKENS['--ui-r-lg'], '8px');
  assert.equal(TOKENS['--ui-dur'], '120ms');
  assert.equal(TOKENS['--ui-form-max'], '720px');
  assert.match(TOKENS['--ui-bg'], /^var\(--dsw-alias-bg-base, var\(--ui-fb-bg\)\)$/);
  assert.match(TOKENS['--ui-warn'], /--dsw-alias-state-warning-primary, var\(--dsw-alias-state-warn-primary/);
  assert.match(TOKENS['--ui-accent'], /^var\(--dsw-alias-brand-primary, #FF5A1F\)$/);
  assert.match(TOKENS_CSS, /prefers-color-scheme: dark/);
  assert.match(TOKENS_CSS, /prefers-reduced-motion: reduce[\s\S]*--ui-dur: 0ms/);
});

test('primitive CSS uses tokens only', () => {
  const rules = UI_CSS.slice(TOKENS_CSS.length);
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(rules), 'no hex');
  assert.ok(!/font-size:\s*\d/.test(rules), 'no px font sizes');
  assert.ok(!/!important|--aw-/.test(rules));
  assert.match(rules, /@container \(max-width: 720px\)/);
  // every var() the primitives read is a declared token (or a local one they set)
  const used = new Set(rules.match(/var\((--ui-[\w-]+)/g).map((m) => m.slice(4)));
  for (const name of used) assert.ok(TOKEN_NAMES.includes(name) || name === '--ui-tone' || name === '--ui-inspector-w', name);
});

test('state grammar: one tone per state, never a raw enum', () => {
  assert.equal(resolveState('stalled').tone, 'bad');
  assert.equal(resolveState('review').tone, 'warn');
  assert.equal(resolveState('review').label, 'In review');
  assert.equal(resolveState('in_progress').label, 'Running');
  assert.equal(resolveState('in_progress').live, true);
  assert.equal(resolveState('opted_out').label, 'Opted out');
  assert.equal(resolveState('In-Progress').key, 'in_progress');
  assert.deepEqual([resolveState('auto_paused').tone, resolveState('auto_paused').label], ['neutral', 'Auto paused']);
  assert.equal(resolveState(undefined).label, 'Unknown');
  for (const [k, v] of Object.entries(STATE_MAP)) assert.ok(!v.label.includes('_'), k);
});

test('DataTable keys: j/k/arrows clamp, Enter opens, Shift+F10 / ContextMenu open the menu', () => {
  const k = (key, extra = {}) => ({ key, ...extra });
  assert.deepEqual(tableKeyAction(k('j'), -1, 3), { type: 'move', index: 0 });
  assert.deepEqual(tableKeyAction(k('j'), 2, 3), { type: 'move', index: 2 });
  assert.deepEqual(tableKeyAction(k('ArrowUp'), 1, 3), { type: 'move', index: 0 });
  assert.deepEqual(tableKeyAction(k('End'), 0, 3), { type: 'move', index: 2 });
  assert.deepEqual(tableKeyAction(k('Enter'), 1, 3), { type: 'open' });
  assert.equal(tableKeyAction(k('Enter'), -1, 3), null);
  assert.deepEqual(tableKeyAction(k('F10', { shiftKey: true }), 1, 3), { type: 'menu' });
  assert.deepEqual(tableKeyAction(k('ContextMenu'), 1, 3), { type: 'menu' });
  assert.equal(tableKeyAction(k('k', { metaKey: true }), 1, 3), null);
  assert.equal(tableKeyAction(k('x'), 1, 3), null);
});

test('Inspector width: clamped 300–560, persisted, keyboard resizes toward the stage', () => {
  assert.equal(clampWidth(undefined), SIZE.inspector);
  assert.equal(clampWidth(100), 300);
  assert.equal(clampWidth(9999), 560);
  assert.equal(clampWidth('abc'), 380);
  const store = new Map([['w', '420']]);
  const s = { getItem: (key) => store.get(key) ?? null };
  assert.equal(readWidth(s, 'w'), 420);
  assert.equal(readWidth(s, 'missing'), 380);
  assert.equal(readWidth({ getItem() { throw new Error('blocked'); } }, 'w'), 380);
  assert.equal(resizeKey('ArrowLeft', 380), 396);
  assert.equal(resizeKey('ArrowRight', 380), 364);
  assert.equal(resizeKey('Home', 380), 300);
  assert.equal(resizeKey('End', 380), 560);
  assert.equal(resizeKey('a', 380), null);
});

// —— server-rendered markup ——
const { build } = await import(pathToFileURL(createRequire(require.resolve('astro/package.json')).resolve('esbuild')));
const dir = await mkdtemp(path.join(os.tmpdir(), 'ui-primitives-'));
const entry = `
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as UI from './ui/index.js';
import * as Legacy from './ui.jsx';
import * as Pkg from './index.js';
const h = React.createElement;
export const r = (el) => renderToStaticMarkup(el);
export { UI, Legacy, h };
export const pkgExports = Object.keys(Pkg);
`;
await build({ stdin: { contents: entry, resolveDir: src, loader: 'jsx' }, outfile: path.join(dir, 'ui.mjs'), bundle: true, platform: 'node', format: 'esm', jsx: 'automatic', external: ['react', 'react-dom/server', 'three'], write: true, logLevel: 'error' });
let code = await readFile(path.join(dir, 'ui.mjs'), 'utf8');
for (const mod of ['react', 'react/jsx-runtime', 'react-dom/server']) code = code.replaceAll(JSON.stringify(mod), JSON.stringify(pathToFileURL(require.resolve(mod)).href));
await writeFile(path.join(dir, 'ui.mjs'), code);
const { r, UI, Legacy, h, pkgExports } = await import(pathToFileURL(path.join(dir, 'ui.mjs')));

test('ui/index.js re-exports every legacy primitive unchanged', () => {
  for (const name of Object.keys(Legacy)) assert.equal(UI[name], Legacy[name], name);
  for (const name of ['StateIndicator', 'MetaChip', 'DataTable', 'Inspector', 'ContextBar', 'SaveBar', 'Shell', 'FormPane', 'UiStyles']) assert.equal(typeof UI[name], 'function', name);
});

test('package index exports the natively mountable views', () => {
  for (const name of ['AdminApp', 'ProjectPage', 'ClientPage', 'TicketPage', 'TicketSidePanel', 'BoardView', 'ListView', 'InboxView', 'FleetView', 'ClientsView', 'SettingsView', 'MarketingView', 'SeoView']) assert.ok(pkgExports.includes(name), name);
});

test('legacy primary Button carries data-primary; others do not', () => {
  assert.match(r(h(UI.Button, { kind: 'primary' }, 'Go')), /data-primary="true"/);
  assert.doesNotMatch(r(h(UI.Button, {}, 'Go')), /data-primary/);
});

test('StateIndicator: dot + label, tone and state attributes, live pulse flag', () => {
  const html = r(h(UI.StateIndicator, { state: 'stalled' }));
  assert.match(html, /class="ui-state" data-state="stalled" data-tone="bad"/);
  assert.match(html, /<span class="ui-state__dot" aria-hidden="true"><\/span><span class="ui-state__label">Stalled<\/span>/);
  assert.match(r(h(UI.StateIndicator, { state: 'running' })), /data-live=""/);
  assert.match(r(h(UI.StateIndicator, { state: 'review', dotOnly: true })), /title="In review"[\s\S]*class="ui-sr">In review/);
  assert.doesNotMatch(r(h(UI.StateIndicator, { state: 'opted_out' })), />opted_out</);
});

test('MetaChip is monochrome: no tone attribute is ever rendered', () => {
  const html = r(h(UI.MetaChip, { mono: true, tone: 'bad' }, 'P1'));
  assert.equal(html, '<span class="ui-chip ui-chip--mono">P1</span>');
});

const rows = [{ id: 'a', title: 'First', cost: 3 }, { id: 'b', title: 'Second', cost: 12 }];
const columns = [{ key: 'title', header: 'Title' }, { key: 'state', header: 'State', render: () => h(UI.StateIndicator, { state: 'review' }) }, { key: 'cost', header: 'Cost', numeric: true }];

test('DataTable ready: grid role, roving tab stop on the selected row, numeric fit columns, stack labels', () => {
  const html = r(h(UI.DataTable, { label: 'Tickets', columns, rows, selected: 'b' }));
  assert.match(html, /<table class="ui-table" role="grid" aria-label="Tickets" aria-rowcount="3">/);
  assert.match(html, /<th scope="col" data-numeric="" data-fit="">Cost<\/th>/);
  assert.match(html, /data-key="a" class="ui-row" aria-selected="false" aria-rowindex="2" tabindex="-1"/);
  assert.match(html, /data-key="b" class="ui-row" aria-selected="true" aria-rowindex="3" tabindex="0"/);
  assert.match(html, /<td data-label="Cost" data-numeric="" data-fit="">12<\/td>/);
  assert.match(html, /^<div class="ui-table-wrap">/);
  // no selection: the first row is the tab stop
  assert.match(r(h(UI.DataTable, { label: 'T', columns, rows })), /data-key="a"[^>]*tabindex="0"/);
});

test('DataTable loading / empty / error states', () => {
  const loading = r(h(UI.DataTable, { label: 'Tickets', columns, rows: [], state: 'loading', skeletonRows: 2 }));
  assert.match(loading, /aria-busy="true"/);
  assert.equal((loading.match(/ui-row--skeleton/g) || []).length, 2);
  assert.match(loading, /role="status">Loading…/);
  const empty = r(h(UI.DataTable, { label: 'Tickets', columns, rows: [], empty: { title: 'No tickets', hint: 'All caught up.' } }));
  assert.match(empty, /role="status"><strong>No tickets<\/strong>All caught up\./);
  const error = r(h(UI.DataTable, { label: 'Tickets', columns, rows, error: new Error('offline'), onRetry: () => {} }));
  assert.match(error, /role="alert"><strong>Could not load tickets<\/strong>offline/);
  assert.match(error, />Retry<\/button>/);
});

test('Inspector: labelled complementary pane, resizable separator with value range, close button', () => {
  const html = r(h(UI.Inspector, { title: 'Ticket #27', onClose: () => {} }, 'Body'));
  assert.match(html, /<aside class="ui-inspector" aria-label="Ticket #27" style="--ui-inspector-w:380px">/);
  assert.match(html, /role="separator" aria-orientation="vertical" aria-label="Resize Ticket #27" aria-valuenow="380" aria-valuemin="300" aria-valuemax="560" tabindex="0"/);
  assert.match(html, /aria-label="Close Ticket #27"/);
  assert.match(html, /<div class="ui-inspector__body">Body<\/div>/);
  assert.doesNotMatch(r(h(UI.Inspector, { title: 'X', resizable: false })), /separator/);
});

test('ContextBar: exactly one data-primary, state, overflow trigger', () => {
  const html = r(h(UI.ContextBar, { title: 'Inbox', state: 'review', primary: { label: 'Mark done' }, actions: h(UI.Button, { size: 'sm' }, 'Run again'), overflow: [{ label: 'Archive', run() {} }], back: { label: 'Back to work' } }));
  assert.equal((html.match(/data-primary="true"/g) || []).length, 1);
  assert.match(html, /<h1 class="ui-contextbar__title">Inbox<\/h1>/);
  assert.match(html, /data-tone="warn"/);
  assert.match(html, /aria-haspopup="menu"/);
  assert.match(html, /aria-label="Back to work"/);
});

test('FilterBar: a labelled toolbar row that replaces the legacy .aw-toolbar', () => {
  const html = r(h(UI.FilterBar, { label: 'Filters' }, h('input', { className: 'aw-search', type: 'search' })));
  assert.match(html, /^<div class="ui-filterbar" role="toolbar" aria-label="Filters">/);
  assert.doesNotMatch(html, /aw-toolbar\b/);
  assert.match(UI_CSS, /\.ui-filterbar \.aw-search \{/);
  assert.equal(UI.Toolbar, undefined, 'the legacy Toolbar is gone');
});

test('Menu: the one role=menu; link items open in a new tab and say so', () => {
  const html = r(h(UI.Menu, { label: 'Project actions', onClose() {}, items: [{ label: 'Edit project', run() {} }, { label: 'Open live site', href: 'https://example.test' }, null] }));
  assert.equal((html.match(/role="menu"/g) || []).length, 1);
  assert.equal((html.match(/role="menuitem"/g) || []).length, 2);
  assert.match(html, /Open live site<span aria-hidden="true"> ↗<\/span><span class="aw-sr"> \(opens in a new tab\)<\/span>/);
  assert.equal(UI.Menu, Legacy.Menu);
});

test('Icon covers the glyphs feature views used to draw locally', () => {
  for (const name of ['pause', 'branch', 'globe', 'file']) {
    const html = r(h(UI.Icon, { name }));
    assert.doesNotMatch(html, /d="M8 6h12M8 12h12/, `${name} falls back to the list glyph`);
  }
  assert.match(r(h(UI.Icon, { name: 'pause', size: 13 })), /stroke-width="2.2"[\s\S]*d="M9 5v14M15 5v14"/);
});

test('SaveBar: hidden when clean, primary save + discard when dirty, error text', () => {
  assert.equal(r(h(UI.SaveBar, { dirty: false })), '');
  const dirty = r(h(UI.SaveBar, { dirty: true, onSave() {}, onDiscard() {} }));
  assert.match(dirty, /role="region" aria-label="Unsaved changes"/);
  assert.match(dirty, /data-primary="true"[^>]*>Save changes</);
  assert.match(dirty, />Discard</);
  assert.match(r(h(UI.SaveBar, { error: 'Network down', onSave() {} })), /data-error="">Network down/);
  assert.match(r(h(UI.SaveBar, { dirty: true, saving: true, onSave() {} })), /aria-busy="true"[^>]*>Saving…</);
});

test('FormPane caps width via the ui-form class', () => {
  assert.equal(r(h(UI.FormPane, null, 'x')), '<div class="ui-form">x</div>');
});

test('Shell: embedded renders only the stage; standalone adds sidebar + status bar', () => {
  const embedded = r(h(UI.Shell, { hostMode: 'embedded', sidebar: 'NAV', statusBar: 'STATUS' }, 'STAGE'));
  assert.match(embedded, /class="ui ui-shell" data-host="embedded"/);
  assert.match(embedded, /<style data-ui-styles="v2">/);
  assert.doesNotMatch(embedded.replace(/<style[\s\S]*?<\/style>/, ''), /NAV|STATUS|ui-shell__sidebar|<main/);
  assert.match(embedded, /<div class="ui-shell__stage">STAGE<\/div>/);
  const standalone = r(h(UI.Shell, { hostMode: 'standalone', sidebar: 'NAV', statusBar: 'STATUS', theme: 'dark' }, 'STAGE'));
  assert.match(standalone, /data-host="standalone" data-theme="dark"/);
  assert.match(standalone, /<nav class="ui-shell__sidebar" aria-label="Admin">NAV<\/nav><main class="ui-shell__stage">STAGE<\/main>/);
  assert.match(standalone, /<footer class="ui-shell__status">STATUS<\/footer>/);
  assert.match(r(h(UI.Shell, { hostMode: 'bogus' })), /data-host="standalone"/);
});
