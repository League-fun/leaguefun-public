-- lf:migration safe
-- Commit encrypted credentials before registering with Aurea.
CREATE TABLE IF NOT EXISTS card_accounts (
    id TEXT PRIMARY KEY,
    privy_user_id TEXT NOT NULL,
    secret_ciphertext BYTEA NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);
