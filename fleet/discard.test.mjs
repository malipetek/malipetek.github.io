import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discardDir } from './discard.mjs';

test('a discarded folder frees its name at once and is deleted in the background', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'discard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'rentalmanagement');
  mkdirSync(join(dir, 'build', 'DerivedData', 'Build'), { recursive: true });
  writeFileSync(join(dir, 'build', 'DerivedData', 'Build', 'x.o'), 'x');
  discardDir(dir);
  assert.equal(existsSync(dir), false, 'the name is free for the next run');
  mkdirSync(dir); // the next run takes it
  for (let i = 0; i < 50 && readdirSync(root).some((n) => n.startsWith('.discarded-')); i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(readdirSync(root), ['rentalmanagement']);
});

test('discarding a folder that does not exist does nothing', () => {
  discardDir(join(tmpdir(), 'no-such-folder-' + Date.now()));
});
