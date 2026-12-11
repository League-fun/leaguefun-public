-- lf:migration destructive
-- Migration: Add wallet_address to league_participants, create league_leaderboards
-- Date: 2026-04-20

ALTER TABLE league_participants
ADD COLUMN IF NOT EXISTS wallet_address TEXT NOT NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'chk_lp_wallet_address_not_empty'
    ) THEN
        ALTER TABLE league_participants
        ADD CONSTRAINT chk_lp_wallet_address_not_empty CHECK (wallet_address <> '');
    END IF;
END$$;

CREATE TABLE IF NOT EXISTS league_leaderboards (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    league_id UUID NOT NULL REFERENCES leagues(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(privy_user_id) ON DELETE CASCADE,
    wallet_address TEXT NOT NULL,
    rank INT NOT NULL,
    total_points REAL NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (league_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_league_leaderboards_league_id ON league_leaderboards(league_id);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'chk_wallet_address_not_empty'
    ) THEN
        ALTER TABLE league_leaderboards
        ADD CONSTRAINT chk_wallet_address_not_empty CHECK (wallet_address <> '');
    END IF;
END$$;
