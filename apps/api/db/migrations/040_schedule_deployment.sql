-- lf:migration safe
-- A league schedule belongs to one deployment, and so to one chain
-- (docs/DECISIONS.md 2026-09-23 #11 and #12). cmd/migrate names the Base
-- deployment on every existing row before AutoMigrate makes the column NOT
-- NULL, because only config.yaml names that deployment.
ALTER TABLE scheduled_jobs ADD COLUMN IF NOT EXISTS deployment_id TEXT;
