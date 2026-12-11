import { isAddress } from "viem";
import type {
  BadgeTier,
  League,
  LeagueLeaderboardEntry,
  RewardState,
  User,
} from "./api/types.ts";
import { BADGE_LADDER } from "./badges.ts";
import { parseAtomicOr0 } from "./money.ts";
import { prizeShapeDescription } from "./prizeShape.ts";

/**
 * The winners reveal — what a completed league owes this player, and how they
 * finished. The arithmetic lives here so the component only renders it.
 *
 * One source for the numbers: for an ended league `serveFinalizedLeaderboard`
 * (apps/api/api/handlers/participation.go) serves `league_leaderboards.lp_earned`
 * and the frozen `rank`, the same columns the `league_completed` notification
 * copies. The reveal reads the standings it already draws.
 *
 * The badge multiplier is a product rule: XP from a league is
 * `max(lp, 0) * multiplier`, and the multiplier counts only if the badge was
 * claimed strictly before the league ended, matching the scheduler's
 * `ClaimedAt.Before(league.EndTime)`.
 */

/** The badge as it applied to this league — held is not the same as applied. */
export interface RevealBadge {
  tier: BadgeTier;
  /** The tier's LP→XP multiplier (1.2 / 1.4 / 1.6 / 2.0). */
  multiplier: number;
  /** Whether the badge multiplied this league's XP. With served ledger XP, the server's stored multiplier decides. */
  applied: boolean;
}

function multiplierForTier(tier: BadgeTier): number {
  return BADGE_LADDER.find((rung) => rung.tier === tier)?.multiplier ?? 1;
}

/**
 * The badge a player held over a league, and whether it counted. Mirrors the
 * scheduler's gate: claimed strictly before `end_time`. An unparseable
 * timestamp on either side counts as not applied, so the reveal under-reports
 * XP rather than promising more than the profile total will show.
 */
export function badgeAtLeagueEnd(
  badge: Pick<User, "claimed_badge" | "claimed_at"> | null | undefined,
  leagueEndIso: string,
): RevealBadge | null {
  const tier = badge?.claimed_badge ?? null;
  if (!tier) return null;

  const claimedMs = Date.parse(badge?.claimed_at ?? "");
  const endMs = Date.parse(leagueEndIso);
  const applied =
    Number.isFinite(claimedMs) && Number.isFinite(endMs) && claimedMs < endMs;

  return { tier, multiplier: multiplierForTier(tier), applied };
}

/** The LP→XP conversion, split so the reveal can show where the bonus came from. */
export interface LeagueXp {
  /** Signed per-league LP, exactly as the finalized standings row carries it. */
  lp: number;
  /** The multiplier applied (1 when no badge counted). */
  multiplier: number;
  /** XP before the badge: `max(lp, 0)`. Negative LP earns zero, never debt. */
  baseXp: number;
  /** The badge's contribution alone — the "Badge bonus" row. */
  bonusXp: number;
  /** `max(lp, 0) * multiplier`, the number that landed on `users.xp`. */
  totalXp: number;
}

/**
 * `XP = max(LpEarned, 0) * Multiplier`, the scheduler's `FinalizeLeague`
 * formula. A negative-LP league costs no XP, so the bonus comes off the
 * clamped base too.
 */
export function leagueXp(lp: number, multiplier: number): LeagueXp {
  const safeLp = Number.isFinite(lp) ? lp : 0;
  const safeMultiplier =
    Number.isFinite(multiplier) && multiplier > 0 ? multiplier : 1;
  const baseXp = Math.max(safeLp, 0);
  const totalXp = baseXp * safeMultiplier;
  return {
    lp: safeLp,
    multiplier: safeMultiplier,
    baseXp,
    bonusXp: totalXp - baseXp,
    totalXp,
  };
}

/**
 * What the league pays this player. `unknown` is a real state, not a null
 * check: the rewards endpoint has not answered, and "no prize" while it is in
 * flight tells the player the wrong thing first.
 */
