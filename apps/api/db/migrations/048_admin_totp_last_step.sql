-- lf:migration safe
-- Numbered 048, not 047: feat/discord-community-leagues holds 047.
-- The last TOTP step each admin account accepted. A code for that step or an
-- earlier one is refused, so one code authenticates one session
-- (docs/ADMIN_AUTH.md). NULL means no code was accepted yet. IF EXISTS because
-- AutoMigrate creates admin_users, with this column, where it is absent.
ALTER TABLE IF EXISTS admin_users ADD COLUMN IF NOT EXISTS totp_last_step BIGINT;
