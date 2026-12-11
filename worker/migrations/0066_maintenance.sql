-- Maintenance: a failing health check says how to fix it, and a node takes
-- maintenance commands (update, clean, recheck) through its heartbeat.

-- The fix for the check's current failure (JSON), and the last time it was
-- applied with what came of it.
ALTER TABLE health_checks ADD COLUMN fix TEXT;
ALTER TABLE health_checks ADD COLUMN fixed_at INTEGER;
ALTER TABLE health_checks ADD COLUMN fix_note TEXT;

CREATE TABLE IF NOT EXISTS node_commands (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  node_id TEXT NOT NULL,
  command TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  requested_at INTEGER NOT NULL,
  taken_at INTEGER,
  done_at INTEGER,
  ok INTEGER,
  output TEXT
);
CREATE INDEX IF NOT EXISTS node_commands_open ON node_commands (node_id, done_at);
