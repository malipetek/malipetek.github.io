-- Per-node and per-run auth for the /node/* fleet API (Phase 0, Track 0D).
--
-- Until now every node held the same shared secret (RUNNER_TOKEN): a leak on
-- any machine opened the whole fleet, a stolen token worked for ever, and any
-- caller could claim to be any node. Two token kinds replace it, both stored
-- only as SHA-256 hashes so a database read never yields a usable credential:
--
--   node_tokens  one credential per machine, revocable per node, optionally
--                scoped to a set of project ids (allowed_project_ids NULL =
--                all projects) and to a set of scopes (JSON array).
--   run_tokens   ephemeral credentials minted per claimed run; they die with
--                their TTL, stop working the moment the run leaves 'running',
--                and only ever authenticate that one run on that one node.
--
-- The legacy shared RUNNER_TOKEN still authenticates until the Worker var
-- DISABLE_LEGACY_RUNNER_TOKEN is set to '1' (see src/nodeAuth.ts).

-- Long-lived machine credentials. node_id is normalized (trimmed, lowercased)
-- at mint so 'Mac-A' and 'mac-a' are the same node.
CREATE TABLE IF NOT EXISTS node_tokens (
  id                  TEXT PRIMARY KEY,
  node_id             TEXT NOT NULL,
  token_hash          TEXT NOT NULL UNIQUE,
  allowed_project_ids TEXT,
  scopes              TEXT NOT NULL DEFAULT '["node"]',
  created_by          TEXT,
  expires_at          INTEGER,
  revoked_at          INTEGER,
  last_used_at        INTEGER,
  created_at          INTEGER NOT NULL
);
-- Every token a node holds, for the admin view and for revocation.
CREATE INDEX IF NOT EXISTS node_tokens_node ON node_tokens(node_id);
-- The auth lookup: bearer token → hash → row.
CREATE INDEX IF NOT EXISTS node_tokens_hash ON node_tokens(token_hash);

-- Ephemeral per-run credentials; dies with the run it was minted for.
CREATE TABLE IF NOT EXISTS run_tokens (
  token_hash TEXT PRIMARY KEY,
  run_id     INTEGER NOT NULL REFERENCES ticket_runs(id) ON DELETE CASCADE,
  node_id    TEXT NOT NULL,
  project_id TEXT,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL
);
-- Every token a run was given, for revoke-on-finish.
CREATE INDEX IF NOT EXISTS run_tokens_run ON run_tokens(run_id);
