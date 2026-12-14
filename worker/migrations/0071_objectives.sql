-- Measurable objectives owned by one person and scoped to the projects they own.
-- Times are unix seconds. Measurements are append-only history.
CREATE TABLE objectives (
  id          TEXT PRIMARY KEY,
  owner_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title       TEXT NOT NULL,
  metric      TEXT NOT NULL,
  target      REAL NOT NULL,
  created_at  INTEGER NOT NULL,
  project_ids TEXT NOT NULL CHECK (json_valid(project_ids))
);
CREATE INDEX objectives_owner ON objectives(owner_id, created_at DESC);

CREATE TABLE objective_measurements (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  objective_id TEXT NOT NULL REFERENCES objectives(id) ON DELETE CASCADE,
  value        REAL NOT NULL,
  created_at   INTEGER NOT NULL
);
CREATE INDEX objective_measurements_objective ON objective_measurements(objective_id, id DESC);
