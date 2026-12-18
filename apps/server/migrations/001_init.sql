-- BulkConnect initial schema
-- Money is stored as integer KES cents (bigint) to avoid rounding errors.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- A customer: an individual or a business. Team members (users) come with the dashboard phase.
CREATE TABLE accounts (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                     text NOT NULL,
  email                    text NOT NULL UNIQUE,
  phone                    text,
  status                   text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  price_per_segment_cents  integer NOT NULL CHECK (price_per_segment_cents > 0),
  default_sender_id        text,           -- null = platform shared sender ID
  webhook_url              text,           -- where we POST delivery reports
  webhook_secret           text,           -- HMAC secret for those webhooks
  created_at               timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE api_keys (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id    uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name          text NOT NULL,
  prefix        text NOT NULL,              -- first chars, shown in the dashboard
  key_hash      text NOT NULL UNIQUE,       -- sha256 of the full key; the key itself is never stored
  last_used_at  timestamptz,
  revoked_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX api_keys_account_idx ON api_keys(account_id);

-- Sender IDs an account may use, besides the shared default.
CREATE TABLE sender_ids (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name        text NOT NULL,
  status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'submitted', 'approved', 'rejected')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, name)
);

CREATE TABLE wallets (
  account_id     uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  balance_cents  bigint NOT NULL DEFAULT 0 CHECK (balance_cents >= 0),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

-- Append-only money history. balance_after_cents lets us audit any point in time.
CREATE TABLE ledger_entries (
  id                   bigserial PRIMARY KEY,
  account_id           uuid NOT NULL REFERENCES accounts(id),
  amount_cents         bigint NOT NULL,     -- negative = money out (debit)
  balance_after_cents  bigint NOT NULL,
  kind                 text NOT NULL CHECK (kind IN ('topup', 'debit', 'refund', 'adjustment')),
  ref_type             text,                -- 'message' | 'campaign' | 'mpesa' | 'admin'
  ref_id               text,
  note                 text,
  created_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ledger_account_idx ON ledger_entries(account_id, created_at DESC);

CREATE TABLE campaigns (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id   uuid NOT NULL REFERENCES accounts(id),
  name         text,
  sender_id    text NOT NULL,
  kind         text NOT NULL DEFAULT 'promotional' CHECK (kind IN ('promotional', 'transactional')),
  total        integer NOT NULL,
  cost_cents   bigint NOT NULL,
  status       text NOT NULL DEFAULT 'queued',
  scheduled_for timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX campaigns_account_idx ON campaigns(account_id, created_at DESC);

-- Messages are partitioned by month so the table stays fast at hundreds of millions of rows.
CREATE TABLE messages (
  id                   uuid NOT NULL DEFAULT gen_random_uuid(),
  account_id           uuid NOT NULL,
  campaign_id          uuid,
  to_number            text NOT NULL,
  sender_id            text NOT NULL,
  body                 text NOT NULL,
  encoding             text NOT NULL CHECK (encoding IN ('GSM7', 'UCS2')),
  segments             smallint NOT NULL,
  cost_cents           integer NOT NULL,
  lane                 text NOT NULL CHECK (lane IN ('fast', 'bulk')),
  status               text NOT NULL DEFAULT 'queued'
                       CHECK (status IN ('queued', 'sending', 'submitted', 'delivered', 'undelivered', 'rejected', 'expired', 'failed')),
  provider             text NOT NULL DEFAULT 'mobivas',
  provider_message_id  text,
  error_code           text,
  error_message        text,
  client_ref           text,               -- customer's own reference, echoed in webhooks
  refunded             boolean NOT NULL DEFAULT false,
  attempts             smallint NOT NULL DEFAULT 0,
  created_at           timestamptz NOT NULL DEFAULT now(),
  submitted_at         timestamptz,
  done_at              timestamptz,
  PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);

CREATE INDEX messages_provider_id_idx ON messages(provider_message_id) WHERE provider_message_id IS NOT NULL;
CREATE INDEX messages_account_created_idx ON messages(account_id, created_at DESC);
CREATE INDEX messages_campaign_idx ON messages(campaign_id) WHERE campaign_id IS NOT NULL;
CREATE INDEX messages_pending_dlr_idx ON messages(submitted_at) WHERE status = 'submitted';

CREATE TABLE messages_default PARTITION OF messages DEFAULT;

-- Creates monthly partitions from the month of from_date for n months (safe to call repeatedly).
CREATE OR REPLACE FUNCTION ensure_message_partitions(from_date date, n integer) RETURNS void AS $$
DECLARE
  start_d date := date_trunc('month', from_date)::date;
  i integer;
  p_start date;
  p_end date;
  p_name text;
BEGIN
  FOR i IN 0..n-1 LOOP
    p_start := (start_d + make_interval(months => i))::date;
    p_end := (p_start + interval '1 month')::date;
    p_name := 'messages_' || to_char(p_start, 'YYYY_MM');
    IF to_regclass(p_name) IS NULL THEN
      EXECUTE format('CREATE TABLE %I PARTITION OF messages FOR VALUES FROM (%L) TO (%L)', p_name, p_start, p_end);
    END IF;
  END LOOP;
END;
$$ LANGUAGE plpgsql;

SELECT ensure_message_partitions(current_date, 4);

-- People who replied STOP / asked not to receive promotional messages from an account.
CREATE TABLE opt_outs (
  account_id  uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  phone       text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, phone)
);
