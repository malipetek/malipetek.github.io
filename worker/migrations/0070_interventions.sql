-- Project interventions: a person retrying, handing off or unblocking a
-- ticket. kind is a closed set, so an intervention never carries free text.
CREATE TABLE interventions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  ticket_id   INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  actor_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('retry', 'handoff', 'unblock')),
  created_at  INTEGER NOT NULL
);
CREATE INDEX interventions_project ON interventions(project_id, id DESC);
