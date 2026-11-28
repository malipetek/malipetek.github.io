-- Software Factory Phase 2: Frontline Team Intake (Reporter role, Proposed
-- zero-spend queue, Meeting Transcript Drop, Judge-guarded replies + feedback,
-- optional Slack channel binding).
ALTER TABLE user_projects ADD COLUMN project_role TEXT NOT NULL DEFAULT 'approver';
ALTER TABLE tickets ADD COLUMN proposed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tickets ADD COLUMN proposal_source TEXT;
ALTER TABLE tickets ADD COLUMN reporter_name TEXT;
ALTER TABLE ticket_messages ADD COLUMN feedback INTEGER;
ALTER TABLE ticket_messages ADD COLUMN judge_held INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ticket_messages ADD COLUMN judge_note TEXT;
ALTER TABLE projects ADD COLUMN slack_channel_id TEXT;
CREATE INDEX IF NOT EXISTS tickets_proposed ON tickets(project_id, proposed, status);
