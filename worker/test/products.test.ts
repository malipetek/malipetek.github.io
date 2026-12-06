/*
 * Products (docs/software-factory/products.md): the product owns factory mode,
 * never the viewer. These tests pin the portal payload (factoryEnabled and the
 * per-project product object), the backfill, the default product's hidden
 * fields, the move's emptied-default cleanup, and who may switch factory mode.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { portal } from '../src/portal.ts';
import { callClientTool } from '../src/clientTools.ts';
import { sha256 } from '../src/shared.ts';

const MIGRATIONS = readdirSync(new URL('../migrations/', import.meta.url)).filter((f) => f.endsWith('.sql')).sort();

function applyMigrations(sql: InstanceType<typeof DatabaseSync>, upto?: string) {
  for (const file of MIGRATIONS) {
    if (upto && file >= upto) break;
    sql.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  }
}

async function fixture() {
  const sql = new DatabaseSync(':memory:');
  applyMigrations(sql);
  const DB = {
    prepare(query: string) {
      let values: any[] = [];
      const stmt = {
        bind(...args: any[]) { values = args; return stmt; },
        async first() { return sql.prepare(query).get(...values) ?? null; },
        async all() { return { results: sql.prepare(query).all(...values) }; },
        async run() { const r = sql.prepare(query).run(...values); return { meta: { changes: Number(r.changes) } }; },
      };
      return stmt;
    },
    async batch(statements: any[]) { return Promise.all(statements.map((s) => s.run())); },
  };
  const env = { DB, RATE_LIMIT: { async get() { return null; }, async put() {} }, SESSION_SECRET: 'test-project-secret-encryption-key' } as any;
  sql.exec(`INSERT INTO users(id,email,role,created_at,verified_at) VALUES
    ('owner','owner@example.com','client',1,1),
    ('advanced','advanced@example.com','client',1,1),
    ('viewer','viewer@example.com','client',1,1),
    ('reporter','reporter@example.com','client',1,1),
    ('admin','admin@example.com','admin',1,1);
    UPDATE users SET advanced = 1 WHERE id IN ('advanced','viewer');`);
  const request = async (userId: string) => {
    const token = `products-${userId}-${Math.random()}`;
    sql.prepare('INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)')
      .run(await sha256(token), userId, Math.floor(Date.now() / 1000) + 3600, 1);
    return (method: string, path: string, body?: unknown) =>
      portal.request(path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }, env, { waitUntil() {}, passThroughOnException() {} } as any);
  };
  const project = (id: string, owner: string | null, extra = '') =>
    sql.exec(`INSERT INTO projects(id,slug,name,kind,brief,created_by,owner_user_id,created_at)
      VALUES ('${id}','${id}','${id}','existing','{"what":"w","goal":"g"}',${owner ? `'${owner}'` : 'NULL'},${owner ? `'${owner}'` : 'NULL'},1);${extra}`);
  return { sql, env, request, project };
}

test('the backfill gives each existing project its own default product, factory mode copied from the owner', () => {
  const sql = new DatabaseSync(':memory:');
  applyMigrations(sql, '0061');
  sql.exec(`INSERT INTO users(id,email,role,advanced,created_at,verified_at) VALUES
    ('adv','adv@example.com','client',1,1,1),
    ('plain','plain@example.com','client',0,1,1);
    INSERT INTO projects(id,slug,name,kind,created_by,owner_user_id,created_at) VALUES
    ('pa','proj-a','A','existing','adv','adv',1),
    ('pb','proj-b','B','existing','plain','plain',1),
    ('pc','proj-c','C','existing','adv',NULL,1);`);
  sql.exec(readFileSync(new URL('../migrations/0061_products.sql', import.meta.url), 'utf8'));

  const products = sql.prepare('SELECT * FROM products ORDER BY slug').all() as any[];
  assert.equal(products.length, 3);
  for (const product of products) {
    assert.equal(product.is_default, 1);
    assert.equal(product.name, null);
  }
  const byProject = (id: string) => sql.prepare('SELECT product_id FROM projects WHERE id = ?').get(id) as any;
  assert.equal(byProject('pa').product_id, 'prod_pa');
  assert.equal(byProject('pc').product_id, 'prod_pc');
  // Factory mode came from the project owner's advanced flag, not a viewer's.
  assert.equal((sql.prepare('SELECT factory_enabled FROM products WHERE id = ?').get('prod_pa') as any).factory_enabled, 1);
  assert.equal((sql.prepare('SELECT factory_enabled FROM products WHERE id = ?').get('prod_pb') as any).factory_enabled, 0);
  assert.equal((sql.prepare('SELECT factory_enabled FROM products WHERE id = ?').get('prod_pc') as any).factory_enabled, 0);
  // The owner is the product's owner member; the ownerless project has none.
  const members = (sql.prepare('SELECT product_id, user_id, role FROM product_members ORDER BY product_id').all() as any[])
    .map((row) => ({ product_id: row.product_id, user_id: row.user_id, role: row.role }));
  assert.deepEqual(members, [
    { product_id: 'prod_pa', user_id: 'adv', role: 'owner' },
    { product_id: 'prod_pb', user_id: 'plain', role: 'owner' },
  ]);
});

test('GET /portal/me: factory mode is the product\'s, not the viewer\'s', async () => {
  const f = await fixture();
  f.project('p1', 'owner');
  // The owner is a plain client, the viewer is advanced — the viewer used to
  // see factoryEnabled true through their own flag.
  f.sql.exec(`INSERT INTO user_projects(user_id,project_id,project_role) VALUES ('viewer','p1','approver');`);

  // No product yet (pre-backfill state is impossible after the migration, so
  // file the project by hand): a default product with factory off.
  f.sql.exec(`INSERT INTO products(id,slug,name,is_default,factory_enabled,created_at,updated_at) VALUES ('prod_p1','prod-p1',NULL,1,0,1,1);
    UPDATE projects SET product_id = 'prod_p1' WHERE id = 'p1';
    INSERT INTO product_members(product_id,user_id,role,created_at) VALUES ('prod_p1','owner','owner',1);`);

  const me = await (await (await f.request('viewer'))('GET', '/portal/me')).json() as any;
  const project = me.projects.find((p: any) => p.id === 'p1');
  assert.equal(project.factoryEnabled, false, 'the advanced viewer must not leak factory mode');
  assert.deepEqual(project.product, { id: 'prod_p1', name: null, isDefault: true, factoryEnabled: false });
});

test('a reporter never gets factory mode, even on a factory product', async () => {
  const f = await fixture();
  f.project('p1', 'owner');
  f.sql.exec(`INSERT INTO products(id,slug,name,is_default,factory_enabled,created_at,updated_at) VALUES ('prod_p1','prod-p1','Named',0,1,1,1);
    UPDATE projects SET product_id = 'prod_p1' WHERE id = 'p1';
    INSERT INTO user_projects(user_id,project_id,project_role) VALUES ('reporter','p1','reporter'),('viewer','p1','approver');`);

  const me = await (await (await f.request('reporter'))('GET', '/portal/me')).json() as any;
  const project = me.projects.find((p: any) => p.id === 'p1');
  assert.equal(project.projectRole, 'reporter');
  assert.equal(project.factoryEnabled, false);
  assert.equal(project.product.factoryEnabled, true, 'the product still reports its own flag');

  // An approver on the same product sees it on.
  const other = await (await (await f.request('viewer'))('GET', '/portal/me')).json() as any;
  assert.equal(other.projects.find((p: any) => p.id === 'p1').factoryEnabled, true);
});

test('project creation files a default product: the portal and the admin route', async () => {
  const f = await fixture();
  const client = await f.request('owner');
  const res = await client('POST', '/portal/projects', { kind: 'existing', name: 'Client Site', brief: { what: 'A site', goal: 'Keep it', where: 'the page copy' } });
  assert.equal(res.status, 201, JSON.stringify(await res.json()));
  const projectId = f.sql.prepare("SELECT id FROM projects WHERE slug = 'client-site'").get() as any;
  const product = f.sql.prepare('SELECT * FROM products WHERE id = ?').get(`prod_${projectId.id}`) as any;
  assert.ok(product, 'a default product was made');
  assert.equal(product.is_default, 1);
  assert.equal(product.name, null, 'a default product stays invisible: no name');
  assert.equal(product.factory_enabled, 0, 'the owner is not advanced');
  assert.equal(f.sql.prepare('SELECT product_id FROM projects WHERE id = ?').get(projectId.id)!.product_id, product.id);
  assert.ok(f.sql.prepare("SELECT 1 FROM product_members WHERE product_id = ? AND user_id = 'owner' AND role = 'owner'").get(product.id));

  // An advanced client's new default product still starts with factory mode
  // off: users.advanced is only permission to switch it on, never the switch.
  const advanced = await f.request('advanced');
  const res2 = await advanced('POST', '/portal/projects', { kind: 'existing', name: 'Factory Site', brief: { what: 'A site', goal: 'Keep it', where: 'the page copy' } });
  assert.equal(res2.status, 201);
  const factoryProduct = f.sql.prepare('SELECT factory_enabled FROM products WHERE id = (SELECT product_id FROM projects WHERE slug = ?)').get('factory-site') as any;
  assert.equal(factoryProduct.factory_enabled, 0);

  // The admin route takes a productId instead of making a default.
  const admin = await f.request('admin');
  const created = await admin('POST', '/admin/products', { name: 'Suite' });
  assert.equal(created.status, 201);
  const suite = (await created.json()) as any;
  assert.equal(suite.isDefault, false);
  const res3 = await admin('POST', '/admin/projects', { name: 'Suite App', slug: 'suite-app', ownerUserId: 'owner', productId: suite.id });
  assert.equal(res3.status, 201, JSON.stringify(await res3.json()));
  assert.equal(f.sql.prepare('SELECT product_id FROM projects WHERE slug = ?').get('suite-app')!.product_id, suite.id);
  // Without a productId the admin route also gets a default product.
  const res4 = await admin('POST', '/admin/projects', { name: 'Bare', slug: 'bare' });
  assert.equal(res4.status, 201);
  const bare = f.sql.prepare('SELECT product_id FROM projects WHERE slug = ?').get('bare') as any;
  assert.ok(f.sql.prepare('SELECT is_default FROM products WHERE id = ?').get(bare.product_id));

  // The portal route files into a product the client belongs to, and refuses
  // one they do not.
  await admin('PUT', `/admin/products/${suite.id}/members`, { userId: 'owner@example.com', role: 'member' });
  const res5 = await client('POST', '/portal/projects', { kind: 'existing', name: 'Joined Site', productId: suite.id, brief: { what: 'A site', goal: 'Keep it', where: 'the page copy' } });
  assert.equal(res5.status, 201, JSON.stringify(await res5.json()));
  assert.equal(f.sql.prepare('SELECT product_id FROM projects WHERE slug = ?').get('joined-site')!.product_id, suite.id);
  const stranger = await f.request('viewer');
  const refused = await stranger('POST', '/portal/projects', { kind: 'existing', name: 'Foreign Site', productId: suite.id, brief: { what: 'A site', goal: 'Keep it', where: 'the page copy' } });
  assert.equal(refused.status, 403);
});

test('moving a project out of its default product deletes the emptied product', async () => {
  const f = await fixture();
  const admin = await f.request('admin');
  const res = await admin('POST', '/admin/projects', { name: 'Alone', slug: 'alone', ownerUserId: 'owner' });
  assert.equal(res.status, 201);
  const defaultProduct = f.sql.prepare('SELECT id FROM products WHERE id = (SELECT product_id FROM projects WHERE slug = ?)').get('alone') as any;
  const suite = (await (await admin('POST', '/admin/products', { name: 'Suite' })).json()) as any;

  const move = await admin('POST', `/admin/products/${suite.id}/projects`, { projectId: (await res.json() as any).id });
  assert.equal(move.status, 200);
  const result = (await move.json()) as any;
  assert.equal(result.deletedProductId, defaultProduct.id);
  assert.equal(f.sql.prepare('SELECT COUNT(*) AS n FROM products WHERE id = ?').get(defaultProduct.id)!.n, 0, 'the emptied default product is gone');
  assert.equal(f.sql.prepare('SELECT COUNT(*) AS n FROM product_members WHERE product_id = ?').get(defaultProduct.id)!.n, 0, 'its members went with it');
  assert.equal(f.sql.prepare('SELECT product_id FROM projects WHERE slug = ?').get('alone')!.product_id, suite.id);

  // Moving a project out of a non-default product leaves it standing.
  const res2 = await admin('POST', '/admin/projects', { name: 'Second', slug: 'second', ownerUserId: 'owner', productId: suite.id });
  const second = (await res2.json()) as any;
  const other = (await (await admin('POST', '/admin/products', { name: 'Other' })).json()) as any;
  const move2 = await admin('POST', `/admin/products/${other.id}/projects`, { projectId: second.id });
  assert.equal(move2.status, 200);
  assert.equal(((await move2.json()) as any).deletedProductId, null);
  assert.equal(f.sql.prepare('SELECT COUNT(*) AS n FROM products WHERE id = ?').get(suite.id)!.n, 1);
});

test('factory mode switches for an admin and an advanced owner member, nobody else', async () => {
  const f = await fixture();
  const admin = await f.request('admin');
  const res = await admin('POST', '/admin/projects', { name: 'Thing', slug: 'thing', ownerUserId: 'owner' });
  const projectId = ((await res.json()) as any).id;
  const productId = f.sql.prepare('SELECT product_id FROM projects WHERE id = ?').get(projectId)!.product_id as string;

  // Admin may switch it.
  const byAdmin = await admin('PATCH', `/admin/products/${productId}`, { factoryEnabled: true });
  assert.equal(byAdmin.status, 200);
  assert.equal(f.sql.prepare('SELECT factory_enabled FROM products WHERE id = ?').get(productId)!.factory_enabled, 1);
  await admin('PATCH', `/admin/products/${productId}`, { factoryEnabled: false });

  // A non-advanced owner member may rename but may not touch factory mode.
  const owner = await f.request('owner');
  const renamed = await owner('PATCH', `/admin/products/${productId}`, { name: 'Their Product' });
  assert.equal(renamed.status, 200, JSON.stringify(await renamed.json()));
  const denied = await owner('PATCH', `/admin/products/${productId}`, { factoryEnabled: true });
  assert.equal(denied.status, 403, JSON.stringify(await denied.json()));
  assert.equal(f.sql.prepare('SELECT factory_enabled FROM products WHERE id = ?').get(productId)!.factory_enabled, 0);

  // An advanced owner member may. 'advanced' becomes a second owner member.
  await admin('PUT', `/admin/products/${productId}/members`, { userId: 'advanced@example.com', role: 'owner' });
  const advanced = await f.request('advanced');
  const allowed = await advanced('PATCH', `/admin/products/${productId}`, { factoryEnabled: true });
  assert.equal(allowed.status, 200, JSON.stringify(await allowed.json()));
  assert.equal(f.sql.prepare('SELECT factory_enabled FROM products WHERE id = ?').get(productId)!.factory_enabled, 1);

  // A plain member, even advanced, may not patch the product at all.
  await admin('PUT', `/admin/products/${productId}/members`, { userId: 'advanced@example.com', role: 'member' });
  const asMember = await advanced('PATCH', `/admin/products/${productId}`, { factoryEnabled: false });
  assert.equal(asMember.status, 403);
  // And an unrelated advanced client is not a member at all.
  const stranger = await f.request('viewer');
  assert.equal((await stranger('PATCH', `/admin/products/${productId}`, { factoryEnabled: false })).status, 403);
});

test('product routes: list, create, rename promotes a default, members by email', async () => {
  const f = await fixture();
  const admin = await f.request('admin');
  await admin('POST', '/admin/projects', { name: 'One', slug: 'one', ownerUserId: 'owner' });
  const defaultProduct = f.sql.prepare('SELECT id FROM products WHERE is_default = 1').get() as any;

  const list = await admin('GET', '/admin/products');
  assert.equal(list.status, 200);
  const products = ((await list.json()) as any).products;
  const def = products.find((p: any) => p.id === defaultProduct.id);
  assert.equal(def.name, null);
  assert.equal(def.isDefault, true);
  assert.deepEqual(def.members, [{ userId: 'owner', role: 'owner', email: 'owner@example.com', name: null }]);

  // Naming the default product promotes it into view.
  const renamed = await admin('PATCH', `/admin/products/${defaultProduct.id}`, { name: 'One Product' });
  assert.equal(renamed.status, 200);
  assert.equal(((await renamed.json()) as any).isDefault, false);
  assert.equal(f.sql.prepare('SELECT is_default, name FROM products WHERE id = ?').get(defaultProduct.id)!.name, 'One Product');

  // Members come and go by email too.
  const member = await admin('PUT', `/admin/products/${defaultProduct.id}/members`, { userId: 'viewer@example.com', role: 'member' });
  assert.equal(member.status, 200);
  const removed = await admin('DELETE', `/admin/products/${defaultProduct.id}/members`, { userId: 'viewer@example.com' });
  assert.equal(removed.status, 200);
  assert.equal(f.sql.prepare("SELECT COUNT(*) AS n FROM product_members WHERE product_id = ? AND user_id = 'viewer'").get(defaultProduct.id)!.n, 0);

  // Non-admins get nothing but the PATCH they are an owner member of.
  const owner = await f.request('owner');
  assert.equal((await owner('GET', '/admin/products')).status, 403);
  assert.equal((await owner('POST', '/admin/products', { name: 'X' })).status, 403);
  assert.equal((await owner('POST', `/admin/products/${defaultProduct.id}/projects`, { projectId: 'x' })).status, 403);
  assert.equal((await owner('PUT', `/admin/products/${defaultProduct.id}/members`, { userId: 'viewer', role: 'member' })).status, 403);
});

test('the owner product tools reach the same admin endpoints and their permission checks', async () => {
  const f = await fixture();
  const ctx = { waitUntil() {}, passThroughOnException() {} } as any;
  const session = async (userId: string, token: string) => {
    f.sql.prepare('INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)')
      .run(await sha256(token), userId, Math.floor(Date.now() / 1000) + 3600, 1);
    return token;
  };
  const adminToken = await session('admin', 'products-admin-session');
  const created = (await callClientTool(f.env, ctx, adminToken, 'owner_product_create', { name: 'Suite' })) as any;
  assert.equal(created.name, 'Suite');
  const updated = (await callClientTool(f.env, ctx, adminToken, 'owner_product_update', { product_id: created.id, factory_enabled: true })) as any;
  assert.equal(updated.factoryEnabled, true);
  const listed = (await callClientTool(f.env, ctx, adminToken, 'owner_products', {})) as any;
  assert.ok(listed.products.some((product: any) => product.id === created.id && product.factoryEnabled));
  await callClientTool(f.env, ctx, adminToken, 'owner_product_member', { product_id: created.id, user_id: 'viewer@example.com', role: 'member' });
  const afterRemove = (await callClientTool(f.env, ctx, adminToken, 'owner_product_member', { product_id: created.id, user_id: 'viewer@example.com', remove: true })) as any;
  assert.equal(afterRemove.members.length, 0);

  const clientToken = await session('owner', 'products-client-session');
  await assert.rejects(callClientTool(f.env, ctx, clientToken, 'owner_products', {}), /forbidden/);
});
