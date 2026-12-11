-- lf:migration destructive
-- Migration: referral program (users referral columns + referral_credits table)
-- Date: 2026-05-10
-- Workstream: issue-4-referral-program, Phase 1

-- 1) Extend users with the 5 REF-01 columns + 2 D-13 claim-ledger columns.
--    All columns are nullable or have a DEFAULT, so existing rows are unaffected.

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS referral_code TEXT;
ALTER TABLE users
    ADD COLUMN IF NOT EXISTS referrer_user_id TEXT REFERENCES users(privy_user_id);
ALTER TABLE users
    ADD COLUMN IF NOT EXISTS is_influencer_referrer BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users
    ADD COLUMN IF NOT EXISTS referral_earnings_pending BIGINT NOT NULL DEFAULT 0;
ALTER TABLE users
    ADD COLUMN IF NOT EXISTS referral_earnings_claimed BIGINT NOT NULL DEFAULT 0;
ALTER TABLE users
    ADD COLUMN IF NOT EXISTS last_claim_tx_hash TEXT;
ALTER TABLE users
    ADD COLUMN IF NOT EXISTS last_claim_at TIMESTAMP WITH TIME ZONE;

-- 2) Self-referral prevention CHECK (D-07: single source of truth).
--    Postgres has no "ADD CONSTRAINT IF NOT EXISTS" so we DROP + ADD inside a
--    DO block keyed on the constraint name. Idempotent.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'users_no_self_referral'
    ) THEN
        ALTER TABLE users
            ADD CONSTRAINT users_no_self_referral
            CHECK (referrer_user_id IS NULL OR referrer_user_id != privy_user_id);
    END IF;
END $$;

-- 3) UNIQUE index on users.referral_code (case sensitivity: codes are written
--    upper-case; D-01 normalizes input to upper-case before lookup).
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_referral_code
    ON users (referral_code) WHERE referral_code IS NOT NULL;

-- 4) Btree index on users.referrer_user_id to make CountReferees O(log n).
--    Discretionary per CONTEXT Claude's-Discretion bullet, included for safety.
CREATE INDEX IF NOT EXISTS idx_users_referrer_user_id
    ON users (referrer_user_id) WHERE referrer_user_id IS NOT NULL;

-- 5) referral_credits table (REF-02). Mirrors league_rewards shape.
CREATE TABLE IF NOT EXISTS referral_credits (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    league_id UUID NOT NULL REFERENCES leagues(id) ON DELETE CASCADE,
    referee_user_id TEXT NOT NULL REFERENCES users(privy_user_id) ON DELETE CASCADE,
    referrer_user_id TEXT NOT NULL REFERENCES users(privy_user_id) ON DELETE CASCADE,
    amount_usdt BIGINT NOT NULL CHECK (amount_usdt > 0),
    split_bps INT NOT NULL CHECK (split_bps > 0 AND split_bps <= 10000),
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (league_id, referee_user_id)
);

-- 6) Btree index on referrer_user_id for any future per-referrer query.
CREATE INDEX IF NOT EXISTS idx_referral_credits_referrer_user_id
    ON referral_credits (referrer_user_id);

-- Reversal (NOT a down migration; for emergency only):
--   DROP TABLE IF EXISTS referral_credits;
--   ALTER TABLE users DROP CONSTRAINT IF EXISTS users_no_self_referral;
--   DROP INDEX IF EXISTS idx_users_referral_code;
--   DROP INDEX IF EXISTS idx_users_referrer_user_id;
--   ALTER TABLE users DROP COLUMN IF EXISTS last_claim_at;
--   ALTER TABLE users DROP COLUMN IF EXISTS last_claim_tx_hash;
--   ALTER TABLE users DROP COLUMN IF EXISTS referral_earnings_claimed;
--   ALTER TABLE users DROP COLUMN IF EXISTS referral_earnings_pending;
--   ALTER TABLE users DROP COLUMN IF EXISTS is_influencer_referrer;
--   ALTER TABLE users DROP COLUMN IF EXISTS referrer_user_id;
--   ALTER TABLE users DROP COLUMN IF EXISTS referral_code;
