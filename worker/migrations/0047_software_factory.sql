-- Software Factory Phase 1: House Rules, Protected Areas ("Frozen Corners"),
-- Project Monthly Spend Cap + threshold alerts, and Structured Work Packets.
ALTER TABLE projects ADD COLUMN house_rules TEXT NOT NULL DEFAULT '[]';
ALTER TABLE projects ADD COLUMN protected_areas TEXT NOT NULL DEFAULT '[]';
ALTER TABLE projects ADD COLUMN monthly_budget_cents INTEGER;
ALTER TABLE projects ADD COLUMN monthly_alert_month TEXT;
ALTER TABLE projects ADD COLUMN monthly_alert_pct INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tickets ADD COLUMN work_packet TEXT;
