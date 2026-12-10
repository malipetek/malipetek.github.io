/*
 * The client's Cloudflare grant: encrypted at rest, refreshed on use, and the
 * only way a site is deployed into their account.
 *
 * Kept apart from `cfconnect.ts` (which owns the OAuth routes) so `sites.ts`
 * can use a grant without importing the portal module the OAuth routes need.
 * That keeps the import graph acyclic:
 *
 *   portal.ts -> sites.ts -> cloudflare-sites.ts -> cfaccess.ts -> shared.ts
 */
import { now, type Env } from './shared.ts';
import { openSecret, sealSecret } from './vault.ts';

export type TokenReply = {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
};

export const oauthBase = (env: Env) =>
  (env.CLOUDFLARE_OAUTH_BASE ?? 'https://dash.cloudflare.com').replace(/\/+$/, '');
export const apiBase = (env: Env) =>
  (env.CLOUDFLARE_API_BASE ?? 'https://api.cloudflare.com/client/v4').replace(/\/+$/, '');

export async function seal(env: Env, text: string, ownerId = 'global'): Promise<string> {
  return sealSecret(env, 'oauth-token', ownerId, 'cloudflare', text);
}

export async function open(env: Env, sealed: string, ownerId = 'global'): Promise<string> {
  const opened = await openSecret(env, 'oauth-token', ownerId, 'cloudflare', sealed);
  return opened.plaintext;
}

/**
 * The token endpoint, with the client secret. Basic auth first; a client
 * registered for client_secret_post refuses that with invalid_client, so the
 * same request is tried once more with the secret in the body.
 */
