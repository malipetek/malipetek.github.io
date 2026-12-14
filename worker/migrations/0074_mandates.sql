-- A project's mandate: what the owner has asked us to be responsible for.
--
-- Versions are append-only. `reviseMandate` inserts the next version only when
-- the caller is the project owner and `expectedVersion` is still current, so a
-- stale editor never overwrites newer responsibility. A revoked version is
-- terminal: no later revision can revive it.
CREATE TABLE project_mandates (
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  version     INTEGER NOT NULL,
  owner_id    TEXT NOT NULL,
  scope       TEXT NOT NULL,
  exclusions  TEXT NOT NULL,
  authority   TEXT NOT NULL,
  handover    TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('draft', 'revoked')),
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (project_id, version)
);

-- History is never rewritten in place; a correction is a new version.
CREATE TRIGGER project_mandates_immutable
BEFORE UPDATE ON project_mandates
BEGIN
  SELECT RAISE(ABORT, 'mandates are immutable');
END;
