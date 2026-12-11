-- lf:migration safe
-- Migration: admin_audit_log table (internal referral admin surface — issue #227)
-- Date: 2026-07-09
-- Workstream: issue-227-admin-referral-platform

-- admin_audit_log records privileged actions taken via the /admin surface
-- (currently set-influencer). Deliberately DECOUPLED from the users FK graph:
--   - admin_name is a free-text ADMIN_KEYS key NAME (not a user), so admin
--     identity is a rotatable operator label, never the key value itself.
--   - target_user_id / target_username carry NO REFERENCES so an audit row
--     survives deletion of the affected user (audit trails must not cascade).
-- Every statement uses IF NOT EXISTS. The ledger applies each migration
-- exactly once, so this guards a re-run somebody performs deliberately.
CREATE TABLE IF NOT EXISTS admin_audit_log (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    admin_name TEXT NOT NULL,
    action TEXT NOT NULL,
    target_user_id TEXT,
    target_username TEXT,
    detail TEXT,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Recent-actions index: the admin audit view reads newest-first.
CREATE INDEX IF NOT EXISTS idx_admin_audit_log_created_at
    ON admin_audit_log (created_at DESC);

-- Reversal (NOT a down migration; for emergency only):
--   DROP TABLE IF EXISTS admin_audit_log;
