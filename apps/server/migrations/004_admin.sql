-- Platform admin (the BulkConnect owner). Granted only from the command line: npm run make-admin -- <email>
ALTER TABLE users ADD COLUMN is_admin boolean NOT NULL DEFAULT false;

-- Every change an admin makes to a customer: who, what, when, to which account, old and new values.
CREATE TABLE admin_actions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_user_id    uuid REFERENCES users(id) ON DELETE SET NULL,
  admin_email      text NOT NULL,          -- kept even if the admin user is deleted later
  account_id       uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  action           text NOT NULL CHECK (action IN ('credit', 'debit', 'price', 'suspend', 'reactivate')),
  amount_cents     bigint,                 -- credit / debit only
  payment_ref      text,                   -- e.g. the M-Pesa code, stored upper-case
  old_value        jsonb,
  new_value        jsonb,
  reason           text NOT NULL,
  idempotency_key  text UNIQUE,            -- from the browser, so a double click can't apply twice
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX admin_actions_account_idx ON admin_actions(account_id, created_at DESC);
CREATE INDEX admin_actions_created_idx ON admin_actions(created_at DESC);
-- The same payment reference can be credited to an account only once.
CREATE UNIQUE INDEX admin_actions_payment_ref_uniq ON admin_actions(account_id, payment_ref)
  WHERE action = 'credit' AND payment_ref IS NOT NULL;
