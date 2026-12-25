-- The portal polls these on every open tab, and every claim reads the day's spend.
CREATE INDEX IF NOT EXISTS tickets_project ON tickets(project_id, kind, updated_at DESC);
CREATE INDEX IF NOT EXISTS ticket_runs_started ON ticket_runs(started_at);
CREATE INDEX IF NOT EXISTS projects_owner ON projects(owner_user_id);
