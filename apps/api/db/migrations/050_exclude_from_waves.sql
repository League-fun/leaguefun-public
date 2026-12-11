-- lf:migration safe
-- A schedule that is excluded from waves creates leagues with no wave_id, so
-- they count for no streak and send no streak reminder. false keeps every
-- existing schedule in its wave.
ALTER TABLE scheduled_jobs ADD COLUMN IF NOT EXISTS exclude_from_waves boolean NOT NULL DEFAULT false;
