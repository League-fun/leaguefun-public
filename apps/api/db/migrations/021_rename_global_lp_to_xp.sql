-- lf:migration destructive
-- Migration: rename users.global_lp → users.xp
-- Date: 2026-06-06
-- Workstream: issue-130 (fix LP/XP naming confusion)
--
-- Issue #130: the column historically called `global_lp` is NOT per-league LP.
-- It is the global leaderboard currency — XP — accumulated per scheduled league
-- as max(LP_earned, 0) * badge_multiplier, and it can never go negative. Per-
-- league LP (which CAN be negative) lives in league_leaderboards.lp_earned and
-- is unaffected. This is a pure rename — no semantics or values change.
--
-- Rename the column, its non-negative CHECK constraint, and the leaderboard
-- index to reflect reality. The clamp/accumulation logic in FinalizeLeague is
-- untouched.
--
-- Guarded by existence checks, so a bare RENAME cannot error once the column
-- or constraint is gone. The ledger now applies each migration exactly once,
-- so this is belt and braces rather than the only thing standing between this
-- file and a second run.

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'users' AND column_name = 'global_lp'
    ) THEN
        ALTER TABLE users RENAME COLUMN global_lp TO xp;
    END IF;
END $$;

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'users_global_lp_nonneg'
    ) THEN
        ALTER TABLE users RENAME CONSTRAINT users_global_lp_nonneg TO users_xp_nonneg;
    END IF;
END $$;

DROP INDEX IF EXISTS idx_users_global_lp_id;

CREATE INDEX IF NOT EXISTS idx_users_xp_id
    ON users (xp DESC, privy_user_id ASC);

-- Reversal (NOT a down migration; for emergency only):
--   DROP INDEX IF EXISTS idx_users_xp_id;
--   ALTER TABLE users RENAME CONSTRAINT users_xp_nonneg TO users_global_lp_nonneg;
--   ALTER TABLE users RENAME COLUMN xp TO global_lp;
--   CREATE INDEX IF NOT EXISTS idx_users_global_lp_id
--       ON users (global_lp DESC, privy_user_id ASC);
