-- lf:migration safe
-- One row per wallet whose Solana USDC token account the sponsor paid for.
-- The owner of a token account keeps its rent when it closes the account, so
-- the join creates each wallet's account once (docs/DECISIONS.md, 2026-11-09).
-- The API writes the row when it offers the create. A row that never landed
-- frees again once offered_until and the finality margin pass. landed is set
-- by the event reader when a join of the wallet lands.
CREATE TABLE IF NOT EXISTS solana_sponsored_token_accounts (
  deployment_id TEXT NOT NULL,
  wallet_address TEXT NOT NULL,
  league_id UUID NOT NULL,
  offered_until TIMESTAMPTZ NOT NULL,
  landed BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (deployment_id, wallet_address)
);
