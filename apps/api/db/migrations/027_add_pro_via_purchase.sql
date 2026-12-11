-- lf:migration destructive
-- Migration: paid-pro exemption flag (issue #139 follow-up).
-- Date: 2026-09-03
--
-- Context: MaybeEmitBadgeTransitions (issue #139) clears claimed_badge the
-- moment a user's live streak no longer supports it. That is correct for a
-- badge EARNED via the wave streak, but it was also clearing a badge bought
-- with real money (scheduler/probought.go's awardPro) — a paying user's PRO
-- lapsed the same way a free rider's did, which defeats the point of paying.
--
-- pro_via_dev (015) already carries this exact shape for the dev-fixture
-- shortcut; this column is the same mechanism for the genuine paid path.
-- Mirrors pro_via_dev's write sites:
--   - TRUE  in scheduler/probought.go awardPro (a confirmed on-chain
--     ProBought event — the only place real money changes hands for PRO).
--   - FALSE on every earned claim (POST /users/self/badge/claim) and in
--     HandleDevBecomePro, so a badge claimed through either of those paths is
--     correctly subject to demotion.
--   - FALSE whenever ClearClaimedBadge fires, alongside pro_via_dev — once a
--     user holds no badge, there is nothing left to exempt.
ALTER TABLE users
    ADD COLUMN IF NOT EXISTS pro_via_purchase BOOLEAN NOT NULL DEFAULT FALSE;

-- Backfill: every PRO badge that was actually PAID FOR.
--
-- Without this the column ships as an exemption nobody who already paid can
-- benefit from, because nothing ever sets it for them: the column defaults to
-- FALSE, and awardPro only writes TRUE on a NEW ProBought event —
-- handleProBought returns early when a pro_purchases row already exists, so it
-- never re-runs for a past purchase. A user who bought PRO last month would
-- miss one wave and be demoted by exactly the sweep this column was added to
-- stop, which is the bug still happening to everyone it had already happened
-- to.
--
-- pro_purchases is the confirmed-purchase audit table, so it is the authority
-- on who paid. Restricted to users who currently HOLD pro: once a badge is
-- cleared, ClearClaimedBadge resets this flag too, and a later EARNED pro must
-- stay demotable — so a user with an old purchase and a freshly earned badge
-- is deliberately not matched here. That is also why this is a one-shot in
-- db/migrations/ rather than a statement in cmd/migrate's post-migrate hook,
-- which re-runs on every deploy and would re-exempt exactly that case.
--
-- Idempotent: the predicate excludes rows already set, so a re-run is a no-op.
UPDATE users
SET    pro_via_purchase = TRUE
WHERE  claimed_badge = 'pro'
  AND  pro_via_purchase = FALSE
  AND  privy_user_id IN (SELECT user_id FROM pro_purchases);

-- Reversal (emergency only):
--   ALTER TABLE users DROP COLUMN IF EXISTS pro_via_purchase;
