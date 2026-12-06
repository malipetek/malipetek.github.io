/*
 * Products (docs/software-factory/products.md): the thing being built. A
 * product groups the projects that build it and holds the factory mode flag;
 * it is not inside a tenant, so its projects can belong to different tenants
 * and its members can be any users.
 *
 * A default product (name NULL, is_default = 1) is the invisible 1:1 wrapper
 * every simple client's project gets. It is never shown — until an admin
 * promotes it (gives it a name) or a second project joins it.
 *
 * This router is mounted inside the portal app (`portal.route('/', products)`
 * in portal.ts), so every route sits behind the same session guard and the
 * workbench allowlist: /admin/* is super-admin except PATCH
 * /admin/products/:id, which authorizeWorkbenchRoute also opens to the
 * product's owner members (the handler still gates `factoryEnabled` on admin
 * or an owner member with users.advanced).
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import { json, now, type Env } from './shared.ts';
import { slugify } from './setup.ts';
import type { PortalEnv } from './portal.ts';

type Ctx = Context<PortalEnv>;
const reply = (c: Ctx, data: unknown, status = 200) => json(data, status, c.req.header('Origin') ?? null);

const MAX_PRODUCT_NAME_CHARS = 80;

type ProductRow = {
  id: string;
  slug: string;
  name: string | null;
  is_default: number;
  factory_enabled: number;
  created_by: string | null;
  created_at: number;
  updated_at: number;
};

type ProductMemberRow = { user_id: string; role: string; email: string; name: string | null };

/** The API shape: a product plus the projects it groups and its members. */
async function productView(env: Env, row: ProductRow) {
  const [projects, members] = await Promise.all([
    env.DB.prepare('SELECT id FROM projects WHERE product_id = ? ORDER BY slug').bind(row.id).all<{ id: string }>(),
    env.DB.prepare(
      `SELECT pm.user_id, pm.role, u.email, u.name FROM product_members pm JOIN users u ON u.id = pm.user_id
        WHERE pm.product_id = ? ORDER BY pm.role, u.email`,
    )
      .bind(row.id)
      .all<ProductMemberRow>(),
  ]);
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    isDefault: Boolean(row.is_default),
    factoryEnabled: Boolean(row.factory_enabled),
    projectIds: (projects.results ?? []).map((project) => project.id),
    members: (members.results ?? []).map((member) => ({
      userId: member.user_id,
      role: member.role,
      email: member.email,
      name: member.name,
    })),
  };
}

/** A slug no product holds yet: the plain one, then `-2`, `-3`, … then a random tail. */
async function uniqueProductSlug(env: Env, name: string): Promise<string> {
  const base = slugify(name);
  for (let n = 1; n <= 20; n += 1) {
    const slug = n === 1 ? base : `${base}-${n}`;
    const taken = await env.DB.prepare('SELECT 1 FROM products WHERE slug = ?').bind(slug).first();
    if (!taken) return slug;
  }
  return `${base.slice(0, 34)}-${crypto.randomUUID().slice(0, 6)}`;
}

function cleanProductName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  return name && name.length <= MAX_PRODUCT_NAME_CHARS ? name : null;
}

async function readJson<T>(c: Ctx): Promise<T | null> {
  try {
    return (await c.req.json()) as T;
  } catch {
    return null;
  }
}

/** An account id, or the address of one — the lookup member changes share with PATCH /admin/clients. */
const userRef = (env: Env, identifier: string) =>
  env.DB.prepare('SELECT id FROM users WHERE id = ? OR email = ?').bind(identifier, identifier).first<{ id: string }>();

/** The caller's product_members row, when they are one. */
const memberOf = (env: Env, productId: string, userId: string) =>
  env.DB.prepare('SELECT role FROM product_members WHERE product_id = ? AND user_id = ?').bind(productId, userId).first<{ role: string }>();

/** The statements that give a brand-new project its product: either the given
 * productId, or a fresh default product the project owns alone (the project
 * owner as its owner member). Factory mode starts off: users.advanced is only
 * permission to switch it on, never a flag that turns it on by itself. */
export async function productStatements(
  env: Env,
  { projectId, projectSlug, productId, ownerUserId, t }: { projectId: string; projectSlug: string; productId?: string | null; ownerUserId: string | null; t: number },
): Promise<D1PreparedStatement[]> {
  if (productId) {
    return [env.DB.prepare('UPDATE projects SET product_id = ? WHERE id = ?').bind(productId, projectId)];
  }
  const id = `prod_${projectId}`;
  const slug = await uniqueProductSlug(env, `prod-${projectSlug}`);
  return [
    env.DB.prepare(
      `INSERT INTO products (id, slug, name, is_default, factory_enabled, created_by, created_at, updated_at)
       VALUES (?, ?, NULL, 1, 0, ?, ?, ?)`,
    ).bind(id, slug, ownerUserId, t, t),
    env.DB.prepare('UPDATE projects SET product_id = ? WHERE id = ?').bind(id, projectId),
    ...(ownerUserId
      ? [
          env.DB.prepare(`INSERT OR IGNORE INTO product_members (product_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)`).bind(
            id,
            ownerUserId,
            t,
          ),
        ]
      : []),
  ];
}

