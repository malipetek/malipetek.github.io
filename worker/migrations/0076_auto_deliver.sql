-- Owner-chat auto delivery: a flagged PTech project may take system work that
-- lands without a review click. Both flags default off, so existing tickets
-- and projects keep the review workflow; origin_session_id ties the ticket
-- back to the conversation that asked for it.
ALTER TABLE projects ADD COLUMN auto_deliver INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tickets ADD COLUMN auto_deliver INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tickets ADD COLUMN origin_session_id TEXT;

CREATE INDEX tickets_origin_session ON tickets(origin_session_id) WHERE origin_session_id IS NOT NULL;
