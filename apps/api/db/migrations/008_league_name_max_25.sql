-- lf:migration destructive
-- Migration: Cap custom league names at 25 characters
-- Date: 2026-05-11
-- Issue: #64
--
-- Adds CHECK constraints to leagues.name and pending_leagues.name limiting
-- user-created (league_type='custom') names to 25 characters. The constraint
-- is conditional on league_type so scheduler-generated names — currently of
-- the form "Scheduled League $<fee> - YYYY-MM-DD" (up to 33 chars, see
-- scheduler/leagues.go) — are unaffected.
--
-- Handler-level enforcement is via `binding:"required,max=25"` on
-- CreateLeagueRequest.Name; this migration is the defense-in-depth backstop.
-- char_length(text) counts UTF-8 characters (not bytes), matching Gin's
-- validator.v10 `max` semantics which use utf8.RuneCountInString.
--
-- Added as NOT VALID: existing rows that violate the constraint are
-- grandfathered (Postgres skips validation on add) while every INSERT/UPDATE
-- from this point forward is enforced. To later validate the historical
-- rows (after cleaning them up), run:
--     ALTER TABLE leagues VALIDATE CONSTRAINT leagues_custom_name_max_25;
--     ALTER TABLE pending_leagues VALIDATE CONSTRAINT pending_leagues_custom_name_max_25;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'leagues_custom_name_max_25'
    ) THEN
        ALTER TABLE leagues
        ADD CONSTRAINT leagues_custom_name_max_25
        CHECK (league_type != 'custom' OR char_length(name) <= 25) NOT VALID;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'pending_leagues_custom_name_max_25'
    ) THEN
        ALTER TABLE pending_leagues
        ADD CONSTRAINT pending_leagues_custom_name_max_25
        CHECK (league_type != 'custom' OR char_length(name) <= 25) NOT VALID;
    END IF;
END$$;
