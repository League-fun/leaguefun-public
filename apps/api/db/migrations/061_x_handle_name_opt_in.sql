-- lf:migration destructive
-- Showing the X handle as the name is opt-in (docs/DECISIONS.md,
-- 2026-12-04). Every player starts on the username, including players who
-- chose the handle before, because the column cannot tell a choice from the
-- old default. A fresh database has no users table yet; AutoMigrate creates
-- the column with this default.
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'prefers_username'
    ) THEN
        ALTER TABLE users ALTER COLUMN prefers_username SET DEFAULT TRUE;
        UPDATE users SET prefers_username = TRUE WHERE prefers_username = FALSE;
    END IF;
END $$;
