-- Prepaid balance: deposits and adjustments an account has in credit.
-- The balance is credits minus what its requests have cost (billed + open).
-- Billing is off until Settings.billingActive is on; charges are tracked
-- before that, and a one-time "zero" adds an opening credit equal to them.
CREATE TABLE account_credits (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cents      INTEGER NOT NULL,
  kind       TEXT NOT NULL DEFAULT 'deposit' CHECK (kind IN ('deposit', 'adjustment')),
  note       TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX account_credits_user ON account_credits(user_id, created_at);