export type RevealPrize =
  | { kind: "unknown" }
  /** 202 — distribution is running; the amount is not knowable yet. */
  | { kind: "pending" }
  /** 204 — distributed, and this player won nothing. */
  | { kind: "none" }
  | {
      kind: "won";
      amount: bigint;
      claimed: boolean;
      /**
       * The wallet the backend credited this prize to
       * (`league_rewards.wallet_address`), when it is a valid address.
       *
       * `Gateway.claim()` pays `msg.sender`, so on a duplicate-wallet account
       * (see `orphanSweep.ts`) a claim signed from a different wallet collects
       * that other wallet's accumulator. The reveal carries the credited
       * wallet so the signer can be chosen, not guessed from balances.
       */
      wallet: `0x${string}` | null;
    };

function prizeFrom(state: RewardState | null | undefined): RevealPrize {
  if (!state) return { kind: "unknown" };
  if (state.kind === "pending") return { kind: "pending" };
  if (state.kind === "none") return { kind: "none" };
  const credited = state.reward.wallet_address;
  return {
    kind: "won",
    amount: parseAtomicOr0(state.reward.amount_usdt),
    claimed: state.reward.claimed,
    wallet: isAddress(credited) ? credited : null,
  };
}

/** One row of the reveal's standings table. */
export interface RevealStanding {
  rank: number;
  userId: string;
  username: string;
  /**
   * Linked X handle without its "@", or null (docs/DECISIONS.md #61 B3).
   * Carried so the reveal names a player the same way the live board does.
   */
  xHandle: string | null;
  pfpIndex: number;
  lp: number;
  /** Atomic USDC. Finalized ranks, so this is the payout, not a projection. */
  payout: bigint;
  isSelf: boolean;
}

function toStanding(
  entry: LeagueLeaderboardEntry,
  selfId: string | null,
): RevealStanding {
  return {
    rank: entry.rank,
    userId: entry.id,
    username: entry.username,
    xHandle: entry.x_handle,
    pfpIndex: entry.pfp_index,
    lp: entry.lp,
    payout: parseAtomicOr0(entry.expected_payout_usdt),
    isSelf: selfId !== null && entry.id === selfId,
  };
}

/**
 * How the league went, as one word the copy branches on. It lives in core
 * because "in the money" is a product rule, not a rendering choice.
 */
export type RevealOutcome =
  /** Rank 1. */
  | "champion"
  /** Rank 2 or 3. */
  | "podium"
  /** Off the podium but paid. */
  | "paid"
  /** Ranked, no prize. */
  | "placed"
  /** No standings row for this player. */
  | "unranked";

function outcomeFor(rank: number | null, prize: RevealPrize): RevealOutcome {
  if (rank === null) return "unranked";
  if (rank === 1) return "champion";
  if (rank <= 3 && prize.kind === "won" && prize.amount > 0n) return "podium";
  return prize.kind === "won" && prize.amount > 0n ? "paid" : "placed";
}

export interface LeagueRevealInput {
  league: Pick<
    League,
    | "name"
    | "end_time"
    | "participant_count"
    | "winner_share_bps"
    | "fixed_prize_split_bps"
    | "entry_fee"
  >;
  /** The finalized standings. Missing or empty degrades rather than throws. */
  leaderboard: readonly LeagueLeaderboardEntry[] | null | undefined;
  /** The viewer's Privy DID. Identity is never a wallet address (invariant 1). */
  selfId: string | null;
  /** GET /leagues/:id/rewards, collapsed. `undefined` while it is in flight. */
  reward: RewardState | null | undefined;
  /** The viewer's own badge state, for the multiplier gate. */
  badge: Pick<User, "claimed_badge" | "claimed_at"> | null | undefined;
  /** How many standings rows the table shows. */
  topCount?: number;
}

export interface LeagueReveal {
  leagueName: string;
  prizeShape: string;
  outcome: RevealOutcome;
  /** null when the viewer has no finalized standings row. */
  rank: number | null;
  totalPlayers: number;
  prize: RevealPrize;
  /** null when the viewer has no standings row — there is no LP to convert. */
  xp: LeagueXp | null;
  /** The badge held over this league, applied or not. null when none. */
  badge: RevealBadge | null;
  /**
   * A free league whose XP the ledger served: it paid at ×1.0, so no badge
   * applied (docs/DECISIONS.md, 2026-11-20). False for a free league
   * finalized before the ledger shipped, which paid the badge.
   */
  freeLeague: boolean;
  /** Top `topCount` rows, in rank order. */
  standings: RevealStanding[];
  /** The viewer's row when it falls OUTSIDE `standings`; null otherwise. */
  selfBelow: RevealStanding | null;
  /**
   * Whether the reveal offers its claim button. False for a prize still
   * distributing, already claimed, or zero. A UI gate only: `runClaim` reads
   * `getClaimable()` on-chain before it sends anything.
   */
  canClaim: boolean;
}

