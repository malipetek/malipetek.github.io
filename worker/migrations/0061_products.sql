-- Products (docs/software-factory/products.md): the thing being built. A
-- product groups the projects that build it and holds the factory mode flag.
-- A product is not inside a tenant: its projects can belong to different
-- tenants and its members can be any users. A project belongs to exactly one
-- product. A simple client's one default product (name NULL, is_default = 1)
-- is invisible: no name, no switcher, no grouping — until an admin promotes
-- it (gives it a name) or a second project joins it.
--
-- Additive only. The backfill gives every existing project its own default
-- product, copies factory mode from the project owner's users.advanced flag,
-- and makes the owner the product's owner member — today's behaviour for
-- owners is kept, only the viewer leak is removed. `users.advanced` keeps one
-- meaning after this: this user may switch factory mode on for a product they
-- are an owner member of.

CREATE TABLE IF NOT EXISTS products (
  id              TEXT PRIMARY KEY,
  slug            TEXT NOT NULL UNIQUE,
  name            TEXT,
  is_default      INTEGER NOT NULL DEFAULT 0,
  factory_enabled INTEGER NOT NULL DEFAULT 0,
  created_by      TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS product_members (
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role       TEXT NOT NULL CHECK (role IN ('owner', 'member')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (product_id, user_id)
);
CREATE INDEX IF NOT EXISTS product_members_user ON product_members(user_id);

ALTER TABLE projects ADD COLUMN product_id TEXT REFERENCES products(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS projects_product ON projects(product_id);

-- One default product per existing project; factory mode copied from the
-- project owner's advanced flag.
INSERT OR IGNORE INTO products (id, slug, name, is_default, factory_enabled, created_by, created_at, updated_at)
SELECT
  'prod_' || p.id,
  'prod-' || p.slug,
  NULL,
  1,
  COALESCE((SELECT u.advanced FROM users u WHERE u.id = p.owner_user_id), 0),
  p.owner_user_id,
  p.created_at,
  p.created_at
FROM projects p
WHERE p.product_id IS NULL;

UPDATE projects
SET product_id = 'prod_' || id
WHERE product_id IS NULL;

-- The project owner becomes the product's owner member.
INSERT OR IGNORE INTO product_members (product_id, user_id, role, created_at)
SELECT p.product_id, p.owner_user_id, 'owner', p.created_at
FROM projects p
WHERE p.owner_user_id IS NOT NULL;
