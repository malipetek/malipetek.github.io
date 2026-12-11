/*
 * Setup-step action ids are a contract with the admin app: every id the
 * worker emits must be answered there (ptechsolutions
 * packages/admin-ui/src/project-onboarding.jsx and src/components/portal/OnboardingGuide.jsx runStepAction). Adding an id here
 * without adding it there ships a button that does nothing.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const PINNED = [
  'adopt_site', 'agent_help', 'ask_owner', 'ask_ptech', 'assign_owner', 'choose_solutions', 'connect_cloudflare', 'connect_github',
  'create_xcode_cloud_workflow', 'enter_credentials', 'everyapp_adopt_gateway', 'everyapp_claim_owner', 'everyapp_configure',
  'everyapp_connect', 'everyapp_reconnect', 'everyapp_refresh', 'everyapp_sync_tools', 'file_setup_task', 'grant_repo',
  'invite_owner', 'manage_repo', 'new_request', 'open_vendor', 'reconnect_cloudflare', 'set_repo', 'skip', 'unskip',
  'verify_github', 'verify_integration',
];

test('every setup-step action id is pinned in the admin contract', () => {
  const emitted = new Set<string>();
  for (const file of ['onboarding.ts', 'everyapp.ts']) {
    const source = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
    for (const match of source.matchAll(/\bact\('([a-z_]+)'/g)) emitted.add(match[1]);
  }
  const unpinned = [...emitted].filter((id) => !PINNED.includes(id)).sort();
  assert.deepEqual(unpinned, [], `new action ids need an admin handler (STEP_ACTION_CONTRACT) before they ship: ${unpinned.join(', ')}`);
});
