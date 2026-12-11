#!/usr/bin/env bash
# One-shot: the local stack's own scheduled leagues. dev/up.sh section 5.
#
# A scheduled league's whole calendar is a `scheduled_jobs` row, so this is
# where the local stack says what it wants to have running. It used to be
# `scheduled_leagues.leagues` in config.yaml, read by a wave planner that no
# longer exists.
#
# Two things happen here, and both are dev-only:
#
#  1. The five schedules `cmd/migrate`'s post-hook seeds are production's, with
#     production's 108-hour cadence. On a box with no league history they are
#     what a first production boot needs; on a laptop they are three live
#     schedules that mint nothing for four days. They are paused here.
#
#  2. Two local schedules per chain are inserted, one normal and one sponsored, on a
#     cadence measured in minutes. Their anchor sits one interval plus a minute
#     in the past, so the engine's first tick finds a fire that is due and
#     inside its enrollment window, and the stack has something joinable within
#     seconds of booting rather than at the next real midnight.
#
# Idempotent: ON CONFLICT (display_name) DO NOTHING, and the pause is a
# no-op on a second run. dev/up.sh purges the database anyway.
set -euo pipefail
ROOT=/workspace
STATE="$ROOT/dev/.state"

log() { printf '\033[1;32m[scheduleseed]\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m[scheduleseed] ERROR:\033[0m %s\n' "$*" >&2; exit 1; }

export PGHOST="${POSTGRES_HOST:-db}" PGUSER="${POSTGRES_USER:-root}" PGDATABASE="${POSTGRES_DB:-root}"
psql_seed() { psql -tA -v ON_ERROR_STOP=1 "$@"; }

mkdir -p "$STATE"

# Every schedule names its deployment. cmd/migrate registered the local
# Gateway from config.yaml, so the row is found by its address.
GATEWAY=$(jq -r .gateway "$ROOT/packages/contracts/deployments/local.json" | tr 'A-F' 'a-f' | sed 's/^0x//')

psql_seed -v gateway="$GATEWAY" >"$STATE/scheduleseed.log" 2>&1 <<'SQL' || die "could not seed the local schedules — see dev/.state/scheduleseed.log"
BEGIN;

-- Production's seeds are not this machine's business.
UPDATE scheduled_jobs
   SET enabled = false
 WHERE display_name IN ('Degen Summer', 'Moonshot League', 'Send It Season', 'Free Money', 'Flash League');

-- One normal league and one sponsored (entry_fee 0, treasury-funded through
-- voucher.initialPrizepool), so a freshly booted stack has both kinds.
--
-- Both share a wave key and an anchor, so they are one wave: joining either
-- counts as joining it, which is what badges.WalkStreak groups on.
INSERT INTO scheduled_jobs (
    display_name, comment, enabled, kind,
    anchor_at, interval_ns, wave_key, wave_window_ns, next_index,
    enrollment_duration_ns, league_duration_ns, round_duration_ns,
    announce_lead_ns, coin_pool_size, one_shot,
    winner_share_bps, payout_alpha_bps,
    entry_fee_cents, sponsor_amount_cents, super_subs,
    last_fire_at, created_by, updated_by, deployment_id
)
SELECT
    v.display_name,
    v.comment,
    true,
    'interval',
    -- One interval plus a minute ago: the first tick then finds a fire that is
    -- due and still inside its 30-minute enrollment window.
    now() at time zone 'utc' - interval '1 hour' - interval '1 minute',
    3600000000000,        -- 1h between waves
    'local',
    3600000000000,
    1,
    1800000000000,        -- 30m enrollment
    3600000000000,        -- 1h league
    600000000000,         -- 10m rounds
    0, 0, false,
    3000, 6500,
    v.entry_fee_cents,
    v.sponsor_amount_cents,
    false,
    -- The cursor, not just the anchor. PlanFire returns nothing at all for a
    -- job whose last_fire_at is NULL, so a row seeded without one is enabled
    -- and inert. Creating a schedule in the admin panel writes this too.
    now() at time zone 'utc' - interval '1 hour' - interval '1 minute',
    'dev/entrypoints/scheduleseed.sh',
    'dev/entrypoints/scheduleseed.sh',
    (SELECT id FROM chain_deployments
      WHERE family = 1 AND network_identity = decode(lpad(to_hex(31337), 64, '0'), 'hex')
        AND execution_address = decode(:'gateway', 'hex'))
FROM (VALUES
    ('Local League', 'The local stack''s normal league. Seeded by dev/entrypoints/scheduleseed.sh.', 500, 0),
    ('Free Local',   'The local stack''s sponsored league: free to enter, treasury-seeded.', 0, 5000)
) AS v(display_name, comment, entry_fee_cents, sponsor_amount_cents)
ON CONFLICT (display_name) DO NOTHING;

-- The same pair on the box's one Solana deployment (DECISIONS 2026-09-23 #11,
-- #13), in a wave of its own.
INSERT INTO scheduled_jobs (
    display_name, comment, enabled, kind,
    anchor_at, interval_ns, wave_key, wave_window_ns, next_index,
    enrollment_duration_ns, league_duration_ns, round_duration_ns,
    announce_lead_ns, coin_pool_size, one_shot,
    winner_share_bps, payout_alpha_bps,
    entry_fee_cents, sponsor_amount_cents, super_subs,
    last_fire_at, created_by, updated_by, deployment_id
)
SELECT
    v.display_name, v.comment, true, 'interval',
    now() at time zone 'utc' - interval '1 hour' - interval '1 minute',
    3600000000000, 'local-solana', 3600000000000, 1,
    1800000000000, 3600000000000, 600000000000,
    0, 0, false,
    3000, 6500,
    v.entry_fee_cents, v.sponsor_amount_cents, false,
    now() at time zone 'utc' - interval '1 hour' - interval '1 minute',
    'dev/entrypoints/scheduleseed.sh',
    'dev/entrypoints/scheduleseed.sh',
    d.id
FROM (VALUES
    ('Solana League',      'The local stack''s normal Solana league.', 500, 0),
    ('Free Solana Local',  'The local stack''s sponsored Solana league: free to enter, treasury-seeded.', 0, 5000)
) AS v(display_name, comment, entry_fee_cents, sponsor_amount_cents)
CROSS JOIN (SELECT id FROM chain_deployments WHERE family = 2) AS d
ON CONFLICT (display_name) DO NOTHING;

COMMIT;
SQL

running=$(psql_seed -c "SELECT count(*) FROM scheduled_jobs WHERE enabled;")
log "local schedules ready — ${running} enabled (Local League, Free Local)"
