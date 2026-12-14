-- Budget reservations: internal holds on a project's variable spend, settled
-- exactly once into meter_events as build_compute. Times are unix seconds.
CREATE TABLE budget_reservations (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id         TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  tenant_id          TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  reservation_key    TEXT NOT NULL CHECK (length(trim(reservation_key)) BETWEEN 1 AND 120),
  reserved_micro_usd INTEGER NOT NULL CHECK (reserved_micro_usd > 0),
  settled_micro_usd  INTEGER CHECK (
    settled_micro_usd IS NULL OR (settled_micro_usd >= 0 AND settled_micro_usd <= reserved_micro_usd)
  ),
  status             TEXT NOT NULL DEFAULT 'open'
                     CHECK (status IN ('open', 'settled', 'cancelled')),
  created_at         INTEGER NOT NULL,
  settled_at         INTEGER,
  UNIQUE (project_id, reservation_key)
);
CREATE INDEX budget_reservations_open ON budget_reservations(project_id, status);

-- Exactly once: the open -> settled transition is the only write that meters.
CREATE TRIGGER budget_reservations_settle
AFTER UPDATE OF status ON budget_reservations
WHEN NEW.status = 'settled' AND OLD.status = 'open'
BEGIN
  INSERT INTO meter_events
    (tenant_id, project_id, category, units, cost_micro_usd, billable, platform_fault, created_at)
  VALUES
    (NEW.tenant_id, NEW.project_id, 'build_compute', 0,
     COALESCE(NEW.settled_micro_usd, 0), 1, 0,
     COALESCE(NEW.settled_at, NEW.created_at));
END;
