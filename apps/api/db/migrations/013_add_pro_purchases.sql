-- lf:migration destructive
-- Issue #48: paid-PRO purchase path.
--
-- pending_pro_purchases is the wallet→user attribution table used by the
-- scheduler when it sees an on-chain ProBought(buyer, amount) event.
-- buyPRO is NOT voucher-gated and there is no users.wallet_address column,
-- so without this row we'd have no way to map the on-chain buyer to a
-- Privy user. Frontend POSTs /pro/purchase/init to insert this row right
-- before the user broadcasts the buyPRO tx.
--
-- The unique index on LOWER(wallet_address) prevents two open pending
-- purchases from the same wallet — which would make ProBought attribution
-- ambiguous.
CREATE TABLE IF NOT EXISTS pending_pro_purchases (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id TEXT NOT NULL REFERENCES users(privy_user_id) ON DELETE CASCADE,
    wallet_address TEXT NOT NULL,
    amount NUMERIC(78,0) NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_pending_pro_purchases_wallet
    ON pending_pro_purchases (LOWER(wallet_address));

-- pro_purchases is the confirmed/audit table written by the scheduler when
-- ProBought lands. UNIQUE(tx_hash) is the idempotency backstop: replays of
-- the same on-chain event must not double-write.
CREATE TABLE IF NOT EXISTS pro_purchases (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id TEXT NOT NULL REFERENCES users(privy_user_id) ON DELETE CASCADE,
    wallet_address TEXT NOT NULL,
    amount NUMERIC(78,0) NOT NULL,
    tx_hash TEXT NOT NULL UNIQUE,
    block_number BIGINT NOT NULL,
    purchased_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_pro_purchases_user
    ON pro_purchases (user_id);
