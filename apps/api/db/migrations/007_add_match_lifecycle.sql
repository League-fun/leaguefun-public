-- lf:migration destructive
-- Migration: Add match lifecycle (pending vs. resolved) and denorm columns on match_participants
-- Date: 2026-05-09
-- Phase: 1 (next-match)

-- D-01: make resolution columns nullable so pairing-generation can write pending rows.
-- For matches.is_automatic_win we drop BOTH the NOT NULL constraint AND the
-- DEFAULT FALSE — pending rows must commit NULL (not FALSE) so the resolution
-- path can use WHERE is_automatic_win IS NULL as the idempotency guard.
ALTER TABLE matches
ALTER COLUMN is_automatic_win DROP NOT NULL;

ALTER TABLE matches
ALTER COLUMN is_automatic_win DROP DEFAULT;

ALTER TABLE match_participants
ALTER COLUMN score DROP NOT NULL;

ALTER TABLE match_participants
ALTER COLUMN points DROP NOT NULL;

-- D-02: denormalize league_id and round_number onto match_participants for the
-- UNIQUE (league_id, round_number, user_id) backstop and the "next pending match
-- for user U in league L" query (D-15). Added without NOT NULL initially because
-- backfill follows.
ALTER TABLE match_participants
ADD COLUMN IF NOT EXISTS league_id UUID;

ALTER TABLE match_participants
ADD COLUMN IF NOT EXISTS round_number INT;

-- Backfill existing rows from their parent matches row (D-02). Existing rows
-- are all resolved (rounds played pre-deploy), so they get non-NULL values from
-- the JOIN and won't trip the SET NOT NULL below. Idempotent: re-running on
-- already-backfilled rows is a no-op write of identical values.
UPDATE match_participants mp
SET league_id = m.league_id,
    round_number = m.round_number
FROM matches m
WHERE mp.match_id = m.id
  AND (mp.league_id IS NULL OR mp.round_number IS NULL);

-- After backfill, enforce NOT NULL on the new columns (D-02).
ALTER TABLE match_participants
ALTER COLUMN league_id SET NOT NULL;

ALTER TABLE match_participants
ALTER COLUMN round_number SET NOT NULL;

-- D-02: idempotency backstop. Pairing-generation uses INSERT ... ON CONFLICT
-- DO NOTHING against this constraint so re-running for an already-paired
-- (league, round) is a safe no-op.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'match_participants_unique_round'
    ) THEN
        ALTER TABLE match_participants
        ADD CONSTRAINT match_participants_unique_round
        UNIQUE (league_id, round_number, user_id);
    END IF;
END$$;
