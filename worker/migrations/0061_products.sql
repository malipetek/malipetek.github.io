-- Products (docs/software-factory/products.md): the thing being built. A
-- product groups the projects that build it and holds the factory mode flag.
-- A product has one governing tenant (owner_tenant_id); its projects can still
-- belong to different people, and there is no product membership table —
-- visibility stays on the existing project membership tables. A project
-- belongs to exactly one product. A simple client's one default product
-- (name NULL, is_default = 1) is invisible: no name, no switcher, no grouping —
-- until an admin names it, which clears is_default.
--
-- Additive only. The backfill gives every existing project its own default
-- product and copies the project's tenant into owner_tenant_id. Factory mode
-- is backfilled on only where the project owner is an advanced non-admin;
-- admin-owned projects start with factory off. `users.advanced` keeps one
-- meaning after this: the owner of a default product's single project may
-- switch factory mode on for it.

CREATE TABLE IF NOT EXISTS products (
  id              TEXT PRIMARY KEY,
  slug            TEXT NOT NULL UNIQUE,
  name            TEXT,
  is_default      INTEGER NOT NULL DEFAULT 0,
  factory_enabled INTEGER NOT NULL DEFAULT 0,
  owner_tenant_id TEXT REFERENCES tenants(id) ON DELETE SET NULL,
  created_by      TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

ALTER TABLE projects ADD COLUMN product_id TEXT REFERENCES products(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS projects_product ON projects(product_id);

-- One default product per existing project. Project slugs are already unique,
-- so they are safe product slugs for this first backfill.
INSERT OR IGNORE INTO products (id, slug, name, is_default, factory_enabled, owner_tenant_id, created_by, created_at, updated_at)
SELECT
  'prod_' || p.id,
  p.slug,
  NULL,
  1,
  CASE WHEN u.advanced = 1 AND u.role != 'admin' THEN 1 ELSE 0 END,
  p.tenant_id,
  p.owner_user_id,
  p.created_at,
  p.created_at
FROM projects p
LEFT JOIN users u ON u.id = p.owner_user_id
WHERE p.product_id IS NULL;

UPDATE projects
SET product_id = 'prod_' || id
WHERE product_id IS NULL;
