import type { Context } from 'hono';
import type { Env, HonoEnv } from './shared.ts';
import { openSecret, sealSecret } from './vault.ts';

type Identity = { id: string; role: string };
type AccessEnv = HonoEnv & { Variables: { user: Identity; viaAgent: boolean } };
export const isSuperAdmin = (user: Identity) => user.role === 'admin';

/** Grants are read live: a session never caches membership or promotes a client. */
export async function accessFor(env: Env, user: Identity) {
  const rows = isSuperAdmin(user) ? [] : (await env.DB.prepare(
    `SELECT project_id FROM project_memberships WHERE user_id = ? AND member_type = 'trusted_developer' ORDER BY project_id`,
  ).bind(user.id).all<{project_id: string}>()).results ?? [];
  const developerProjectIds = rows.map(row => row.project_id);
  return { superAdmin: isSuperAdmin(user), canUseWorkbench: isSuperAdmin(user) || developerProjectIds.length > 0, developerProjectIds };
}

export async function canWorkProject(env: Env, user: Identity, projectId: string | null | undefined) {
  if (!projectId) return false;
  if (isSuperAdmin(user)) return true;
  return !!await env.DB.prepare(`SELECT 1 FROM project_memberships WHERE project_id = ? AND user_id = ? AND member_type = 'trusted_developer'`)
    .bind(projectId, user.id).first();
}

export async function ownsProject(env: Env, user: Identity, projectId: string) {
  return !!await env.DB.prepare('SELECT 1 FROM projects WHERE id = ? AND owner_user_id = ?').bind(projectId, user.id).first();
}

/** Only source-controlled identifiers may enter this helper; values are always bound. */
export function projectScope(user: Identity, column = 't.project_id') {
  if (!/^[a-z_]+\.[a-z_]+$/.test(column)) throw new Error('Invalid SQL scope column');
  return isSuperAdmin(user) ? { sql: '1 = 1', bindings: [] as string[] } : {
    sql: `EXISTS (SELECT 1 FROM project_memberships pm WHERE pm.project_id = ${column} AND pm.user_id = ? AND pm.member_type = 'trusted_developer')`,
    bindings: [user.id],
  };
}

export const requireSuperAdmin = async (c: Context<AccessEnv>, next: () => Promise<void>) => {
  if (c.get('viaAgent') || !isSuperAdmin(c.get('user'))) return c.json({error:'forbidden'},403);
  return next();
};
export const requireWorkbench = async (c: Context<AccessEnv>, next: () => Promise<void>) => {
  if (c.get('viaAgent') || !(await accessFor(c.env,c.get('user'))).canUseWorkbench) return c.json({error:'forbidden'},403);
  return next();
};
export const requireProjectWork = async (c: Context<AccessEnv>, next: () => Promise<void>) => {
  if (c.get('viaAgent') || !await canWorkProject(c.env,c.get('user'),c.req.param('id'))) return c.json({error:'not_found'},404);
  return next();
};

/**
 * The caller owns the single project inside this default product. This is the
 * only non-admin product permission; named products are admin-only.
 */
export async function ownsDefaultProductProject(env: Env, productId: string, userId: string): Promise<boolean> {
  return !!(await env.DB.prepare(
    `SELECT 1
       FROM products pr
       JOIN projects p ON p.product_id = pr.id
      WHERE pr.id = ?
        AND pr.is_default = 1
        AND p.owner_user_id = ?
        AND (SELECT COUNT(*) FROM projects counted WHERE counted.product_id = pr.id) = 1
      LIMIT 1`,
  ).bind(productId, userId).first());
}

