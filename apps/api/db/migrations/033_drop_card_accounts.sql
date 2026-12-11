-- lf:migration destructive
-- Nothing reads card_accounts. Aurea keeps each purchase under the player's
-- externalId, and the server holds no per-player credentials
-- (docs/DECISIONS.md, 2026-10-06).
-- The dropped rows held the only credentials for the Aurea sandbox users that
-- test registered; those users stay at Aurea and cannot be reached again.
DROP TABLE IF EXISTS card_accounts;
