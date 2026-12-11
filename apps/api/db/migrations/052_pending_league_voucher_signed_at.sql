-- lf:migration safe
-- When the server last signed a Base create voucher for a pending league. The
-- cleanup deletes the league only after this instant plus the voucher validity
-- and a buffer, so a voucher re-signed on a replay keeps its league. A row from
-- before this column takes the migration time, not its created_at: a replay
-- may have re-signed it after it was created, so its last signing is unknown.
-- The cost is one more cleanup window for each such row. IF EXISTS because
-- AutoMigrate creates the table, with this column, where it is absent.
ALTER TABLE IF EXISTS pending_leagues
  ADD COLUMN IF NOT EXISTS voucher_signed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP;
