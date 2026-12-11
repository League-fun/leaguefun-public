-- lf:migration destructive
-- Scheduler: database-driven schedules (issue #217).
--
-- Destructive because of the backfill: it UPDATEs leagues and pending_leagues
-- that already exist, to stamp each one with the (job, fire) that produced it.
-- The structure it adds is additive.
--
-- Tables, columns and the whole backfill land in ONE transaction. Either the
-- model exists and history is guarded, or none of it does. There is no window
-- in which scheduled_jobs exists and the leagues that already ran carry no
-- fire row, which is what would let a replay mint a live wave twice.
--
-- pkg/dbmigrate opens that transaction and commits the ledger row inside it,
-- so this file carries no BEGIN of its own: a nested BEGIN is ignored and the
-- matching COMMIT would end the runner's transaction early, leaving the ledger
-- row to be written outside it.
--
-- Every value is DERIVED from the existing rows, never read from config.yaml.
-- The file had already drifted from the data: 04fdd0f dropped Free Money while
-- that league was open on mainnet with a 50-token seed. See docs/DECISIONS.md,
-- 2026-09-10.
--
-- enabled is the one value the data cannot settle: `Free Money` was open on
-- mainnet while the configuration had already dropped it. So this file names
-- production's live set directly (owner, 2026-09-11), once, and nothing rewrites
-- it afterwards. The test box runs a fourth league and an operator turns it on
-- in the panel.
--
-- The earlier answer was a function that re-decided `enabled` at every scheduler
-- boot. That is a second writer fighting the operator: it silently paused a
-- schedule enabled in the panel, and a whole column existed to defend against
-- it. A cutover happens once, so it belongs in the thing that runs once.
--
-- Constraint names match cmd/migrate/post_migrate.sql exactly, so AutoMigrate's
-- guarded DO blocks see them and skip rather than fight this file.

CREATE TABLE IF NOT EXISTS scheduled_jobs (
    id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    -- Uniqueness is the INDEX below, never a column constraint. The model
    -- declares `uniqueIndex`, and AutoMigrate reconciles a UNIQUE constraint
    -- against that by dropping one named `uni_scheduled_jobs_display_name`,
    -- which Postgres never created — so the deploy died after this file had
    -- already committed. A fresh database cannot show it: there AutoMigrate
    -- builds the table itself and the two never disagree.
    display_name           text        NOT NULL,
    comment                text        NOT NULL DEFAULT '',
    enabled                boolean     NOT NULL DEFAULT false,
    kind                   text        NOT NULL,
    cron_expr              text,
    timezone               text,
    anchor_at              timestamptz,
    interval_ns            bigint,
    wave_key               text        NOT NULL,
    wave_window_ns         bigint      NOT NULL,
    next_index             integer     NOT NULL DEFAULT 1,
    enrollment_duration_ns bigint      NOT NULL,
    league_duration_ns     bigint      NOT NULL,
    round_duration_ns      bigint      NOT NULL,
    -- How long BEFORE enrollment opens this league is announced. 0 is the
    -- behaviour every league has today: announce when it becomes joinable.
    -- A positive value announces a league nobody can join yet, which is a
    -- product call an operator makes per schedule, not a default.
    announce_lead_ns       bigint      NOT NULL DEFAULT 0,
    -- How many of the top coins this league draws from. 0 means the
    -- binary's own CoinsCount, which is what every league used before
    -- this column existed.
    coin_pool_size         integer     NOT NULL DEFAULT 0,
    -- A one-shot job disables itself after its first successful mint. It
    -- is how an operator opens a single league without inventing a second
    -- mint path beside the engine's claim, voucher and nonce sequence.
    one_shot               boolean     NOT NULL DEFAULT false,
    -- The prize shape this schedule's leagues pay on: how much of the
    -- leaderboard is paid (winner_share_bps, 3000 = the top 30%) and how
    -- steeply (payout_alpha_bps, 6500 = alpha 0.65). A short-format league
    -- pays a different slice of the table than a 72-hour one (owner,
    -- 2026-09-11).
    --
    -- Every schedule states its own shape; there is no platform default to
    -- fall back on (owner, 2026-09-11). The column default is 0 only so the
    -- ALTER can run on a table that already has rows — the INSERT below writes
    -- 3000 and 6500, and the admin form refuses a schedule that states
    -- neither.
    winner_share_bps       integer     NOT NULL DEFAULT 0,
    payout_alpha_bps       integer     NOT NULL DEFAULT 0,
    entry_fee_cents        integer     NOT NULL DEFAULT 0,
    sponsor_amount_cents   integer     NOT NULL DEFAULT 0,
    super_subs             boolean     NOT NULL DEFAULT false,
    last_fire_at           timestamptz,
    created_at             timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at             timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    created_by             text        NOT NULL DEFAULT '',
    updated_by             text        NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS scheduled_job_fires (
    id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    job_id            uuid        NOT NULL,
    fire_at           timestamptz NOT NULL,
    status            text        NOT NULL,
    reason            text        NOT NULL DEFAULT '',
    pending_league_id uuid,
    league_id         uuid,
    created_at        timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at        timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_fire_job_time ON scheduled_job_fires (job_id, fire_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_scheduled_jobs_display_name ON scheduled_jobs (display_name);

-- The identity columns, and the second structural guard over them.
ALTER TABLE leagues         ADD COLUMN IF NOT EXISTS schedule_job_id   uuid;
ALTER TABLE leagues         ADD COLUMN IF NOT EXISTS scheduled_fire_at timestamptz;
ALTER TABLE pending_leagues ADD COLUMN IF NOT EXISTS schedule_job_id   uuid;
ALTER TABLE pending_leagues ADD COLUMN IF NOT EXISTS scheduled_fire_at timestamptz;

-- Hiding a league must not require deleting its row. The column is NEGATIVE so
-- the zero value is the safe one: GORM writes a bool's zero value, and two call
-- sites build these structs without naming every field. DEFAULT false backfills
-- every existing league as shown, which is what they are today.
ALTER TABLE leagues         ADD COLUMN IF NOT EXISTS hidden boolean NOT NULL DEFAULT false;

-- Sponsorship: the INTENT, separate from what the treasury could cover.
--
-- Issue #160. `Free Money '26 - #15` was meant to open with 50 USDC and
-- opened with zero, because the allocable pool was short. sponsor_amount_usdt
-- records what was APPLIED, so a league that was never meant to carry a seed
-- and one that was meant to and did not are the same row. These two make the
-- difference queryable: requested is what the schedule asked for, settled_at
-- is when a non-zero seed actually landed.
--
-- Backfilled from sponsor_amount_usdt, because for every league minted before
-- this column the only intent anybody can prove is what was applied.
ALTER TABLE leagues         ADD COLUMN IF NOT EXISTS sponsor_requested_usdt integer NOT NULL DEFAULT 0;
ALTER TABLE pending_leagues ADD COLUMN IF NOT EXISTS sponsor_requested_usdt integer NOT NULL DEFAULT 0;
ALTER TABLE leagues         ADD COLUMN IF NOT EXISTS sponsor_settled_at timestamptz;
ALTER TABLE pending_leagues ADD COLUMN IF NOT EXISTS sponsor_settled_at timestamptz;
UPDATE leagues SET sponsor_requested_usdt = sponsor_amount_usdt WHERE sponsor_amount_usdt > 0 AND sponsor_requested_usdt = 0;
-- enrollment_start is a PROXY. leagues has no created_at, and the moment a
-- seed landed is recorded nowhere, so the alternative is leaving every
-- already-seeded league looking unsettled — which is the alert state, and
-- would fire for leagues that were never short.
UPDATE leagues SET sponsor_settled_at = enrollment_start WHERE sponsor_amount_usdt > 0 AND sponsor_settled_at IS NULL;

-- When this league may be announced. NULL means enrollment_start, which is
-- every league that existed before announce_lead_ns did.
ALTER TABLE leagues         ADD COLUMN IF NOT EXISTS announce_at timestamptz;
ALTER TABLE pending_leagues ADD COLUMN IF NOT EXISTS announce_at timestamptz;
ALTER TABLE pending_leagues ADD COLUMN IF NOT EXISTS hidden boolean NOT NULL DEFAULT false;

-- The prize shape a league was MINTED on, copied from its schedule rather than
-- read back from it. A league pays what it was opened to pay: an operator who
-- changes a schedule must not silently re-shape the prizes of a league people
-- already joined. 0 for both means the platform default, which is every league
-- that existed before these columns.
ALTER TABLE leagues         ADD COLUMN IF NOT EXISTS winner_share_bps integer NOT NULL DEFAULT 0;
ALTER TABLE leagues         ADD COLUMN IF NOT EXISTS payout_alpha_bps integer NOT NULL DEFAULT 0;
ALTER TABLE pending_leagues ADD COLUMN IF NOT EXISTS winner_share_bps integer NOT NULL DEFAULT 0;
ALTER TABLE pending_leagues ADD COLUMN IF NOT EXISTS payout_alpha_bps integer NOT NULL DEFAULT 0;

-- How often this league plays a round, copied from its schedule at mint time.
-- 0 means the scheduler's global matchmaking_interval, which is every league
-- that exists today. Carried on the league rather than read back off the
-- schedule: the matchmaker walks rounds from start_time, so a cadence edited
-- mid-league would move matches that have already been played.
ALTER TABLE leagues         ADD COLUMN IF NOT EXISTS round_duration_ns bigint NOT NULL DEFAULT 0;
ALTER TABLE pending_leagues ADD COLUMN IF NOT EXISTS round_duration_ns bigint NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_leagues_schedule_job_id
    ON leagues (schedule_job_id) WHERE schedule_job_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS leagues_schedule_fire_key
    ON leagues (schedule_job_id, scheduled_fire_at) WHERE schedule_job_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS pending_leagues_schedule_fire_key
    ON pending_leagues (schedule_job_id, scheduled_fire_at) WHERE schedule_job_id IS NOT NULL;

DO $migrate$
DECLARE
    v_period interval;
    v_round  interval;
    v_left   integer;
    -- The newest anchor across every derived name, which is what decides
    -- whether a name is still in the live family or a wave behind it.
    v_newest_anchor timestamptz;
BEGIN
    -- A fresh CI or dev database has no scheduled leagues. Creating the
    -- structure with nothing to derive from is the correct result, so return
    -- rather than raising on the guards below.
    IF NOT EXISTS (SELECT 1 FROM leagues
                    WHERE league_type = 'scheduled' AND name ~ ' - #[0-9]+$') THEN
        RAISE NOTICE 'no scheduled leagues: created the structure and derived no jobs';
        RETURN;
    END IF;

    -- The MOST RECENT gap, never an average. Production ran a 72-hour
    -- unstaggered cadence before the stagger arrived, so older gaps describe a
    -- cadence that no longer runs.
    SELECT anchor - prev INTO v_period
      FROM (SELECT min(enrollment_start) AS anchor,
                   lag(min(enrollment_start)) OVER (ORDER BY min(enrollment_start)) AS prev
              FROM leagues
             WHERE league_type = 'scheduled' AND wave_id IS NOT NULL
             GROUP BY wave_id) g
     WHERE prev IS NOT NULL
     ORDER BY anchor DESC
     LIMIT 1;

    IF v_period IS NULL OR v_period <= interval '0' THEN
        RAISE EXCEPTION 'cannot derive the wave period: fewer than two waves exist';
    END IF;

    -- The most recent enrollment any scheduled name opened. A name whose own
    -- latest is a full period behind this stopped running, and it must not
    -- share a wave key with the slots that did not.
    SELECT max(enrollment_start) INTO v_newest_anchor
      FROM leagues
     WHERE league_type = 'scheduled' AND name ~ ' - #[0-9]+$';

    -- The round cadence is not on leagues. Recover it from the match spacing of
    -- the most recent scheduled league that ran at least two rounds. Failing
    -- loudly beats defaulting to 12h, which would be a silent wrong constant.
    SELECT (max(m.match_time) - min(m.match_time))
           / (max(m.round_number) - min(m.round_number))
      INTO v_round
      FROM matches m
      JOIN leagues l ON l.id = m.league_id
     WHERE l.league_type = 'scheduled'
     GROUP BY m.league_id, l.start_time
    HAVING max(m.round_number) > min(m.round_number)
     ORDER BY l.start_time DESC
     LIMIT 1;

    IF v_round IS NULL OR v_round <= interval '0' THEN
        RAISE EXCEPTION 'cannot derive the round duration: no scheduled league has two rounds';
    END IF;

    -- One job per distinct display name across EVERY scheduled league, not only
    -- the newest wave. A name that stopped running still has history, and
    -- history that resolves to no job is history the stamp below cannot reach
    -- and the unique index cannot guard.
    --
    -- The period is shared. Each job's anchor is that name's OWN latest
    -- enrollment_start, so a lagged job sits on its own grid rather than on a
    -- slot it never occupied.
    --
    -- The regex is the ONLY place either name shape is read.
    INSERT INTO scheduled_jobs (
        display_name, comment, enabled, kind, anchor_at, interval_ns,
        wave_key, wave_window_ns, next_index,
        enrollment_duration_ns, league_duration_ns, round_duration_ns,
        entry_fee_cents, sponsor_amount_cents, super_subs,
        winner_share_bps, payout_alpha_bps, last_fire_at)
    SELECT s.display_name,
           'imported from this league''s own history',
           -- Production's live set, written down rather than reconciled at every
           -- scheduler boot (owner, 2026-09-11). A boot-time reconcile is a
           -- second writer of `enabled` that fights the operator forever: it
           -- silently undid a schedule enabled in the panel, and a whole column
           -- existed to defend against it.
           --
           -- The test box runs a fourth league, `Free Money`. It is turned on in
           -- the admin panel, once, like any other operator decision.
           s.display_name IN ('Degen Summer', 'Moonshot League', 'Send It Season'),
           'interval',
           s.anchor_at,
           (EXTRACT(EPOCH FROM v_period) * 1000000000)::bigint,
           -- The live slots share one wave key; a name that stopped running gets
           -- its own.
           --
           -- Each job is anchored on its OWN name's latest enrollment_start, so
           -- a name a wave behind buckets its fires one ahead of the family at
           -- the same wall-clock moment. Leaving it on the shared key would put
           -- it in a wave of its own the day somebody turned it back on, and a
           -- player's streak counts waves. `Free Money` is exactly this case on
           -- production, and the deploy seed invites re-enabling it.
           CASE
               WHEN s.anchor_at > v_newest_anchor - v_period THEN 'default'
               ELSE 'retired-' || s.display_name
           END,
           (EXTRACT(EPOCH FROM v_period) * 1000000000)::bigint,
           (SELECT coalesce(max(CAST(substring(n.name FROM '#([0-9]+)$') AS integer)), 0) + 1
              FROM (SELECT name FROM leagues         WHERE league_type = 'scheduled'
                    UNION ALL
                    SELECT name FROM pending_leagues WHERE league_type = 'scheduled') n
             WHERE n.name LIKE s.display_name || ' - #%'
                OR n.name LIKE s.display_name || ' ''26 - #%'),
           (EXTRACT(EPOCH FROM s.enroll_dur) * 1000000000)::bigint,
           (EXTRACT(EPOCH FROM s.league_dur) * 1000000000)::bigint,
           (EXTRACT(EPOCH FROM v_round) * 1000000000)::bigint,
           s.entry_fee,
           s.sponsor,
           s.super_subs,
           -- The shape these leagues have always paid, written out rather than
           -- left as a 0 that means "look it up".
           3000,
           6500,
           -- The cursor is this job's OWN fire, not a shared anchor: NextFire is
           -- strictly after it, and a slot parked elsewhere would return its own
           -- current-wave fire, which the old planner already minted.
           s.anchor_at
      FROM (SELECT DISTINCT ON (regexp_replace(name, '( ''26)? - #[0-9]+$', ''))
                   regexp_replace(name, '( ''26)? - #[0-9]+$', '') AS display_name,
                   enrollment_start                    AS anchor_at,
                   enrollment_end - enrollment_start   AS enroll_dur,
                   end_time - start_time               AS league_dur,
                   entry_fee                           AS entry_fee,
                   sponsor_amount_usdt                 AS sponsor,
                   super_subs                          AS super_subs
              FROM leagues
             WHERE league_type = 'scheduled' AND name ~ ' - #[0-9]+$'
             ORDER BY regexp_replace(name, '( ''26)? - #[0-9]+$', ''), enrollment_start DESC) s
    ON CONFLICT (display_name) DO NOTHING;

    -- Stamp history. Exactly ONE league per (job, fire): the duplicate wave of
    -- issue #217 put two rows at the same enrollment_start under one job, and
    -- leagues_schedule_fire_key is unique. The original wins, chosen by the
    -- lowest on-chain id, and the duplicate stays unstamped because it should
    -- never have existed.
    WITH ranked AS (
        SELECT l.id,
               j.id AS job_id,
               l.enrollment_start,
               row_number() OVER (PARTITION BY j.id, l.enrollment_start
                                  ORDER BY l.contract_league_id NULLS LAST, l.name) AS rn
          FROM leagues l
          JOIN scheduled_jobs j
            ON l.name LIKE j.display_name || ' - #%'
            OR l.name LIKE j.display_name || ' ''26 - #%'
         WHERE l.league_type = 'scheduled' AND l.schedule_job_id IS NULL
           -- A re-run must not promote the duplicate this migration already
           -- declined: without this the second pass ranks it first and the
           -- unique index refuses the whole transaction.
           AND NOT EXISTS (SELECT 1 FROM leagues taken
                            WHERE taken.schedule_job_id = j.id
                              AND taken.scheduled_fire_at = l.enrollment_start))
    UPDATE leagues l
       SET schedule_job_id = r.job_id, scheduled_fire_at = r.enrollment_start
      FROM ranked r
     WHERE l.id = r.id AND r.rn = 1;

    WITH ranked AS (
        SELECT p.id,
               j.id AS job_id,
               p.enrollment_start,
               row_number() OVER (PARTITION BY j.id, p.enrollment_start
                                  ORDER BY p.created_at, p.name) AS rn
          FROM pending_leagues p
          JOIN scheduled_jobs j
            ON p.name LIKE j.display_name || ' - #%'
            OR p.name LIKE j.display_name || ' ''26 - #%'
         WHERE p.league_type = 'scheduled' AND p.schedule_job_id IS NULL
           AND NOT EXISTS (SELECT 1 FROM pending_leagues taken
                            WHERE taken.schedule_job_id = j.id
                              AND taken.scheduled_fire_at = p.enrollment_start))
    UPDATE pending_leagues p
       SET schedule_job_id = r.job_id, scheduled_fire_at = r.enrollment_start
      FROM ranked r
     WHERE p.id = r.id AND r.rn = 1;

    SELECT count(*) INTO v_left
      FROM leagues l
      JOIN scheduled_jobs j
        ON l.name LIKE j.display_name || ' - #%'
        OR l.name LIKE j.display_name || ' ''26 - #%'
     WHERE l.league_type = 'scheduled' AND l.schedule_job_id IS NULL;

    IF v_left > 0 THEN
        RAISE NOTICE 'left % league(s) unstamped: a duplicate mint already holds that (job, fire)', v_left;
    END IF;

    -- One minted fire per stamped league. This is what turns the unique index
    -- into a guard over HISTORY: a replay is refused by the database, not by
    -- where last_fire_at happens to sit.
    INSERT INTO scheduled_job_fires (job_id, fire_at, status, reason, league_id)
    SELECT schedule_job_id, scheduled_fire_at, 'minted', 'backfilled from history', id
      FROM leagues
     WHERE schedule_job_id IS NOT NULL AND scheduled_fire_at IS NOT NULL
    ON CONFLICT (job_id, fire_at) DO NOTHING;
END
$migrate$;

