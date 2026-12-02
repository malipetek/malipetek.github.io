/*
 * Fixture tests for scripts/ui-conformance.mjs (gates A1–A9, baseline ratchet).
 * Fixtures: scripts/fixtures/ui-conformance/{clean,dirty}.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanSource, scanTree, compare, buildBaseline, tally, PORTAL_ROOT } from '../../../scripts/ui-conformance.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const script = path.join(repo, 'scripts/ui-conformance.mjs');
const fixtures = path.join(repo, 'scripts/fixtures/ui-conformance');
const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
const gates = (vs) => [...new Set(vs.map((v) => v.gate))].sort();

test('clean fixture passes with no baseline at all', () => {
  const { violations } = scanTree(path.join(fixtures, 'clean'));
  assert.deepEqual(violations, []);
  const r = run('--root', path.join(fixtures, 'clean'), '--baseline', path.join(os.tmpdir(), 'ui-check-none.json'));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /passed/);
});

test('dirty fixture trips every gate and exits 1 with file:line', () => {
  const { violations } = scanTree(path.join(fixtures, 'dirty'));
  assert.deepEqual(gates(violations), ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9']);
  const r = run('--root', path.join(fixtures, 'dirty'), '--baseline', path.join(os.tmpdir(), 'ui-check-none.json'));
  assert.equal(r.status, 1);
  assert.match(r.stdout, /a1-style\.jsx:1\s+A1/);
  assert.match(r.stdout, /a6-modal\.jsx:1\s+A6/);
  assert.match(r.stdout, /a8-select\.jsx:1\s+A8/);
  assert.match(r.stdout, /a9-dialog\.jsx:1\s+A9/);
  assert.match(r.stdout, /ui\/legacy\.js:1\s+A2/);
  assert.match(r.stdout, /FAILED/);
});

test('each dirty file trips exactly its own gate', () => {
  const by = tally(scanTree(path.join(fixtures, 'dirty')).violations);
  const own = { 'a1-style.jsx': 'A1', 'a2-tokens.js': 'A2', 'a3-literals.js': 'A3', 'a3-svg.jsx': 'A3', 'a4-layout.jsx': 'A4', 'a5-bypass.jsx': 'A5', 'a6-modal.jsx': 'A6', 'a7-leak.jsx': 'A7', 'a8-select.jsx': 'A8', 'a9-dialog.jsx': 'A9', 'ui/legacy.js': 'A2' };
  for (const [file, gate] of Object.entries(own)) {
    const hit = Object.keys(by).filter((g) => by[g][file]);
    assert.deepEqual(hit, [gate], `${file} → ${hit}`);
  }
  assert.equal(by.A2['a2-tokens.js'], 3);
  assert.equal(by.A3['a3-literals.js'], 4); // two colours, !important, font-size
  assert.equal(by.A5['a5-bypass.jsx'], 4); // local skeleton, toolbar, table, menu
  assert.equal(by.A7['a7-leak.jsx'], 3); // label prop, text node, build hash
});

test('baseline tolerates today, fails on a seeded violation, reports improvement', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ui-check-'));
  cpSync(path.join(fixtures, 'dirty'), dir, { recursive: true });
  const baseline = path.join(dir, '..', `${path.basename(dir)}-baseline.json`);
  assert.equal(run('--root', dir, '--baseline', baseline, '--update-baseline').status, 0);
  assert.equal(run('--root', dir, '--baseline', baseline).status, 0);

  // Seed one new violation in an already-tolerated file: one over → fail.
  const f = path.join(dir, 'a4-layout.jsx');
  writeFileSync(f, `${readFileSync(f, 'utf8')}export const Z = () => <p style={{ padding: 4 }} />;\n`);
  const r = run('--root', dir, '--baseline', baseline);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /A4 a4-layout\.jsx: 2 found, 1 tolerated/);
  assert.match(r.stdout, /1 new violation/);

  // A brand-new file tolerates nothing.
  writeFileSync(f, readFileSync(path.join(fixtures, 'dirty/a4-layout.jsx'), 'utf8'));
  writeFileSync(path.join(dir, 'new-view.jsx'), 'export const N = () => <table />;\n');
  assert.equal(run('--root', dir, '--baseline', baseline).status, 1);

  // Removing an offender passes and asks to shrink the baseline.
  writeFileSync(path.join(dir, 'new-view.jsx'), 'export const N = () => null;\n');
  writeFileSync(path.join(dir, 'a6-modal.jsx'), 'export const D = () => null;\n');
  const ok = run('--root', dir, '--baseline', baseline);
  assert.equal(ok.status, 0, ok.stdout);
  assert.match(ok.stdout, /improved/);
});

test('the real tree passes against the checked-in baseline', () => {
  const r = run();
  assert.equal(r.status, 0, r.stdout);
  assert.ok(r.stdout.includes('src/components/portal'), 'the default run also scans the portal root');
  const { violations } = scanTree();
  assert.equal(violations.filter((v) => v.file.startsWith('ui/')).length, 0, 'ui/ must be fully conformant');
});

test('A3 ignores ticket refs and hash links; flags real colours', () => {
  const vs = scanSource('v.jsx', `const a = 'Ticket #27 and #123'; const h = <a href="#add">x</a>; const c = { color: '#fff' }; const d = 'rgb: #000';`);
  assert.deepEqual(vs.map((v) => v.match), ['#fff', '#000']);
});

test('A6 accepts create/confirm kinds only', () => {
  assert.equal(scanSource('v.jsx', '<Modal kind="confirm" onClose={() => x}>y</Modal>').length, 0);
  assert.equal(scanSource('v.jsx', "<Modal kind={'create'} />").length, 0);
  assert.equal(scanSource('v.jsx', '<Modal kind="inspect" />')[0].gate, 'A6');
});

test('A7 ignores enum comparisons and comments; flags rendered enums', () => {
  assert.equal(scanSource('v.jsx', "const x = s === 'in_progress' ? <b>Running</b> : null; // opted_out\n/* auto_paused */").length, 0);
  assert.equal(scanSource('v.jsx', '<td>in_progress</td>')[0].gate, 'A7');
});

