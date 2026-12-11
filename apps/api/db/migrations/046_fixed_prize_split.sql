-- lf:migration safe
-- Adds an empty fixed split, so every existing league keeps its payout ladder.
-- The size ceiling is the arithmetic one: every place takes a whole percent of
-- at least 1% and the places total 100%, so 100 places is the last split that
-- can be valid (distribution.MaxFixedPlaces).
ALTER TABLE leagues
    ADD COLUMN IF NOT EXISTS fixed_prize_split_bps integer[] NOT NULL DEFAULT '{}';

ALTER TABLE pending_leagues
    ADD COLUMN IF NOT EXISTS fixed_prize_split_bps integer[] NOT NULL DEFAULT '{}';

ALTER TABLE scheduled_jobs
    ADD COLUMN IF NOT EXISTS fixed_prize_split_bps integer[] NOT NULL DEFAULT '{}';

-- Existing rows have the empty default, so validation cannot fail.
ALTER TABLE leagues
    ADD CONSTRAINT leagues_fixed_prize_split_size_check
        CHECK (cardinality(fixed_prize_split_bps) <= 100) NOT VALID,
    ADD CONSTRAINT leagues_fixed_prize_split_settlement_check
        CHECK (
            cardinality(fixed_prize_split_bps) = 0
            OR (settlement_mode IS NOT NULL AND settlement_mode = 1)
        ) NOT VALID;

ALTER TABLE pending_leagues
    ADD CONSTRAINT pending_leagues_fixed_prize_split_size_check
        CHECK (cardinality(fixed_prize_split_bps) <= 100) NOT VALID,
    ADD CONSTRAINT pending_leagues_fixed_prize_split_settlement_check
        CHECK (
            cardinality(fixed_prize_split_bps) = 0
            OR (settlement_mode IS NOT NULL AND settlement_mode = 1)
        ) NOT VALID;

ALTER TABLE scheduled_jobs
    ADD CONSTRAINT scheduled_jobs_fixed_prize_split_size_check
        CHECK (cardinality(fixed_prize_split_bps) <= 100) NOT VALID;

ALTER TABLE leagues VALIDATE CONSTRAINT leagues_fixed_prize_split_size_check;
ALTER TABLE leagues VALIDATE CONSTRAINT leagues_fixed_prize_split_settlement_check;
ALTER TABLE pending_leagues VALIDATE CONSTRAINT pending_leagues_fixed_prize_split_size_check;
ALTER TABLE pending_leagues VALIDATE CONSTRAINT pending_leagues_fixed_prize_split_settlement_check;
ALTER TABLE scheduled_jobs VALIDATE CONSTRAINT scheduled_jobs_fixed_prize_split_size_check;
