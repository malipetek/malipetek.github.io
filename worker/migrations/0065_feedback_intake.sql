-- Feedback pulled from a provider (TestFlight first) into a project's work:
-- one row per outside item, so a pull never files the same item twice.
CREATE TABLE IF NOT EXISTS intake_items (
  project_id TEXT NOT NULL,
  source TEXT NOT NULL,
  external_id TEXT NOT NULL,
  ticket_id INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, source, external_id)
);

-- When each project's source was last pulled, and what went wrong if it failed.
CREATE TABLE IF NOT EXISTS intake_state (
  project_id TEXT NOT NULL,
  source TEXT NOT NULL,
  pulled_at INTEGER,
  filed INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  PRIMARY KEY (project_id, source)
);
