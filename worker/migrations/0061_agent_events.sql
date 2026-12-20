-- The portal -> PTech Admin event outbox. See docs/closed-loop-phase.md in ptechsolutions-site.
--
-- One row per thing the operator's agent may need to notice. The Worker writes
-- the event beside the portal state change; PTech Admin claims a batch with a
-- lease and acknowledges it after it has turned the event into a brief.
-- The event is an attention pointer, not a transcript: ids, kind, a short
-- summary and a tiny payload. Never credentials or private run details.

CREATE TABLE IF NOT EXISTS agent_events (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  event_key        TEXT NOT NULL UNIQUE,
  kind             TEXT NOT NULL,
  ticket_id        INTEGER,
  project_id       TEXT,
  actor_kind       TEXT NOT NULL DEFAULT 'system',
  actor_id         TEXT,
  summary          TEXT NOT NULL,
  payload_json     TEXT NOT NULL DEFAULT '{}',
  status           TEXT NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending', 'claimed', 'briefed', 'done', 'dismissed')),
  attempts         INTEGER NOT NULL DEFAULT 0,
  claimed_by       TEXT,
  claim_token      TEXT,
  claimed_at       INTEGER,
  lease_expires_at INTEGER,
  briefed_at       INTEGER,
  session_id       TEXT,
  closed_at        INTEGER,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS agent_events_pending
  ON agent_events(status, id);

CREATE INDEX IF NOT EXISTS agent_events_ticket
  ON agent_events(ticket_id, created_at DESC);
