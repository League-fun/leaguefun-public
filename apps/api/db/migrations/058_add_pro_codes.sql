-- lf:migration safe
-- Single-use codes that grant the PRO badge, for contests
-- (docs/DECISIONS.md, 2026-11-26). An operator generates them in batches on
-- the admin panel. A player redeems one at POST /pro/redeem.
--
-- A code is free, redeemed or revoked, never two of these. The CHECK holds
-- that, and the redeem UPDATE is conditional on both stamps being NULL, so two
-- concurrent redeems of one code cannot both succeed.
--
-- pro_codes_one_per_user: one account redeems at most one code. A second code
-- would grant nothing, because the first one already made PRO permanent.
CREATE TABLE IF NOT EXISTS pro_codes (
    code         TEXT PRIMARY KEY,
    batch_id     UUID NOT NULL,
    batch_label  TEXT NOT NULL,
    created_by   TEXT NOT NULL,
    created_at   TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    redeemed_by  TEXT REFERENCES users(privy_user_id) ON DELETE SET NULL,
    redeemed_at  TIMESTAMP WITH TIME ZONE,
    revoked_by   TEXT,
    revoked_at   TIMESTAMP WITH TIME ZONE,
    CONSTRAINT pro_codes_redeemed_or_revoked CHECK (redeemed_at IS NULL OR revoked_at IS NULL)
);
CREATE INDEX IF NOT EXISTS idx_pro_codes_batch ON pro_codes (batch_id);
CREATE INDEX IF NOT EXISTS idx_pro_codes_created_at ON pro_codes (created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS pro_codes_one_per_user
    ON pro_codes (redeemed_by) WHERE redeemed_by IS NOT NULL;
