-- lf:migration destructive
-- Migration: Add (LOWER(wallet_address), claimed) index on league_rewards for claim sweep performance
-- Date: 2026-04-27
-- Phase: 3 (Claim Sync) — supports MarkClaimedByWallet / SumUnclaimedByWallet WHERE clauses

CREATE INDEX IF NOT EXISTS idx_league_rewards_wallet_claimed
    ON league_rewards (LOWER(wallet_address), claimed);
