-- The pre-review's structured evidence (independence, diff bounds), so the
-- admin page and the finish mail can say what was actually checked instead of
-- treating every stored review as predating evidence.
ALTER TABLE run_reviews ADD COLUMN evidence TEXT;