/**
 * The XP a league paid the viewer. The server's ledger XP is the truth when it
 * is served: a free league pays at ×1.0 and a banned player gets 0. A league
 * finalized before the ledger shipped serves none, and its XP is recomputed
 * with the badge rule it was paid under.
 */
function revealXp(
  input: LeagueRevealInput,
  selfEntry: LeagueLeaderboardEntry | null,
): { xp: LeagueXp | null; badge: RevealBadge | null; freeLeague: boolean } {
  const held = badgeAtLeagueEnd(input.badge, input.league.end_time);
  const served = typeof selfEntry?.xp === "number" ? selfEntry.xp : null;
  if (selfEntry === null) {
    return { xp: null, badge: held, freeLeague: false };
  }
  if (served === null) {
    return {
      xp: leagueXp(selfEntry.lp, held?.applied ? held.multiplier : 1),
      badge: held,
      freeLeague: false,
    };
  }
  return {
    xp: servedLeagueXp(selfEntry.lp, served),
    badge: servedBadge(held, selfEntry.xp_multiplier),
    freeLeague: input.league.entry_fee === 0,
  };
}

/**
 * The badge as the server paid it. The stored multiplier is the truth: the
 * player's badge now can differ from the one held at the league's end, and a
 * badge applies to an LP of 0 too.
 */
function servedBadge(
  held: RevealBadge | null,
  multiplier: number | null | undefined,
): RevealBadge | null {
  const paid =
    typeof multiplier === "number" && multiplier > 1 ? multiplier : null;
  if (paid === null) {
    return held ? { ...held, applied: false } : null;
  }
  const rung = BADGE_LADDER.find((r) => r.multiplier === paid);
  return {
    tier: rung?.tier ?? held?.tier ?? "rookie",
    multiplier: paid,
    applied: true,
  };
}

/** Splits the ledger's XP into the base and the badge bonus for display. */
function servedLeagueXp(lp: number, totalXp: number): LeagueXp {
  const safeLp = Number.isFinite(lp) ? lp : 0;
  const baseXp = Math.max(safeLp, 0);
  return {
    lp: safeLp,
    multiplier: baseXp > 0 ? totalXp / baseXp : 1,
    baseXp,
    bonusXp: Math.max(totalXp - baseXp, 0),
    totalXp,
  };
}

export function buildLeagueReveal(input: LeagueRevealInput): LeagueReveal {
  const topCount = input.topCount ?? 5;
  const rows = input.leaderboard ?? [];
  const prize = prizeFrom(input.reward);
  const selfEntry =
    input.selfId === null
      ? null
      : (rows.find((row) => row.id === input.selfId) ?? null);
  const { xp, badge, freeLeague } = revealXp(input, selfEntry);

  const standings = rows
    .slice(0, Math.max(topCount, 0))
    .map((row) => toStanding(row, input.selfId));

  const selfStanding = selfEntry ? toStanding(selfEntry, input.selfId) : null;
  const selfBelow =
    selfStanding !== null &&
    !standings.some((row) => row.userId === selfStanding.userId)
      ? selfStanding
      : null;

  const rank = selfEntry?.rank ?? null;

  return {
    leagueName: input.league.name,
    prizeShape: prizeShapeDescription(input.league),
    outcome: outcomeFor(rank, prize),
    rank,
    // Row count is the denominator once a league is finalized;
    // `participant_count` covers an empty board so "#3 of 0" never renders.
    totalPlayers:
      rows.length > 0 ? rows.length : input.league.participant_count,
    prize,
    xp,
    badge,
    freeLeague,
    standings,
    selfBelow,
    canClaim: prize.kind === "won" && !prize.claimed && prize.amount > 0n,
  };
}
