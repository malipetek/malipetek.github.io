import test from 'node:test';
import assert from 'node:assert/strict';
import { inviteAgentPrompt } from '../src/invite.ts';
import { INTEGRATION_CATALOG } from '../src/solutions.ts';

test('the agent instruction grants PTech one app, the listed permissions, and asks before sending', () => {
  const play = INTEGRATION_CATALOG.find((i) => i.id === 'google-play')!;
  const text = inviteAgentPrompt({ label: play.label, projectName: 'Muhtario Android', appId: 'online.malipetek.rentalmanagement', email: 'ptech-connect@ptechsolutions.iam.gserviceaccount.com', invite: play.invite! });
  assert.match(text, /^Please give PTech access to the app online\.malipetek\.rentalmanagement \(Muhtario Android\) in Google Play Console/);
  assert.match(text, /Invite this email address: ptech-connect@ptechsolutions\.iam\.gserviceaccount\.com/);
  assert.match(text, /add only the app online\.malipetek\.rentalmanagement/);
  assert.match(text, /Allow only these permissions: View app information and download bulk reports \(read-only\); Reply to reviews\./);
  assert.match(text, /Ask me whether PTech should also have: Release to testing tracks/);
  assert.match(text, /Never type a password/);
  assert.match(text, /wait for me to confirm/);
  assert.match(text, /9\. Send the invitation/);
});