test('A8 flags growing lists in a native <select>; passes fixed sets', () => {
  const a8 = (code) => scanSource('v.jsx', code).filter((v) => v.gate === 'A8');
  // options mapped over data that can grow
  assert.equal(a8('<select>{data.projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select>').length, 1);
  assert.equal(a8('<select value={r} onChange={pick}>{sortedRuns(runs).map((run) => <option key={run.id}>Run #{run.id}</option>)}</select>').length, 1);
  assert.equal(a8('<select>{hosts.map((h) => <option key={h}>{h}</option>)}</select>').length, 1);
  // fixed sets: ALL_CAPS constants (filtered too), Object.entries(ALL_CAPS), fixed-enum helpers, literal options
  assert.equal(a8('<select>{LOCALES.map((l) => <option key={l.code} value={l.code}>{l.english}</option>)}</select>').length, 0);
  assert.equal(a8("<select>{STATUSES.filter((s) => s !== 'x').map((s) => <option key={s}>{s}</option>)}</select>").length, 0);
  assert.equal(a8('<select>{Object.entries(PRIORITIES).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>').length, 0);
  assert.equal(a8('<select>{agentOptions(x).map((a) => <option key={a.value} value={a.value}>{a.label}</option>)}</select>').length, 0);
  assert.equal(a8('<select><option value="a">A</option><option value="b">B</option></select>').length, 0);
  // the same map outside a <select> is not this gate's business
  assert.equal(a8('const names = data.projects.map((p) => p.name);').length, 0);
});

test('A9 flags window.confirm/alert/prompt and bare calls; comments and other methods pass', () => {
  const a9 = (code) => scanSource('v.jsx', code).filter((v) => v.gate === 'A9');
  assert.equal(a9("window.confirm('Delete this site?')").length, 1);
  assert.equal(a9("confirm('Delete this site?')").length, 1);
  assert.equal(a9("alert('Saved.')").length, 1);
  assert.equal(a9("const name = prompt('Name?');").length, 1);
  // comments never trip it; methods on other objects and the in-page Confirm are fine
  assert.equal(a9("// window.confirm('x')\n/* alert('y') */").length, 0);
  assert.equal(a9("host.confirm('x')").length, 0);
  assert.equal(a9('<Confirm kind="confirm" onConfirm={() => close()}>Delete?</Confirm>').length, 0);
});

test('A1–A7 stop at the portal root; A8/A9 scan it', () => {
  const code = [
    "<style>{'.x{}'}</style>",
    '<table />',
    '<select>{data.projects.map((p) => <option key={p.id}>{p.name}</option>)}</select>',
    "window.confirm('Move?')",
  ].join('\n');
  // the portal has its own primitives: only A8/A9 reach it there
  assert.deepEqual(gates(scanSource('portal/views.jsx', code, true)), ['A8', 'A9']);
  // the same file under the admin root answers to the full contract
  assert.deepEqual(gates(scanSource('views.jsx', code)), ['A1', 'A5', 'A8', 'A9']);
});

test('the real portal tree is keyed under portal/ and gets A8/A9 only', () => {
  const { files, violations } = scanTree(PORTAL_ROOT, true);
  assert.ok(files.length > 0, 'portal tree is scanned');
  assert.ok(violations.every((v) => v.file.startsWith('portal/')), 'portal files are keyed under portal/');
  assert.ok(violations.every((v) => v.gate === 'A8' || v.gate === 'A9'), 'A1–A7 must not run in the portal');
  assert.equal(violations.length, 0, 'all portal growing-list selects use searchable Picker and no native dialogs exist');
});

test('compare reports groups over their allowance only', () => {
  const vs = [{ gate: 'A1', file: 'a.jsx' }, { gate: 'A1', file: 'a.jsx' }, { gate: 'A3', file: 'b.js' }];
  const base = buildBaseline(vs);
  assert.deepEqual(compare(vs, base).fresh, []);
  const { fresh } = compare([...vs, { gate: 'A3', file: 'b.js' }], base);
  assert.equal(fresh.length, 1);
  assert.equal(fresh[0].gate, 'A3');
});
