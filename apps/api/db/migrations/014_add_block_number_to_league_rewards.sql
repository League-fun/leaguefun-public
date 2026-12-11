-- lf:migration destructive
-- Migration: add block_number to league_rewards
-- Date: 2026-05-20
-- Closes: #110 (Claimed amount mismatch / cursor wedge) — structural half.
--
-- The D-06 gate in scheduler/sync.go::handleClaimed sums every unclaimed
-- league_rewards row for the wallet and compares to the on-chain Claimed
-- amount. Without a block-height filter the gate fails whenever the live
-- WebSocket subscription writes post-Claimed PrizeDistributed rows BEFORE
-- the catch-up cursor replays the historical Claimed event — db_sum then
-- exceeds the event amount, the gate aborts the chunk, and the cursor
-- wedges permanently. See .planning/debug/resolved/issue-110-claimed-amount-mismatch.md.
--
-- Adding the block_number column (populated by handlePrizeDistributed from
-- ev.Raw.BlockNumber) lets SumUnclaimedByWallet filter to rewards from
-- PrizeDistributed events at or before the Claimed event's block, fixing
-- the temporal-mismatch bug at the source.
--
-- Nullable on purpose: legacy rows written before this migration have no
-- block context and are treated as "always include" (the filter accepts
-- block_number IS NULL OR block_number <= :max_block). New rows are
-- always populated.

BEGIN;

ALTER TABLE league_rewards
    ADD COLUMN IF NOT EXISTS block_number BIGINT;

COMMENT ON COLUMN league_rewards.block_number IS
    'Block number of the PrizeDistributed event that produced this row. NULL for legacy rows written before migration 014.';

COMMIT;

-- Reversal (NOT a down migration; for emergency only):
--   ALTER TABLE league_rewards DROP COLUMN IF EXISTS block_number;
