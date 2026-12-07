/*
 * Products (docs/software-factory/products.md): the thing being built. A
 * product groups the projects that build it and holds the factory mode flag.
 * Its governing tenant (owner_tenant_id) is stored here; its projects can
 * still belong to different people. There is no product membership table —
 * visibility stays on the existing project membership tables.
 *
 * A default product (name NULL, is_default = 1) is the invisible 1:1 wrapper
 * every simple client's project gets. It is never shown — until an admin
 * names it, which clears is_default. A project can never be moved into one;
 * name it first.
 *
 * This router is mounted inside the portal app (`portal.route('/', products)`
 * in portal.ts), so every route sits behind the same session guard and the
 * workbench allowlist: /admin/* is super-admin except PATCH
 * /admin/products/:id, which authorizeWorkbenchRoute also opens to the owner
 * of a default product's single project (the handler still gates
 * `factoryEnabled` on users.advanced).
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import { json, now, type Env } from './shared.ts';
import { slugify } from './setup.ts';
import type { PortalEnv } from './portal.ts';
import { ownsDefaultProductProject } from './projectAccess.ts';

type Ctx = Context<PortalEnv>;
const reply = (c: Ctx, data: unknown, status = 200) => json(data, status, c.req.header('Origin') ?? null);

const MAX_PRODUCT_NAME_CHARS = 80;

type ProductRow = {
  id: string;
  slug: string;
  name: string | null;
  is_default: number;
  factory_enabled: number;
  owner_tenant_id: string | null;
  created_by: string | null;
  created_at: number;
  updated_at: number;
};

/** The API shape: a product plus the projects it groups. */
async function productView(env: Env, row: ProductRow) {
  const projects = await env.DB.prepare('SELECT id FROM projects WHERE product_id = ? ORDER BY slug').bind(row.id).all<{ id: string }>();
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    isDefault: Boolean(row.is_default),
    factoryEnabled: Boolean(row.factory_enabled),
    ownerTenantId: row.owner_tenant_id ?? null,
    projectIds: (projects.results ?? []).map((project) => project.id),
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

/** The statements that give a brand-new project its product: either the given
 * productId, or a fresh default product the project owns alone. Factory mode
 * always starts off; users.advanced is only permission to switch it on. */
export async function productStatements(
  env: Env,
  {
    projectId,
    projectSlug,
    productId,
    ownerUserId,
    ownerTenantId,
    t,
  }: {
    projectId: string;
    projectSlug: string;
    productId?: string | null;
    ownerUserId: string | null;
    ownerTenantId?: string | null;
    t: number;
  },
): Promise<D1PreparedStatement[]> {
  if (productId) {
    return [env.DB.prepare('UPDATE projects SET product_id = ? WHERE id = ?').bind(productId, projectId)];
  }
  const id = `prod_${projectId}`;
  const slug = await uniqueProductSlug(env, projectSlug);
  return [
    env.DB.prepare(
      `INSERT INTO products (id, slug, name, is_default, factory_enabled, owner_tenant_id, created_by, created_at, updated_at)
       VALUES (?, ?, NULL, 1, 0, ?, ?, ?, ?)`,
    ).bind(id, slug, ownerTenantId ?? null, ownerUserId, t, t),
    env.DB.prepare('UPDATE projects SET product_id = ? WHERE id = ?').bind(id, projectId),
  ];
}

/**
 * The product the body named, checked against the caller. Product grouping is
 * admin-only; project membership decides what a client can see, never where a
 * project is filed. 'product_not_found' when no such product exists,
 * 'product_is_default' when the target is still invisible, 'forbidden' for a
 * non-admin.
 */
export async function attachableProduct(env: Env, user: { id: string; role: string }, productId: string): Promise<'ok' | 'product_not_found' | 'product_is_default' | 'forbidden'> {
  const product = await env.DB.prepare('SELECT id, is_default FROM products WHERE id = ?').bind(productId).first<{ id: string; is_default: number }>();
  if (!product) return 'product_not_found';
  if (product.is_default) return 'product_is_default';
  return user.role === 'admin' ? 'ok' : 'forbidden';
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

/** Named products only, unless includeDefault=1 asks for the invisible defaults too. */
products.get('/admin/products', async (c) => {
  if (!isAdmin(c)) return reply(c, { error: 'forbidden' }, 403);
  const includeDefault = c.req.query('includeDefault') === '1';
  const { results } = await c.env.DB.prepare(
    `SELECT * FROM products ${includeDefault ? '' : 'WHERE is_default = 0'} ORDER BY is_default, COALESCE(name, slug)`,
  ).all<ProductRow>();
  const views = await Promise.all((results ?? []).map((row) => productView(c.env, row)));
  return reply(c, { products: views });
});

/** A named product. `is_default` stays off: it is meant to be seen. */
products.post('/admin/products', async (c) => {
  if (!isAdmin(c)) return reply(c, { error: 'forbidden' }, 403);
  const body = await readJson<{ name?: unknown; ownerTenantId?: unknown }>(c);
  const name = cleanProductName(body?.name);
  if (!name) return reply(c, { error: 'bad_name' }, 400);
  let ownerTenantId: string | null = null;
  if (body?.ownerTenantId !== undefined && body.ownerTenantId !== null) {
    if (typeof body.ownerTenantId !== 'string' || !body.ownerTenantId.trim()) return reply(c, { error: 'bad_owner_tenant' }, 400);
    ownerTenantId = body.ownerTenantId.trim();
    const tenant = await c.env.DB.prepare('SELECT id FROM tenants WHERE id = ?').bind(ownerTenantId).first<{ id: string }>();
    if (!tenant) return reply(c, { error: 'tenant_not_found' }, 400);
  }
  const t = now();
  const id = crypto.randomUUID();
  const slug = await uniqueProductSlug(c.env, name);
  try {
    await c.env.DB.prepare(
      `INSERT INTO products (id, slug, name, is_default, factory_enabled, owner_tenant_id, created_by, created_at, updated_at)
       VALUES (?, ?, ?, 0, 0, ?, ?, ?, ?)`,
    )
      .bind(id, slug, name, ownerTenantId, c.get('user').id, t, t)
      .run();
  } catch {
    return reply(c, { error: 'slug_taken' }, 409);
  }
  const row = await c.env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(id).first<ProductRow>();
  return reply(c, await productView(c.env, row!), 201);
});

/**
 * Rename a product (naming a default product clears is_default) or switch its
 * factory mode. Admins may do both on any product; the owner of a default
 * product's single project may switch factory mode only, and only when their
 * own users.advanced allows it. Named products are admin-only.
 */
products.patch('/admin/products/:id', async (c) => {
  const env = c.env;
  const user = c.get('user');
  const id = c.req.param('id');
  const admin = isAdmin(c);
  const defaultOwner = admin ? false : await ownsDefaultProductProject(env, id, user.id);
  if (!admin && !defaultOwner) return reply(c, { error: 'forbidden' }, 403);

  const product = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(id).first<ProductRow>();
  if (!product) return reply(c, { error: 'not_found' }, 404);

  const body = await readJson<{ name?: unknown; factoryEnabled?: unknown }>(c);
  const sets: string[] = [];
  const values: unknown[] = [];
  if (body?.name !== undefined) {
    if (!admin) return reply(c, { error: 'forbidden' }, 403);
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
 * Move a project to this product. A default product is never a target — name
 * it first. A default product left empty by the move is deleted.
 */
products.post('/admin/products/:id/projects', async (c) => {
  if (!isAdmin(c)) return reply(c, { error: 'forbidden' }, 403);
  const env = c.env;
  const productId = c.req.param('id');
  const target = await env.DB.prepare('SELECT id, is_default FROM products WHERE id = ?').bind(productId).first<{ id: string; is_default: number }>();
  if (!target) return reply(c, { error: 'not_found' }, 404);
  if (target.is_default) return reply(c, { error: 'product_is_default' }, 409);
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
            `DELETE FROM products WHERE id = ? AND is_default = 1 AND NOT EXISTS (SELECT 1 FROM projects WHERE product_id = ?)`,
          ).bind(oldProductId, oldProductId),
        ]
      : []),
  ]);
  const deletedProductId = oldProductId && Number(results.at(-1)?.meta?.changes ?? 0) > 0 ? oldProductId : null;
  const row = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(productId).first<ProductRow>();
  return reply(c, { ok: true, deletedProductId, product: await productView(env, row!) });
});

/** Delete an empty named product. Anything else is product_not_empty. */
products.delete('/admin/products/:id', async (c) => {
  if (!isAdmin(c)) return reply(c, { error: 'forbidden' }, 403);
  const env = c.env;
  const productId = c.req.param('id');
  const product = await env.DB.prepare('SELECT id, is_default FROM products WHERE id = ?').bind(productId).first<{ id: string; is_default: number }>();
  if (!product) return reply(c, { error: 'not_found' }, 404);
  const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM projects WHERE product_id = ?').bind(productId).first<{ n: number }>();
  if (product.is_default || (count?.n ?? 0) > 0) return reply(c, { error: 'product_not_empty' }, 409);
  await env.DB.prepare('DELETE FROM products WHERE id = ?').bind(productId).run();
  return reply(c, { ok: true });
});
