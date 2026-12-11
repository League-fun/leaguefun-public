-- lf:migration safe
-- The Solana wallet a pending Solana league's create voucher names. A replay
-- signs for this wallet and no other. NULL on a Base pending league, and on a
-- row from before this column, whose first replay binds it.
ALTER TABLE pending_leagues ADD COLUMN IF NOT EXISTS creator_wallet TEXT;
