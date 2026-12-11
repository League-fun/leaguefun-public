-- lf:migration destructive
-- 020_drop_twitter_handle.sql
--
-- Drop users.twitter_handle (#47). The handle was originally added in migration
-- 005 alongside pfp_index/status, but it was free-text and never verified — any
-- user could claim any handle, which is misleading. The API surface (UserResponse
-- field, POST /users/self acceptance, NormalizeAndValidateTwitterHandle) was
-- already removed; this drops the now-orphaned column so nothing keeps writing or
-- reading it. A real, verified Twitter-link flow is future work and will add its
-- own column/table when it lands.
--
-- Idempotent and safe to re-run: DROP COLUMN IF EXISTS is a no-op once the column
-- is gone. No data migration needed — the column was unverified vanity text.

ALTER TABLE users DROP COLUMN IF EXISTS twitter_handle;
