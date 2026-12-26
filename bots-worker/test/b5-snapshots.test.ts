// B5: applied snapshots own content, the saved working manifest owns model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { contentSha256, effectiveChannelManifest, manifestFromText, sha256Hex } from '../src/manifest.ts';

const poppy = JSON.parse(readFileSync(new URL('../manifest/poppy.json', import.meta.url), 'utf8'));

test('B5: snapshot content + current saved model produces the effective manifest', () => {
  const snapshot = structuredClone(poppy);
  snapshot.name = 'Snapshot name';
  snapshot.persona.greeting = 'From the built snapshot';
  snapshot.model = { provider: 'cloudflare-workers-ai', model: '@cf/old/snapshot-model', mode: 'demo' };
  const saved = structuredClone(poppy);
  saved.name = 'Unsaved name';
  saved.persona.greeting = 'Unsaved greeting';
  saved.model = { provider: 'cloudflare-workers-ai', model: '@cf/new/current-model', mode: 'demo' };
  const effective = effectiveChannelManifest(snapshot, saved);
  assert.equal(effective?.name, 'Snapshot name');
  assert.equal(effective?.persona.greeting, 'From the built snapshot');
  assert.equal(effective?.model.model, '@cf/new/current-model');
  assert.equal(effective?.slug, poppy.slug);
  assert.equal(effectiveChannelManifest({ ...snapshot, slug: 'other' }, saved), null);
  assert.equal(manifestFromText('not json'), null);
});

test('B5: hasUnbuiltChanges digest excludes model but includes content', async () => {
  const a = structuredClone(poppy);
  const b = structuredClone(poppy);
  b.model = { provider: 'cloudflare-workers-ai', model: '@cf/new/model', mode: 'demo' };
  assert.equal(await contentSha256(a), await contentSha256(b), 'a model-only save is not an unbuilt content change');
  b.persona.greeting = 'Different content';
  assert.notEqual(await contentSha256(a), await contentSha256(b));
  assert.equal(await sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});
