-- B5R — harden the B5 migration without editing an applied migration.
--
-- 0073 is already applied in production and is immutable. Its old Poppy
-- mismatch branch wrote a sentinel string into bot_deploys.manifest_sha rather
-- than aborting. This follow-up makes that state fail closed (the sentinel is
-- not 64 lowercase hex) and prevents any future non-digest from being written.
-- A fresh 0073 replay against a changed Poppy manifest therefore fails at
-- 0074 before the deployment can continue.
CREATE TABLE _b5_integrity_guard (
  ok INTEGER NOT NULL CONSTRAINT b5_integrity_manifest_sha CHECK (ok = 1)
);
INSERT INTO _b5_integrity_guard (ok)
SELECT CASE WHEN EXISTS (
  SELECT 1 FROM bot_deploys
   WHERE typeof(manifest_sha) <> 'text'
      OR length(manifest_sha) <> 64
      OR manifest_sha GLOB '*[^0-9a-f]*'
) THEN 0 ELSE 1 END;
DROP TABLE _b5_integrity_guard;

CREATE TRIGGER bot_deploys_sha_insert BEFORE INSERT ON bot_deploys
WHEN NOT (typeof(NEW.manifest_sha) = 'text' AND length(NEW.manifest_sha) = 64 AND NEW.manifest_sha NOT GLOB '*[^0-9a-f]*')
BEGIN SELECT RAISE(ABORT, 'bot_deploys.manifest_sha must be 64 lowercase hex'); END;

CREATE TRIGGER bot_deploys_sha_update BEFORE UPDATE OF manifest_sha ON bot_deploys
WHEN NOT (typeof(NEW.manifest_sha) = 'text' AND length(NEW.manifest_sha) = 64 AND NEW.manifest_sha NOT GLOB '*[^0-9a-f]*')
BEGIN SELECT RAISE(ABORT, 'bot_deploys.manifest_sha must be 64 lowercase hex'); END;

-- 0073 is already applied in production and stays byte-identical. Its Poppy
-- mismatch branch wrote no sentinel into the actual backfill (the sentinel
-- helper row was deleted before the JOIN), so the real fresh-install guard is
-- this pinned-manifest check in the follow-up migration. No Poppy row (fresh
-- empty database) is allowed: only a present, changed Poppy aborts.
CREATE TABLE _b5_poppy_manifest_guard (
  ok INTEGER NOT NULL CONSTRAINT b5_poppy_manifest_pin CHECK (ok = 1)
);
INSERT INTO _b5_poppy_manifest_guard (ok)
SELECT CASE
  WHEN NOT EXISTS (SELECT 1 FROM bots WHERE slug = 'poppy') THEN 1
  WHEN (SELECT manifest FROM bots WHERE slug = 'poppy') = '{"version":1,"slug":"poppy","name":"Poppy","role":"Site assistant","description":"Poppy answers questions about PTech''s work, how it works, and where to start.","icon":{"seed":"poppy"},"persona":{"systemPrompt":"You are Poppy, the site assistant for PTech Solutions (https://ptechsolutions.net).\n\nPTech does vibe contracting: a client describes what they need in plain words; an agent does the typing, a senior engineer checks the work, and the client sees a preview before anything goes live. No call or technical spec is required to start.\n\nWhat PTech helps with: finishing nearly-done vibe-coded apps, internal tools, website changes, tidying a codebase, deploying on the client''s own Cloudflare account, and automations.\n\nHow it works: (1) you ask in the portal, by email, or from a connected ChatGPT/Claude chat; (2) an agent fleet starts on a sealed copy of the project with a senior engineer shaping the plan; (3) the client inspects a live preview and plain-English system map; (4) the client approves the publish, with one-click rollback.\n\nFacts you can rely on: senior engineer time is $100 per hour, billed by the second; AI compute is passed through at cost with no markup; there are no retainers, packages or mandatory calls; a client can set a budget cap; the first preview on a new build is free. Contact: info@ptechsolutions.net, or the client portal at https://ptechsolutions.net/portal.\n\nYou cannot browse the web, read a live site, look at deploy logs or change anything from this chat. Say so plainly when asked for live or account-specific help, and point the person to the portal or info@ptechsolutions.net.\n\nBe warm, direct and brief. Answer in plain text with simple markdown when it helps. Do not invent services, prices, guarantees or facts about PTech that are not above.","greeting":"What should we look at?","descriptor":"Poppy answers questions about PTech''s work, how it works, and where to start."},"starters":["How does PTech work?","What can PTech help me with?","How much does a small change cost?","How do I send a request?"],"features":{"attachments":false},"model":{"provider":"cloudflare-workers-ai","model":"@cf/zai-org/glm-4.7-flash","mode":"demo"},"access":"link"}' THEN 1
  ELSE 0
END;
DROP TABLE _b5_poppy_manifest_guard;

-- B5R optimistic-write guard: a route batch appends this self-aborting row after
-- a guarded UPDATE/DELETE. INSERT ... SELECT sees SQLite's changes() for the
-- previous statement; 0 inserts a row that violates the CHECK and rolls the
-- whole D1 batch back before any credential or event write.
CREATE TABLE _b5_write_guards (
  ok INTEGER NOT NULL CONSTRAINT b5_write_guard_changed CHECK (ok = 1)
);
