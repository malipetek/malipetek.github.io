-- Software Factory Phase 3: Watchmen (continuous improvement checks) and the
-- Friday Executive Digest. Additive only.
ALTER TABLE projects ADD COLUMN watchmen_config TEXT NOT NULL DEFAULT '{}';
ALTER TABLE projects ADD COLUMN digest_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE projects ADD COLUMN last_digest_week TEXT;
CREATE TABLE IF NOT EXISTS watchman_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  run_day TEXT NOT NULL,
  area TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ok',
  proposals_created INTEGER NOT NULL DEFAULT 0,
  summary TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS watchman_runs_project_day ON watchman_runs(project_id, run_day);
