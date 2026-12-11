-- lf:migration safe
-- A schedule carries how many bots each minted league should hold
-- (docs/DECISIONS.md, 2026-12-04). 0 means none. The same 0..500 bound as
-- bot_allocations.target_count.
ALTER TABLE scheduled_jobs
    ADD COLUMN IF NOT EXISTS bot_count INTEGER NOT NULL DEFAULT 0;

ALTER TABLE scheduled_jobs
    DROP CONSTRAINT IF EXISTS scheduled_jobs_bot_count_check;

ALTER TABLE scheduled_jobs
    ADD CONSTRAINT scheduled_jobs_bot_count_check
    CHECK (bot_count >= 0 AND bot_count <= 500);
