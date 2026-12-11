-- League.fun — v1 → v2 backend cutover, schema step.
--
-- Run this against the production database BEFORE starting the v2 api and
-- scheduler. It is equivalent to what `apps/api/cmd/migrate` would do on its own
-- (AutoMigrate + post_migrate.sql); it exists so the change can be READ and
-- reviewed before it runs against real money, rather than inferred from Go
-- struct tags.
--
-- That equivalence was verified, not assumed: this file was applied to a database
-- built by legacy's own migrate binary, and the resulting pg_catalog snapshot
-- required to be byte-identical to a fresh v2 install. See docs/PARITY.md §2.
--
-- PROPERTIES
--   * ADDITIVE ONLY. Nothing is dropped, renamed, or retyped. Every statement
--     creates a table, a column, or an index — except the two UPDATEs in §7 and
--     §8, which set a new column on rows that already exist.
--   * IDEMPOTENT. Every DDL statement is IF NOT EXISTS, and both UPDATEs exclude
--     the rows they have already set, so a retried run is a no-op rather than an
--     error.
--   * NO TABLE REWRITE, AND NO DATA DEPENDENCY. On PostgreSQL 11 and later a new
--     column is a catalog-only change when it is NULLable, and equally when it is
--     NOT NULL with a non-volatile DEFAULT — the one such case here is §8's
--     `pro_via_purchase boolean NOT NULL DEFAULT FALSE`. Nothing rewrites a table.
--     Every index on a new table is over an empty table by construction, and the
--     two partial ones on `notifications` match only v2-only notification types,
--     which a v1-written database has none of (see §3). So nothing here can fail
--     on what the data happens to contain.
--
--     This is deliberately NOT the claim that it "locks nothing meaningfully".
--     Building a partial index still scans the whole table and holds SHARE on it,
--     which blocks writes to `notifications` for that scan. §3 runs before §4 so
--     that scan does not happen while `users` is held — see §3.
--
-- Rollback: everything here is new and unreferenced by v1, so v1 keeps running
-- against this schema unchanged. That is what makes the schema step safe to run
-- EARLY, well before the contract/backend window. It is the one part of the
-- cutover that is genuinely reversible by doing nothing.

BEGIN;

-- Bound the wait, do not stall production. `ALTER TABLE users ADD COLUMN` is
-- catalog-only, but it still takes ACCESS EXCLUSIVE on `users` and holds it until
-- COMMIT. Unbounded, it queues behind any in-flight query on `users` and, once
-- queued, blocks every read behind it — a full v1 API stall instead of a fast,
-- retryable failure. Three seconds is longer than any healthy query here.
SET lock_timeout = '3s';
SET statement_timeout = '60s';

