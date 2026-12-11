-- lf:migration destructive
-- Migration: generic notifications system (issue #112).
-- Date: 2026-05-19
-- Workstream: issue-112-notifications-system
--
-- One table holds every notification type; the typed payload lives in JSONB so
-- adding a new type doesn't require a migration. The frontend narrows the
-- payload shape from `type` via the api-lib discriminated union.
--
-- users.last_notified_streak is the comparison anchor for badge-transition
-- detection: MaybeEmitBadgeTransitions reads it, recomputes the live streak,
-- diffs EarnedTiers(old) vs EarnedTiers(new), emits the delta, and writes back.

CREATE TABLE IF NOT EXISTS notifications (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id TEXT NOT NULL REFERENCES users(privy_user_id) ON DELETE CASCADE,
    type TEXT NOT NULL,
    payload JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    read_at TIMESTAMP WITH TIME ZONE
);

-- The unread-feed query is the hot path: GET /notifications defaults to
-- unread-only ordered by created_at DESC. Partial index keeps it cheap by
-- excluding the (growing) tail of read rows.
CREATE INDEX IF NOT EXISTS idx_notifications_user_unread
    ON notifications (user_id, created_at DESC)
    WHERE read_at IS NULL;

-- The include_read=true path needs an all-rows index too — same key minus the
-- predicate. Smaller table than the unread one initially but grows monotonically.
CREATE INDEX IF NOT EXISTS idx_notifications_user_all
    ON notifications (user_id, created_at DESC);

-- Badge-transition emission anchor. Defaults to 0 — every existing user is
-- treated as "no badges previously notified", so the first ComputeStreak call
-- after this lands will emit promotion notifications for any tiers they
-- currently meet. That's intentional: backfilling badge promotions for the
-- existing fleet is the correct behavior given the new system.
ALTER TABLE users
    ADD COLUMN IF NOT EXISTS last_notified_streak INTEGER NOT NULL DEFAULT 0;

-- Reversal (emergency only):
--   ALTER TABLE users DROP COLUMN IF EXISTS last_notified_streak;
--   DROP INDEX IF EXISTS idx_notifications_user_all;
--   DROP INDEX IF EXISTS idx_notifications_user_unread;
--   DROP TABLE IF EXISTS notifications;
