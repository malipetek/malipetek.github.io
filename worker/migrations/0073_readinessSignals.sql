-- Readiness receipts for a release.
--
-- A signal is one observation that a live release answered (availability), that
-- its alerting was seen working (alert), or that it was restored (restore).
-- Rows are append-only: an assessment reads the latest row per kind. A signal
-- only counts for the site's current primary production release; recordSignal
-- checks site_deploys and sites before writing.
CREATE TABLE readiness_signals (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  site_id     TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  deploy_id   TEXT NOT NULL REFERENCES site_deploys(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('availability', 'alert', 'restore')),
  ok          INTEGER NOT NULL CHECK (ok IN (0, 1)),
  actor_id    TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  created_at  INTEGER NOT NULL
);

CREATE INDEX readiness_signals_release
  ON readiness_signals (project_id, site_id, deploy_id, kind, observed_at DESC);
