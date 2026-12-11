import { BADGE_TIERS, type BadgeTier, type StreakStatus } from "./api/types.ts";

/**
 * The badge ladder — thresholds, multipliers, and what a player may claim.
 *
 * Mirrors `pkg/badges` and `decideClaim` in the backend (D-22/D-25/D-26):
 * thresholds 2/4/8/16 winning waves, multipliers 1.2/1.4/1.6/2.0, claims
 * never downgrade, and re-claiming the held tier is a no-op the UI should
 * not even offer (it would refresh nothing — the backend deliberately keeps
 * `claimed_at` untouched).
 */

export interface BadgeRung {
  tier: BadgeTier;
  /** Winning-wave streak required to EARN this badge. */
  streak: number;
  /** LP→XP multiplier the badge grants while held. */
  multiplier: number;
}

export const BADGE_LADDER: readonly BadgeRung[] = [
  { tier: "rookie", streak: 2, multiplier: 1.2 },
  { tier: "expert", streak: 4, multiplier: 1.4 },
  { tier: "master", streak: 8, multiplier: 1.6 },
  { tier: "pro", streak: 16, multiplier: 2.0 },
];

/** Rank for the no-downgrade comparison: null → 0, rookie → 1 … pro → 4. */
export function badgeRank(tier: BadgeTier | null | undefined): number {
  if (!tier) return 0;
  return BADGE_TIERS.indexOf(tier) + 1;
}

/**
 * The badges this player can claim RIGHT NOW: earned per the server's own
 * `earned_badges` list (the authority — no client-side streak math), and
 * strictly above the currently claimed tier. Weakest first, so the UI can
 * present the ladder in order.
 */
export function claimableBadges(
  streak: Pick<StreakStatus, "earned_badges" | "claimed_badge">,
): BadgeTier[] {
  const claimedRank = badgeRank(streak.claimed_badge);
  return BADGE_TIERS.filter(
    (tier) =>
      streak.earned_badges.includes(tier) && badgeRank(tier) > claimedRank,
  );
}

/** One tile of the badge ladder, as the profile draws it. */
export type BadgeTileStatus = "claimed" | "claimable" | "locked";

/**
 * A held tier and every tier below it read "claimed": a claim never
 * downgrades, so the higher badge covers the lower ones. Earned and above the
 * held tier is "claimable". Everything else is still being earned.
 */
export function badgeTileStatus(
  tier: BadgeTier,
  streak: Pick<StreakStatus, "earned_badges" | "claimed_badge">,
): BadgeTileStatus {
  if (badgeRank(tier) <= badgeRank(streak.claimed_badge)) return "claimed";
  if (claimableBadges(streak).includes(tier)) return "claimable";
  return "locked";
}

/**
 * A claimed PRO tile the streak does not reach: the tier is held, and there is
 * no progress toward 16 waves to draw under it.
 *
 * The inference stops at PRO because demotion is EVENTUAL, not synchronous
 * with the streak. `MaybeEmitBadgeTransitions`
 * (apps/api/pkg/notifications/notifications.go) is what clears
 * `claimed_badge`, and the scheduler's wave-close pass `demoteLapsedPros`
 * (apps/api/scheduler/matchmaker.go) is what runs it over the lapsed holders.
 * Between a lost wave and that pass, `claimed_badge: "master"` with
 * `current_streak: 0` is a legitimate answer, and the real `0/8` is the fact
 * the player most needs — so every other claimed tile keeps its fraction.
 *
 * PRO alone is safe to state as held, because a purchase or a dev grant
 * (`ProViaPurchase` / `ProViaDev`) holds it with no streak at all and is never
 * demoted. The streak response carries no flag for either, so "held" is as far
 * as this can honestly go: it does not say the badge was bought.
 *
 * Only a `claimed` tile can be held; ask `badgeTileStatus` first.
 */
export function badgeTileHeldWithoutStreak(
  tier: BadgeTier,
  currentStreak: number,
): boolean {
  if (tier !== "pro") return false;
  const rung = BADGE_LADDER.find((candidate) => candidate.tier === tier);
  return rung !== undefined && currentStreak < rung.streak;
}

/** "×1.4" — how multipliers are printed everywhere. */
export function formatMultiplier(multiplier: number): string {
  return `×${multiplier.toFixed(1)}`;
}

/**
 * "Rookie" … "PRO" — the tier as a surface names it. One function serves
 * every caller. The profile ladder tiles, the standings gem, and the
 * identity card already need the same words. "Pro" vs "PRO" is the drift a
 * second copy introduces.
 */
export function tierDisplayName(tier: BadgeTier): string {
  if (tier === "pro") return tier.toUpperCase();
  return tier.charAt(0).toUpperCase() + tier.slice(1);
}

/**
 * The tier a `badge_bonus` implies — the inverse of the ladder's multiplier.
 *
 * A GLOBAL LEADERBOARD ROW carries no `claimed_badge`. It carries
 * `badge_bonus`, which the backend computes as
 * `badges.MultiplierFor(row.ClaimedBadge)` (apps/api/api/handlers/leaderboard.go)
 * — 1.0 for no badge, then the ladder's 1.2/1.4/1.6/2.0. That mapping is a
 * bijection over the five values the column can hold, so reading the tier back
 * out of it states nothing the server did not already state. It is NOT a
 * guess, and it is why the board can draw a tier gem without the per-row
 * `GET /users/:id` fan-out this app's leaderboard deliberately does not do.
 *
 * Anything else — 1.0, a value the ladder does not contain, a non-finite
 * number — is `null`: no badge, draw no gem. A float comparison needs a
 * tolerance because the multiplier crosses JSON as a float64.
 */
export function badgeTierForMultiplier(
  multiplier: number | null | undefined,
): BadgeTier | null {
  if (typeof multiplier !== "number" || !Number.isFinite(multiplier)) {
    return null;
  }
  const rung = BADGE_LADDER.find(
    (candidate) => Math.abs(candidate.multiplier - multiplier) < 0.001,
  );
  return rung?.tier ?? null;
}
