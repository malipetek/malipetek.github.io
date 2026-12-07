import assert from 'node:assert/strict';
import test from 'node:test';

import { identityOf, projectShape, resolveVisual, ticketSpot, usableShot, VISUALS } from './visual-resolver.mjs';

const NOW = 1_800_000_000;
const DAY = 86400;
const fresh = (url = 'https://x/shot.png', ago = DAY) => ({ url, createdAt: NOW - ago });
const r = (spot) => resolveVisual(spot, { now: NOW });

test('every result is in the closed vocabulary', () => {
  for (const need of ['identify', 'change', 'sequence', 'overview', 'live', 'problem', 'health', 'measure', 'history', 'read', 'alert', 'x']) {
    assert.ok(VISUALS.includes(r({ need }).visual));
  }
});

test('usable captures: real, fresh, newer than the last deploy', () => {
  assert.equal(usableShot(fresh(), { now: NOW }), true);
  assert.equal(usableShot(fresh('u', 40 * DAY), { now: NOW }), false);
  assert.equal(usableShot({ ...fresh(), failed: true }, { now: NOW }), false);
  assert.equal(usableShot(fresh('u', 7 * DAY), { now: NOW, lastDeployAt: NOW - DAY }), false);
  assert.equal(usableShot(null, { now: NOW }), false);
});

test('project shape from kind', () => {
  assert.equal(projectShape({ kind: 'ios app' }).ui, 'mobile');
  assert.equal(projectShape({ kind: 'payments api' }).backend, true);
  assert.equal(projectShape({ kind: 'email automation' }).automation, true);
  assert.equal(projectShape({ kind: 'website' }).ui, 'web');
});

test('identity chain (s01 s02 s03 s19 s40)', () => {
  assert.equal(identityOf({ kind: 'mobile app', homeShot: fresh() }, { now: NOW }).visual, 'identity.screenshot');
  assert.equal(identityOf({ kind: 'payments api' }, { now: NOW }).visual, 'identity.rack');
  assert.equal(
    identityOf({ kind: 'website', identityShot: fresh('u', 7 * DAY), lastDeployAt: NOW - 3600, parts: ['Menu', 'Reservations'] }, { now: NOW }).visual,
    'identity.diagram',
  );
  assert.equal(identityOf({ kind: 'email automation' }, { now: NOW }).visual, 'identity.flow');
  const mono = identityOf({ name: 'Sugar Wolf', kind: 'website' }, { now: NOW });
  assert.deepEqual([mono.visual, mono.data.initials], ['identity.monogram', 'SW']);
});

test('tiles and rows are small identity only (s15)', () => {
  assert.deepEqual(r({ place: 'tile', need: 'identify', project: { kind: 'website', identityShot: fresh() } }).size, 'small');
  assert.equal(r({ place: 'row', need: 'change', change: { visible: true } }).visual, 'none');
});

test('changes in rule order (s06 s07 s08 s26 s32 s47 s33)', () => {
  const before = fresh('b');
  const after = fresh('a');
  assert.equal(r({ need: 'change', change: { visible: true, before, after } }).visual, 'before_after');
  assert.equal(r({ need: 'change', change: { visible: false } }).visual, 'diagram.delta');
  assert.equal(
    r({ need: 'change', change: { visible: true, before, after, metric: { points: [{ value: 6.1 }, { value: 1.4 }] } } }).visual,
    'chart',
  );
  assert.equal(r({ need: 'change', change: { deliverables: [{ visible: true, after }, { metric: { points: [1] } }, {}] } }).visual, 'strip');
  assert.equal(r({ need: 'change', change: { rollback: true, visible: true, before, after } }).visual, 'screenshot');
  assert.equal(r({ need: 'change', change: { textOnly: true, oldText: 'Welcome', newText: 'Fresh bread', visible: true, before, after } }).visual, 'text_diff');
  const missing = r({ need: 'change', change: { visible: true, before, after: { ...after, failed: true }, previewUrl: 'https://p' } });
  assert.deepEqual([missing.visual, missing.data.link], ['none', 'https://p']);
});

test('strip cells never hold a full before/after or chart', () => {
  const v = r({ need: 'change', change: { deliverables: [{ visible: true, before: fresh(), after: fresh() }, { metric: { points: [3, 1] } }] } });
  assert.deepEqual(v.data.cells.map((c) => c.visual), ['screenshot', 'gauge']);
});

test('social needs real proof (s35 s36)', () => {
  assert.equal(r({ surface: 'social', need: 'change', change: { visible: false } }).visual, 'none');
  assert.equal(r({ surface: 'social', need: 'change', change: { metric: { points: [6.1, 1.4] } } }).visual, 'chart');
});

