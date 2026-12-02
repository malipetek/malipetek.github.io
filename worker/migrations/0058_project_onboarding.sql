-- Persistent per-project onboarding guide state and dedicated onboarding agent conversation.
CREATE TABLE IF NOT EXISTS project_onboarding_state (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  current_step TEXT,
  dismissed INTEGER NOT NULL DEFAULT 0,
  skipped_steps TEXT NOT NULL DEFAULT '[]',
  completed_at INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS project_onboarding_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  actor_role TEXT NOT NULL DEFAULT 'client',
  author_name TEXT,
  body TEXT NOT NULL,
  actions_json TEXT,
  suggested_step TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_project_onboarding_messages_project
  ON project_onboarding_messages(project_id, id);
