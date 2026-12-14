-- Append-only record of responsibility assessments: who captured which reading,
-- and when. Rows are never updated, so a later reading cannot rewrite what the
-- project's evidence looked like earlier.
CREATE TABLE assessment_history (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  actor_id    TEXT NOT NULL,
  captured_at INTEGER NOT NULL,
  snapshot    TEXT NOT NULL
);
CREATE INDEX assessment_history_project ON assessment_history(project_id, captured_at DESC, id DESC);
