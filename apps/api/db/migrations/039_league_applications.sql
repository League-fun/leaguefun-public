-- lf:migration safe
-- One application identity per deployment, league, and wallet. The unique index
-- makes the rule atomic; AutoMigrate creates the same table on a fresh database.
CREATE TABLE IF NOT EXISTS league_applications (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    deployment_id TEXT NOT NULL,
    league_id UUID NOT NULL,
    wallet_address TEXT NOT NULL,
    user_id TEXT NOT NULL,
    application_id BYTEA NOT NULL,
    voucher_expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS league_applications_wallet_key
    ON league_applications (deployment_id, league_id, wallet_address);
CREATE INDEX IF NOT EXISTS league_applications_user_idx
    ON league_applications (user_id);
