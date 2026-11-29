-- Software Factory Platform v3 — Phase 4: Full Connector Catalog & Generators
-- (C2, C7, C8), Pluggable OAuth Broker Adapters (C4), Coarse Observation &
-- Classification Governance (D2, D3, D5), and Per-App MCP Server (B9).
--
-- Additive only, domain-agnostic, zero-downtime migration.

-- ================= D3: Tenant-Defined Data Classifications ===============

CREATE TABLE IF NOT EXISTS data_classifications (
  id                         TEXT PRIMARY KEY,
  tenant_id                  TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  label                      TEXT NOT NULL,
  description                TEXT NOT NULL DEFAULT '',
  block_external_write       INTEGER NOT NULL DEFAULT 1,
  require_approval_on_egress INTEGER NOT NULL DEFAULT 1,
  created_at                 INTEGER NOT NULL,
  UNIQUE(tenant_id, label)
);
CREATE INDEX IF NOT EXISTS data_classifications_tenant ON data_classifications(tenant_id);

-- =============== D2: Coarse Observation & Provenance ACLs ================

CREATE TABLE IF NOT EXISTS observation_provenance (
  id                   TEXT PRIMARY KEY,
  tenant_id            TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  output_kind          TEXT NOT NULL, -- report | snapshot | message | artifact_view
  output_id            TEXT NOT NULL,
  source_resources_json TEXT NOT NULL DEFAULT '[]',
  classifications_json TEXT NOT NULL DEFAULT '[]',
  created_by_principal TEXT,
  created_at           INTEGER NOT NULL,
  UNIQUE(tenant_id, output_kind, output_id)
);
CREATE INDEX IF NOT EXISTS observation_provenance_lookup ON observation_provenance(tenant_id, output_kind, output_id);

-- =================== C2: Schema-Pinned MCP Wrappers ======================

CREATE TABLE IF NOT EXISTS mcp_wrappers (
  id                 TEXT PRIMARY KEY,
  tenant_id          TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  connector_id       TEXT REFERENCES connectors(id) ON DELETE CASCADE,
  slug               TEXT NOT NULL,
  hosting_mode       TEXT NOT NULL, -- sandboxed | remote_third_party
  endpoint_url       TEXT,
  allowed_tools_json TEXT NOT NULL DEFAULT '[]',
  pinned_schema_hash TEXT NOT NULL,
  egress_consent_by  TEXT,
  egress_consent_at  INTEGER,
  created_at         INTEGER NOT NULL,
  UNIQUE(tenant_id, slug)
);
CREATE INDEX IF NOT EXISTS mcp_wrappers_tenant ON mcp_wrappers(tenant_id);

-- =================== C8: Connector Health & Contracts ====================

CREATE TABLE IF NOT EXISTS connector_health (
  binding_id      TEXT PRIMARY KEY REFERENCES connector_bindings(id) ON DELETE CASCADE,
  tenant_id       TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  status          TEXT NOT NULL DEFAULT 'unknown', -- healthy | degraded | auth_expired | quota_exceeded | unknown
  error_rate      REAL NOT NULL DEFAULT 0,
  last_error      TEXT,
  last_checked_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS connector_health_tenant ON connector_health(tenant_id, status);
