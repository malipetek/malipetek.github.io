/*
 * Invite-based integrations: the client adds PTech's own identity in their
 * provider console (Google Play, and next GA4 and Search Console), so no key
 * or sign-in ever leaves their account and they revoke it where they gave it.
 * The identity is mapped onto the integration's key fields, so verifiers and
 * consumers run exactly as with a pasted key.
 */
import { readDeployTarget } from './hosting.ts';
import type { Integration } from './solutions.ts';
import type { Env } from './shared.ts';

/** PTech's Google identity: the address clients invite, or null when not set up. */
export function googleIdentityEmail(env: Env): string | null {
  try {
    const parsed = JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_JSON ?? '');
    return typeof parsed?.client_email === 'string' ? parsed.client_email : null;
  } catch {
    return null;
  }
}

/**
 * The integration's fields filled from PTech's identity for this project, or
 * null when the integration is not invite-based, the identity is not set up,
 * or the project names no app to check.
 */
export async function inviteFields(env: Env, projectId: string, entry: Integration): Promise<Record<string, string> | null> {
  if (!entry.invite || !env.GOOGLE_SERVICE_ACCOUNT_JSON || !googleIdentityEmail(env)) return null;
  const row = await env.DB.prepare('SELECT deploy_target FROM projects WHERE id = ?').bind(projectId).first<{ deploy_target: string | null }>();
  const target = readDeployTarget(row?.deploy_target);
  const appId = target && (target.provider === 'google-play' || target.provider === 'app-store') ? target.name : '';
  const fields: Record<string, string> = {};
  for (const [name, template] of Object.entries(entry.invite.fields)) {
    const value = template === '{identity}' ? env.GOOGLE_SERVICE_ACCOUNT_JSON : template === '{package}' ? appId : template;
    if (!value) return null;
    fields[name] = value;
  }
  return fields;
}

/**
 * The instruction a client pastes into a browser agent (ChatGPT agent, Claude,
 * Gemini) signed in as the console's owner. Built from the catalog entry, so
 * every invite-based integration gets one; it limits the grant to this app
 * and these permissions, and makes the agent ask before sending.
 */
export function inviteAgentPrompt(input: {
  label: string;
  projectName: string;
  appId: string | null;
  email: string;
  invite: NonNullable<Integration['invite']>;
}): string {
  const { invite } = input;
  const app = input.appId ? `the app ${input.appId} (${input.projectName})` : `the app “${input.projectName}”`;
  return [
    `Please give PTech access to ${app} in ${input.label}, using my signed-in browser.`,
    '',
    `1. Open ${invite.url}. If you are asked to sign in, stop and ask me to sign in. Never type a password.`,
    `2. Go to ${invite.where}.`,
    `3. Invite this email address: ${input.email}`,
    `4. Under app permissions, add only ${app}. Do not give account-wide permissions.`,
    `5. Allow only these permissions: ${invite.permissions.join('; ')}.`,
    ...(invite.optionalPermissions?.length
      ? [`6. Ask me whether PTech should also have: ${invite.optionalPermissions.join('; ')}. Add it only if I say yes.`]
      : []),
    `${invite.optionalPermissions?.length ? 7 : 6}. Do not change any other user, app or setting.`,
    `${invite.optionalPermissions?.length ? 8 : 7}. Before you send the invitation, show me the email address, the app and the permissions, and wait for me to confirm.`,
    `${invite.optionalPermissions?.length ? 9 : 8}. Send the invitation, then tell me it is done. I will press Verify in PTech.`,
  ].join('\n');
}

/** Links that open an AI app with the instruction already typed in. */
export function agentLinks(prompt: string): { chatgpt: string; claude: string } {
  const q = encodeURIComponent(prompt);
  return { chatgpt: `https://chatgpt.com/?q=${q}`, claude: `https://claude.ai/new?q=${q}` };
}

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!));

/**
 * The "give PTech access" mail: one sentence on what and why, the buttons that
 * open ChatGPT or Claude with the instruction filled in, and the plain steps
 * for doing it by hand. Nothing in it is a secret.
 */
export function accessRequestMail(input: {
  label: string;
  projectName: string;
  /** PTech's address when access is an invite; null when a key is created and saved. */
  email: string | null;
  where: string;
  prompt: string;
  portalUrl: string;
}): { subject: string; text: string; html: string } {
  const links = agentLinks(input.prompt);
  const subject = `PTech needs access to ${input.projectName} in ${input.label}`;
  const lead = input.email
    ? `To work on ${input.projectName}, PTech needs to be invited in ${input.label}. No password or key is shared: you add PTech's address (${input.email}) for this one app, and you can remove it there at any time.`
    : `To work on ${input.projectName}, PTech needs a connection to ${input.label}. The assistant creates it in your browser and saves it straight into PTech; it never goes into a chat or an email, and you can cancel it in ${input.label} at any time.`;
  const text = [
    lead,
    '',
    `Let ChatGPT do it in your browser: ${links.chatgpt}`,
    `Or Claude: ${links.claude}`,
    '',
    'Or by hand:',
    input.prompt,
    '',
    `When it is done, check access in the portal: ${input.portalUrl}`,
  ].join('\n');
  const button = (href: string, label: string) =>
    `<a href="${escapeHtml(href)}" style="display:inline-block;padding:10px 16px;margin:0 8px 8px 0;border-radius:8px;background:#111;color:#fff;text-decoration:none;font-weight:600">${escapeHtml(label)}</a>`;
  const html = [
    `<p>${escapeHtml(lead)}</p>`,
    `<p>${button(links.chatgpt, 'Do it with ChatGPT')}${button(links.claude, 'Do it with Claude')}</p>`,
    `<p style="color:#555">The assistant opens with the instructions filled in. It works in your signed-in browser and asks you before it creates or sends anything.</p>`,
    `<details><summary>Do it by hand</summary><pre style="white-space:pre-wrap;font-family:inherit">${escapeHtml(input.prompt)}</pre></details>`,
    `<p><a href="${escapeHtml(input.portalUrl)}">Check access in the portal</a> when it is done.</p>`,
  ].join('\n');
  return { subject, text, html };
}

/**
 * The instruction for an integration connected with keys: the agent creates
 * the key in the vendor's site with the catalog's steps, then enters it in
 * PTech's own form in the same browser, so the key never passes through the
 * chat. Every key-based integration gets one from its catalog entry.
 */
export function keyAgentPrompt(input: {
  label: string;
  projectName: string;
  startUrl: string;
  steps: string[];
  fieldLabels: string[];
  portalUrl: string;
}): string {
  const lines = [
    `Please connect ${input.label} to PTech for ${input.projectName}, using my signed-in browser.`,
    '',
    `1. Open ${input.startUrl}. If you are asked to sign in, stop and ask me to sign in. Never type a password.`,
    ...input.steps.map((step, i) => `${i + 2}. ${step}`),
  ];
  let n = input.steps.length + 2;
  lines.push(
    `${n++}. Before you create anything, tell me what you will create and wait for me to confirm.`,
    `${n++}. Open ${input.portalUrl}, find "${input.label}" under Connections, choose Connect, enter ${input.fieldLabels.join(', ')}, and save.`,
    `${n++}. Do not paste any key, token or secret into this chat. Do not change any other setting.`,
    `${n}. Tell me when it is saved.`,
  );
  return lines.join('\n');
}
