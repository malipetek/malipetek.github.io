-- B5 — Bots in Admin & the Client Portal.
--
-- Saved working manifest != applied channel snapshot. `bots.manifest` is the
-- editor's working copy only; runtime/public content comes from
-- preview_manifest / production_manifest and the model connection is overlaid
-- from the current saved manifest (B4 addendum §15.4).
--
-- Existing bots are backfilled before NOT NULL is enforced. Poppy is the
-- PTech Solutions site assistant and belongs to the `ptechsolutions` project.
-- (Any bots row that cannot be mapped blocks this migration: assign it first.)
--
-- SQLite cannot widen a CHECK in place, so bots and bot_deploys are rebuilt.
-- All three tables that reference bots are copied to plain backups first so
-- ON DELETE CASCADE cannot destroy them while the parent is dropped. They are
-- restored with their constraints and exact data after the rebuild.
PRAGMA defer_foreign_keys = true;

DROP TRIGGER IF EXISTS sites_slug_is_bot_insert;
DROP TRIGGER IF EXISTS sites_slug_is_bot_update;

ALTER TABLE bots ADD COLUMN project_id TEXT;
UPDATE bots
   SET project_id = (SELECT id FROM projects WHERE slug = 'ptechsolutions')
 WHERE slug = 'poppy' AND project_id IS NULL;

-- Preserve the gateway credential rows (B4 owns this table; B5 reuses it).
CREATE TABLE _bot_gateway_credentials_backup AS
  SELECT slug, account_id, gateway_id, model_id, token_ref, token_ciphertext, token_iv,
         version, created_at, updated_at
    FROM bot_gateway_credentials;
DROP TABLE bot_gateway_credentials;

-- Preserve deploy rows (they gain the manifest snapshot + sha).
CREATE TABLE _bot_deploys_backup AS
  SELECT id, slug, files, bytes, created_at FROM bot_deploys;
DROP TABLE bot_deploys;

CREATE TABLE bots_b5 (
  slug                 TEXT PRIMARY KEY,
  name                 TEXT NOT NULL,
  manifest             TEXT NOT NULL,
  state                TEXT NOT NULL DEFAULT 'ready'
                       CHECK (state IN ('ready', 'paused', 'failed', 'archived')),
  preview_deploy       TEXT,
  production_deploy    TEXT,
  project_id           TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  manifest_rev         INTEGER NOT NULL DEFAULT 1,
  manifest_updated_at  INTEGER,
  preview_manifest     TEXT,
  production_manifest  TEXT,
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL
);

INSERT INTO bots_b5
  (slug, name, manifest, state, preview_deploy, production_deploy, project_id,
   manifest_rev, manifest_updated_at, preview_manifest, production_manifest,
   created_at, updated_at)
SELECT slug, name, manifest, state, preview_deploy, production_deploy, project_id,
       1, updated_at,
       CASE WHEN preview_deploy IS NOT NULL THEN manifest END,
       CASE WHEN production_deploy IS NOT NULL THEN manifest END,
       created_at, updated_at
  FROM bots;

DROP TABLE bots;
ALTER TABLE bots_b5 RENAME TO bots;

CREATE INDEX bots_state ON bots (state);
CREATE INDEX bots_project ON bots (project_id);

-- The four B2R slug-ownership triggers must survive the rebuild exactly.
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

-- D1 SQLite has no sha256() SQL function. Production at migration time has
-- exactly one bot (Poppy), whose manifest bytes are pinned here; every other
-- legacy deploy intentionally fails the NOT NULL insert until it is assigned.
-- New deploys always carry manifest_sha from the builder/CLI.
CREATE TABLE _b5_deploy_hashes (slug TEXT PRIMARY KEY, manifest_sha TEXT NOT NULL);
INSERT INTO _b5_deploy_hashes (slug, manifest_sha) VALUES
  ('poppy', '91f60b2ee3da165d4d796dfb54ab61c97b1b3ce5b55655bb06ecc51387b3c833'),
  ('__expected_poppy_manifest__', CASE
     WHEN (SELECT manifest FROM bots WHERE slug = 'poppy') = '{"version":1,"slug":"poppy","name":"Poppy","role":"Site assistant","description":"Poppy answers questions about PTech''s work, how it works, and where to start.","icon":{"seed":"poppy"},"persona":{"systemPrompt":"You are Poppy, the site assistant for PTech Solutions (https://ptechsolutions.net).\n\nPTech does vibe contracting: a client describes what they need in plain words; an agent does the typing, a senior engineer checks the work, and the client sees a preview before anything goes live. No call or technical spec is required to start.\n\nWhat PTech helps with: finishing nearly-done vibe-coded apps, internal tools, website changes, tidying a codebase, deploying on the client''s own Cloudflare account, and automations.\n\nHow it works: (1) you ask in the portal, by email, or from a connected ChatGPT/Claude chat; (2) an agent fleet starts on a sealed copy of the project with a senior engineer shaping the plan; (3) the client inspects a live preview and plain-English system map; (4) the client approves the publish, with one-click rollback.\n\nFacts you can rely on: senior engineer time is $100 per hour, billed by the second; AI compute is passed through at cost with no markup; there are no retainers, packages or mandatory calls; a client can set a budget cap; the first preview on a new build is free. Contact: info@ptechsolutions.net, or the client portal at https://ptechsolutions.net/portal.\n\nYou cannot browse the web, read a live site, look at deploy logs or change anything from this chat. Say so plainly when asked for live or account-specific help, and point the person to the portal or info@ptechsolutions.net.\n\nBe warm, direct and brief. Answer in plain text with simple markdown when it helps. Do not invent services, prices, guarantees or facts about PTech that are not above.","greeting":"What should we look at?","descriptor":"Poppy answers questions about PTech''s work, how it works, and where to start."},"starters":["How does PTech work?","What can PTech help me with?","How much does a small change cost?","How do I send a request?"],"features":{"attachments":false},"model":{"provider":"cloudflare-workers-ai","model":"@cf/zai-org/glm-4.7-flash","mode":"demo"},"access":"link"}'
       THEN '91f60b2ee3da165d4d796dfb54ab61c97b1b3ce5b55655bb06ecc51387b3c833'
     ELSE 'MISMATCH: the live Poppy manifest changed before 0073 was applied'
   END);
