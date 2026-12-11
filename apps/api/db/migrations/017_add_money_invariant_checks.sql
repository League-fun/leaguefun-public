-- lf:migration destructive
-- Bulletproofing Tier 1: turn two Go-only money invariants into DB guarantees.
--
-- Both are added NOT VALID so the deploy never fails on a pre-existing row
-- (matching the grandfathering convention used by migrations 092/093). NOT VALID
-- still enforces the constraint on every INSERT/UPDATE going forward — it only
-- skips the one-time scan of existing rows. Existing data already satisfies both
-- (global_lp is monotonic from 0; prize_pool is a big.Int string), so a later
-- `VALIDATE CONSTRAINT` can be run safely when convenient.

-- "You can never lose XP" (#121): global_lp is a lifetime accumulator that
-- FinalizeLeague only ever increases by max(LP,0). Enforce non-negativity.
ALTER TABLE users
    ADD CONSTRAINT users_global_lp_nonneg CHECK (global_lp >= 0) NOT VALID;

-- prize_pool (#164) is a decimal string of atomic token units — a running sum of
-- non-negative on-chain contributions. Enforce the non-negative-integer shape.
ALTER TABLE leagues
    ADD CONSTRAINT leagues_prize_pool_nonneg_int CHECK (prize_pool ~ '^[0-9]+$') NOT VALID;
