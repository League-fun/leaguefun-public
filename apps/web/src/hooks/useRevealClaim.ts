import {
  buildClaimCards,
  claimCardsQuery,
  claimSource,
  type HostKind,
  type League,
  type LinkedExternalWalletRef,
  linkedExternalWalletFor,
  paysByLegacyClaim,
  shortenHex,
  walletClaimablesQuery,
} from "@leaguefun/core";
import { useQuery } from "@tanstack/react-query";
import { apiClient } from "../lib/api";
import {
  chainConfigured,
  gatewayAddress,
  publicClient,
  ZERO_ADDRESS,
} from "../lib/chain";
import { useChainClaim } from "./useChainClaim";
import { useChains } from "./useChains";
import { type UseClaim, useClaim } from "./useClaim";

/** What the reveal's claim button pays and how it is signed. */
export interface RevealClaim {
  claimable: bigint | null;
  claimWalletLabel: string | null;
  sourcePending: boolean;
  sourceUnavailable: boolean;
  sourceMissingWallet: boolean;
  sourceConnected: boolean;
  sourceExternal: boolean;
  /** Whether the wallet that receives the claim also signs it. */
  sourceHolderSigns: boolean;
  /** This host cannot sign for the claim card's wallet. */
  sourceNeedsWeb: boolean;
  onRetrySource?: () => void;
  othersFunded: number;
  claim: UseClaim;
  /** The wallet a legacy claim signs from; null for a claim card. */
  legacyWallet: `0x${string}` | null;
}

/**
 * The claim behind a finished league's reveal.
 *
 * A Merkle or Solana league pays through the claim card of its chain and
 * wallet, which pays every leaf that wallet is owed there (DECISIONS
 * 2026-09-23 #16). A legacy league pays through `Gateway.claim()`, read over
 * every embedded wallet on the DID: a duplicate-wallet account can hold the
 * prize on a wallet the session is not using, and the reward row's credited
 * wallet breaks the tie (core's `claimSource`).
 *
 * While either list is loading the button stays shut: the legacy path would
 * preflight a Merkle prize, or a prize on another wallet, to
 * `nothing_to_claim`, which is not retryable.
 *
 * Only a legacy league falls back to `Gateway.claim()`. For any other league
 * that accumulator holds winnings from elsewhere, so paying it would show a
 * receipt while this league's prize stays unpaid.
 */
export function useRevealClaim(params: {
  league: League;
  /** Joined and completed: the only state with a claim to make. */
  live: boolean;
  walletAddress: `0x${string}` | null;
  signingWalletAddress: `0x${string}` | null;
  solanaWalletAddress: string | null;
  hostKind: HostKind;
  /** The legacy claim's wallet set, from `useClaimWallets`. */
  players: readonly `0x${string}`[];
  linkedExternalWallets: readonly LinkedExternalWalletRef[];
  credited: `0x${string}` | null;
}): RevealClaim {
  const legacy = paysByLegacyClaim(params.league);
  const players = [...params.players];
  const chainClaimables = useQuery(
    walletClaimablesQuery(
      publicClient,
      { gatewayAddress: gatewayAddress ?? ZERO_ADDRESS, players },
      chainConfigured && players.length > 0 && params.live && legacy,
    ),
  );
  const source = claimSource(
    chainClaimables.isError ? undefined : chainClaimables.data?.perWallet,
    params.walletAddress,
    params.credited,
  );
  const legacyClaim = useClaim("prize", source.wallet ?? undefined);
  const sourceExternal = linkedExternalWalletFor(
    params.linkedExternalWallets,
    source.wallet,
  );

  const chains = useChains();
  const claimCards = useQuery(claimCardsQuery(apiClient, params.live));
  const card =
    buildClaimCards({
      chains,
      cards: claimCards.data?.cards,
      legacy: undefined,
    }).find((entry) =>
      entry.items.some((item) => item.league_id === params.league.id),
    ) ?? null;
  const chainClaim = useChainClaim(card);

  if (card) {
    const cardExternal = linkedExternalWalletFor(
      params.linkedExternalWallets,
      card.wallet,
    );
    const signer =
      card.encoding === "solana"
        ? params.solanaWalletAddress
        : params.signingWalletAddress;
    const signedHere = signer?.toLowerCase() === card.wallet.toLowerCase();
    const sourceNeedsWeb =
      params.hostKind !== "web" && (card.encoding === "solana" || !signedHere);
    return {
      claimable: card.total,
      claimWalletLabel:
        cardExternal || !signedHere ? shortenHex(card.wallet, 6, 4) : null,
      sourcePending: false,
      sourceUnavailable: false,
      sourceMissingWallet: false,
      sourceConnected: cardExternal?.connected ?? true,
      sourceExternal: cardExternal !== undefined,
      sourceHolderSigns: card.encoding === "evm",
      sourceNeedsWeb,
      othersFunded: 0,
      claim: chainClaim,
      legacyWallet: null,
    };
  }
  const pending = (query: { isPending: boolean; fetchStatus: string }) =>
    query.isPending && query.fetchStatus !== "idle";
  if (!legacy) {
    return {
      claimable: claimCards.isSuccess ? 0n : null,
      claimWalletLabel: null,
      sourcePending: pending(claimCards),
      sourceUnavailable: claimCards.isError,
      sourceMissingWallet: false,
      sourceConnected: true,
      sourceExternal: false,
      sourceHolderSigns: true,
      sourceNeedsWeb: false,
      ...(claimCards.isError
        ? { onRetrySource: () => void claimCards.refetch() }
        : {}),
      othersFunded: 0,
      claim: chainClaim,
      legacyWallet: null,
    };
  }
  return {
    claimable: source.amount,
    claimWalletLabel:
      (source.fromOtherWallet || sourceExternal) && source.wallet
        ? shortenHex(source.wallet, 6, 4)
        : null,
    sourcePending: pending(chainClaimables) || pending(claimCards),
    sourceUnavailable: chainClaimables.isError,
    sourceMissingWallet: chainConfigured && players.length === 0,
    sourceConnected: sourceExternal?.connected ?? true,
    sourceExternal: sourceExternal !== undefined,
    sourceHolderSigns: true,
    sourceNeedsWeb: false,
    ...(chainClaimables.isError
      ? { onRetrySource: () => void chainClaimables.refetch() }
      : {}),
    othersFunded: source.othersFunded,
    claim: legacyClaim,
    legacyWallet: source.wallet,
  };
}
