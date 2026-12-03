CREATE TABLE users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  ref_code      TEXT,               -- affiliate code that referred this user
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);

-- The user's customer record at each payment gateway.
CREATE TABLE customers (
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  gateway       TEXT NOT NULL,      -- stripe | paddle | paypal | ...
  external_id   TEXT NOT NULL,      -- e.g. cus_...
  test_clock_id TEXT,               -- Stripe test clock (test mode only)
  PRIMARY KEY (user_id, gateway),
  UNIQUE (gateway, external_id)
);

-- One membership row per user. Plan changes update it in place; orders keep the history.
CREATE TABLE subscriptions (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id            INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  gateway            TEXT NOT NULL,
  external_id        TEXT,               -- gateway subscription id; NULL for one-time lifetime
  tier               TEXT NOT NULL,      -- t1 | t2 | t3
  billing            TEXT NOT NULL,      -- monthly | yearly | installment | lifetime
  status             TEXT NOT NULL,      -- active | canceled (ends at period end) | past_due | ended | refunded
  period_start       TEXT,
  period_end         TEXT,               -- NULL = never expires
  installments_paid  INTEGER NOT NULL DEFAULT 0,
  installments_total INTEGER NOT NULL DEFAULT 0,
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE orders (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  gateway        TEXT NOT NULL,
  external_id    TEXT NOT NULL,   -- invoice id / payment intent id / refund id (idempotency key)
  type           TEXT NOT NULL,   -- new | renewal | installment | upgrade | downgrade | refund
  tier           TEXT NOT NULL,
  billing        TEXT NOT NULL,
  from_tier      TEXT,
  from_billing   TEXT,
  gross_cents    INTEGER NOT NULL,           -- list price before credits
  credit_cents   INTEGER NOT NULL DEFAULT 0, -- proration / plan-change credit
  amount_cents   INTEGER NOT NULL,           -- net; negative = credited/refunded to customer
  currency       TEXT NOT NULL,
  ref_code       TEXT,
  refunded_cents INTEGER NOT NULL DEFAULT 0,
  related_order_id INTEGER,                  -- for refunds: the order refunded
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (gateway, external_id)
);
CREATE INDEX idx_orders_user ON orders(user_id);

-- Every affiliate-relevant event, plus the result of delivering it to the webhook.
CREATE TABLE events (
  id              TEXT PRIMARY KEY,
  type            TEXT NOT NULL,
  ref_code        TEXT,
  payload         TEXT NOT NULL,
  delivery_status TEXT NOT NULL,   -- skipped | pending | ok | failed
  delivery_info   TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_events_created ON events(created_at);
