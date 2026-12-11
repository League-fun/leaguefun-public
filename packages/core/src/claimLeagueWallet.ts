import { unlinkedRecordedWallet } from "./claim.ts";

/**
 * The claim set plus the League.fun wallet (`users.league_wallet_address`)
 * when the set lacks it. New referral credit goes to that wallet
 * (docs/DECISIONS.md, 2026-10-13), and a mini app session does not hold it,
 * so without this its balance is invisible there. `claimPlace` decides where
 * it can be claimed.
 */
export function withLeagueWallet(
  claimSet: readonly `0x${string}`[],
  leagueWallet: string | null | undefined,
): `0x${string}`[] {
  const missing = unlinkedRecordedWallet(leagueWallet, claimSet);
  return missing ? [...claimSet, missing] : [...claimSet];
}