/**
 * The product the body named, checked against the caller: admins may attach a
 * project to any product; a client only to a product they are a member of.
 * 'product_not_found' when no such product exists, 'forbidden' when it is not
 * theirs to file into.
 */
export async function attachableProduct(env: Env, user: { id: string; role: string }, productId: string): Promise<'ok' | 'product_not_found' | 'forbidden'> {
  const product = await env.DB.prepare('SELECT id FROM products WHERE id = ?').bind(productId).first<{ id: string }>();
  if (!product) return 'product_not_found';
  if (user.role === 'admin') return 'ok';
  return (await memberOf(env, productId, user.id)) ? 'ok' : 'forbidden';
}

export const products = new Hono<PortalEnv>();

// The portal app mounts this router inside its /admin/* guard, but keep the
// floor here too: no session user, or an agent token, gets nothing.
products.use('/admin/products', async (c, next) => {
  if (!c.get('user')?.id) return reply(c, { error: 'unauthorized' }, 401);
  if (c.get('viaAgent')) return reply(c, { error: 'forbidden' }, 403);
  return next();
});
products.use('/admin/products/*', async (c, next) => {
  if (!c.get('user')?.id) return reply(c, { error: 'unauthorized' }, 401);
  if (c.get('viaAgent')) return reply(c, { error: 'forbidden' }, 403);
  return next();
});

const isAdmin = (c: Ctx) => c.get('user')?.role === 'admin';

/** Every product — named ones and the invisible defaults alike — with their projects and members. */
products.get('/admin/products', async (c) => {
  if (!isAdmin(c)) return reply(c, { error: 'forbidden' }, 403);
  const { results } = await c.env.DB.prepare('SELECT * FROM products ORDER BY is_default, COALESCE(name, slug)').all<ProductRow>();
  const views = await Promise.all((results ?? []).map((row) => productView(c.env, row)));
  return reply(c, { products: views });
});

/** A named product. `is_default` stays off: it is meant to be seen. */
products.post('/admin/products', async (c) => {
  if (!isAdmin(c)) return reply(c, { error: 'forbidden' }, 403);
  const body = await readJson<{ name?: unknown }>(c);
  const name = cleanProductName(body?.name);
  if (!name) return reply(c, { error: 'bad_name' }, 400);
  const t = now();
  const id = crypto.randomUUID();
  const slug = await uniqueProductSlug(c.env, name);
  try {
    await c.env.DB.prepare(
      `INSERT INTO products (id, slug, name, is_default, factory_enabled, created_by, created_at, updated_at)
       VALUES (?, ?, ?, 0, 0, ?, ?, ?)`,
    )
      .bind(id, slug, name, c.get('user').id, t, t)
      .run();
  } catch {
    return reply(c, { error: 'slug_taken' }, 409);
  }
  const row = await c.env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(id).first<ProductRow>();
  return reply(c, await productView(c.env, row!), 201);
});

/**
 * Rename a product (naming a default product promotes it into view) or switch
 * its factory mode. Admins may do both; a product's owner member may rename,
 * and may switch factory mode only when their own users.advanced allows it.
 */
products.patch('/admin/products/:id', async (c) => {
  const env = c.env;
  const user = c.get('user');
  const id = c.req.param('id');
  const admin = isAdmin(c);
  const membership = await memberOf(env, id, user.id);
  const ownerMember = membership?.role === 'owner';
  if (!admin && !ownerMember) return reply(c, { error: 'forbidden' }, 403);

  const product = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(id).first<ProductRow>();
  if (!product) return reply(c, { error: 'not_found' }, 404);

  const body = await readJson<{ name?: unknown; factoryEnabled?: unknown }>(c);
  const sets: string[] = [];
  const values: unknown[] = [];
  if (body?.name !== undefined) {
    const name = cleanProductName(body.name);
    if (!name) return reply(c, { error: 'bad_name' }, 400);
    sets.push('name = ?', 'is_default = 0');
    values.push(name);
  }
  if (body?.factoryEnabled !== undefined) {
    if (typeof body.factoryEnabled !== 'boolean') return reply(c, { error: 'bad_factory_enabled' }, 400);
    if (!admin) {
      const advanced = Boolean(
        (await env.DB.prepare('SELECT advanced FROM users WHERE id = ?').bind(user.id).first<{ advanced: number | null }>())?.advanced,
      );
      if (!advanced) return reply(c, { error: 'forbidden' }, 403);
    }
    sets.push('factory_enabled = ?');
    values.push(body.factoryEnabled ? 1 : 0);
  }
  if (!sets.length) return reply(c, { error: 'nothing_to_change' }, 400);
  sets.push('updated_at = ?');
  values.push(now(), id);
  await env.DB.prepare(`UPDATE products SET ${sets.join(', ')} WHERE id = ?`).bind(...values).run();
  const row = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(id).first<ProductRow>();
  return reply(c, await productView(env, row!));
});