/** Explicit allowlist. New/global routes fail closed, even with a project-shaped URL. */
export async function authorizeWorkbenchRoute(env: Env, user: Identity, method: string, path: string) {
  if (isSuperAdmin(user)) return true;
  if (method === 'GET' && ['/admin/projects','/admin/tickets','/admin/search','/admin/runs','/admin/attention'].includes(path)) return (await accessFor(env,user)).canUseWorkbench;
  if (method === 'POST' && path === '/admin/work') return (await accessFor(env,user)).canUseWorkbench; // body resolved in handler
  let match = path.match(/^\/admin\/tickets\/(\d+)(.*)$/);
  if (match) {
    const action = match[2];
    const allowed = method === 'GET' && (action === '' || /^\/files\/[^/]+$/.test(action)) || method === 'PATCH' && action === '' || method === 'POST' && ['/land','/time','/messages','/answered','/claim','/run-result'].includes(action);
    if (!allowed) return false;
    const ticket = await env.DB.prepare('SELECT project_id FROM tickets WHERE id = ?').bind(Number(match[1])).first<{project_id:string|null}>();
    return !!ticket && canWorkProject(env,user,ticket.project_id);
  }
  match = path.match(/^\/admin\/runs\/(\d+)\/(steps|session|cancel)$/);
  if (match && (method === 'GET' && match[2] !== 'cancel' || method === 'POST' && match[2] === 'cancel')) {
    const run = await env.DB.prepare('SELECT t.project_id FROM ticket_runs r JOIN tickets t ON t.id = r.ticket_id WHERE r.id = ?').bind(Number(match[1])).first<{project_id:string|null}>();
    return !!run && canWorkProject(env,user,run.project_id);
  }
  match = path.match(/^\/admin\/sites\/([^/]+)$/);
  if (match && method === 'PATCH') {
    const site = await env.DB.prepare('SELECT project_id FROM sites WHERE id = ?').bind(match[1]).first<{project_id:string}>();
    return !!site && canWorkProject(env,user,site.project_id);
  }
  match = path.match(/^\/admin\/projects\/([^/]+)\/bots(?:\/(.*))?$/);
  if (match) {
    const [, projectId, action = ''] = match;
    const allowed =
      (method === 'GET' && (action === '' || action === 'availability' || /^[^/]+$/.test(action))) ||
      (method === 'POST' && (action === '' || /^[^/]+\/(?:builds|publish|rollback|pause|resume|archive|restore)$/.test(action) || /^[^/]+\/preview\/discard$/.test(action) || /^[^/]+\/model-connection\/(?:rotate|clear|demo)$/.test(action))) ||
      (method === 'PUT' && (/^[^/]+\/manifest$/.test(action) || /^[^/]+\/model-connection$/.test(action)));
    return allowed && canWorkProject(env, user, projectId);
  }
  match = path.match(/^\/admin\/products(?:\/([^/]+))?$/);
  if (match) {
    // Products are super-admin, except the owner of a default product's single
    // project may PATCH it — the handler still gates `factoryEnabled` on
    // users.advanced, and naming stays admin-only.
    if (method !== 'PATCH' || match[1] === undefined) return false;
    return ownsDefaultProductProject(env, match[1], user.id);
  }
  match = path.match(/^\/admin\/projects\/([^/]+)(.*)$/);
  if (!match) return false;
  const [,projectId,action] = match;
  if (/^\/memberships(?:\/[^/]+)?$/.test(action)) {
    if (method === 'POST') return false; // grants are always super-admin only
    if (method === 'DELETE' && /^\/memberships\/[^/]+$/.test(action)) return ownsProject(env,user,projectId);
    if (method === 'GET' && action === '/memberships') return await ownsProject(env,user,projectId) || canWorkProject(env,user,projectId);
    return false;
  }
  if (method === 'DELETE' && action === '') return ownsProject(env,user,projectId);
  const allowed = method === 'GET' && ['', '/secrets','/site/deploys','/recipients','/integrations','/pipelines','/onboarding','/credential-access'].includes(action)
    || method === 'PATCH' && (action === '' || action === '/onboarding')
    || method === 'PUT' && (action === '/repo' || action === '/solutions' || /^\/secrets\/[^/]+$/.test(action))
    || method === 'POST' && /^\/integrations\/[^/]+\/verify$/.test(action)
    || method === 'DELETE' && (action === '/site' || /^\/secrets\/[^/]+$/.test(action))
    || method === 'POST' && (['/mentions','/git-token','/repo/create','/repo/github','/pipelines/xcode-cloud/workflow','/onboarding/chat','/steer','/site/retry','/site/publish','/site/rollback','/site/host','/site/domain','/site/rebuild','/site'].includes(action) || /^\/secrets\/[^/]+\/reveal$/.test(action));
  return allowed && canWorkProject(env,user,projectId);
}

/**
 * Auto delivery is for PTech-owned work only. A project counts as a client's
 * when it names a non-admin owner, a non-admin account is attached to it, or a
 * non-admin created it — the same `users.role = 'admin'` set `isSuperAdmin`
 * honours. Ownership that cannot be read fails closed the same way.
 */
export async function projectClientOwned(env: Env, projectId: string): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT p.owner_user_id, p.created_by,
            (SELECT u.role FROM users u WHERE u.id = p.owner_user_id) AS owner_role,
            (SELECT u.role FROM users u WHERE u.id = p.created_by) AS creator_role,
            EXISTS (SELECT 1 FROM user_projects up LEFT JOIN users u ON u.id = up.user_id
                     WHERE up.project_id = p.id AND (u.id IS NULL OR u.role <> 'admin')) AS client_attached
       FROM projects p WHERE p.id = ?`,
  )
    .bind(projectId)
    .first<{ owner_user_id: string | null; created_by: string | null; owner_role: string | null; creator_role: string | null; client_attached: number }>();
  if (!row) return true;
  return (
    row.client_attached === 1 ||
    (row.owner_user_id !== null && row.owner_role !== 'admin') ||
    (row.created_by !== null && row.creator_role !== 'admin')
  );
}

export async function sealProjectSecret(env: Env, projectId: string, name: string, value: string) {
  return sealSecret(env, 'project-secret', projectId, name, value);
}
export async function openProjectSecret(env: Env, projectId: string, name: string, sealed: string) {
  const opened = await openSecret(env, 'project-secret', projectId, name, sealed);
  return opened.plaintext;
}
