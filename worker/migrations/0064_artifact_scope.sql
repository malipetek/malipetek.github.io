-- An app belongs to a product or to one of its projects.
--
-- A product-level app (a marketing app for the whole product) has
-- product_id set and project_id NULL; a project-level app (an SEO tracker
-- for the website) has project_id set and product_id NULL — its product is
-- the project's. Exactly one of the two is set.
--
-- SQLite cannot relax NOT NULL in place, so the table is rebuilt. Child
-- tables (artifact_releases, ingress_endpoints) reference it by name and keep
-- pointing at the rebuilt table; foreign keys are checked at commit.
PRAGMA defer_foreign_keys = true;

CREATE TABLE artifacts_scoped (
  id                    TEXT PRIMARY KEY,
  tenant_id             TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id            TEXT REFERENCES projects(id) ON DELETE CASCADE,
  product_id            TEXT REFERENCES products(id) ON DELETE CASCADE,
  slug                  TEXT NOT NULL,
  name                  TEXT NOT NULL,
  mode                  TEXT NOT NULL, -- portal_app | external_target
  app_kind              TEXT,          -- web_ui | api | scheduled | bot | widget | NULL
  visibility            TEXT NOT NULL DEFAULT 'internal',
  manifest_json         TEXT NOT NULL DEFAULT '{}',
  preview_release_id    TEXT,
  production_release_id TEXT,
  chassis_version       TEXT NOT NULL DEFAULT 'v1',
  status                TEXT NOT NULL DEFAULT 'active', -- active | paused | archived
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL,
  UNIQUE(tenant_id, slug),
  CHECK ((project_id IS NULL) <> (product_id IS NULL))
);

INSERT INTO artifacts_scoped
  (id, tenant_id, project_id, product_id, slug, name, mode, app_kind, visibility, manifest_json,
   preview_release_id, production_release_id, chassis_version, status, created_at, updated_at)
SELECT id, tenant_id, project_id, NULL, slug, name, mode, app_kind, visibility, manifest_json,
       preview_release_id, production_release_id, chassis_version, status, created_at, updated_at
  FROM artifacts;

DROP TABLE artifacts;
ALTER TABLE artifacts_scoped RENAME TO artifacts;

CREATE INDEX IF NOT EXISTS artifacts_project ON artifacts(tenant_id, project_id, mode);
CREATE INDEX IF NOT EXISTS artifacts_product ON artifacts(product_id);
