-- B4 — per-bot BYO Cloudflare AI Gateway credential binding.
--
-- One row per bot. account_id / gateway_id / model_id / token_ref repeat the
-- manifest's non-secret model binding so status and mismatch checks can be
-- answered without opening a deploy or a manifest. token_ciphertext is
-- AES-256-GCM ciphertext (base64) with a fresh 96-bit IV per write; the key is
-- derived from the dedicated Worker secret BOT_SECRET_KEY. The token itself is
-- never stored in plaintext, the manifest, R2, client state or logs.
--
-- version starts at 1 and increments on every set/rotate (the CLI re-sets the
-- same bot with a new token). Deleting the row clears the credential without
-- touching the manifest; a gateway bot with no row answers with a safe
-- "credential not configured" error and never falls back to PTech's demo AI.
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
