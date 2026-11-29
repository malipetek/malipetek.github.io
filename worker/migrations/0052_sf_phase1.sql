-- Software Factory Platform v3 — Phase 1: Tenancy, Grants & Roles, Context
-- Lifecycle, Change Decision Journal & Review Policies, Meter & Breakers.
--
-- Additive only, domain-agnostic, zero-downtime migration over live D1 tables.
-- Existing projects are backfilled 1:1 into personal tenants keyed by their
-- current owner_user_id so Tenant -> Project -> Artifacts/Changes is live
-- without breaking any existing route.

-- ========================= P1: Tenants & Projects =========================

CREATE TABLE IF NOT EXISTS tenants (
  id            TEXT PRIMARY KEY,
  slug          TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  owner_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);

ALTER TABLE projects ADD COLUMN tenant_id TEXT REFERENCES tenants(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS projects_tenant ON projects(tenant_id);

-- Backfill 1:1 personal tenants for every existing project owner.
INSERT OR IGNORE INTO tenants (id, slug, name, owner_user_id, created_at, updated_at)
SELECT
  'ten_' || u.id,
  'ten-' || lower(replace(u.id, '_', '-')),
  COALESCE(NULLIF(trim(u.name), ''), u.email),
  u.id,
  u.created_at,
  u.created_at
FROM users u
WHERE u.id IN (SELECT DISTINCT owner_user_id FROM projects WHERE owner_user_id IS NOT NULL);

UPDATE projects
SET tenant_id = 'ten_' || owner_user_id
WHERE tenant_id IS NULL AND owner_user_id IS NOT NULL;

-- ===================== P2: Roles, Grants & Operators =====================

-- Tenant-defined (or platform default when tenant_id IS NULL) named grant bundles.
CREATE TABLE IF NOT EXISTS roles (
  id          TEXT PRIMARY KEY,
  tenant_id   TEXT REFERENCES tenants(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  grants_json TEXT NOT NULL DEFAULT '[]',
  is_default  INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  UNIQUE(tenant_id, name)
);
CREATE INDEX IF NOT EXISTS roles_tenant ON roles(tenant_id);

-- Multi-tenant user membership (one user may belong to multiple tenants).
CREATE TABLE IF NOT EXISTS tenant_memberships (
  tenant_id  TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role_id    TEXT NOT NULL REFERENCES roles(id) ON DELETE RESTRICT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, user_id)
);
CREATE INDEX IF NOT EXISTS tenant_memberships_user ON tenant_memberships(user_id);

-- Direct grants for any principal (human, agent, mcp, app, automation, runner).
CREATE TABLE IF NOT EXISTS grants (
  id                TEXT PRIMARY KEY,
  tenant_id         TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  principal_type    TEXT NOT NULL, -- human | agent | mcp | app | automation | runner
  principal_id      TEXT NOT NULL,
  operation_pattern TEXT NOT NULL, -- e.g. '*', 'change:*', 'change:propose', 'repo:write'
  resource_selector TEXT NOT NULL DEFAULT '*',
  effect            TEXT NOT NULL DEFAULT 'allow', -- allow | deny
  constraints_json  TEXT NOT NULL DEFAULT '{}',
  granted_by        TEXT,
  expires_at        INTEGER,
  revoked_at        INTEGER,
  created_at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS grants_principal ON grants(tenant_id, principal_type, principal_id);

-- Scoped, time-boxed, audited operator access to a tenant (A3).
CREATE TABLE IF NOT EXISTS operator_grants (
  id               TEXT PRIMARY KEY,
  tenant_id        TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  operator_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scope            TEXT NOT NULL DEFAULT 'read', -- read | review | admin
  reason           TEXT NOT NULL,
  granted_by       TEXT NOT NULL,
  expires_at       INTEGER NOT NULL,
  revoked_at       INTEGER,
  created_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS operator_grants_active ON operator_grants(tenant_id, operator_user_id, expires_at);

-- Platform default roles (editable per tenant by shadowing with tenant_id set).
INSERT OR IGNORE INTO roles (id, tenant_id, name, grants_json, is_default, created_at, updated_at) VALUES
  ('role_default_owner', NULL, 'owner', '[{"operationPattern":"*","resourceSelector":"*","effect":"allow","constraints":{}}]', 1, 0, 0),
  ('role_default_approver', NULL, 'approver', '[{"operationPattern":"change:*","resourceSelector":"*","effect":"allow","constraints":{}},{"operationPattern":"context:*","resourceSelector":"*","effect":"allow","constraints":{}},{"operationPattern":"app:call","resourceSelector":"*","effect":"allow","constraints":{}}]', 1, 0, 0),
  ('role_default_reporter', NULL, 'reporter', '[{"operationPattern":"change:propose","resourceSelector":"*","effect":"allow","constraints":{"proposedOnly":true}},{"operationPattern":"change:read","resourceSelector":"*","effect":"allow","constraints":{}}]', 1, 0, 0);

-- Backfill owner memberships for backfilled tenants.
INSERT OR IGNORE INTO tenant_memberships (tenant_id, user_id, role_id, created_at)
SELECT id, owner_user_id, 'role_default_owner', created_at
FROM tenants
WHERE owner_user_id IS NOT NULL;

-- ======================== P7: Context Lifecycle ==========================

CREATE TABLE IF NOT EXISTS context_items (
  id            TEXT PRIMARY KEY,
  tenant_id     TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id    TEXT REFERENCES projects(id) ON DELETE CASCADE,
  artifact_id   TEXT,
  kind          TEXT NOT NULL, -- rule | knowledge | skill | policy
  title         TEXT NOT NULL,
  body          TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'proposed', -- proposed | checked | active | retired
  version       INTEGER NOT NULL DEFAULT 1,
  supersedes_id TEXT REFERENCES context_items(id) ON DELETE SET NULL,
  source        TEXT NOT NULL DEFAULT 'manual', -- manual | feedback | automation | template
  created_by    TEXT,
  promoted_by   TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS context_items_scope ON context_items(tenant_id, project_id, status, kind);

CREATE TABLE IF NOT EXISTS context_usage (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  context_id TEXT NOT NULL REFERENCES context_items(id) ON DELETE CASCADE,
  run_id     INTEGER NOT NULL REFERENCES ticket_runs(id) ON DELETE CASCADE,
  used_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS context_usage_ctx ON context_usage(context_id, used_at);

-- ================ P8: Change Journal & Review Policies ===================

CREATE TABLE IF NOT EXISTS change_journal (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id    TEXT REFERENCES tenants(id) ON DELETE SET NULL,
  entity_type  TEXT NOT NULL, -- ticket | artifact | automation | connector | context | grant
  entity_id    TEXT NOT NULL,
  event        TEXT NOT NULL, -- proposed | approved | building | verifying | reviewed | released | halted | policy_routed | note
  actor_type   TEXT NOT NULL, -- human | agent | verifier | automation | system
  actor_id     TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS change_journal_entity ON change_journal(entity_type, entity_id, id);

CREATE TABLE IF NOT EXISTS review_policies (
  id              TEXT PRIMARY KEY,
  tenant_id       TEXT REFERENCES tenants(id) ON DELETE CASCADE,
  project_id      TEXT REFERENCES projects(id) ON DELETE CASCADE,
  priority        INTEGER NOT NULL DEFAULT 100,
  name            TEXT NOT NULL,
  conditions_json TEXT NOT NULL DEFAULT '{}',
  route           TEXT NOT NULL, -- auto_release | owner_approval | operator_review | both
  enabled         INTEGER NOT NULL DEFAULT 1,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS review_policies_scope ON review_policies(tenant_id, project_id, enabled, priority);

-- ==================== P10: Meter & Circuit Breakers ======================

CREATE TABLE IF NOT EXISTS meter_events (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id      TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id     TEXT REFERENCES projects(id) ON DELETE SET NULL,
  change_id      TEXT,
  automation_id  TEXT,
  run_id         INTEGER,
  principal_id   TEXT,
  category       TEXT NOT NULL, -- serving_compute | model_tokens | connector_call | human_review | build_compute
  units          REAL NOT NULL DEFAULT 0,
  cost_micro_usd INTEGER NOT NULL DEFAULT 0,
  billable       INTEGER NOT NULL DEFAULT 1,
  platform_fault INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS meter_events_tree ON meter_events(tenant_id, project_id, category, created_at);
CREATE INDEX IF NOT EXISTS meter_events_change ON meter_events(change_id, created_at);

CREATE TABLE IF NOT EXISTS budget_policies (
  id          TEXT PRIMARY KEY,
  scope_type  TEXT NOT NULL, -- tenant | project | change | automation
  scope_id    TEXT NOT NULL,
  cost_class  TEXT NOT NULL DEFAULT 'variable', -- variable | serving | all
  period      TEXT NOT NULL DEFAULT 'monthly', -- monthly | daily | total
  limit_cents INTEGER NOT NULL,
  on_limit    TEXT NOT NULL DEFAULT 'pause', -- pause | require_approval | notify
  enabled     INTEGER NOT NULL DEFAULT 1,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS budget_policies_scope ON budget_policies(scope_type, scope_id, enabled);

CREATE TABLE IF NOT EXISTS breaker_states (
  scope_type TEXT NOT NULL, -- tenant | project | change | automation
  scope_id   TEXT NOT NULL,
  tripped_at INTEGER NOT NULL,
  trip_kind  TEXT NOT NULL, -- cycle_count | repeated_failure | spend_velocity
  reason     TEXT NOT NULL,
  reset_by   TEXT,
  reset_at   INTEGER,
  PRIMARY KEY (scope_type, scope_id)
);
