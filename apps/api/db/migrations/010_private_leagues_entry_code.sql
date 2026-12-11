-- lf:migration destructive
-- Migration: private leagues entry code (rename referral_code -> entry_code + creator_user_id FK + dual CHECK)
-- Date: 2026-05-12
-- Workstream: issue-58-private-leagues, Phase 1 (revised per amendment_2026_05_12)

-- Strategy:
--   1) Rename leagues.referral_code -> leagues.entry_code (idempotent via information_schema check)
--   2) Same for pending_leagues
--   3) ADD COLUMN IF NOT EXISTS creator_user_id on both tables (nullable, FK to users.privy_user_id)
--   4) [Skipped — Task 1 Audit B (D-07) returned 0 rows on both tables; no format cleanup required]
--   5) [D-25 branch (b) — Task 1 Audit A returned 34 rows in leagues + 4 in pending_leagues, all
--      visibly synthetic dev/test data (names match "Test League <uuid>", "Manual League <uuid>",
--      "Auto League <uuid>", "Duplicate League <uuid>", "Confirmed League <uuid>"). Backfill with
--      placeholder 'XXXX99' (format-valid, "legacy auto-assigned" — see 01-02-SUMMARY.md).]
--   6) Add format CHECK constraint (D-03): leagues_entry_code_format, pending_leagues_entry_code_format
--   7) Add custom-league invariant CHECK (D-23): leagues_custom_must_have_entry_code, pending_leagues_custom_must_have_entry_code
-- PRIV-01 / D-01 / D-03 / D-04 / D-05 / D-23 / D-25.

-- Step 1: rename leagues.referral_code -> leagues.entry_code (idempotent).
-- Postgres has no IF EXISTS clause on RENAME COLUMN, so guard with information_schema.
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'leagues' AND column_name = 'referral_code'
    ) THEN
        ALTER TABLE leagues RENAME COLUMN referral_code TO entry_code;
    END IF;
END $$;

-- Step 2: same for pending_leagues.
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'pending_leagues' AND column_name = 'referral_code'
    ) THEN
        ALTER TABLE pending_leagues RENAME COLUMN referral_code TO entry_code;
    END IF;
END $$;

-- Step 3: add creator_user_id FK columns (nullable; mirrors users.referrer_user_id shape — no ON DELETE CASCADE).
ALTER TABLE leagues
    ADD COLUMN IF NOT EXISTS creator_user_id TEXT REFERENCES users(privy_user_id);

ALTER TABLE pending_leagues
    ADD COLUMN IF NOT EXISTS creator_user_id TEXT REFERENCES users(privy_user_id);

-- Step 5 (D-25 branch (b)): backfill pre-existing custom leagues without an entry_code with a
-- visibly-synthetic placeholder so the new invariant CHECK passes. 'XXXX99' is format-valid per
-- the D-03 regex; "legacy auto-assigned" marker for human readers. The rows backfilled here are
-- enumerated verbatim in 01-02-SUMMARY.md under "D-25 custom-without-code audit" (34 rows in
-- leagues, 4 rows in pending_leagues — all dev/test data with UUID-suffixed names).
-- Idempotent: re-running matches zero rows after the first run.
UPDATE leagues
    SET entry_code = 'XXXX99'
    WHERE league_type = 'custom' AND entry_code IS NULL;
UPDATE pending_leagues
    SET entry_code = 'XXXX99'
    WHERE league_type = 'custom' AND entry_code IS NULL;

-- Step 6: format CHECK constraints (D-03). Idempotent via pg_constraint guard.
-- Added as NOT VALID: existing rows whose pre-rename referral_code value does
-- not match the new ^[A-Z]{4}[0-9]{2}$ regex are grandfathered. Every new
-- INSERT/UPDATE is still enforced. To validate historical rows later (after
-- backfilling them to format-valid values or NULL), run:
--     ALTER TABLE leagues VALIDATE CONSTRAINT leagues_entry_code_format;
--     ALTER TABLE pending_leagues VALIDATE CONSTRAINT pending_leagues_entry_code_format;
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'leagues_entry_code_format'
    ) THEN
        ALTER TABLE leagues
            ADD CONSTRAINT leagues_entry_code_format
            CHECK (entry_code IS NULL OR entry_code ~ '^[A-Z]{4}[0-9]{2}$') NOT VALID;
    END IF;
END $$;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'pending_leagues_entry_code_format'
    ) THEN
        ALTER TABLE pending_leagues
            ADD CONSTRAINT pending_leagues_entry_code_format
            CHECK (entry_code IS NULL OR entry_code ~ '^[A-Z]{4}[0-9]{2}$') NOT VALID;
    END IF;
END $$;

-- Step 7: custom-league invariant CHECK constraints (D-23, belt-and-suspenders with handler 422).
-- STRICT (not NOT VALID) because Task 1 D-25 branch (b) backfill above guarantees zero offenders.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'leagues_custom_must_have_entry_code'
    ) THEN
        ALTER TABLE leagues
            ADD CONSTRAINT leagues_custom_must_have_entry_code
            CHECK (league_type = 'scheduled' OR entry_code IS NOT NULL);
    END IF;
END $$;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'pending_leagues_custom_must_have_entry_code'
    ) THEN
        ALTER TABLE pending_leagues
            ADD CONSTRAINT pending_leagues_custom_must_have_entry_code
            CHECK (league_type = 'scheduled' OR entry_code IS NOT NULL);
    END IF;
END $$;

-- Reversal (NOT a down migration; for emergency only):
--   ALTER TABLE leagues DROP CONSTRAINT IF EXISTS leagues_custom_must_have_entry_code;
--   ALTER TABLE pending_leagues DROP CONSTRAINT IF EXISTS pending_leagues_custom_must_have_entry_code;
--   ALTER TABLE leagues DROP CONSTRAINT IF EXISTS leagues_entry_code_format;
--   ALTER TABLE pending_leagues DROP CONSTRAINT IF EXISTS pending_leagues_entry_code_format;
--   ALTER TABLE leagues DROP COLUMN IF EXISTS creator_user_id;
--   ALTER TABLE pending_leagues DROP COLUMN IF EXISTS creator_user_id;
--   ALTER TABLE leagues RENAME COLUMN entry_code TO referral_code;
--   ALTER TABLE pending_leagues RENAME COLUMN entry_code TO referral_code;