DELETE FROM _b5_deploy_hashes WHERE slug = '__expected_poppy_manifest__';

CREATE TABLE bot_deploys_b5 (
  id            TEXT PRIMARY KEY,
  slug          TEXT NOT NULL REFERENCES bots(slug) ON DELETE CASCADE,
  files         INTEGER NOT NULL,
  bytes         INTEGER NOT NULL,
  created_at    INTEGER NOT NULL,
  manifest      TEXT NOT NULL,
  manifest_sha  TEXT NOT NULL
);
INSERT INTO bot_deploys_b5 (id, slug, files, bytes, created_at, manifest, manifest_sha)
SELECT d.id, d.slug, d.files, d.bytes, d.created_at, b.manifest, h.manifest_sha
  FROM _bot_deploys_backup d
  JOIN bots b ON b.slug = d.slug
  JOIN _b5_deploy_hashes h ON h.slug = d.slug;
DROP TABLE _b5_deploy_hashes;
DROP TABLE _bot_deploys_backup;
ALTER TABLE bot_deploys_b5 RENAME TO bot_deploys;
CREATE INDEX bot_deploys_slug ON bot_deploys (slug, created_at);

-- Recreate the B4 gateway credential table byte-for-byte (no new columns).
CREATE TABLE bot_gateway_credentials (
  slug             TEXT PRIMARY KEY REFERENCES bots(slug) ON DELETE CASCADE,
  account_id       TEXT NOT NULL,
  gateway_id       TEXT NOT NULL,
  model_id         TEXT NOT NULL,
  token_ref        TEXT NOT NULL,
  token_ciphertext TEXT NOT NULL,
  token_iv         TEXT NOT NULL,
  version          INTEGER NOT NULL DEFAULT 1,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);
INSERT INTO bot_gateway_credentials
  (slug, account_id, gateway_id, model_id, token_ref, token_ciphertext, token_iv,
   version, created_at, updated_at)
SELECT slug, account_id, gateway_id, model_id, token_ref, token_ciphertext, token_iv,
       version, created_at, updated_at
  FROM _bot_gateway_credentials_backup;
DROP TABLE _bot_gateway_credentials_backup;

CREATE TABLE bot_builds (
  id              TEXT PRIMARY KEY,
  slug            TEXT NOT NULL REFERENCES bots(slug) ON DELETE CASCADE,
  status          TEXT NOT NULL
                  CHECK (status IN ('queued', 'building', 'ready', 'failed')),
  manifest        TEXT NOT NULL,
  manifest_sha    TEXT NOT NULL,
  deploy_id       TEXT REFERENCES bot_deploys(id),
  error           TEXT,
  requested_by    TEXT,
  requested_at    INTEGER NOT NULL,
  started_at      INTEGER,
  finished_at     INTEGER
);
CREATE UNIQUE INDEX bot_builds_one_active ON bot_builds (slug)
  WHERE status IN ('queued', 'building');
CREATE INDEX bot_builds_slug_requested ON bot_builds (slug, requested_at DESC);

CREATE TABLE bot_events (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  slug            TEXT NOT NULL,
  project_id      TEXT NOT NULL,
  action          TEXT NOT NULL
                  CHECK (action IN (
                    'create', 'save_manifest', 'build_requested', 'build_ready', 'build_failed',
                    'publish', 'rollback', 'discard_preview', 'pause', 'resume', 'archive', 'restore',
                    'gateway_saved', 'gateway_token_rotated', 'gateway_credential_cleared', 'model_switched_demo'
                  )),
  actor           TEXT,
  actor_role      TEXT,
  via             TEXT NOT NULL CHECK (via IN ('admin', 'superagent', 'builder')),
  detail          TEXT,
  created_at      INTEGER NOT NULL
);
CREATE INDEX bot_events_slug_created ON bot_events (slug, created_at DESC);
