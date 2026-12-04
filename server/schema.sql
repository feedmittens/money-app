-- Tally — PostgreSQL schema
-- Run once on first deploy, then only migrations thereafter.
-- Safe to run multiple times (all CREATE TABLE use IF NOT EXISTS).

-- ── Users & Auth ─────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS users (
  id            SERIAL PRIMARY KEY,
  email         TEXT    UNIQUE NOT NULL,
  display_name  TEXT,
  password_hash TEXT,                          -- NULL for OAuth-only accounts
  google_id     TEXT    UNIQUE,
  totp_secret   TEXT,                          -- NULL if 2FA not enabled
  totp_enabled  BOOLEAN DEFAULT FALSE,
  role          TEXT    NOT NULL DEFAULT 'user'
                CHECK (role IN ('admin', 'user')),
  status        TEXT    NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'active', 'suspended')),
  created_at    TIMESTAMPTZ DEFAULT NOW(),
  last_login    TIMESTAMPTZ
);

-- Session store — managed by connect-pg-simple (createTableIfMissing: true)
-- Table created automatically; listed here for documentation only.

-- ── Financial data ────────────────────────────────────────────────────────────
-- Every table has user_id so data is strictly scoped per user.

CREATE TABLE IF NOT EXISTS accounts (
  id              SERIAL PRIMARY KEY,
  user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name            TEXT    NOT NULL,
  type            TEXT    NOT NULL CHECK (type IN ('checking','savings','credit','investment','loan')),
  initial_balance DECIMAL(15,2) DEFAULT 0,
  is_hidden       BOOLEAN DEFAULT FALSE,
  created_at      TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_accounts_user ON accounts(user_id);
-- Migration: add is_hidden to existing installs
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS is_hidden BOOLEAN DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS categories (
  id        SERIAL PRIMARY KEY,
  user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name      TEXT    NOT NULL,
  type      TEXT    NOT NULL CHECK (type IN ('income','expense')),
  color     TEXT    DEFAULT '#6b7280',
  parent_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
  UNIQUE (user_id, name)
);
CREATE INDEX IF NOT EXISTS idx_categories_user ON categories(user_id);
-- Migration: add parent_id to existing installs
ALTER TABLE categories ADD COLUMN IF NOT EXISTS parent_id INTEGER REFERENCES categories(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS transactions (
  id                  SERIAL PRIMARY KEY,
  user_id             INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  account_id          INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  date                DATE    NOT NULL,
  payee               TEXT    NOT NULL,
  category_id         INTEGER REFERENCES categories(id),
  amount              DECIMAL(15,2) NOT NULL,
  memo                TEXT    DEFAULT '',
  cleared             BOOLEAN DEFAULT FALSE,
  tax_relevant        BOOLEAN DEFAULT FALSE,
  transfer_account_id INTEGER REFERENCES accounts(id),
  bill_id             INTEGER,
  created_at          TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_txn_user        ON transactions(user_id);
CREATE INDEX IF NOT EXISTS idx_txn_account     ON transactions(account_id, date);
CREATE INDEX IF NOT EXISTS idx_txn_account_usr ON transactions(account_id, user_id, date DESC, id DESC);

-- Migration: transfer peer link (safe to run repeatedly)
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS transfer_peer_id INTEGER;

CREATE TABLE IF NOT EXISTS bills (
  id          SERIAL PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name        TEXT    NOT NULL,
  amount      DECIMAL(15,2) NOT NULL,
  due_day     INTEGER NOT NULL CHECK (due_day BETWEEN 1 AND 31),
  due_day_2   INTEGER CHECK (due_day_2 BETWEEN 1 AND 31),
  frequency   TEXT    NOT NULL CHECK (frequency IN ('weekly','biweekly','monthly','quarterly','annual','semimonthly','custom')),
  category_id INTEGER REFERENCES categories(id),
  account_id  INTEGER REFERENCES accounts(id),
  is_active   BOOLEAN DEFAULT TRUE,
  last_paid   DATE,
  created_at  TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_bills_user ON bills(user_id);

-- Migration: semimonthly + custom frequency (safe to run repeatedly)
ALTER TABLE bills ADD COLUMN IF NOT EXISTS due_day_2   INTEGER CHECK (due_day_2 BETWEEN 1 AND 31);
ALTER TABLE bills ADD COLUMN IF NOT EXISTS custom_days TEXT;
ALTER TABLE bills DROP CONSTRAINT IF EXISTS bills_frequency_check;
ALTER TABLE bills ADD CONSTRAINT bills_frequency_check
  CHECK (frequency IN ('weekly','biweekly','monthly','quarterly','annual','semimonthly','custom'));

-- Migration: auto-post flag
ALTER TABLE bills ADD COLUMN IF NOT EXISTS auto_post BOOLEAN DEFAULT FALSE;

-- Migration: FSA eligible flag on transactions
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS fsa_eligible BOOLEAN DEFAULT FALSE;

-- API tokens for mobile/CLI clients
CREATE TABLE IF NOT EXISTS api_tokens (
  id         SERIAL PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name       TEXT    NOT NULL,
  token      TEXT    NOT NULL UNIQUE,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_api_tokens_token ON api_tokens(token);

CREATE TABLE IF NOT EXISTS budgets (
  id          SERIAL PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  month       TEXT    NOT NULL,    -- 'YYYY-MM'
  amount      DECIMAL(15,2) NOT NULL,
  UNIQUE (user_id, category_id, month)
);
CREATE INDEX IF NOT EXISTS idx_budgets_user ON budgets(user_id);

-- Migration: budget rollover
ALTER TABLE budgets ADD COLUMN IF NOT EXISTS rollover BOOLEAN DEFAULT FALSE;

-- Split transaction line items
CREATE TABLE IF NOT EXISTS transaction_splits (
  id             SERIAL PRIMARY KEY,
  transaction_id INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category_id    INTEGER REFERENCES categories(id),
  amount         DECIMAL(15,2) NOT NULL,
  memo           TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_splits_txn ON transaction_splits(transaction_id);

-- User-configurable news feed sources
CREATE TABLE IF NOT EXISTS news_feeds (
  id         SERIAL PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  url        TEXT    NOT NULL,
  label      TEXT    NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (user_id, url)
);
CREATE INDEX IF NOT EXISTS idx_news_feeds_user ON news_feeds(user_id);

CREATE TABLE IF NOT EXISTS attachments (
  id             SERIAL PRIMARY KEY,
  user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  transaction_id INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  filename       TEXT    NOT NULL,
  mime_type      TEXT    NOT NULL,
  size           INTEGER NOT NULL,
  data           BYTEA   NOT NULL,
  created_at     TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_attach_txn ON attachments(transaction_id);

-- ── Plaid integration ─────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS plaid_items (
  id               SERIAL PRIMARY KEY,
  user_id          INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id          TEXT    NOT NULL UNIQUE,
  access_token     TEXT    NOT NULL,
  institution_name TEXT,
  cursor           TEXT,
  last_synced      TIMESTAMPTZ,
  created_at       TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_plaid_items_user ON plaid_items(user_id);

-- Maps Plaid account IDs to Tally accounts
CREATE TABLE IF NOT EXISTS plaid_accounts (
  id               SERIAL PRIMARY KEY,
  plaid_item_id    INTEGER NOT NULL REFERENCES plaid_items(id) ON DELETE CASCADE,
  plaid_account_id TEXT    NOT NULL UNIQUE,
  account_id       INTEGER REFERENCES accounts(id) ON DELETE SET NULL
);

-- Dedup key for Plaid-imported transactions
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS plaid_transaction_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_txn_plaid_id
  ON transactions(plaid_transaction_id) WHERE plaid_transaction_id IS NOT NULL;

-- Migration: loan accounts (mortgage, HELOC, auto/student loans). Earlier
-- versions stored Plaid loans as 'checking', which counted debt as an asset.
ALTER TABLE accounts DROP CONSTRAINT IF EXISTS accounts_type_check;
ALTER TABLE accounts ADD CONSTRAINT accounts_type_check
  CHECK (type IN ('checking','savings','credit','investment','loan'));

-- Migration: what Plaid says about each linked account, refreshed every sync.
-- current_balance is Plaid's raw (unsigned) number; accounts.initial_balance is
-- recomputed from it so Tally's balance always matches the bank.
ALTER TABLE plaid_accounts ADD COLUMN IF NOT EXISTS plaid_type         TEXT;
ALTER TABLE plaid_accounts ADD COLUMN IF NOT EXISTS plaid_subtype      TEXT;
ALTER TABLE plaid_accounts ADD COLUMN IF NOT EXISTS current_balance    DECIMAL(15,2);
ALTER TABLE plaid_accounts ADD COLUMN IF NOT EXISTS balance_updated_at TIMESTAMPTZ;

-- Migration: Plaid's own category for each synced transaction
-- (personal_finance_category.detailed), used to pick a Tally category and to
-- spot transfers between the user's accounts.
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS plaid_category TEXT;
CREATE INDEX IF NOT EXISTS idx_txn_transfer_peer ON transactions(transfer_peer_id) WHERE transfer_peer_id IS NOT NULL;

-- ── FSA accounts (Dependent Care / Medical) ─────────────────────────────────────
-- Not a real bank account — tracks an annual pre-tax election, how much has been
-- contributed via payroll deduction so far, and how much has been spent against
-- the linked expense category. "Spent" is derived from transactions, not stored.
CREATE TABLE IF NOT EXISTS fsa_accounts (
  id              SERIAL PRIMARY KEY,
  user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name            TEXT    NOT NULL,
  fsa_type        TEXT    NOT NULL CHECK (fsa_type IN ('dependent_care','medical')),
  plan_year       INTEGER NOT NULL,
  annual_election DECIMAL(15,2) NOT NULL DEFAULT 0,
  category_id     INTEGER REFERENCES categories(id) ON DELETE SET NULL,
  is_active       BOOLEAN DEFAULT TRUE,
  created_at      TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (user_id, fsa_type, plan_year)
);
CREATE INDEX IF NOT EXISTS idx_fsa_accounts_user ON fsa_accounts(user_id);

-- One row per payroll contribution actually posted (created when the linked
-- income bill is paid and has a deduction tied to this FSA).
CREATE TABLE IF NOT EXISTS fsa_contributions (
  id             SERIAL PRIMARY KEY,
  fsa_account_id INTEGER NOT NULL REFERENCES fsa_accounts(id) ON DELETE CASCADE,
  user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date           DATE    NOT NULL,
  amount         DECIMAL(15,2) NOT NULL,
  bill_id        INTEGER REFERENCES bills(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_fsa_contrib_account ON fsa_contributions(fsa_account_id);

-- ── Payroll deductions ───────────────────────────────────────────────────────────
-- Line items attached to an income bill (401k, FSA-DC, FSA-Medical, insurance
-- premium, etc.). bills.gross_amount holds the pre-deduction pay; bills.amount
-- (the amount actually posted/forecasted) is kept in sync as gross - sum(deductions).
ALTER TABLE bills ADD COLUMN IF NOT EXISTS gross_amount DECIMAL(15,2);

CREATE TABLE IF NOT EXISTS bill_deductions (
  id             SERIAL PRIMARY KEY,
  bill_id        INTEGER NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
  user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label          TEXT    NOT NULL,
  amount         DECIMAL(15,2) NOT NULL,     -- per-pay-period amount, reduces net pay
  fsa_account_id INTEGER REFERENCES fsa_accounts(id) ON DELETE SET NULL,
  sort_order     INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_bill_deductions_bill ON bill_deductions(bill_id);

-- ── AI assistant ─────────────────────────────────────────────────────────────────
-- Per-user LLM provider config. api_key_enc is AES-256-GCM encrypted at rest
-- (see lib/crypto.js) — never stored or returned in plaintext.
CREATE TABLE IF NOT EXISTS llm_settings (
  id          SERIAL PRIMARY KEY,
  user_id     INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  provider    TEXT    NOT NULL DEFAULT 'anthropic'
              CHECK (provider IN ('anthropic','openai','openrouter','gemini','custom')),
  model       TEXT,
  base_url    TEXT,
  api_key_enc TEXT,
  created_at  TIMESTAMPTZ DEFAULT NOW(),
  updated_at  TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS chat_messages (
  id         SERIAL PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role       TEXT    NOT NULL CHECK (role IN ('user','assistant')),
  content    TEXT    NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_chat_messages_user ON chat_messages(user_id, created_at);
