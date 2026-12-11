-- lf:migration destructive
-- Migration: profile stats (users leagues_won / leagues_lost columns + partial index + backfill)
-- Date: 2026-05-13
-- Workstream: issue-87-profile-stats, Phase 1

-- 1) Add two integer counter columns to users.
--    NOT NULL DEFAULT 0 makes existing rows compatible immediately (D-05).
ALTER TABLE users
    ADD COLUMN IF NOT EXISTS leagues_won  INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users
    ADD COLUMN IF NOT EXISTS leagues_lost INTEGER NOT NULL DEFAULT 0;

-- 2) Composite partial index supporting both ListRankedGlobal ordering and
--    the per-request global_rank COUNT query (D-08). WHERE global_lp > 0
--    excludes the zero-LP majority, keeping the index small.
CREATE INDEX IF NOT EXISTS idx_users_global_lp_id
    ON users (global_lp DESC, privy_user_id ASC)
    WHERE global_lp > 0;

-- 3) Backfill leagues_won / leagues_lost from existing league_leaderboards rows
--    (D-09). Restricted to leagues.league_type = 'scheduled' per D-12.
--
--    Uses the same cutoff math as distribution.WinnerCutoff (D-15):
--      W = ceil(0.30 * N) via integer math: (3*N + 9) / 10
--      Expand W forward through ties at the boundary (inclusive-tie expansion).
--
--    Idempotency: reset both counters to 0 first, then recompute from scratch
--    (Pitfall 3). Re-running the migration produces the same final state.
DO $$
DECLARE
    league_row RECORD;
    rec RECORD;
    n INTEGER;
    w INTEGER;
    rank_at_w INTEGER;
    rank_at_wminus1 INTEGER;
BEGIN
    -- Reset all counters to 0 (mandatory for idempotency — see Pitfall 3).
    UPDATE users SET leagues_won = 0, leagues_lost = 0;

    -- Iterate each scheduled league that has at least one league_leaderboards row.
    FOR league_row IN
        SELECT DISTINCT ll.league_id
        FROM league_leaderboards ll
        JOIN leagues l ON l.id = ll.league_id
        WHERE l.league_type = 'scheduled'
    LOOP
        -- N = row count for this league.
        SELECT COUNT(*) INTO n
        FROM league_leaderboards
        WHERE league_id = league_row.league_id;

        -- W0 = ceil(0.30 * N) via integer math.
        w := (3 * n + 9) / 10;

        -- Tie expansion at the W boundary: advance w while the row at 0-indexed
        -- position w shares rank with the row at position w-1.
        LOOP
            EXIT WHEN w >= n;

            SELECT rank INTO rank_at_w
            FROM league_leaderboards
            WHERE league_id = league_row.league_id
            ORDER BY rank ASC
            LIMIT 1 OFFSET w;

            SELECT rank INTO rank_at_wminus1
            FROM league_leaderboards
            WHERE league_id = league_row.league_id
            ORDER BY rank ASC
            LIMIT 1 OFFSET (w - 1);

            EXIT WHEN rank_at_w IS DISTINCT FROM rank_at_wminus1;
            w := w + 1;
        END LOOP;

        -- Credit each participant in this league as a win (rank <= w) or loss.
        FOR rec IN
            SELECT user_id, rank
            FROM league_leaderboards
            WHERE league_id = league_row.league_id
        LOOP
            IF rec.rank <= w THEN
                UPDATE users
                SET leagues_won = leagues_won + 1
                WHERE privy_user_id = rec.user_id;
            ELSE
                UPDATE users
                SET leagues_lost = leagues_lost + 1
                WHERE privy_user_id = rec.user_id;
            END IF;
        END LOOP;
    END LOOP;
END$$;

-- Reversal (NOT a down migration; for emergency only):
--   DROP INDEX IF EXISTS idx_users_global_lp_id;
--   ALTER TABLE users DROP COLUMN IF EXISTS leagues_lost;
--   ALTER TABLE users DROP COLUMN IF EXISTS leagues_won;
