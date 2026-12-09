/*
 * Products (docs/software-factory/products.md): the product owns factory mode,
 * never the viewer. These tests pin the backfill, governing tenant, hidden
 * defaults, slug collisions, move/delete rules, and who may switch factory mode.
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
    async batch(statements: any[]) {
      const out = [];
      for (const statement of statements) out.push(await statement.run());
      return out;
    },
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

test('the backfill copies the project tenant and turns factory on only for an advanced non-admin owner', () => {
  const sql = new DatabaseSync(':memory:');
  applyMigrations(sql, '0061');
  sql.exec(`INSERT INTO users(id,email,role,advanced,created_at,verified_at) VALUES
    ('adv','adv@example.com','client',1,1,1),
    ('plain','plain@example.com','client',0,1,1),
    ('boss','boss@example.com','admin',1,1,1);
    INSERT INTO tenants(id,slug,name,owner_user_id,created_at,updated_at) VALUES
    ('ten_adv','ten-adv','Advanced','adv',1,1),
    ('ten_plain','ten-plain','Plain','plain',1,1),
    ('ten_boss','ten-boss','Boss','boss',1,1);
    INSERT INTO projects(id,slug,name,kind,created_by,owner_user_id,tenant_id,created_at) VALUES
    ('pa','proj-a','A','existing','adv','adv','ten_adv',1),
    ('pb','proj-b','B','existing','plain','plain','ten_plain',1),
    ('pc','proj-c','C','existing','boss','boss','ten_boss',1),
    ('pd','proj-d','D','existing','adv',NULL,NULL,1);`);
  sql.exec(readFileSync(new URL('../migrations/0061_products.sql', import.meta.url), 'utf8'));

  const products = sql.prepare('SELECT * FROM products ORDER BY slug').all() as any[];
  assert.equal(products.length, 4);
  for (const product of products) {
    assert.equal(product.is_default, 1);
    assert.equal(product.name, null);
  }
  const byId = (id: string) => sql.prepare('SELECT factory_enabled, owner_tenant_id, slug FROM products WHERE id = ?').get(id) as any;
  assert.deepEqual({ ...byId('prod_pa') }, { factory_enabled: 1, owner_tenant_id: 'ten_adv', slug: 'proj-a' });
  assert.deepEqual({ ...byId('prod_pb') }, { factory_enabled: 0, owner_tenant_id: 'ten_plain', slug: 'proj-b' });
  assert.deepEqual({ ...byId('prod_pc') }, { factory_enabled: 0, owner_tenant_id: 'ten_boss', slug: 'proj-c' }, 'an admin-owned project backfills with factory off');
  assert.deepEqual({ ...byId('prod_pd') }, { factory_enabled: 0, owner_tenant_id: null, slug: 'proj-d' });
  const byProject = (id: string) => sql.prepare('SELECT product_id FROM projects WHERE id = ?').get(id) as any;
  assert.equal(byProject('pa').product_id, 'prod_pa');
  assert.equal(byProject('pd').product_id, 'prod_pd');
  assert.equal(sql.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'product_members'").get(), undefined);
});

test('migration 0063 backfills each product main project by oldest created_at, then id', () => {
  const sql = new DatabaseSync(':memory:');
  applyMigrations(sql, '0063');
  sql.exec(`INSERT INTO products(id,slug,name,is_default,factory_enabled,created_at,updated_at) VALUES
    ('prod1','prod1',NULL,0,0,1,1),
    ('prod2','prod2',NULL,0,0,1,1);
    INSERT INTO projects(id,slug,name,kind,created_at,product_id) VALUES
    ('pnew','pnew','New','existing',10,'prod1'),
    ('pold','pold','Old','existing',2,'prod1'),
    ('pz','pz','Z','existing',5,'prod2'),
    ('pa','pa','A','existing',5,'prod2');`);
  sql.exec(readFileSync(new URL('../migrations/0063_product_main_project.sql', import.meta.url), 'utf8'));

  const rows = sql.prepare('SELECT id, main_project_id FROM products ORDER BY id').all() as any[];
  assert.deepEqual(rows.map((row) => [row.id, row.main_project_id]), [
    ['prod1', 'pold'],
    ['prod2', 'pa'],
  ]);
});

test('GET /portal/me: factory mode is the product\'s, not the viewer\'s', async () => {
  const f = await fixture();
  f.project('p1', 'owner');
  f.sql.exec(`INSERT INTO user_projects(user_id,project_id,project_role) VALUES ('viewer','p1','approver');
    INSERT INTO products(id,slug,name,is_default,factory_enabled,created_at,updated_at) VALUES ('prod_p1','p1',NULL,1,0,1,1);
    UPDATE projects SET product_id = 'prod_p1' WHERE id = 'p1';`);

  const me = await (await (await f.request('viewer'))('GET', '/portal/me')).json() as any;
  const project = me.projects.find((p: any) => p.id === 'p1');
  assert.equal(project.factoryEnabled, false, 'the advanced viewer must not leak factory mode');
  assert.deepEqual(project.product, { id: 'prod_p1', name: null, isDefault: true, factoryEnabled: false });
});

test('a reporter never gets factory mode, even on a factory product', async () => {
  const f = await fixture();
  f.project('p1', 'owner');
  f.sql.exec(`INSERT INTO products(id,slug,name,is_default,factory_enabled,created_at,updated_at) VALUES ('prod_p1','p1','Named',0,1,1,1);
    UPDATE projects SET product_id = 'prod_p1' WHERE id = 'p1';
    INSERT INTO user_projects(user_id,project_id,project_role) VALUES ('reporter','p1','reporter'),('viewer','p1','approver');`);

  const me = await (await (await f.request('reporter'))('GET', '/portal/me')).json() as any;
  const project = me.projects.find((p: any) => p.id === 'p1');
  assert.equal(project.projectRole, 'reporter');
  assert.equal(project.factoryEnabled, false);
  assert.equal(project.product.factoryEnabled, true, 'the product still reports its own flag');

  const other = await (await (await f.request('viewer'))('GET', '/portal/me')).json() as any;
  assert.equal(other.projects.find((p: any) => p.id === 'p1').factoryEnabled, true);
});

test('project creation files a default product with factory off, the project tenant, and a collision-safe slug', async () => {
  const f = await fixture();
  const client = await f.request('owner');
  const res = await client('POST', '/portal/projects', { kind: 'existing', name: 'Client Site', brief: { what: 'A site', goal: 'Keep it', where: 'the page copy' } });
  assert.equal(res.status, 201, JSON.stringify(await res.json()));
  const projectRow = f.sql.prepare("SELECT id, tenant_id, product_id FROM projects WHERE slug = 'client-site'").get() as any;
  assert.equal(projectRow.tenant_id, 'ten_owner');
  const product = f.sql.prepare('SELECT * FROM products WHERE id = ?').get(projectRow.product_id) as any;
  assert.ok(product, 'a default product was made');
  assert.equal(product.is_default, 1);
  assert.equal(product.name, null, 'a default product stays invisible: no name');
  assert.equal(product.factory_enabled, 0, 'new default products always start with factory off');
  assert.equal(product.owner_tenant_id, 'ten_owner');
  assert.equal(product.main_project_id, projectRow.id);
  assert.equal(product.slug, 'client-site');

  // An advanced client's new default product still starts with factory mode
  // off: users.advanced is only permission to switch it on, never the switch.
  const advanced = await f.request('advanced');
  const res2 = await advanced('POST', '/portal/projects', { kind: 'existing', name: 'Factory Site', brief: { what: 'A site', goal: 'Keep it', where: 'the page copy' } });
  assert.equal(res2.status, 201);
  const factoryProduct = f.sql.prepare('SELECT factory_enabled, owner_tenant_id FROM products WHERE id = (SELECT product_id FROM projects WHERE slug = ?)').get('factory-site') as any;
  assert.deepEqual({ ...factoryProduct }, { factory_enabled: 0, owner_tenant_id: 'ten_advanced' });

  // A named product already holding the plain slug does not break the default:
  // the same unique-slug helper moves it to `-2`.
  const admin = await f.request('admin');
  const named = await admin('POST', '/admin/products', { name: 'Collision Site' });
  assert.equal(named.status, 201);
  const res3 = await client('POST', '/portal/projects', { kind: 'existing', name: 'Collision Site', brief: { what: 'A site', goal: 'Keep it', where: 'the page copy' } });
  assert.equal(res3.status, 201, JSON.stringify(await res3.json()));
  const collision = f.sql.prepare('SELECT slug FROM products WHERE id = (SELECT product_id FROM projects WHERE slug = ?)').get('collision-site') as any;
  assert.equal(collision.slug, 'collision-site-2');

  // The admin route takes a productId instead of making a default.
  const created = await admin('POST', '/admin/products', { name: 'Suite' });
  assert.equal(created.status, 201);
  const suite = (await created.json()) as any;
  const res4 = await admin('POST', '/admin/projects', { name: 'Suite App', slug: 'suite-app', ownerUserId: 'owner', productId: suite.id });
  assert.equal(res4.status, 201, JSON.stringify(await res4.json()));
  assert.equal(f.sql.prepare('SELECT product_id FROM projects WHERE slug = ?').get('suite-app')!.product_id, suite.id);

  // Without product memberships, product grouping is admin-only: even the
  // owner of a project inside the product cannot file another one into it.
  const joined = await client('POST', '/portal/projects', { kind: 'existing', name: 'Joined Site', productId: suite.id, brief: { what: 'A site', goal: 'Keep it', where: 'the page copy' } });
  assert.equal(joined.status, 403);
  const stranger = await f.request('viewer');
  const refused = await stranger('POST', '/portal/projects', { kind: 'existing', name: 'Foreign Site', productId: suite.id, brief: { what: 'A site', goal: 'Keep it', where: 'the page copy' } });
  assert.equal(refused.status, 403);
});

test('moving a project: a default target is 409, and an emptied default is deleted', async () => {
  const f = await fixture();
  const admin = await f.request('admin');
  const res = await admin('POST', '/admin/projects', { name: 'Alone', slug: 'alone', ownerUserId: 'owner' });
  assert.equal(res.status, 201);
  const alone = (await res.json()) as any;
  const defaultProduct = f.sql.prepare('SELECT id FROM products WHERE id = (SELECT product_id FROM projects WHERE slug = ?)').get('alone') as any;

  const intoDefault = await admin('POST', `/admin/products/${defaultProduct.id}/projects`, { projectId: alone.id });
  assert.equal(intoDefault.status, 409);
  assert.equal(((await intoDefault.json()) as any).error, 'product_is_default');
  const createIntoDefault = await admin('POST', '/admin/projects', { name: 'No Default Join', slug: 'no-default-join', ownerUserId: 'owner', productId: defaultProduct.id });
  assert.equal(createIntoDefault.status, 409);
  assert.equal(((await createIntoDefault.json()) as any).error, 'product_is_default');

  const suite = (await (await admin('POST', '/admin/products', { name: 'Suite' })).json()) as any;
  const move = await admin('POST', `/admin/products/${suite.id}/projects`, { projectId: alone.id });
  assert.equal(move.status, 200);
  const result = (await move.json()) as any;
  assert.equal(result.deletedProductId, defaultProduct.id);
  assert.equal(f.sql.prepare('SELECT COUNT(*) AS n FROM products WHERE id = ?').get(defaultProduct.id)!.n, 0, 'the emptied default product is gone');
  assert.equal(f.sql.prepare('SELECT product_id FROM projects WHERE slug = ?').get('alone')!.product_id, suite.id);

  // Moving a project out of a non-default product leaves it standing.
  const res2 = await admin('POST', '/admin/projects', { name: 'Second', slug: 'second', ownerUserId: 'owner', productId: suite.id });
  const second = (await res2.json()) as any;
  const other = (await (await admin('POST', '/admin/products', { name: 'Other' })).json()) as any;
  const move2 = await admin('POST', `/admin/products/${other.id}/projects`, { projectId: second.id });
  assert.equal(move2.status, 200);
  assert.equal(((await move2.json()) as any).deletedProductId, null);
  assert.equal(f.sql.prepare('SELECT COUNT(*) AS n FROM products WHERE id = ?').get(suite.id)!.n, 1);

  const res3 = await admin('POST', '/admin/projects', { name: 'Third', slug: 'third', ownerUserId: 'owner', productId: suite.id });
  const third = (await res3.json()) as any;
  const moveMain = await admin('POST', `/admin/products/${other.id}/projects`, { projectId: alone.id });
  assert.equal(moveMain.status, 200);
  assert.equal(f.sql.prepare('SELECT main_project_id FROM products WHERE id = ?').get(suite.id)!.main_project_id, third.id);
  assert.equal(f.sql.prepare('SELECT main_project_id FROM products WHERE id = ?').get(other.id)!.main_project_id, second.id);
});

test('factory mode switches for an admin and the advanced owner of a default product, never for named-product owners', async () => {
  const f = await fixture();
  const admin = await f.request('admin');
  const res = await admin('POST', '/admin/projects', { name: 'Thing', slug: 'thing', ownerUserId: 'advanced' });
  const projectId = ((await res.json()) as any).id;
  const productId = f.sql.prepare('SELECT product_id FROM projects WHERE id = ?').get(projectId)!.product_id as string;

  const byAdmin = await admin('PATCH', `/admin/products/${productId}`, { factoryEnabled: true });
  assert.equal(byAdmin.status, 200);
  assert.equal(f.sql.prepare('SELECT factory_enabled FROM products WHERE id = ?').get(productId)!.factory_enabled, 1);
  await admin('PATCH', `/admin/products/${productId}`, { factoryEnabled: false });

  // The advanced owner of the default product's single project may switch it.
  const advanced = await f.request('advanced');
  const allowed = await advanced('PATCH', `/admin/products/${productId}`, { factoryEnabled: true });
  assert.equal(allowed.status, 200, JSON.stringify(await allowed.json()));
  assert.equal(f.sql.prepare('SELECT factory_enabled FROM products WHERE id = ?').get(productId)!.factory_enabled, 1);

  // Even that owner may not name it; naming is admin-only.
  assert.equal((await advanced('PATCH', `/admin/products/${productId}`, { name: 'Theirs' })).status, 403);

  // A non-advanced owner may not switch their own default product.
  const res2 = await admin('POST', '/admin/projects', { name: 'Plain Thing', slug: 'plain-thing', ownerUserId: 'owner' });
  const plainProduct = f.sql.prepare('SELECT product_id FROM projects WHERE id = ?').get(((await res2.json()) as any).id)!.product_id as string;
  const owner = await f.request('owner');
  assert.equal((await owner('PATCH', `/admin/products/${plainProduct}`, { factoryEnabled: true })).status, 403);

  // An unrelated advanced client gets nothing.
  const stranger = await f.request('viewer');
  assert.equal((await stranger('PATCH', `/admin/products/${productId}`, { factoryEnabled: false })).status, 403);

  // Once named, the product is admin-only even for its project owner.
  const named = await admin('PATCH', `/admin/products/${productId}`, { name: 'Thing Product' });
  assert.equal(named.status, 200);
  assert.equal(((await named.json()) as any).isDefault, false);
  assert.equal((await advanced('PATCH', `/admin/products/${productId}`, { factoryEnabled: false })).status, 403);
  assert.equal((await admin('PATCH', `/admin/products/${productId}`, { factoryEnabled: false })).status, 200);
});

test('product list and detail expose the main project, project roster, app counts and helper apps', async () => {
  const f = await fixture();
  const admin = await f.request('admin');
  const suite = (await (await admin('POST', '/admin/products', { name: 'Suite' })).json()) as any;
  const mainRes = await admin('POST', '/admin/projects', { name: 'Main Website', slug: 'main-website', ownerUserId: 'owner', productId: suite.id });
  assert.equal(mainRes.status, 201, JSON.stringify(await mainRes.json()));
  const helperRes = await admin('POST', '/admin/projects', { name: 'SEO Tracker Project', slug: 'seo-tracker-project', ownerUserId: 'owner', productId: suite.id });
  assert.equal(helperRes.status, 201, JSON.stringify(await helperRes.json()));
  const mainProjectId = f.sql.prepare("SELECT id FROM projects WHERE slug = 'main-website'").get()!.id as string;
  const helperProjectId = f.sql.prepare("SELECT id FROM projects WHERE slug = 'seo-tracker-project'").get()!.id as string;

  f.sql.exec(`INSERT OR IGNORE INTO tenants(id,slug,name,owner_user_id,created_at,updated_at) VALUES ('ten_owner','ten-owner','Owner','owner',1,1);
    INSERT INTO connectors(id,tenant_id,slug,name,auth_kind,created_at,updated_at) VALUES
      ('conn','ten_owner','conn','Connector','none',1,1);
    INSERT INTO connector_bindings(id,tenant_id,project_id,connector_id,label,created_at,updated_at) VALUES
      ('binding','ten_owner','${mainProjectId}','conn','Binding',1,1);
    INSERT INTO artifacts(id,tenant_id,project_id,slug,name,mode,app_kind,manifest_json,preview_release_id,production_release_id,status,created_at,updated_at) VALUES
      ('art-live','ten_owner','${mainProjectId}','seo-tracker','Artifact row','portal_app','web_ui','{"name":"SEO Tracker","token":"secret-value"}','rel-preview','rel-prod','active',1,10),
      ('art-archived','ten_owner','${helperProjectId}','old-dashboard','Old dashboard','portal_app',NULL,'{}',NULL,NULL,'archived',1,20);
    INSERT INTO queued_writes(id,tenant_id,project_id,binding_id,operation,resource,payload_json,mode,principal_type,principal_id,status,created_at) VALUES
      ('qw-pending','ten_owner','${helperProjectId}','binding','update','thing','{}','deferred_outbox','user','owner','pending',1),
      ('qw-approved','ten_owner','${helperProjectId}','binding','update','thing','{}','deferred_outbox','user','owner','approved',1);`);

  const list = await admin('GET', '/admin/products');
  assert.equal(list.status, 200);
  const row = ((await list.json()) as any).products.find((product: any) => product.id === suite.id);
  assert.ok(row);
  assert.equal(row.displayName, 'Suite');
  assert.equal(row.mainProjectId, mainProjectId, 'the first project filed under a product becomes its main project');
  assert.deepEqual(row.projectIds.sort(), [mainProjectId, helperProjectId].sort());
  const projectsById = new Map(row.projects.map((project: any) => [project.id, project]));
  assert.deepEqual(projectsById.get(mainProjectId), {
    id: mainProjectId,
    name: 'Main Website',
    slug: 'main-website',
    isMain: true,
    ownerUserId: 'owner',
    tenantId: projectsById.get(mainProjectId).tenantId,
  });
  assert.equal(projectsById.get(helperProjectId).isMain, false);
  assert.equal(row.appCount, 1, 'archived artifacts do not count as apps');
  assert.equal(row.liveCount, 1);
  assert.equal(row.pendingApprovals, 1);

  const detail = await admin('GET', `/admin/products/${suite.id}`);
  assert.equal(detail.status, 200);
  const body = (await detail.json()) as any;
  assert.equal(body.product.id, suite.id);
  assert.equal(body.product.mainProjectId, mainProjectId);
  assert.equal(body.product.apps.length, 2);
  const appsById = new Map(body.product.apps.map((app: any) => [app.id, app]));
  assert.deepEqual(appsById.get('art-live'), {
    id: 'art-live',
    slug: 'seo-tracker',
    name: 'SEO Tracker',
    mode: 'portal_app',
    appKind: 'web_ui',
    status: 'active',
    previewReleaseId: 'rel-preview',
    productionReleaseId: 'rel-prod',
    updatedAt: 10,
    tenantId: 'ten_owner',
    attachedTo: 'project',
    projectId: mainProjectId,
    projectName: 'Main Website',
  });
  assert.equal(appsById.get('art-archived').name, 'Old dashboard', 'without a manifest name the app keeps its own name');
  assert.equal(JSON.stringify(body).includes('secret-value'), false, 'manifests and secrets never leave the route');
  assert.equal((await admin('GET', '/admin/products/not-there')).status, 404);
  const owner = await f.request('owner');
  assert.equal((await owner('GET', `/admin/products/${suite.id}`)).status, 403);
});

test('PATCH mainProjectId accepts only a project inside the product', async () => {
  const f = await fixture();
  const admin = await f.request('admin');
  const suite = (await (await admin('POST', '/admin/products', { name: 'Suite' })).json()) as any;
  for (const slug of ['main-site', 'helper-app', 'outside-app']) {
    const targetProduct = slug === 'outside-app' ? {} : { productId: suite.id };
    const res = await admin('POST', '/admin/projects', { name: slug, slug, ownerUserId: 'owner', ...targetProduct });
    assert.equal(res.status, 201, JSON.stringify(await res.json()));
  }
  const mainId = f.sql.prepare("SELECT id FROM projects WHERE slug = 'main-site'").get()!.id as string;
  const helperId = f.sql.prepare("SELECT id FROM projects WHERE slug = 'helper-app'").get()!.id as string;
  const outsideId = f.sql.prepare("SELECT id FROM projects WHERE slug = 'outside-app'").get()!.id as string;

  const changed = await admin('PATCH', `/admin/products/${suite.id}`, { mainProjectId: helperId });
  assert.equal(changed.status, 200);
  const product = (await changed.json()) as any;
  assert.equal(product.mainProjectId, helperId);
  assert.equal(product.projects.find((project: any) => project.id === helperId).isMain, true);
  assert.equal(product.projects.find((project: any) => project.id === mainId).isMain, false);

  const wrong = await admin('PATCH', `/admin/products/${suite.id}`, { mainProjectId: outsideId });
  assert.equal(wrong.status, 400);
  assert.equal(((await wrong.json()) as any).error, 'project_not_in_product');
  const missing = await admin('PATCH', `/admin/products/${suite.id}`, { mainProjectId: 'missing' });
  assert.equal(missing.status, 400);
  assert.equal(((await missing.json()) as any).error, 'project_not_in_product');
});

test('product routes: named-only list, includeDefault, exact fields, rename clears default, delete rules', async () => {
  const f = await fixture();
  const admin = await f.request('admin');
  await admin('POST', '/admin/projects', { name: 'One', slug: 'one', ownerUserId: 'owner' });
  const defaultProduct = f.sql.prepare('SELECT id FROM products WHERE is_default = 1').get() as any;

  let list = await admin('GET', '/admin/products');
  assert.equal(list.status, 200);
  assert.deepEqual(((await list.json()) as any).products, [], 'defaults are hidden by default');

  const created = await admin('POST', '/admin/products', { name: 'Suite', ownerTenantId: 'ten_owner' });
  assert.equal(created.status, 201);
  const suite = (await created.json()) as any;
  assert.equal(suite.ownerTenantId, 'ten_owner');

  list = await admin('GET', '/admin/products');
  const products = ((await list.json()) as any).products;
  assert.equal(products.length, 1);
  assert.equal(products[0].id, suite.id);
  assert.deepEqual(Object.keys(products[0]).sort(), ['appCount', 'displayName', 'factoryEnabled', 'id', 'isDefault', 'liveCount', 'mainProjectId', 'name', 'ownerTenantId', 'pendingApprovals', 'projectIds', 'projects', 'slug']);
  assert.equal(products[0].members, undefined);

  const all = await admin('GET', '/admin/products?includeDefault=1');
  const listed = ((await all.json()) as any).products;
  assert.equal(listed.length, 2);
  assert.ok(listed.some((p: any) => p.id === defaultProduct.id && p.isDefault));

  // Naming the default product clears is_default.
  const renamed = await admin('PATCH', `/admin/products/${defaultProduct.id}`, { name: 'One Product' });
  assert.equal(renamed.status, 200);
  assert.equal(((await renamed.json()) as any).isDefault, false);
  assert.equal(f.sql.prepare('SELECT is_default, name FROM products WHERE id = ?').get(defaultProduct.id)!.name, 'One Product');

  // A named product holding a project cannot be deleted; an empty named one can.
  const nonEmpty = await admin('DELETE', `/admin/products/${defaultProduct.id}`);
  assert.equal(nonEmpty.status, 409);
  assert.equal(((await nonEmpty.json()) as any).error, 'product_not_empty');
  const empty = (await (await admin('POST', '/admin/products', { name: 'Empty' })).json()) as any;
  assert.equal((await admin('DELETE', `/admin/products/${empty.id}`)).status, 200);
  assert.equal(f.sql.prepare('SELECT COUNT(*) AS n FROM products WHERE id = ?').get(empty.id)!.n, 0);

  // Even an empty default product is not DELETE-able by hand.
  f.sql.exec(`INSERT INTO products(id,slug,name,is_default,factory_enabled,created_at,updated_at) VALUES ('empty-default','empty-default',NULL,1,0,1,1)`);
  assert.equal((await admin('DELETE', '/admin/products/empty-default')).status, 409);

  // Non-admins get nothing but the default-product PATCH the guard allows.
  const owner = await f.request('owner');
  assert.equal((await owner('GET', '/admin/products')).status, 403);
  assert.equal((await owner('POST', '/admin/products', { name: 'X' })).status, 403);
  assert.equal((await owner('POST', `/admin/products/${suite.id}/projects`, { projectId: 'x' })).status, 403);
  assert.equal((await owner('DELETE', `/admin/products/${suite.id}`)).status, 403);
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
  assert.deepEqual(Object.keys(created).sort(), ['appCount', 'displayName', 'factoryEnabled', 'id', 'isDefault', 'liveCount', 'mainProjectId', 'name', 'ownerTenantId', 'pendingApprovals', 'projectIds', 'projects', 'slug']);
  const updated = (await callClientTool(f.env, ctx, adminToken, 'owner_product_update', { product_id: created.id, factory_enabled: true })) as any;
  assert.equal(updated.factoryEnabled, true);
  const listed = (await callClientTool(f.env, ctx, adminToken, 'owner_products', {})) as any;
  assert.ok(listed.products.some((product: any) => product.id === created.id && product.factoryEnabled));
  const deleted = (await callClientTool(f.env, ctx, adminToken, 'owner_product_delete', { product_id: created.id })) as any;
  assert.equal(deleted.ok, true);

  const admin = await f.request('admin');
  const project = (await (await admin('POST', '/admin/projects', { name: 'Tooled', slug: 'tooled', ownerUserId: 'owner' })).json()) as any;
  const defaultProduct = f.sql.prepare('SELECT product_id FROM projects WHERE id = ?').get(project.id)!;
  const target = (await callClientTool(f.env, ctx, adminToken, 'owner_product_create', { name: 'Target' })) as any;
  const targetDetail = (await callClientTool(f.env, ctx, adminToken, 'owner_product', { product_id: target.id })) as any;
  assert.equal(targetDetail.product.id, target.id);
  assert.deepEqual(targetDetail.product.apps, []);
  await assert.rejects(
    callClientTool(f.env, ctx, adminToken, 'owner_product_move_project', { product_id: defaultProduct.product_id, project_id: project.id }),
    /product_is_default/,
  );
  const moved = (await callClientTool(f.env, ctx, adminToken, 'owner_product_move_project', { product_id: target.id, project_id: project.id })) as any;
  assert.equal(moved.deletedProductId, defaultProduct.product_id);
  const second = (await (await admin('POST', '/admin/projects', { name: 'Second Tooled', slug: 'second-tooled', ownerUserId: 'owner', productId: target.id })).json()) as any;
  const repointed = (await callClientTool(f.env, ctx, adminToken, 'product_set_main_project', { product_id: target.id, project_id: second.id })) as any;
  assert.equal(repointed.mainProjectId, second.id);
  assert.equal(repointed.projects.find((row: any) => row.id === second.id).isMain, true);
  await assert.rejects(
    callClientTool(f.env, ctx, adminToken, 'product_set_main_project', { product_id: target.id, project_id: 'not-in-product' }),
    /project_not_in_product/,
  );
  await assert.rejects(callClientTool(f.env, ctx, adminToken, 'owner_product_delete', { product_id: target.id }), /product_not_empty/);

  const clientToken = await session('owner', 'products-client-session');
  await assert.rejects(callClientTool(f.env, ctx, clientToken, 'owner_products', {}), /forbidden/);
});

test('an app attaches to a whole product or to one project, never both or neither', async () => {
  const f = await fixture();
  const admin = await f.request('admin');
  f.sql.exec(`INSERT OR IGNORE INTO tenants(id,slug,name,owner_user_id,created_at,updated_at) VALUES
    ('ten_owner','ten-owner','Owner','owner',1,1), ('ten_other','ten-other','Other','advanced',1,1);`);
  const suite = (await (await admin('POST', '/admin/products', { name: 'Suite', ownerTenantId: 'ten_owner' })).json()) as any;
  assert.equal((await admin('POST', '/admin/projects', { name: 'Website', slug: 'website', ownerUserId: 'owner', productId: suite.id })).status, 201);
  const websiteId = f.sql.prepare("SELECT id FROM projects WHERE slug = 'website'").get()!.id as string;
  const { createArtifact, listArtifacts } = await import('../src/portalApps.ts');

  const marketing = await createArtifact(f.env, { tenantId: 'ten_owner', productId: suite.id, slug: 'marketing', name: 'Marketing', mode: 'external_target' });
  assert.equal(marketing.productId, suite.id);
  assert.equal(marketing.projectId, null);
  const seo = await createArtifact(f.env, { tenantId: 'ten_owner', projectId: websiteId, slug: 'seo', name: 'SEO', mode: 'external_target' });
  assert.equal(seo.projectId, websiteId);
  assert.equal(seo.productId, null);

  await assert.rejects(createArtifact(f.env, { tenantId: 'ten_owner', slug: 'none', name: 'None', mode: 'external_target' }), /scope_required/);
  await assert.rejects(createArtifact(f.env, { tenantId: 'ten_owner', productId: suite.id, projectId: websiteId, slug: 'both', name: 'Both', mode: 'external_target' }), /scope_ambiguous/);
  await assert.rejects(createArtifact(f.env, { tenantId: 'ten_other', productId: suite.id, slug: 'stray', name: 'Stray', mode: 'external_target' }), /product_not_in_tenant/);
  assert.throws(() => f.sql.exec(`INSERT INTO artifacts(id,tenant_id,project_id,product_id,slug,name,mode,created_at,updated_at)
    VALUES ('x','ten_owner','${websiteId}','${suite.id}','x','x','external_target',1,1)`), /CHECK/);

  assert.deepEqual((await listArtifacts(f.env, 'ten_owner', undefined, suite.id)).map((a) => a.slug), ['marketing']);
  assert.deepEqual((await listArtifacts(f.env, 'ten_owner', websiteId)).map((a) => a.slug), ['seo']);

  const row = ((await (await admin('GET', '/admin/products')).json()) as any).products.find((p: any) => p.id === suite.id);
  assert.equal(row.appCount, 2, 'the product counts its own apps and its projects\' apps');
  const detail = ((await (await admin('GET', `/admin/products/${suite.id}`)).json()) as any).product;
  const bySlug = new Map(detail.apps.map((app: any) => [app.slug, app]));
  assert.equal(bySlug.get('marketing').attachedTo, 'product');
  assert.equal(bySlug.get('marketing').projectId, null);
  assert.equal(bySlug.get('seo').attachedTo, 'project');
  assert.equal(bySlug.get('seo').projectName, 'Website');

  const { getCrossTenantAppsView } = await import('../src/opsAndInbox.ts');
  const view = await getCrossTenantAppsView(f.env);
  const group = view.clients.flatMap((c) => c.products).find((p) => p.productId === suite.id)!;
  assert.deepEqual(group.apps.map((a) => [a.slug, a.attachedTo]), [['marketing', 'product'], ['seo', 'project']]);
  assert.equal(group.totals.apps, 2);
});
