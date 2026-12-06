-- Admin emails routed directly to the PTech Admin Superagent.
-- Verified emails from admins (ADMIN_EMAIL / ADMIN_EMAILS) arriving at catch-all
-- addresses land here so PTech Admin.app picks them up and starts a Superagent
-- conversation under `workspace-write` (every write still waits for approval).

CREATE TABLE IF NOT EXISTS superagent_inbox (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  sender_email     TEXT NOT NULL,
  recipient        TEXT NOT NULL,
  subject          TEXT NOT NULL,
  body             TEXT NOT NULL,
  project_id       TEXT,
  is_forwarded     INTEGER NOT NULL DEFAULT 0,
  triage_json      TEXT,
  attachments_json TEXT,
  status           TEXT NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending', 'started', 'dismissed')),
  session_id       TEXT,
  created_at       INTEGER NOT NULL,
  handled_at       INTEGER
);

CREATE INDEX IF NOT EXISTS superagent_inbox_status
  ON superagent_inbox(status, created_at DESC);
