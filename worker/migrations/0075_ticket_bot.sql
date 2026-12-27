-- One bot owns a system ticket; its successful run can hand a review ticket
-- back to Review. The pair identifies the reviewed run and prevents a second
-- handoff for the same source ticket and run.
ALTER TABLE tickets ADD COLUMN bot_id TEXT;
ALTER TABLE tickets ADD COLUMN review_of INTEGER REFERENCES tickets(id) ON DELETE SET NULL;
ALTER TABLE tickets ADD COLUMN review_run_id INTEGER REFERENCES ticket_runs(id) ON DELETE SET NULL;

CREATE UNIQUE INDEX tickets_review_handoff ON tickets(review_of, review_run_id);
