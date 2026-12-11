-- lf:migration safe
-- 022_index_leagues_supported_coins.sql
--
-- Issue #65: the scheduler's new hourly snapshot-cleanup DELETE
-- (store.CoinSnapshotRepo.DeleteUnreferenced) keeps a coin_snapshots row only
-- when some league's scoring window still covers it, via:
--
--     NOT EXISTS (SELECT 1 FROM leagues l
--                  WHERE cs.coin_id = ANY(l.supported_coins)
--                    AND cs.time >= l.start_time - <margin>
--                    AND cs.time <= l.end_time)
--
-- The `coin_id = ANY(l.supported_coins)` membership test benefits from a GIN
-- index on the supported_coins array so the subquery probes leagues by coin
-- instead of scanning the whole table for every candidate row.
--
-- The candidate-row side (cs.time < cutoff) is already served by the existing
-- coin_snapshots PRIMARY KEY (time, coin_id), whose leading `time` column makes
-- the recency-floor range scan efficient — no extra snapshot index needed.
--
-- Idempotent (IF NOT EXISTS) and safe to re-run. leagues is a small table, so
-- this index is cheap to build and maintain.

CREATE INDEX IF NOT EXISTS idx_leagues_supported_coins
    ON leagues USING GIN (supported_coins);
