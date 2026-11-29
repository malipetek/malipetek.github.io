import test from 'node:test';
import assert from 'node:assert/strict';
import { isSettingsKey, openSettings, settingsHash, settingsKey, settingsSection, takePendingSection } from './settings-link.js';

test('settingsSection reads keys and hashes in every link form', () => {
  assert.equal(settingsSection('settings#seo'), 'seo');
  assert.equal(settingsSection('#settings#marketing'), 'marketing');
  assert.equal(settingsSection('#settings/queue'), 'queue');
  assert.equal(settingsSection('settings:account'), 'account');
  assert.equal(settingsSection('settings#SEO'), 'seo');
  assert.equal(settingsSection('settings#translations'), 'portal');
  assert.equal(settingsSection('settings#about'), 'account');
});

test('settingsSection is null for no section, unknown sections and other views', () => {
  assert.equal(settingsSection('settings'), null);
  assert.equal(settingsSection('settings#nope'), null);
  assert.equal(settingsSection('seo'), null);
  assert.equal(settingsSection('ticket=12'), null);
  assert.equal(settingsSection(undefined), null);
});

test('isSettingsKey folds every Settings address onto the one view', () => {
  for (const key of ['settings', 'settings#seo', 'settings/marketing', '#settings#seo', 'settings#']) assert.ok(isSettingsKey(key), key);
  for (const key of ['seo', 'marketing', 'settingsx', 't:12', 'p:settings']) assert.ok(!isSettingsKey(key), key);
});

test('openSettings hands the host the section key and leaves the section for the view', () => {
  const opened = [];
  openSettings((key) => opened.push(key), 'marketing');
  assert.deepEqual(opened, ['settings#marketing']);
  assert.equal(takePendingSection(), 'marketing');
  assert.equal(takePendingSection(), null);
  assert.equal(settingsKey('seo'), 'settings#seo');
  assert.equal(settingsHash('seo'), '#settings/seo');
});
