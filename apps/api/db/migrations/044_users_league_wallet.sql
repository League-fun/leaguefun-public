-- lf:migration safe
-- Numbered 044, not 034: PR #319's stack holds 034 to 043.
-- The referrer's League.fun embedded wallet. New referral credit goes here
-- (docs/DECISIONS.md, 2026-10-13). users.wallet_address can hold an external
-- wallet, so it cannot carry this fact.
ALTER TABLE users ADD COLUMN IF NOT EXISTS league_wallet_address TEXT;

-- The claim mirror resolves a ReferralClaimed sender by this column, so one
-- address must name one user. The column is new and empty, so the build
-- cannot fail on existing data. Keep it identical to the copy in
-- cmd/migrate/post_migrate.sql.
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_league_wallet_lower
    ON public.users USING btree (lower(league_wallet_address))
    WHERE (league_wallet_address IS NOT NULL);
