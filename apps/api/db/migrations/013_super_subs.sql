-- lf:migration destructive
-- Migration: super_subs flag on leagues and pending_leagues
-- Date: 2026-05-18
-- Issue: #103
--
-- Adds a boolean super_subs column to both the leagues and pending_leagues
-- tables. In custom leagues this flag decides whether reserves are required
-- (super_subs=true → ALL users must submit exactly 3 reserves) or forbidden
-- (super_subs=false → no user may submit reserves, even PRO users).
-- Scheduled (public) leagues ignore the flag entirely; they continue to follow
-- the legacy PRO-only-reserves rule enforced by badges.UserIsPro() at the
-- handler layer.
--
-- NOT NULL DEFAULT FALSE: existing rows (all scheduled, plus any pre-feature
-- custom leagues) are backfilled to false, preserving current PRO-only
-- behavior on custom leagues that were created before this feature shipped.

ALTER TABLE leagues
    ADD COLUMN IF NOT EXISTS super_subs BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE pending_leagues
    ADD COLUMN IF NOT EXISTS super_subs BOOLEAN NOT NULL DEFAULT FALSE;

-- Reversal (NOT a down migration; for emergency only):
--   ALTER TABLE leagues DROP COLUMN IF EXISTS super_subs;
--   ALTER TABLE pending_leagues DROP COLUMN IF EXISTS super_subs;
