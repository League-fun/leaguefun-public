-- lf:migration safe
-- The lifetime XP a player needs to enter a league. 0 means no XP gate, so
-- existing rows keep their behavior.
ALTER TABLE leagues ADD COLUMN IF NOT EXISTS min_xp bigint NOT NULL DEFAULT 0;
ALTER TABLE pending_leagues ADD COLUMN IF NOT EXISTS min_xp bigint NOT NULL DEFAULT 0;
ALTER TABLE scheduled_jobs ADD COLUMN IF NOT EXISTS min_xp bigint NOT NULL DEFAULT 0;

DO $$
DECLARE
    table_name text;
BEGIN
    FOREACH table_name IN ARRAY ARRAY['leagues', 'pending_leagues', 'scheduled_jobs']
    LOOP
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = table_name || '_min_xp_check') THEN
            EXECUTE format(
                'ALTER TABLE %I ADD CONSTRAINT %I CHECK (min_xp >= 0)',
                table_name, table_name || '_min_xp_check');
        END IF;
    END LOOP;
END $$;
