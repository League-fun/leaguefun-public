import {
  buildLeagueReveal,
  type League,
  leagueLeaderboardQuery,
  leagueRewardQuery,
  owedBeyondReveal,
  revealLeagueMutation,
  selfQuery,
  selfRewardsQuery,
} from "@leaguefun/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { useClaimWallets } from "../hooks/useClaimWallets";
import { useRevealClaim } from "../hooks/useRevealClaim";
import { useAuth } from "../host/AuthProvider";
import { apiClient } from "../lib/api";
import { chainConfigured } from "../lib/chain";
import { RevealWinnersSheet } from "./RevealWinnersSheet";

/**
 * The winners reveal of one finished league, with its reads and its claim.
 *
 * League detail and the dashboard both mount this one component, so the
 * claim has one implementation (invariant 6, `docs/DECISIONS.md` 2026-12-01).
 * The dashboard mounts it only once a league's reveal opens, not per card.
 *
 * `live` is "joined and completed": the only state with a reveal to show.
 */
export function LeagueRevealSheet({
  league,
  live,
  open,
  onClose,
}: {
  league: League;
  live: boolean;
  open: boolean;
  onClose: () => void;
}) {
  const {
    isAuthenticated,
    did,
    walletAddress,
    solanaWalletAddress,
    linkedExternalWallets = [],
    host,
  } = useAuth();
  const leaderboard = useQuery(leagueLeaderboardQuery(apiClient, league.id));
  const reward = useQuery({
    ...leagueRewardQuery(apiClient, league.id),
    enabled: live,
  });
  /** The viewer's badge, for the reveal's XP arithmetic. */
  const self = useQuery(selfQuery(apiClient, isAuthenticated && live));
  /**
   * The legacy claim reads every wallet on the DID, the League.fun wallet and
   * a mini app join's Farcaster wallet included: a duplicate-wallet account can
   * hold this league's prize on a wallet the session is not using.
   */
  const { wallets: claimPlayers, noteFor } = useClaimWallets(live);

  /**
   * Seeing the result is what retires the league from the dashboard, so the
   * record follows `open` rather than a button: arriving on `?reveal=1` from a
   * notification or a shared link counts the same as clicking through. Core's
   * `visibleCompletedLeagues` keeps an unclaimed prize on the grid anyway.
   * `isIdle` sends it once per mount; a failed write retries on the next.
   */
  const queryClient = useQueryClient();
  const { mutate: recordReveal, isIdle: revealUnsent } = useMutation(
    revealLeagueMutation(apiClient, league.id, queryClient),
  );
  const seen = open && live;

  /**
   * Every number the reveal shows, decided in core. `topCount` is the whole
   * board rather than the default 5: a league leaderboard is never paginated,
   * so the sheet shows the full final standings instead of a slice with the
   * viewer spliced in below a gap.
   */
  const reveal = useMemo(
    () =>
      buildLeagueReveal({
        league,
        leaderboard: leaderboard.data,
        selfId: did,
        reward: reward.data,
        badge: self.data,
        topCount: leaderboard.data?.length ?? 0,
      }),
    [league, leaderboard.data, did, reward.data, self.data],
  );
  // Not while the prize is paying out or unknown: with no reward row yet, the
  // record would hide a winner's card (`docs/DECISIONS.md`, 2026-12-01 #2).
  const settled =
    reveal.prize.kind !== "pending" && reveal.prize.kind !== "unknown";
  useEffect(() => {
    if (seen && settled && !league.revealed && revealUnsent) recordReveal();
  }, [seen, settled, league.revealed, revealUnsent, recordReveal]);
  // Same query key as the dashboard's, so this costs no request there.
  const rewardList = useQuery(selfRewardsQuery(apiClient, live));
  const owedElsewhere = owedBeyondReveal(
    reveal.prize,
    rewardList.data ?? null,
    league.id,
  );
  const revealClaim = useRevealClaim({
    league,
    live,
    walletAddress,
    signingWalletAddress: walletAddress,
    solanaWalletAddress: solanaWalletAddress ?? null,
    hostKind: host.kind,
    players: claimPlayers,
    linkedExternalWallets,
    credited: reveal.prize.kind === "won" ? reveal.prize.wallet : null,
  });

  return (
    <RevealWinnersSheet
      open={open && live}
      onClose={onClose}
      leagueId={league.id}
      openInHost={
        host.kind === "farcaster"
          ? (url) => void host.openUrl(url).catch(() => {})
          : undefined
      }
      reveal={reveal}
      {...revealClaim}
      chainConfigured={chainConfigured}
      claimNote={noteFor(revealClaim.legacyWallet)}
      owedElsewhere={owedElsewhere}
    />
  );
}
