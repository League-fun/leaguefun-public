-- lf:migration safe
-- Migration: add (coin_id, time DESC) on coin_snapshots for the price endpoint
-- Date: 2026-09-21
-- Issue: #292
--
-- GET /coins/simple/price reads coin_snapshots through GetLatestByCoins and
-- GetClosestAtOrBefore, both of which filter WHERE coin_id IN (...). The only
-- index was the primary key (time, coin_id), which leads with time, so neither
-- query could use it and Postgres scanned the 30-day retention window.
--
-- Measured against production's volume (1,728,000 rows; production counted
-- 1,726,602 on 2026-09-21): the statement goes from a Sort over 864,000 rows at
-- 1258.9ms to an Index Scan at 156.8ms, with the planner choosing the index on
-- its own costing.
--
-- Built without CONCURRENTLY on purpose. The build measured 1.0s at that volume,
-- over three runs. CREATE INDEX takes a ShareLock, so readers are never blocked
-- and only the scheduler's 10-minute snapshot tick can wait that second.
-- CONCURRENTLY scans twice and measured 3.3-5.6s for the same index; it also
-- cannot run inside the transaction dbmigrate wraps every migration in, and it
-- would need a repair path for the INVALID index an interrupted build leaves.

CREATE INDEX IF NOT EXISTS idx_coin_snapshots_coin_time
    ON coin_snapshots (coin_id, time DESC);
