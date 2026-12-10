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
