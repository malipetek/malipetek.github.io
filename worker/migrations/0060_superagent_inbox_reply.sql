-- Threading and reply tracking for Superagent admin email inbox.
ALTER TABLE superagent_inbox ADD COLUMN message_id TEXT;
ALTER TABLE superagent_inbox ADD COLUMN replied_at INTEGER;
ALTER TABLE superagent_inbox ADD COLUMN reply_body TEXT;
