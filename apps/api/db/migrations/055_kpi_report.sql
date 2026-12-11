-- lf:migration safe
CREATE TABLE IF NOT EXISTS user_seen_days (
  user_id TEXT NOT NULL,
  day DATE NOT NULL,
  PRIMARY KEY (user_id, day)
);

CREATE TABLE IF NOT EXISTS kpi_wallets (
  user_id TEXT NOT NULL,
  family SMALLINT NOT NULL,
  address TEXT NOT NULL,
  synced_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (family, address)
);

CREATE INDEX IF NOT EXISTS idx_kpi_wallets_user_id
  ON kpi_wallets (user_id);

CREATE TABLE IF NOT EXISTS kpi_wallet_sync (
  user_id TEXT PRIMARY KEY,
  synced_at TIMESTAMPTZ NOT NULL,
  error TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS kpi_transfers (
  family SMALLINT NOT NULL,
  tx_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  user_id TEXT NOT NULL,
  wallet TEXT NOT NULL,
  counterparty TEXT NOT NULL,
  direction TEXT NOT NULL,
  amount BIGINT NOT NULL,
  block_time TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (family, tx_id, idx, wallet),
  CONSTRAINT chk_kpi_transfers_direction
    CHECK (direction IN ('deposit', 'withdrawal'))
);

CREATE INDEX IF NOT EXISTS idx_kpi_transfers_block_time
  ON kpi_transfers (block_time);

CREATE TABLE IF NOT EXISTS kpi_cursors (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS kpi_days (
  day DATE PRIMARY KEY,
  row JSONB NOT NULL,
  missing JSONB NOT NULL DEFAULT '{}',
  computed_at TIMESTAMPTZ NOT NULL
);
