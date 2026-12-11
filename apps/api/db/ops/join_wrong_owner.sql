-- Lists participants that a join event enrolled for the wrong account. Run it
-- in a read-only transaction; it is one SELECT and writes nothing.
--
-- A row matches in either of two ways:
--   wallet_seats > 1: a wallet holds one seat in a league on either chain,
--     so one of the accounts on the wallet never paid.
--   application_owner differs from user_id: the account held no voucher.
--
-- Each extra seat also put one contribution too many in leagues.prize_pool.
-- The reconcile corrects that on Base. It skips Solana leagues, so a Solana
-- overcount stays. application_owner is empty on a legacy Base join.
-- owner_credits counts the referral credits of the application's owner: 0 with
-- a voucher_referral_bps above 0 means the credit is lost.
--
-- A clean result does not rule out a paid join that left no seat. This query
-- starts from league_participants, and contract_events holds only processed
-- events. Search the error tracker for "paid, no seat", or compare the chain's
-- LeagueJoined events with league_participants.
WITH seats AS (
    SELECT
        lp.league_id,
        lp.user_id,
        lp.wallet_address,
        lp.joined_at,
        -- An EVM address ignores case. A base58 Solana address does not.
        count(*) OVER (
            PARTITION BY lp.league_id,
                CASE WHEN d.family = 1 THEN lower(lp.wallet_address) ELSE lp.wallet_address END
        ) AS wallet_seats
    FROM league_participants AS lp
    JOIN leagues AS l ON l.id = lp.league_id
    JOIN chain_deployments AS d ON d.id = l.deployment_id
)
SELECT
    s.league_id,
    l.name AS league_name,
    d.family,
    l.prize_pool,
    l.entry_fee,
    s.wallet_address,
    s.user_id,
    s.joined_at,
    s.wallet_seats,
    a.user_id AS application_owner,
    a.voucher_referral_bps,
    (
        SELECT count(*) FROM referral_credits AS rc
        WHERE rc.league_id = s.league_id AND rc.referee_user_id = a.user_id
    ) AS owner_credits
FROM seats AS s
JOIN leagues AS l ON l.id = s.league_id
JOIN chain_deployments AS d ON d.id = l.deployment_id
LEFT JOIN league_applications AS a
    ON a.deployment_id = l.deployment_id
    AND a.league_id = s.league_id
    AND a.wallet_address = s.wallet_address
WHERE s.wallet_seats > 1 OR a.user_id <> s.user_id
ORDER BY s.league_id, s.wallet_address, s.joined_at, s.user_id;
