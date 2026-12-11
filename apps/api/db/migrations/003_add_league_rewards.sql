-- lf:migration destructive
-- Migration: Create league_rewards table for Phase 2 prize distribution
-- Date: 2026-04-26

CREATE TABLE IF NOT EXISTS league_rewards (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    league_id UUID NOT NULL REFERENCES leagues(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(privy_user_id) ON DELETE CASCADE,
    wallet_address TEXT NOT NULL,
    amount_bps INT NOT NULL CHECK (amount_bps > 0 AND amount_bps <= 10000),
    amount_usdt NUMERIC(78,0) NOT NULL,
    claimed BOOLEAN NOT NULL DEFAULT FALSE,
    claimed_at TIMESTAMP WITH TIME ZONE,
    claimed_tx_hash TEXT,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (league_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_league_rewards_league_id ON league_rewards(league_id);
