-- lf:migration destructive
-- 019_normalize_wallet_address.sql
--
-- Backfill every wallet_address column to canonical lowercase, matching the
-- application's pkg/wallet.Normalize (applied at all write origins as of the
-- accompanying change). Ethereum addresses are case-insensitive; on-chain event
-- logs deliver EIP-55 mixed-case and clients sent arbitrary casing, so the same
-- wallet was stored in several forms. All read paths already wrap comparisons in
-- LOWER() (those guards stay as defense-in-depth), so this backfill changes no
-- behaviour — it just makes the stored form consistent and lets future raw
-- lookups be correct without a LOWER() wrapper.
--
-- Idempotent and safe to re-run: LOWER() of an already-lowercase value is a
-- no-op, and the WHERE clause skips rows that are already canonical so re-runs
-- touch nothing. API responses are unaffected: handlers checksum (EIP-55) the
-- stored value at the response boundary, so they keep emitting mixed-case.

BEGIN;

UPDATE league_participants
   SET wallet_address = LOWER(wallet_address)
 WHERE wallet_address <> LOWER(wallet_address);

UPDATE pending_league_participants
   SET wallet_address = LOWER(wallet_address)
 WHERE wallet_address <> LOWER(wallet_address);

UPDATE league_leaderboards
   SET wallet_address = LOWER(wallet_address)
 WHERE wallet_address <> LOWER(wallet_address);

UPDATE league_rewards
   SET wallet_address = LOWER(wallet_address)
 WHERE wallet_address <> LOWER(wallet_address);

UPDATE vouchers
   SET wallet_address = LOWER(wallet_address)
 WHERE wallet_address IS NOT NULL
   AND wallet_address <> LOWER(wallet_address);

UPDATE pending_pro_purchases
   SET wallet_address = LOWER(wallet_address)
 WHERE wallet_address <> LOWER(wallet_address);

UPDATE pro_purchases
   SET wallet_address = LOWER(wallet_address)
 WHERE wallet_address <> LOWER(wallet_address);

COMMIT;
