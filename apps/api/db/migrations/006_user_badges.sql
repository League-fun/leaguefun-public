-- lf:migration destructive
-- Migration: user badges (badge_tier enum, claimed_badge/claimed_at, wave_id, drop is_premium)
-- Date: 2026-05-07
-- Workstream: user-badges, Phase 1

-- 1. Enum (D-11). Idempotent guard via DO block since CREATE TYPE has no IF NOT EXISTS.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'badge_tier') THEN
        CREATE TYPE badge_tier AS ENUM ('rookie', 'expert', 'master', 'pro');
    END IF;
END$$;

-- 2. Add new columns to users (D-12).
ALTER TABLE users
    ADD COLUMN IF NOT EXISTS claimed_badge badge_tier;
ALTER TABLE users
    ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMP WITH TIME ZONE;

-- 3. Preserve existing premium users as pro-claimed (D-13 step 3, R10, N3).
--    Must run BEFORE the DROP COLUMN below, otherwise the source column is gone.
--    Idempotent: if is_premium has already been dropped on a re-run, this no-ops via
--    the information_schema guard. The `claimed_badge IS NULL` filter prevents
--    overwriting a badge that was claimed after the migration first ran.
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'users' AND column_name = 'is_premium'
    ) THEN
        UPDATE users
           SET claimed_badge = 'pro', claimed_at = NOW()
         WHERE is_premium = TRUE
           AND claimed_badge IS NULL;
    END IF;
END$$;

-- 4. Drop is_premium (D-12, D-13 step 4).
ALTER TABLE users
    DROP COLUMN IF EXISTS is_premium;

-- 5. Wave id columns on leagues + pending_leagues (D-01, D-13 step 5).
ALTER TABLE leagues
    ADD COLUMN IF NOT EXISTS wave_id UUID;
ALTER TABLE pending_leagues
    ADD COLUMN IF NOT EXISTS wave_id UUID;

-- 6. Partial indexes (D-13 step 6) — supports the GROUP BY wave_id query in ComputeStreak.
CREATE INDEX IF NOT EXISTS idx_leagues_wave_id
    ON leagues (wave_id) WHERE wave_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pending_leagues_wave_id
    ON pending_leagues (wave_id) WHERE wave_id IS NOT NULL;

-- Reversal (NOT a down migration; for emergency only):
--   ALTER TABLE users ADD COLUMN is_premium BOOLEAN NOT NULL DEFAULT FALSE;
--   UPDATE users SET is_premium = (claimed_badge = 'pro');
--   ALTER TABLE users DROP COLUMN claimed_badge, DROP COLUMN claimed_at;
--   ALTER TABLE leagues DROP COLUMN wave_id;
--   ALTER TABLE pending_leagues DROP COLUMN wave_id;
--   DROP TYPE badge_tier;
