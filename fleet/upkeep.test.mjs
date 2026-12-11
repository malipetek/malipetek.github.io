import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { housekeep, isNodeFolder } from './upkeep.mjs';

test('only folders the node made count as its own', () => {
  assert.equal(isNodeFolder('demo-bakery-build-910027', 'demo-bakery'), true);
  assert.equal(isNodeFolder('rentalmanagement-ticket-910099-run97', 'rentalmanagement'), true);
  assert.equal(isNodeFolder('rentalmanagement-task-12-3', 'rentalmanagement'), true);
  assert.equal(isNodeFolder('rentalmanagement', 'rentalmanagement'), false, 'the project folder itself stays');
  assert.equal(isNodeFolder('malipetek.github.io-feat-chat-page', 'malipetek.github.io'), false, 'a person’s worktree stays');
  assert.equal(isNodeFolder('aw-integrations', 'aw'), false);
});

test('old node folders go, recent and in-use ones and other folders stay', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'upkeep-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const old = (Date.now() - 10 * 86_400_000) / 1000;
  for (const name of ['shop-build-1', 'shop-ticket-2-run3', 'shop-ticket-4-run5', 'shop', 'shop-my-branch', 'shop-build-9']) {
    mkdirSync(join(root, name));
    if (name !== 'shop-build-9') utimesSync(join(root, name), old, old);
  }
  const result = await housekeep({
    worktreeRoot: root, cloneRoot: null, projects: { shop: { path: root } },
    inUse: new Set([join(root, 'shop-ticket-4-run5')]),
  });
  assert.deepEqual(result.removed.sort(), ['shop-build-1', 'shop-ticket-2-run3']);
  for (let i = 0; i < 50 && readdirSync(root).some((n) => n.startsWith('.discarded-')); i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(readdirSync(root).sort(), ['shop', 'shop-build-9', 'shop-my-branch', 'shop-ticket-4-run5']);
  assert.match(result.summary, /^2 old run folders removed/);
});

test('evidence is the step pictures and recordings in .review/, not before/after, in name order', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { evidenceFiles } = await import('./node.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'evidence-'));
  const bytes = Buffer.alloc(200, 1);
  for (const name of ['02-edit.png', '01-list.png', 'before.png', 'after.png', 'flow.mp4', 'notes.txt', 'tiny.png']) {
    writeFileSync(join(dir, name), name === 'tiny.png' ? Buffer.alloc(10) : bytes);
  }
  assert.deepEqual(evidenceFiles(dir).map((f) => [f.name, f.type]), [
    ['01-list.png', 'image/png'], ['02-edit.png', 'image/png'], ['flow.mp4', 'video/mp4'],
  ]);
  assert.deepEqual(evidenceFiles(join(dir, 'missing')), []);
});

test('a run tells its agent that a later chat is on this machine, interactive', async () => {
  const { laterChat } = await import('./node.mjs');
  const line = laterChat({ nodeId: 'macbook' }, '/w/app');
  assert.match(line, /machine that ran it \(macbook, /);
  assert.match(line, /no longer unattended/);
  assert.match(line, /simulator/);
});
