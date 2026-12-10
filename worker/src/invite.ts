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
