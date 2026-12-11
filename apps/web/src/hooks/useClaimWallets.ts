import {
  claimableWalletSet,
  claimPlace,
  claimPlaceNote,
  miniAppRecordedWallet,
  selfFarcasterWalletsQuery,
  selfQuery,
  withLeagueWallet,
} from "@leaguefun/core";
import { useQuery } from "@tanstack/react-query";
import { useAuth } from "../host/AuthProvider";
import { apiClient } from "../lib/api";

/**
 * The wallets a claim screen reads, and where each one can be claimed.
 *
 * On the web the set also holds the recorded Farcaster wallet of a mini app
 * join. Its money shows, and its claim points to the mini app
 * (docs/DECISIONS.md, 2026-10-12). In the mini app the Farcaster wallet is a
 * connected brought wallet and claims its own prizes.
 *
 * On every host the set also holds the League.fun wallet
 * (docs/DECISIONS.md, 2026-10-13).
 */
export function useClaimWallets(enabled = true): {
  wallets: `0x${string}`[];
  miniAppRecorded: `0x${string}` | null;
  /** Core's `claimPlaceNote` for a wallet, or null when this surface signs. */
  noteFor: (wallet: `0x${string}` | null) => string | null;
} {
  const {
    isAuthenticated,
    walletAddress,
    embeddedWallets,
    linkedExternalWallets: linked,
    farcaster,
    host,
  } = useAuth();
  const linkedExternalWallets = linked ?? [];
  const onWeb = host.kind === "web";
  const self = useQuery(selfQuery(apiClient, enabled && isAuthenticated));
  // Only the web asks: it alone must tell the Farcaster wallet from a locked
  // extension, and only an account with Farcaster linked has one.
  const farcasterWallets = useQuery(
    selfFarcasterWalletsQuery(
      apiClient,
      enabled && isAuthenticated && onWeb && farcaster?.linked === true,
    ),
  );
  // Every host reads the League.fun wallet, where new referral credit goes.
  const claimSet = withLeagueWallet(
    claimableWalletSet(walletAddress, embeddedWallets, linkedExternalWallets),
    self.data?.league_wallet_address,
  );
  const miniAppRecorded = onWeb
    ? miniAppRecordedWallet({
        recorded: self.data?.wallet_address,
        claimSet,
        linkedExternal: linkedExternalWallets,
        farcasterWallets: farcasterWallets.data ?? [],
      })
    : null;
  const signable = [
    ...(walletAddress ? [walletAddress] : []),
    ...linkedExternalWallets
      .filter((wallet) => wallet.connected)
      .map((wallet) => wallet.address),
  ];
  return {
    wallets: uniqueAddresses([
      ...claimSet,
      ...(miniAppRecorded ? [miniAppRecorded] : []),
    ]),
    miniAppRecorded,
    noteFor: (wallet) =>
      claimPlaceNote(claimPlace({ onWeb, wallet, signable, miniAppRecorded })),
  };
}

/** First spelling wins: a linked Farcaster wallet may already be in the set. */
function uniqueAddresses(addresses: `0x${string}`[]): `0x${string}`[] {
  const seen = new Set<string>();
  return addresses.filter((address) => {
    const key = address.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