/**
 * Move a project to this product. A default product left empty by the move is
 * deleted, members with it — a product only ever empties out by hand here.
 */
products.post('/admin/products/:id/projects', async (c) => {
  if (!isAdmin(c)) return reply(c, { error: 'forbidden' }, 403);
  const env = c.env;
  const productId = c.req.param('id');
  const target = await env.DB.prepare('SELECT id FROM products WHERE id = ?').bind(productId).first<{ id: string }>();
  if (!target) return reply(c, { error: 'not_found' }, 404);
  const body = await readJson<{ projectId?: unknown }>(c);
  const projectId = typeof body?.projectId === 'string' ? body.projectId.trim() : '';
  if (!projectId) return reply(c, { error: 'bad_project' }, 400);
  const project = await env.DB.prepare('SELECT id, product_id FROM projects WHERE id = ?').bind(projectId).first<{ id: string; product_id: string | null }>();
  if (!project) return reply(c, { error: 'project_not_found' }, 404);

  const oldProductId = project.product_id;
  if (oldProductId === productId) {
    const row = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(productId).first<ProductRow>();
    return reply(c, { ok: true, deletedProductId: null, product: await productView(env, row!) });
  }
  const t = now();
  const results = await env.DB.batch([
    env.DB.prepare('UPDATE projects SET product_id = ? WHERE id = ?').bind(productId, projectId),
    env.DB.prepare('UPDATE products SET updated_at = ? WHERE id = ?').bind(t, productId),
    ...(oldProductId
      ? [
          env.DB.prepare(
            `DELETE FROM product_members
              WHERE product_id = ?
                AND EXISTS (SELECT 1 FROM products p WHERE p.id = ? AND p.is_default = 1)
                AND NOT EXISTS (SELECT 1 FROM projects pr WHERE pr.product_id = ?)`,
          ).bind(oldProductId, oldProductId, oldProductId),
          env.DB.prepare(
            `DELETE FROM products WHERE id = ? AND is_default = 1 AND NOT EXISTS (SELECT 1 FROM projects WHERE product_id = ?)`,
          ).bind(oldProductId, oldProductId),
        ]
      : []),
  ]);
  const deletedProductId = oldProductId && Number(results.at(-1)?.meta?.changes ?? 0) > 0 ? oldProductId : null;
  const row = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(productId).first<ProductRow>();
  return reply(c, { ok: true, deletedProductId, product: await productView(env, row!) });
});

/** Add a member or change their role ('owner' or 'member'). The user may be an account id or an email. */
products.put('/admin/products/:id/members', async (c) => {
  if (!isAdmin(c)) return reply(c, { error: 'forbidden' }, 403);
  const env = c.env;
  const productId = c.req.param('id');
  const product = await env.DB.prepare('SELECT id FROM products WHERE id = ?').bind(productId).first<{ id: string }>();
  if (!product) return reply(c, { error: 'not_found' }, 404);
  const body = await readJson<{ userId?: unknown; role?: unknown }>(c);
  const userId = typeof body?.userId === 'string' ? body.userId.trim() : '';
  const role = body?.role === 'owner' || body?.role === 'member' ? body.role : null;
  if (!userId) return reply(c, { error: 'bad_user' }, 400);
  if (!role) return reply(c, { error: 'bad_role' }, 400);
  const account = await userRef(env, userId);
  if (!account) return reply(c, { error: 'user_not_found' }, 400);
  await env.DB.prepare(
    `INSERT INTO product_members (product_id, user_id, role, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(product_id, user_id) DO UPDATE SET role = excluded.role`,
  )
    .bind(productId, account.id, role, now())
    .run();
  const row = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(productId).first<ProductRow>();
  return reply(c, await productView(env, row!));
});

/** Remove a member. The user may be an account id or an email. */
products.delete('/admin/products/:id/members', async (c) => {
  if (!isAdmin(c)) return reply(c, { error: 'forbidden' }, 403);
  const env = c.env;
  const productId = c.req.param('id');
  const product = await env.DB.prepare('SELECT id FROM products WHERE id = ?').bind(productId).first<{ id: string }>();
  if (!product) return reply(c, { error: 'not_found' }, 404);
  const body = await readJson<{ userId?: unknown }>(c);
  const userId = typeof body?.userId === 'string' ? body.userId.trim() : '';
  if (!userId) return reply(c, { error: 'bad_user' }, 400);
  const account = await userRef(env, userId);
  if (!account) return reply(c, { error: 'user_not_found' }, 400);
  await env.DB.prepare('DELETE FROM product_members WHERE product_id = ? AND user_id = ?').bind(productId, account.id).run();
  const row = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(productId).first<ProductRow>();
  return reply(c, await productView(env, row!));
});
