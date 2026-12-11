-- lf:migration safe
-- Referral credits and claims name the deployment whose chain moved the money,
-- and each deployment keeps its own balance per referrer (docs/DECISIONS.md
-- 2026-09-23 #10). Existing rows keep a NULL deployment until the scheduler
-- assigns them to its Base deployment at boot, because only the configuration
-- names that deployment. AutoMigrate creates referral_balances,
-- referral_balance_scopes, and the Solana account-effect tables; the
-- post-migration hook installs their constraints.
ALTER TABLE referral_credits ADD COLUMN IF NOT EXISTS deployment_id TEXT;
ALTER TABLE referral_claims ADD COLUMN IF NOT EXISTS deployment_id TEXT;