test('destination cards (s10 s11 s43)', () => {
  assert.equal(r({ place: 'destination', need: 'live', project: { kind: 'invoice worker' } }).visual, 'identity.rack');
  assert.equal(r({ place: 'destination', need: 'live', project: { kind: 'website' }, shot: fresh() }).visual, 'screenshot');
  assert.equal(r({ place: 'destination', need: 'live', project: { kind: 'android app' }, shot: fresh() }).data.device, 'phone');
  // An explicit null shot is not replaced by the project's capture (second site of two).
  const second = r({ place: 'destination', need: 'live', project: { solutions: ['web'], identityShot: fresh(), parts: ['Shop', 'Blog'] }, shot: null });
  assert.deepEqual([second.visual, second.data.parts], ['identity.diagram', ['Shop', 'Blog']]);
  // One part only repeats the card's own name: show nothing.
  assert.equal(r({ place: 'destination', need: 'live', project: { solutions: ['web'], parts: ['demo-bakery'] }, shot: null }).visual, 'none');
});

test('tiles never repeat the name they sit next to', () => {
  assert.equal(r({ place: 'tile', need: 'identify', project: { name: 'Demo Bakery', kind: 'website', parts: ['demo-bakery'] } }).visual, 'none');
  assert.equal(r({ place: 'row', need: 'identify', project: { name: 'Demo Bakery', kind: 'website' } }).visual, 'identity.monogram');
});

test('non-visible changes highlight a named part on the project map', () => {
  const v = r({ need: 'change', project: { parts: ['Website', 'Orders API'] }, change: { visible: false, part: 'Orders API' } });
  assert.deepEqual([v.visual, v.data.parts, v.data.changed], ['diagram.delta', ['Website', 'Orders API'], 'Orders API']);
  const strip = r({ need: 'change', project: { parts: ['Website'] }, change: { deliverables: [{ part: 'Webhook' }, { part: 'Website' }] } });
  assert.deepEqual(strip.data.cells[0].data.parts, ['Website']);
});

test('failed or stale captures never show', () => {
  assert.equal(r({ need: 'change', change: { visible: true, before: { ...fresh(), failed: true }, after: fresh() } }).visual, 'screenshot');
  assert.equal(r({ need: 'problem', problem: { visible: true, shot: fresh('u', 60 * DAY) } }).visual, 'none');
  assert.equal(r({ need: 'change', change: { visible: true, before: fresh('b', 45 * DAY), after: fresh() } }).visual, 'screenshot');
  assert.equal(r({ need: 'change', change: { visible: true, before: { url: 'b' }, after: fresh() } }).visual, 'screenshot');
});

test('sequence, health, measure, history, problem, alerts (s12 s14 s28 s13 s38 s29 s30 s31)', () => {
  assert.equal(r({ need: 'sequence', steps: ['a', 'b'], current: 'b' }).visual, 'stepper');
  assert.equal(r({ need: 'health', items: [{ label: 'GitHub', state: 'ok' }] }).visual, 'status_list');
  assert.equal(r({ need: 'measure', metric: { points: [80], limit: 100 } }).visual, 'gauge');
  assert.equal(r({ need: 'measure', metric: { points: [1, 2, 3] } }).visual, 'chart');
  assert.equal(r({ need: 'measure', metric: { points: [1] } }).visual, 'none');
  assert.equal(r({ need: 'history', events: [{ label: 'Deploy' }] }).visual, 'timeline');
  assert.equal(r({ need: 'problem', problem: { visible: true, shot: fresh() } }).visual, 'screenshot.annotated');
  assert.equal(r({ need: 'problem', problem: { visible: false } }).visual, 'none');
  assert.equal(r({ surface: 'email', need: 'alert' }).visual, 'none');
  assert.equal(r({ need: 'overview' }).visual, 'pipeline');
});

test('ticket body: stepper while running, change once ready', () => {
  assert.equal(ticketSpot({ status: 'in_progress' }).need, 'sequence');
  const shots = [
    { runId: 2, kind: 'before', url: 'b2', createdAt: NOW - 60 },
    { runId: 2, kind: 'after', url: 'a2', createdAt: NOW - 30 },
    { runId: 1, kind: 'after', url: 'a1', createdAt: NOW - 9000 },
  ];
  const spot = ticketSpot({ status: 'review', screenshots: shots }, { kind: 'website' });
  const v = r(spot);
  assert.deepEqual([v.visual, v.data.after.url, v.data.before.url], ['before_after', 'a2', 'b2']);
  assert.equal(r(ticketSpot({ status: 'done' }, { kind: 'payments api' })).visual, 'diagram.delta');
});
