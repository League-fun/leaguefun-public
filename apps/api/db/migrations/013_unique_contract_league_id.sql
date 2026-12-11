-- lf:migration destructive
-- Migration: partial UNIQUE on leagues.contract_league_id
-- Date: 2026-05-19
-- Closes: #99 (handlePrizeDistributed ambiguous contract id) — safety-net half.
--
-- Without this index, two leagues rows can silently bind to the same on-chain
-- league id (the legacy duplicate-affected set: 19, 25, 26, 27, 28, 29, 31, 34,
-- 38 on dedraft as of 2026-05-13). The handler-side fixes in Plan 03/04 already
-- prevent NEW duplicates by switching handleLeagueCreated from voucher-lookup-
-- by-(wallet, selector) to receipt-parse + ConfirmFromPending, but no DB-level
-- backstop existed until this migration.
--
-- The pre-check guard refuses to apply if duplicates still exist. The operator
-- must heal those rows first (issue-83 / issue-99 Phase 2 cleanup) before this
-- migration will succeed — that is intentional: silently picking a "winner"
-- for already-duplicated ids would compound the data drift this index is
-- meant to prevent.
--
-- Partial index (WHERE contract_league_id IS NOT NULL) so the existing NULL
-- legacy rows (pre-on-chain leagues, never assigned a contract id) are
-- unaffected.

BEGIN;

DO $$
DECLARE
    dup_count INTEGER;
    dup_samples TEXT;
BEGIN
    SELECT COUNT(*) INTO dup_count
    FROM (
        SELECT contract_league_id
        FROM leagues
        WHERE contract_league_id IS NOT NULL
        GROUP BY contract_league_id
        HAVING COUNT(*) > 1
    ) dups;

    IF dup_count > 0 THEN
        SELECT string_agg(contract_league_id::text, ', ' ORDER BY contract_league_id)
        INTO dup_samples
        FROM (
            SELECT contract_league_id
            FROM leagues
            WHERE contract_league_id IS NOT NULL
            GROUP BY contract_league_id
            HAVING COUNT(*) > 1
        ) d;

        RAISE EXCEPTION 'cannot apply UNIQUE: % duplicate contract_league_id group(s) still in leagues (ids: %). Heal them first per issue-83/issue-99 Phase 2 cleanup recipe.', dup_count, dup_samples;
    END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS leagues_contract_league_id_key
    ON leagues (contract_league_id)
    WHERE contract_league_id IS NOT NULL;

COMMIT;

-- Reversal (NOT a down migration; for emergency only):
--   DROP INDEX IF EXISTS leagues_contract_league_id_key;
