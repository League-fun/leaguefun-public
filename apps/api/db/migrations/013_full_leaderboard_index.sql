-- lf:migration destructive
-- Migration: convert idx_users_global_lp_id from partial → full
-- Date: 2026-05-18
-- Workstream: issue-97 (global leaderboard shows all users regardless of LP)
--
-- Issue #97 reverses the GLBR-05 listing exclusion: /leaderboard now returns
-- every user, ranked by global_lp DESC, privy_user_id ASC. The partial index
-- created in migration 012 was scoped `WHERE global_lp > 0` and can no longer
-- back the leaderboard ORDER BY scan once that filter is removed from the
-- ListRankedGlobal query. Replace it with a full B-tree on the same columns
-- so the scan stays index-driven instead of degrading to Seq Scan + Sort.
--
-- GetGlobalRank still gates on `global_lp > 0` at the caller layer, so its
-- query plan stays compatible with the full index (the planner picks index
-- range scan within the global_lp > 0 prefix).

DROP INDEX IF EXISTS idx_users_global_lp_id;

CREATE INDEX IF NOT EXISTS idx_users_global_lp_id
    ON users (global_lp DESC, privy_user_id ASC);

-- Reversal (NOT a down migration; for emergency only):
--   DROP INDEX IF EXISTS idx_users_global_lp_id;
--   CREATE INDEX IF NOT EXISTS idx_users_global_lp_id
--       ON users (global_lp DESC, privy_user_id ASC)
--       WHERE global_lp > 0;
