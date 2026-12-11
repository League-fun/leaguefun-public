-- lf:migration destructive
-- 024_drop_legacy_global_lp_index.sql
--
-- Issue #6 cutover cleanup. Prod carries a legacy index `idx_users_global_lp`
-- (originally on users.global_lp; after migration 021 renamed the column it now
-- sits on users.xp). It is redundant with `idx_users_xp_id` (xp DESC,
-- privy_user_id) and is NOT recreated by AutoMigrate, so without this drop the
-- post-cutover prod schema would carry an index the fresh/AutoMigrate schema
-- lacks. Drop it so prod matches the source of truth.
--
-- Idempotent; no-op on a fresh AutoMigrate DB (the index never existed there).

DROP INDEX IF EXISTS idx_users_global_lp;
