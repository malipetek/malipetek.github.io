-- Software Factory Platform v3 — Phase 2: First Vertical Slice
-- Minimal internal-only Portal App Runtime (P3) + Declarative Connector Engine (P4)
-- + Deferred External-Write Outbox (C5) + Operation Audit Logs (C6) + Generic Ingress (C3).
--
-- Additive only, domain-agnostic, zero-downtime migration.

-- ======================== P3: Artifacts & Releases =======================

CREATE TABLE IF NOT EXISTS artifacts (
  id                    TEXT PRIMARY KEY,
  tenant_id             TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id            TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  slug                  TEXT NOT NULL,
  name                  TEXT NOT NULL,
  mode                  TEXT NOT NULL, -- portal_app | external_target
  app_kind              TEXT,          -- web_ui | api | scheduled | bot | widget | NULL
  visibility            TEXT NOT NULL DEFAULT 'internal', -- internal (v2 enforced for portal_app)
  manifest_json         TEXT NOT NULL DEFAULT '{}',
  preview_release_id    TEXT,
  production_release_id TEXT,
  chassis_version       TEXT NOT NULL DEFAULT 'v1',
  status                TEXT NOT NULL DEFAULT 'active', -- active | paused | archived
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL,
  UNIQUE(tenant_id, slug)
);
CREATE INDEX IF NOT EXISTS artifacts_project ON artifacts(tenant_id, project_id, mode);

CREATE TABLE IF NOT EXISTS artifact_releases (
  id                     TEXT PRIMARY KEY,
  artifact_id            TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  tenant_id              TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  version                INTEGER NOT NULL,
  source_sha             TEXT,
  bundle_r2_key          TEXT,
  schema_migrations_json TEXT NOT NULL DEFAULT '[]',
  operations_json        TEXT NOT NULL DEFAULT '[]',
  dependencies_json      TEXT NOT NULL DEFAULT '[]',
  snapshot_r2_key        TEXT,
  status                 TEXT NOT NULL DEFAULT 'staged', -- staged | preview | production | rolled_back
  created_by             TEXT,
  created_at             INTEGER NOT NULL,
  UNIQUE(artifact_id, version)
);
CREATE INDEX IF NOT EXISTS artifact_releases_art ON artifact_releases(artifact_id, version DESC);

-- ====================== P4: Connectors & Bindings ========================

CREATE TABLE IF NOT EXISTS connectors (
  id              TEXT PRIMARY KEY,
  tenant_id       TEXT REFERENCES tenants(id) ON DELETE CASCADE, -- NULL = shared catalog
  slug            TEXT NOT NULL,
  name            TEXT NOT NULL,
  auth_kind       TEXT NOT NULL, -- none | api_key | bearer | basic | oauth_broker | webhook_hmac
  base_url        TEXT,
  definition_json TEXT NOT NULL DEFAULT '{}',
  status          TEXT NOT NULL DEFAULT 'active', -- active | deprecated | disabled
  created_by      TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  UNIQUE(tenant_id, slug)
);
CREATE INDEX IF NOT EXISTS connectors_slug ON connectors(slug, tenant_id);

CREATE TABLE IF NOT EXISTS connector_bindings (
  id                 TEXT PRIMARY KEY,
  tenant_id          TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id         TEXT REFERENCES projects(id) ON DELETE SET NULL,
  connector_id       TEXT NOT NULL REFERENCES connectors(id) ON DELETE CASCADE,
  label              TEXT NOT NULL,
  auth_broker        TEXT NOT NULL DEFAULT 'vault', -- vault | native-github | native-cloudflare | nango | pipedream
  broker_grant_id    TEXT,
  secrets_json       TEXT NOT NULL DEFAULT '{}',    -- fieldName -> vault.ts sealed ciphertext
  config_json        TEXT NOT NULL DEFAULT '{}',
  webhook_secret_enc TEXT,
  status             TEXT NOT NULL DEFAULT 'active', -- active | revoked | error
  created_by         TEXT,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS connector_bindings_tenant ON connector_bindings(tenant_id, project_id, status);

-- ================ C5: Queued External Writes (Outbox) ====================

CREATE TABLE IF NOT EXISTS queued_writes (
  id                   TEXT PRIMARY KEY,
  tenant_id            TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id           TEXT REFERENCES projects(id) ON DELETE SET NULL,
  binding_id           TEXT NOT NULL REFERENCES connector_bindings(id) ON DELETE CASCADE,
  operation            TEXT NOT NULL,
  resource             TEXT NOT NULL,
  payload_json         TEXT NOT NULL DEFAULT '{}',
  mode                 TEXT NOT NULL DEFAULT 'deferred_outbox', -- deferred_outbox | pause_resume
  workflow_instance_id TEXT,
  principal_type       TEXT NOT NULL,
  principal_id         TEXT NOT NULL,
  status               TEXT NOT NULL DEFAULT 'pending', -- pending | approved | rejected | executed | failed
  decided_by           TEXT,
  decided_at           INTEGER,
  result_json          TEXT,
  error                TEXT,
  created_at           INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS queued_writes_pending ON queued_writes(tenant_id, status, created_at);

-- ==================== C6: Operation Audit Logs ===========================

CREATE TABLE IF NOT EXISTS operation_logs (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id            TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id           TEXT,
  target_kind          TEXT NOT NULL, -- portal_app | connector
  target_id            TEXT NOT NULL,
  operation            TEXT NOT NULL,
  resource             TEXT NOT NULL,
  effect               TEXT NOT NULL, -- read | write-internal | write-external
  trust_tier           TEXT NOT NULL DEFAULT 'trusted', -- trusted | untrusted
  classifications_json TEXT NOT NULL DEFAULT '[]',
  principal_type       TEXT NOT NULL,
  principal_id         TEXT NOT NULL,
  ok                   INTEGER NOT NULL,
  duration_ms          INTEGER NOT NULL DEFAULT 0,
  cost_micro_usd       INTEGER NOT NULL DEFAULT 0,
  error                TEXT,
  created_at           INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS operation_logs_tenant ON operation_logs(tenant_id, created_at DESC);

-- ====================== C3: Generic Ingress ==============================

CREATE TABLE IF NOT EXISTS ingress_endpoints (
  id                 TEXT PRIMARY KEY,
  tenant_id          TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id         TEXT REFERENCES projects(id) ON DELETE SET NULL,
  kind               TEXT NOT NULL, -- webhook | email_drop | file_drop
  slug               TEXT NOT NULL UNIQUE,
  secret_enc         TEXT,
  target_artifact_id TEXT REFERENCES artifacts(id) ON DELETE SET NULL,
  target_operation   TEXT,
  enabled            INTEGER NOT NULL DEFAULT 1,
  created_at         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ingress_endpoints_tenant ON ingress_endpoints(tenant_id, kind);