-- ---------------------------------------------------------------------------
-- 1. Admin session auth (replaces v1's static bearer token)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS admin_users (
    id               uuid        NOT NULL DEFAULT gen_random_uuid(),
    email            text        NOT NULL,
    password_hash    text        NOT NULL,
    totp_secret_enc  text,
    totp_enrolled_at timestamptz,
    disabled_at      timestamptz,
    created_at       timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT admin_users_pkey PRIMARY KEY (id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_admin_users_email ON admin_users (email);

CREATE TABLE IF NOT EXISTS admin_sessions (
    token_hash    text        NOT NULL,
    admin_user_id uuid        NOT NULL,
    created_ip    text        NOT NULL,
    expires_at    timestamptz NOT NULL,
    totp_verified boolean     NOT NULL DEFAULT false,
    created_at    timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT admin_sessions_pkey PRIMARY KEY (token_hash)
);

CREATE INDEX IF NOT EXISTS idx_admin_sessions_admin_user_id
    ON admin_sessions (admin_user_id);

-- ---------------------------------------------------------------------------
-- 2. Web push
-- ---------------------------------------------------------------------------
-- Both tables cascade from users(privy_user_id): a deleted user must not leave
-- a live push endpoint behind, which would keep buzzing a device with no account.

CREATE TABLE IF NOT EXISTS push_subscriptions (
    id              uuid        NOT NULL DEFAULT gen_random_uuid(),
    user_id         text        NOT NULL,
    endpoint        text        NOT NULL,
    p256dh          text        NOT NULL,
    auth            text        NOT NULL,
    user_agent      text        NOT NULL DEFAULT ''::text,
    last_success_at timestamptz,
    created_at      timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT push_subscriptions_pkey PRIMARY KEY (id),
    CONSTRAINT push_subscriptions_user_id_fkey
        FOREIGN KEY (user_id) REFERENCES users(privy_user_id) ON DELETE CASCADE
);

-- Unique on endpoint, not on (user_id, endpoint): a browser endpoint is globally
-- unique and re-subscribing after a device changes hands must move the row, not
-- duplicate it.
CREATE UNIQUE INDEX IF NOT EXISTS idx_push_subscriptions_endpoint
    ON push_subscriptions (endpoint);
CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user
    ON push_subscriptions (user_id);

CREATE TABLE IF NOT EXISTS notification_preferences (
    user_id     text        NOT NULL,
    type        text        NOT NULL,
    push_enabled boolean    NOT NULL DEFAULT true,
    updated_at  timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT notification_preferences_pkey PRIMARY KEY (user_id, type),
    CONSTRAINT notification_preferences_user_id_fkey
        FOREIGN KEY (user_id) REFERENCES users(privy_user_id) ON DELETE CASCADE
);

-- ---------------------------------------------------------------------------
-- 3. Once-only notification guards
-- ---------------------------------------------------------------------------
-- Partial unique indexes that make NotificationRepo.CreateOnce safe under
-- concurrency: the scheduler can emit the same league_published or
-- streak_at_risk twice (retry, restart, overlapping tick) and the second insert
-- must lose at the database rather than reach the user's phone.
--
-- Both are built over an EMPTY subset, so neither can FAIL. That is a statement
-- about the index's CONTENTS, not its build: Postgres still scans `notifications`
-- in full to evaluate the WHERE clause per row, and holds SHARE on it for the
-- duration, blocking writes to `notifications` while it does.
--
-- Which is why these run HERE, before §4 touches `users`. Everything in one
-- transaction shares one COMMIT, and `lock_timeout` bounds only how long a
-- statement waits to ACQUIRE a lock, never how long the transaction HOLDS one.
-- With this section last, `users` sat under ACCESS EXCLUSIVE across both index
-- scans — up to `statement_timeout` twice over, blocking every read and write on
-- the hottest table in the app, which is the exact stall the `lock_timeout`
-- above exists to prevent. Ordered this way, `users` is locked only for four
-- catalog-only ALTERs and the transaction commits straight after.
--
-- `notifications.type` in v1 takes exactly four values —
-- league_completed, referral_signup, badge_promotion, badges_lost
-- (legacy pkg/models/models.go:422-425). `league_published` and `streak_at_risk`
-- are v2-only types with v2-only emitters, so a database written by v1 contains
-- zero rows matching either WHERE clause.
--
-- That is worth stating because it is what makes this file's ONLINE-SAFE claim
-- unconditional rather than data-dependent: a UNIQUE index over existing rows is
-- normally the one thing here that could be refused, and these two are the only
-- indexes in this file touching a pre-existing table. They are empty by
-- construction, so there is no duplicate to trip over and nothing to clean up
-- first.
--
-- (An earlier revision of this file guarded these with duplicate-detection DO
-- blocks. They were removed: they defended against a state v1 cannot produce,
-- and they told an operator to plan a de-duplication decision for a non-event.)

CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_league_published_once
    ON notifications (user_id, ((payload ->> 'league_id')))
    WHERE type = 'league_published';

CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_streak_at_risk_once
    ON notifications (user_id, ((payload ->> 'wave_id')))
    WHERE type = 'streak_at_risk';

-- ---------------------------------------------------------------------------
-- 4. New user columns
-- ---------------------------------------------------------------------------
-- All NULLable with no default: a catalog-only change, no table rewrite, no
-- backfill. NULL is meaningful in each case — "never onboarded", "no rank
-- snapshot taken yet", "no X account linked" — so there is nothing to populate.

ALTER TABLE users ADD COLUMN IF NOT EXISTS onboarded_at         timestamptz;
ALTER TABLE users ADD COLUMN IF NOT EXISTS previous_global_rank bigint;
ALTER TABLE users ADD COLUMN IF NOT EXISTS rank_snapshot_at     timestamptz;
ALTER TABLE users ADD COLUMN IF NOT EXISTS x_handle             text;

-- ---------------------------------------------------------------------------
-- 5. Gateway lineage on rewards
-- ---------------------------------------------------------------------------
-- Which Gateway a reward was earned against. NULL means "the current one",
-- which is true of every row that exists at cutover — hence no backfill.

ALTER TABLE league_rewards ADD COLUMN IF NOT EXISTS gateway_address text;

-- ---------------------------------------------------------------------------
-- 6. Telegram group announcements
-- ---------------------------------------------------------------------------
-- Both tables are empty at cutover. Only the v2 API and scheduler write them.
--
-- chat_id is `bigint PRIMARY KEY`, never `bigserial`. It carries Telegram's own
-- chat id, so a sequence default would let a bare INSERT invent 1, 2, 3 —
-- values that are plausible real chat ids — instead of failing. This mirrors
-- `autoIncrement:false` on models.TelegramChat, and a catalog snapshot cannot
-- tell the two apart: a bigserial reports `bigint` in information_schema, and
-- only column_default reveals the sequence.

CREATE TABLE IF NOT EXISTS telegram_chats (
    chat_id    bigint      PRIMARY KEY,
    type       text        NOT NULL,
    title      text        NOT NULL DEFAULT '',
    event_at   timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- One row per announced league; the row's existence is the dedup. Telegram gets
-- its own table rather than reusing the push fan-out's recipient count, because
-- that count reads zero both on a replay and on a deployment with no registered
-- users — and Telegram exists to reach people who are not users yet.

CREATE TABLE IF NOT EXISTS telegram_announcements (
    league_id    uuid        PRIMARY KEY,
    announced_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- ---------------------------------------------------------------------------
-- 7. Deferred league_published announce
-- ---------------------------------------------------------------------------
-- NULL means "not yet announced". MarkAnnouncedIfNull claims a league with
-- `WHERE announced_at IS NULL`, which is what lets two call sites announce at
-- two different times without either tracking the other.

ALTER TABLE leagues ADD COLUMN IF NOT EXISTS announced_at timestamptz;

-- Claim every league that already exists.
--
-- Without this, the first v2 scheduler tick announces them. runAnnounceOpenLeagues
-- lists every league in enrollment and announces each one whose announced_at is
-- NULL — which, on a freshly migrated database, is all of them. Every user gets a
-- push and an inbox row, and every Telegram group gets a post, for leagues that
-- have been open for days. The unique index in §3 does not stop it: no
-- league_published rows exist for these leagues either.
--
-- Marking them announced is the correct direction. A league that exists at
-- cutover has already lived its enrollment under v1, so v2 must announce only
-- what v2 creates.
--
-- RUN THIS AGAIN IMMEDIATELY BEFORE THE V2 SCHEDULER FIRST STARTS. This file is
-- designed to run days early, while v1 keeps serving — and v1 keeps creating
-- leagues, with no knowledge of this column, so every league minted between the
-- two moments arrives with announced_at NULL. The statement is idempotent, so a
-- second run costs nothing and is the only thing that closes that window.

UPDATE leagues SET announced_at = now() WHERE announced_at IS NULL;

-- ---------------------------------------------------------------------------
-- 8. Paid PRO exemption
-- ---------------------------------------------------------------------------
-- MaybeEmitBadgeTransitions clears claimed_badge once a user's live streak no
-- longer supports it. That is right for an EARNED badge and wrong for one bought
-- with money. This column carries the exemption, mirroring pro_via_dev.
--
-- NOT NULL with a non-volatile DEFAULT, so the ALTER stays catalog-only.

ALTER TABLE users ADD COLUMN IF NOT EXISTS pro_via_purchase boolean NOT NULL DEFAULT FALSE;

-- Backfill: every PRO badge that was actually paid for.
--
-- awardPro writes TRUE only on a NEW ProBought event, and handleProBought
-- returns early when a pro_purchases row already exists — so nothing ever sets
-- this for a past purchase. Without the backfill the column ships as an
-- exemption that no existing payer can benefit from.
--
-- pro_purchases is the confirmed-purchase audit table, so it is the authority on
-- who paid. Restricted to users who currently HOLD pro: ClearClaimedBadge resets
-- this flag with the badge, and a later EARNED badge must stay demotable, so a
-- user with an old purchase and a fresh earned badge is deliberately not matched.
--
-- That is also why this lives here and not in cmd/migrate's post-migrate hook,
-- which re-runs on every deploy and would re-exempt exactly that user.

UPDATE users
SET    pro_via_purchase = TRUE
WHERE  claimed_badge = 'pro'
  AND  pro_via_purchase = FALSE
  AND  privy_user_id IN (SELECT user_id FROM pro_purchases);

COMMIT;
