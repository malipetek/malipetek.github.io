-- Software Factory Platform v3 — Phase 5: Publishable Templates & Catalog
-- (P11, J1–J4), Template Upstream Tracking & Merge Proposals, plus schema
-- indexes supporting Unified Approval Inbox (K3) and Cross-Tenant Ops View (L2).
--
-- Additive only, domain-agnostic, zero-downtime migration.

CREATE TABLE IF NOT EXISTS templates (
  id                     TEXT PRIMARY KEY,
  author_tenant_id       TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  slug                   TEXT NOT NULL,
  name                   TEXT NOT NULL,
  description            TEXT NOT NULL DEFAULT '',
  version                INTEGER NOT NULL DEFAULT 1,
  visibility             TEXT NOT NULL DEFAULT 'private', -- private | shared | public
  shared_tenant_ids_json TEXT NOT NULL DEFAULT '[]',
  snapshot_json          TEXT NOT NULL DEFAULT '{}',      -- strictly sanitized: zero tenant data/secrets/history
  created_by             TEXT,
  created_at             INTEGER NOT NULL,
  updated_at             INTEGER NOT NULL,
  UNIQUE(author_tenant_id, slug)
);
CREATE INDEX IF NOT EXISTS templates_visibility ON templates(visibility, slug);

CREATE TABLE IF NOT EXISTS template_instances (
  id                 TEXT PRIMARY KEY,
  template_id        TEXT NOT NULL REFERENCES templates(id) ON DELETE CASCADE,
  tenant_id          TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id         TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  installed_version  INTEGER NOT NULL,
  installed_snapshot TEXT NOT NULL DEFAULT '{}',
  bindings_json      TEXT NOT NULL DEFAULT '{}',
  context_slots_json TEXT NOT NULL DEFAULT '{}',
  created_ids_json   TEXT NOT NULL DEFAULT '{}',
  follow_updates     INTEGER NOT NULL DEFAULT 1,
  created_by         TEXT,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS template_instances_tenant ON template_instances(tenant_id, template_id);

CREATE TABLE IF NOT EXISTS template_updates (
  id             TEXT PRIMARY KEY,
  instance_id    TEXT NOT NULL REFERENCES template_instances(id) ON DELETE CASCADE,
  tenant_id      TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  from_version   INTEGER NOT NULL,
  to_version     INTEGER NOT NULL,
  diff_json      TEXT NOT NULL DEFAULT '{}',
  status         TEXT NOT NULL DEFAULT 'pending', -- pending | applied | rejected
  decided_by     TEXT,
  decided_at     INTEGER,
  created_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS template_updates_pending ON template_updates(tenant_id, status, created_at);
