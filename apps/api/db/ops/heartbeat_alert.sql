-- Scheduler liveness probe (issue #208).
--
-- Flags any scheduler ticker / loop whose last successful run is older than its
-- expected interval × a tolerance multiplier (N), plus a chain-ingestion staleness
-- check off chain_sync_state.updated_at. A non-empty result set = something is
-- wedged and an operator should look. An EMPTY result = healthy.
--
-- There is no /healthz HTTP surface by design (decision locked: TABLE). Run this
-- over the existing psql path, e.g.:
--
--   ssh dedraft 'docker exec -i db psql -U root -d root -f -' < db/ops/heartbeat_alert.sql
--
-- The scheduler upserts one scheduler_heartbeat row per ticker on each run that
-- does not panic (scheduler/main.go trackedErr()), also when the run returns an
-- error (docs/DECISIONS.md, 2026-11-16, cron monitors, #2). runLeagueTick writes it on success
-- only; recordSyncHeartbeat writes the sync row. The
-- "sync" row also carries last_processed_block; chain_sync_state.updated_at is
-- bumped on every cursor advance, so a frozen cursor shows up as stale even if the
-- sync loop is alive but not ingesting.
--
-- Tolerance: each ticker's nominal interval is multiplied by N (default 3) before
-- flagging, so a single skipped/slow tick is not a page. Tune N below.

WITH params AS (
    SELECT 3::numeric AS n  -- tolerance multiplier; raise to suppress flapping
),
-- Nominal interval per ticker, matching scheduler/main.go routines().
expected(ticker_name, interval) AS (
    VALUES
        -- 2 minutes, not 1: a run can wait for the one-shot tick's mint batch.
        ('league',           interval '2 minutes'),
        ('snapshot',         interval '10 minutes'),
        ('completion',       interval '10 minutes'),
        ('reconcile',        interval '30 minutes'),
        ('cleanup',          interval '15 minutes'),
        ('snapshot_cleanup', interval '1 hour'),
        ('bot_joins',        interval '1 minute'),
        -- sync sweep cadence is provider-aware (issue #214); on a metered RPC it
        -- can be minutes apart, so allow a generous nominal window here.
        ('sync',             interval '5 minutes')
),
-- A ticker is stale if its heartbeat is older than interval × N, OR if it has no
-- heartbeat row at all (never ran since this probe's grace window).
stale_tickers AS (
    SELECT
        e.ticker_name,
        h.last_run_at,
        now() - h.last_run_at                   AS age,
        e.interval * (SELECT n FROM params)     AS threshold,
        h.last_processed_block
    FROM expected e
    LEFT JOIN scheduler_heartbeat h ON h.ticker_name = e.ticker_name
    WHERE h.last_run_at IS NULL
       OR now() - h.last_run_at > e.interval * (SELECT n FROM params)
),
-- Chain ingestion: flag if the cursor row hasn't been touched within the sync
-- threshold (it is bumped on every advance). A frozen updated_at means the loop
-- is not advancing the cursor even if its heartbeat is fresh.
stale_chain AS (
    SELECT
        'chain_sync_state'::text       AS ticker_name,
        c.updated_at                   AS last_run_at,
        now() - c.updated_at           AS age,
        (interval '5 minutes' * (SELECT n FROM params)) AS threshold,
        c.last_processed_block
    FROM chain_sync_state c
    WHERE now() - c.updated_at > interval '5 minutes' * (SELECT n FROM params)
)
SELECT ticker_name, last_run_at, age, threshold, last_processed_block
FROM stale_tickers
UNION ALL
SELECT ticker_name, last_run_at, age, threshold, last_processed_block
FROM stale_chain
ORDER BY ticker_name;
