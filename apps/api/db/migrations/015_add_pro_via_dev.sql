-- lf:migration destructive
-- Migration: dev-pro exemption flag (issue #155).
-- Date: 2026-06-04
-- Workstream: issue-155-referral-freeze (eager-demotion extension)
--
-- Context: the #155 referral freeze keys "referral code active" on
-- claimed_badge == pro (badges.UserReferralActive). But production only demotes
-- a lapsed pro LAZILY (notifications.MaybeEmitBadgeTransitions runs when the
-- user opens GET /users/self/streak — issue #112). A user could break their
-- streak, never open the app, keep claimed_badge=pro, and keep earning
-- referrals. We close that by EAGERLY demoting real lapsed pros at
-- wave-enrollment-close (scheduler).
--
-- This flag exempts DEV-granted pro (POST /dev/user/become_pro) from that eager
-- demotion so the frontend can keep a stable pro fixture without it being
-- clobbered by the scheduler. A genuinely EARNED pro has pro_via_dev = FALSE and
-- IS subject to demotion.
--
-- Writes are badge-scoped (ME-02/ME-03): set TRUE in the dev becomePro path,
-- FALSE in dev removePro and on every real earned claim.
ALTER TABLE users
    ADD COLUMN IF NOT EXISTS pro_via_dev BOOLEAN NOT NULL DEFAULT FALSE;

-- Reversal (emergency only):
--   ALTER TABLE users DROP COLUMN IF EXISTS pro_via_dev;
