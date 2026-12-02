-- Software Factory Platform v3 — Phase 3: Event Bus (P6), Generic Durable
-- Automation Runner (P5), Model-Agnostic Gateway Pins (H1/H2), and v1
-- Feature Templates (Watchmen, Digest, Notes Split, Feedback -> Rule).
--
-- Additive only, domain-agnostic, zero-downtime migration.

-- ========================= P6: Event Bus =================================

CREATE TABLE IF NOT EXISTS events (
  id              TEXT PRIMARY KEY,
  tenant_id       TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id      TEXT REFERENCES projects(id) ON DELETE SET NULL,
  source          TEXT NOT NULL, -- schedule | webhook | connector | app | telemetry | feedback | message | file
  event_type      TEXT NOT NULL,
  trust_tier      TEXT NOT NULL DEFAULT 'untrusted', -- trusted | untrusted
  idempotency_key TEXT,
  payload_json    TEXT NOT NULL DEFAULT '{}',
  status          TEXT NOT NULL DEFAULT 'pending', -- pending | dispatched | completed | dead_letter
  attempts        INTEGER NOT NULL DEFAULT 0,
  last_error      TEXT,
  created_at      INTEGER NOT NULL,
  processed_at    INTEGER,
  UNIQUE(tenant_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS events_pending ON events(tenant_id, status, created_at);
CREATE INDEX IF NOT EXISTS events_trigger ON events(tenant_id, source, event_type, created_at);

-- ====================== P5: Durable Automations ==========================

CREATE TABLE IF NOT EXISTS automations (
  id                 TEXT PRIMARY KEY,
  tenant_id          TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id         TEXT REFERENCES projects(id) ON DELETE SET NULL,
  slug               TEXT NOT NULL,
  name               TEXT NOT NULL,
  trigger_source     TEXT NOT NULL,
  trigger_event_type TEXT NOT NULL,
  schedule_cron      TEXT,
  dag_json           TEXT NOT NULL DEFAULT '{}',
  grants_json        TEXT NOT NULL DEFAULT '[]',
  budget_cents       INTEGER,
  enabled            INTEGER NOT NULL DEFAULT 1,
  version            INTEGER NOT NULL DEFAULT 1,
  template_slug      TEXT,
  created_by         TEXT,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL,
  UNIQUE(tenant_id, slug)
);
CREATE INDEX IF NOT EXISTS automations_trigger ON automations(tenant_id, trigger_source, trigger_event_type, enabled);

CREATE TABLE IF NOT EXISTS automation_runs (
  id                   TEXT PRIMARY KEY,
  automation_id        TEXT NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
  tenant_id            TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id           TEXT,
  event_id             TEXT REFERENCES events(id) ON DELETE SET NULL,
  workflow_instance_id TEXT,
  status               TEXT NOT NULL DEFAULT 'running', -- running | waiting_approval | completed | failed | halted | rejected
  paused_step_id       TEXT,
  step_results_json    TEXT NOT NULL DEFAULT '{}',
  tainted_untrusted    INTEGER NOT NULL DEFAULT 0,
  read_restricted      INTEGER NOT NULL DEFAULT 0,
  cost_micro_usd       INTEGER NOT NULL DEFAULT 0,
  error                TEXT,
  started_at           INTEGER NOT NULL,
  finished_at          INTEGER
);
CREATE INDEX IF NOT EXISTS automation_runs_tenant ON automation_runs(tenant_id, status, started_at DESC);

-- =================== H1/H2: Model Gateway Pins ===========================

CREATE TABLE IF NOT EXISTS model_pins (
  id         TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL, -- tenant | project | artifact | step
  scope_id   TEXT NOT NULL,
  step_type  TEXT NOT NULL DEFAULT '*', -- extract | classify | generate | judge | *
  provider   TEXT NOT NULL,
  model      TEXT NOT NULL,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(scope_type, scope_id, step_type)
);
CREATE INDEX IF NOT EXISTS model_pins_lookup ON model_pins(scope_type, scope_id);
