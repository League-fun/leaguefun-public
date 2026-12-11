-- lf:migration destructive
-- Migration: Clean up phantom future-round match rows.
-- Date: 2026-05-12
-- Issue: #73 follow-up (sibling to the scheduler fix in matchmaker.go).
--
-- WHAT THIS DELETES
--   Pending matches (is_automatic_win IS NULL) whose match_time falls past
--   their league's end_time. These rows can never resolve: matchmakeAll's
--   resolveRound only runs for leagues where CURRENT_TIMESTAMP BETWEEN
--   start_time AND end_time (see scheduler/matchmaker.go), so once a league
--   crosses end_time any remaining pending row with match_time > end_time
--   sits forever as DB dead-weight.
--
-- WHY THESE EXIST
--   Before issue #73, matchmakeAll's snapshot-tick (every 10 minutes) called
--   generateRound -> newRoundNumber, which returned latest+1 unconditionally
--   regardless of whether the previous round had resolved. The
--   (league_id, round_number, user_id) UNIQUE backstop never fired because
--   round_number kept climbing. Result: ~144 phantom rows per user per 24h
--   league lifetime — more for custom leagues with a far-future end_time.
--
-- WHAT THIS DOES NOT TOUCH
--   - Pending matches with match_time <= end_time in an active league:
--     legitimate upcoming rounds. The fixed scheduler will resolve them.
--   - Pending matches with match_time <= end_time in a completed league:
--     "missed" rounds — resolveRound never fired for them before end_time
--     passed (scheduler downtime, transient errors, etc.). These represent
--     a different problem and silent deletion would mask it; left for
--     separate investigation.
--   - Resolved matches (is_automatic_win IS NOT NULL): historical record.
--
-- CASCADE
--   match_participants rows are removed automatically via
--   ON DELETE CASCADE on match_participants.match_id.
--
-- SAFETY
--   Wrapped in a transaction. Run inside BEGIN / ROLLBACK if you want a
--   preview — the DO block's RAISE NOTICE fires before the DELETE so the
--   row count is logged either way.
--
-- IDEMPOTENT
--   Re-running deletes zero rows on the second pass.

BEGIN;

DO $$
DECLARE
    ghost_count INT;
    affected_leagues INT;
BEGIN
    SELECT COUNT(*), COUNT(DISTINCT m.league_id)
      INTO ghost_count, affected_leagues
      FROM matches m
      JOIN leagues l ON l.id = m.league_id
     WHERE m.is_automatic_win IS NULL
       AND m.match_time > l.end_time;

    RAISE NOTICE 'cleanup_phantom_matches: % phantom match rows across % leagues will be deleted',
                 ghost_count, affected_leagues;
END$$;

DELETE FROM matches AS m
USING leagues AS l
WHERE l.id = m.league_id
  AND m.is_automatic_win IS NULL
  AND m.match_time > l.end_time;

COMMIT;