export async function tokenRequest(env: Env, params: Record<string, string>): Promise<TokenReply> {
  const id = env.CLOUDFLARE_OAUTH_CLIENT_ID ?? '';
  const secret = env.CLOUDFLARE_OAUTH_CLIENT_SECRET ?? '';
  const send = (post: boolean) =>
    fetch(`${oauthBase(env)}/oauth2/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
        ...(post ? {} : { authorization: `Basic ${btoa(`${id}:${secret}`)}` }),
      },
      body: new URLSearchParams(post ? { ...params, client_id: id, client_secret: secret } : params),
      signal: AbortSignal.timeout(15_000),
    });
  let res = await send(false);
  if (res.status === 401) res = await send(true);
  return ((await res.json().catch(() => null)) as TokenReply | null) ?? { error: `HTTP ${res.status}` };
}

export type ConnectionRow = {
  id: number;
  user_id: string;
  kind: string;
  label: string | null;
  accounts: string;
  scopes: string;
  access_enc: string;
  refresh_enc: string | null;
  expires_at: number | null;
  created_at: number;
  updated_at: number;
  revoked_at: number | null;
};

export async function connectionRow(env: Env, connectionId: number): Promise<ConnectionRow | null> {
  return env.DB.prepare('SELECT * FROM cloudflare_connections WHERE id = ? AND revoked_at IS NULL')
    .bind(connectionId)
    .first<ConnectionRow>();
}

export interface GrantedAccount {
  id: string;
  name: string;
}

export function grantedAccounts(row: Pick<ConnectionRow, 'accounts'>): GrantedAccount[] {
  try {
    const parsed = JSON.parse(row.accounts || '[]') as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((a): a is GrantedAccount => Boolean(a) && typeof (a as GrantedAccount).id === 'string')
      .map((a) => ({ id: a.id, name: String(a.name ?? a.id).slice(0, 120) }));
  } catch {
    return [];
  }
}

/**
 * A usable access token for a connection, refreshed when it is about to lapse
 * and a refresh token exists. Null when the grant has lapsed for good: the
 * portal shows "reconnect".
 */
export async function cloudflareAccess(env: Env, connectionId: number): Promise<string | null> {
  const row = await connectionRow(env, connectionId);
  if (!row) return null;
  // An API token does not expire; there is nothing to refresh.
  if (row.kind === 'token') return open(env, row.access_enc);
  if (!row.expires_at || row.expires_at - 60 > now()) return open(env, row.access_enc);
  if (!row.refresh_enc) return null;
  const fresh = await tokenRequest(env, { grant_type: 'refresh_token', refresh_token: await open(env, row.refresh_enc) });
  if (!fresh.access_token) return null;
  await env.DB.prepare(
    'UPDATE cloudflare_connections SET access_enc = ?, refresh_enc = coalesce(?, refresh_enc), expires_at = ?, updated_at = ? WHERE id = ?',
  )
    .bind(
      await seal(env, fresh.access_token),
      fresh.refresh_token ? await seal(env, fresh.refresh_token) : null,
      fresh.expires_in ? now() + fresh.expires_in : null,
      now(),
      row.id,
    )
    .run();
  return fresh.access_token;
}

/**
 * Whose Cloudflare grants a project may use: its owner, the clients and
 * developers on it, and PTech admins, who manage hosting for a client who has
 * no account of their own. A person only ever connects their own accounts;
 * this decides which of those connections a project can borrow. The owner's
 * come first, then the newest.
 */
const PROJECT_GRANT_SQL = `
  SELECT cc.id, cc.user_id, cc.accounts, u.email, (cc.user_id = p.owner_user_id) AS is_owner
    FROM projects p
    JOIN cloudflare_connections cc ON cc.revoked_at IS NULL
    JOIN users u ON u.id = cc.user_id
   WHERE p.id = ?
     AND (cc.user_id = p.owner_user_id
       OR cc.user_id IN (SELECT user_id FROM user_projects WHERE project_id = p.id)
       OR cc.user_id IN (SELECT user_id FROM project_memberships WHERE project_id = p.id)
       OR u.role = 'admin')`;

export type ProjectGrant = { id: number; user_id: string; accounts: string; email: string; is_owner: number };

/** Every live grant the project may use, owner's first, newest first. */
export async function projectGrants(env: Env, projectId: string): Promise<ProjectGrant[]> {
  const { results } = await env.DB.prepare(`${PROJECT_GRANT_SQL} ORDER BY is_owner DESC, cc.created_at DESC`)
    .bind(projectId)
    .all<ProjectGrant>();
  return results ?? [];
}

/** One grant, when the project may use it and it is live; null otherwise. */
export async function projectGrant(env: Env, projectId: string, connectionId: number): Promise<ProjectGrant | null> {
  return env.DB.prepare(`${PROJECT_GRANT_SQL} AND cc.id = ?`).bind(projectId, connectionId).first<ProjectGrant>();
}

/**
 * Why a deploy target cannot name this grant and account, or null when it can.
 * Shared by every write that stores a grant on a project.
 */
export async function projectGrantError(env: Env, projectId: string, connectionId: number, accountId: string): Promise<string | null> {
  const grant = await projectGrant(env, projectId, connectionId);
  if (!grant) return 'connection_not_on_project';
  if (!grantedAccounts(grant).some((a) => a.id === accountId)) return 'account_not_in_grant';
  return null;
}

/**
 * The grant a deploy target should use: the one it names while the project may
 * use it and it is live, else the newest grant of the same person that the
 * project may use and that still reaches the account (someone who reconnects
 * gets a new grant and the old one is revoked). Never another person's grant:
 * whose account deploys is chosen, not fallen back to. Null when none fits.
 */
export async function connectionForAccount(env: Env, projectId: string, connectionId: number, accountId: string): Promise<number | null> {
  const reaches = (row: { accounts: string }) => grantedAccounts(row).some((a) => a.id === accountId);
  const named = await projectGrant(env, projectId, connectionId);
  if (named && reaches(named)) return named.id;
  const maker = await env.DB.prepare('SELECT user_id FROM cloudflare_connections WHERE id = ?').bind(connectionId).first<{ user_id: string }>();
  if (!maker) return null;
  return (await projectGrants(env, projectId))
    .filter((g) => g.user_id === maker.user_id)
    .sort((a, b) => b.id - a.id)
    .find(reaches)?.id ?? null;
}
