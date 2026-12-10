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

test('the access request mail opens ChatGPT and Claude with the instruction filled in, and shares no secret', async () => {
  const { accessRequestMail, agentLinks } = await import('../src/invite.ts');
  const prompt = 'Please give PTech access to the app a.b (X) in Google Play Console.\n1. Open https://play.google.com/console';
  const links = agentLinks(prompt);
  assert.equal(decodeURIComponent(links.chatgpt.replace('https://chatgpt.com/?q=', '')), prompt);
  assert.ok(links.claude.startsWith('https://claude.ai/new?q='));
  const mail = accessRequestMail({ label: 'Google Play Console', projectName: 'X', email: 'ptech-connect@p.iam.gserviceaccount.com', where: 'Users', prompt, portalUrl: 'https://ptechsolutions.net/portal/' });
  assert.equal(mail.subject, 'PTech needs access to X in Google Play Console');
  assert.match(mail.html, /Do it with ChatGPT/);
  assert.ok(mail.html.includes(links.chatgpt.replace(/&/g, '&amp;')));
  assert.match(mail.text, /No password or key is shared/);
});
