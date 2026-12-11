import type { Reward } from "./api/types.ts";
import { formatUsdc } from "./format.ts";
import { LEAGUEFUN_X_HANDLE, xPostUrl } from "./identity.ts";
import { parseAtomicOr0 } from "./money.ts";
import type { RevealPrize } from "./reveal.ts";
import { owesMoney } from "./rewards.ts";

/**
 * What a finished league owes the player, as the dashboard card shows it.
 *
 * The card reads the account's reward list (`GET /users/self/rewards`), not
 * the per-league reward endpoint, so it costs no request per card. The list
 * has no "distribution is running" state. A missing row with a positive
 * final expected payout is that state: the prize exists, and the row has not
 * landed yet.
 *
 * Each state is apart because each one has its own words on the card. A
 * "No prize" while the list loads, or while the prize distributes, tells a
 * winner the wrong thing first.
 */
export type CompletedPrize =
  /** The reward list or the standings have not answered. */
  | { kind: "unknown" }
  /** Won and not claimed: the card offers the claim. */
  | { kind: "owed" }
  | { kind: "claimed" }
  /** Won, and the reward row has not landed yet. */
  | { kind: "pending" }
  | { kind: "none" };

/**
 * @param rewards The account's reward list. `null` while it is unknown.
 * @param expectedPayout The player's final expected payout from the league
 *   standings. `null` while the standings are unknown or have no row for the
 *   player.
 */
export function completedPrize(
  rewards: readonly Reward[] | null,
  leagueId: string,
  expectedPayout: bigint | null,
): CompletedPrize {
  if (rewards === null) return { kind: "unknown" };
  // A refund row belongs to a cancelled league, which has no prize. A league
  // can hold more than one row: the list resolves Merkle leaves for every
  // wallet on the account. Any owed row wins over a claimed one, by the same
  // predicate the dashboard keeps a card by (`owesMoney`).
  const rows = rewards.filter(
    (reward) => reward.league_id === leagueId && reward.kind !== "refund",
  );
  if (rows.some(owesMoney)) return { kind: "owed" };
  if (rows.some(paidOut)) return { kind: "claimed" };
  if (rows.length > 0) return { kind: "none" };
  if (expectedPayout === null) return { kind: "unknown" };
  return expectedPayout > 0n ? { kind: "pending" } : { kind: "none" };
}

function paidOut(reward: Reward): boolean {
  return reward.claimed && parseAtomicOr0(reward.amount_usdt) > 0n;
}

/**
 * Whether the account's reward list owes this league's player money that the
 * reveal sheet's own claim does not pay.
 *
 * The sheet reads the per-league reward, which resolves one leaf, through the
 * player's own application. The list resolves a leaf for every wallet on the
 * account. So the card can offer a claim while the sheet shows "Already
 * claimed", or no prize at all. The sheet then points to Rewards, where every
 * wallet's claim lives (`docs/DECISIONS.md`, 2026-12-01 #3).
 *
 * An unclaimed per-league prize is the sheet's own claim. After that claim
 * lands, the prize reads claimed, and a second owed leaf shows the pointer.
 */
export function owedBeyondReveal(
  prize: RevealPrize,
  rewards: readonly Reward[] | null,
  leagueId: string,
): boolean {
  const sheetPaysNothing =
    prize.kind === "none" || (prize.kind === "won" && prize.claimed);
  return (
    sheetPaysNothing && completedPrize(rewards, leagueId, null).kind === "owed"
  );
}

/**
 * The post a player shares on X about a finished league.
 *
 * The text names the rank, and the prize when there is one. The league URL
 * goes in the post's own `url` field, so X unfurls the league's card
 * (`apps/web/edge/pageMeta.ts`) under the text.
 */
export function leagueResultShareUrl(input: {
  leagueName: string;
  rank: number;
  totalPlayers: number;
  /** Atomic USDC. Zero or null for a result that paid nothing. */
  prize: bigint | null;
  leagueUrl: string;
}): string {
  const place = `#${input.rank} of ${input.totalPlayers}`;
  const won =
    input.prize !== null && input.prize > 0n
      ? ` and won $${formatUsdc(input.prize)}`
      : "";
  const text = `I finished ${place} in ${input.leagueName}${won} on @${LEAGUEFUN_X_HANDLE}`;
  return xPostUrl(text, input.leagueUrl);
}
