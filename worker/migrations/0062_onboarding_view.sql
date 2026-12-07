-- Onboarding v2.
--
-- 1. The onboarding tables come from migrations only. The Worker no longer
--    creates them at runtime (`ensureOnboardingTables` is gone), so this file
--    repeats 0058's DDL with IF NOT EXISTS for databases that skipped it.
-- 2. `onboarding_view` holds what one person's guide is looking at: the step
--    they opened and whether they collapsed the guide. Before this table both
--    lived on `project_onboarding_state`, so an operator collapsing the guide
--    hid the client's card too. `project_onboarding_state` now keeps only
--    project truth: `skipped_steps` and `completed_at`. Its `current_step` and
--    `dismissed` columns stay for callers that pass no user.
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

CREATE TABLE IF NOT EXISTS onboarding_view (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  current_step TEXT,
  dismissed INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_onboarding_view_user ON onboarding_view(user_id);
