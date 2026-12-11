-- lf:migration safe
-- A PRO purchase belongs to the deployment that takes its payment
-- (docs/DECISIONS.md 2026-09-23 #3 and #12). cmd/migrate names the deployment
-- on every open and confirmed purchase before it requires the column: the Base
-- deployment config.yaml names for an EVM purchase, the box's one Solana
-- deployment otherwise.
ALTER TABLE pending_pro_purchases ADD COLUMN IF NOT EXISTS deployment_id TEXT;
ALTER TABLE pro_purchases ADD COLUMN IF NOT EXISTS deployment_id TEXT;
