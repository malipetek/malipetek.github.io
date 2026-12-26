-- Bots — B2 walking skeleton.
--
-- One row per bot: its manifest JSON (name, persona, starters, model binding,
-- icon seed) and the two channel pointers into the immutable R2 deploy store.
-- Bot deploys live in the same malipetek-sites bucket, under bots/<slug>/…
-- (never under sites/):  bots/<slug>/deploys/<id>/manifest.json
--                         bots/<slug>/blobs/<sha256>
-- The bot Worker serves them over the BOTS service binding; no route is added.
--
-- The slug namespace is shared with sites. The four triggers below make a
-- collision a plain SQLite ABORT on either table's insert or rename, so
-- neither allocation path can shadow the other.
CREATE TABLE bots (
  slug               TEXT PRIMARY KEY,
  name               TEXT NOT NULL,
  manifest           TEXT NOT NULL,
  state              TEXT NOT NULL DEFAULT 'ready'
                     CHECK (state IN ('ready', 'paused', 'failed')),
  preview_deploy     TEXT,
  production_deploy  TEXT,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);
CREATE INDEX bots_state ON bots (state);

-- One row per built bot deploy (the manifest itself is the id and lives in R2).
CREATE TABLE bot_deploys (
  id          TEXT PRIMARY KEY,
  slug        TEXT NOT NULL REFERENCES bots(slug) ON DELETE CASCADE,
  files       INTEGER NOT NULL,
  bytes       INTEGER NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX bot_deploys_slug ON bot_deploys (slug, created_at);

CREATE TRIGGER bots_slug_is_site_insert BEFORE INSERT ON bots
WHEN EXISTS (SELECT 1 FROM sites WHERE slug = NEW.slug)
BEGIN SELECT RAISE(ABORT, 'slug is already a site'); END;

CREATE TRIGGER bots_slug_is_site_update BEFORE UPDATE OF slug ON bots
WHEN EXISTS (SELECT 1 FROM sites WHERE slug = NEW.slug)
BEGIN SELECT RAISE(ABORT, 'slug is already a site'); END;

CREATE TRIGGER sites_slug_is_bot_insert BEFORE INSERT ON sites
WHEN EXISTS (SELECT 1 FROM bots WHERE slug = NEW.slug)
BEGIN SELECT RAISE(ABORT, 'slug is already a bot'); END;

CREATE TRIGGER sites_slug_is_bot_update BEFORE UPDATE OF slug ON sites
WHEN EXISTS (SELECT 1 FROM bots WHERE slug = NEW.slug)
BEGIN SELECT RAISE(ABORT, 'slug is already a bot'); END;
