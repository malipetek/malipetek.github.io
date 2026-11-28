-- Gate Software Factory features in the Client Portal per client (off by default).
ALTER TABLE users ADD COLUMN advanced INTEGER NOT NULL DEFAULT 0;
