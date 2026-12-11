import type { Reward } from "./api/types.ts";
import { parseAtomicOr0 } from "./money.ts";

/**
 * Reward-list arithmetic for the wallet screen.
 *
 * Legacy's Wallet.tsx showed a "Total Earnings" hero tile that was the
 * constant 45000 from mockData.ts — every user saw $45,000. The honest number
 * the API can actually answer is the sum of the prizes this user WON
 * (GET /users/self/rewards), claimed or not. That is what replaces the tile.
 */

/** Lifetime prize winnings in atomic USDC — every reward row, claimed or not. */
export function lifetimeWinnings(
  rewards: readonly Pick<Reward, "amount_usdt">[],
): bigint {
  return rewards.reduce(
    (total, reward) => total + parseAtomicOr0(reward.amount_usdt),
    0n,
  );
}

/**
 * Whether a reward row still owes the player money: not claimed, and more
 * than zero. The dashboard's keep rule and the completed card's Claim both
 * read this one predicate, so a card kept because money is owed always
 * offers the claim (`completedPrize` in `completedLeague.ts`).
 */
export function owesMoney(
  reward: Pick<Reward, "claimed" | "amount_usdt">,
): boolean {
  return !reward.claimed && parseAtomicOr0(reward.amount_usdt) > 0n;
}

/**
 * Leagues whose prize this player has won and not yet claimed.
 *
 * The dashboard uses it as the one exception to hiding a revealed league: a
 * card the player has already looked at still carries the only claim button
 * they can reach from the grid. `claimed` is the backend's flag, so a claim
 * the indexer has not caught up with keeps the card one refresh longer, which
 * is the harmless direction.
 */
export function unclaimedPrizeLeagueIds(
  rewards: readonly Pick<Reward, "league_id" | "claimed" | "amount_usdt">[],
): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const reward of rewards) {
    if (reward.league_id && owesMoney(reward)) ids.add(reward.league_id);
  }
  return ids;
}
