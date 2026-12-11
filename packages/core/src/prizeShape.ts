import { isFreeEntry } from "./money.ts";

const TOTAL_BPS = 10_000;
const WHOLE_PERCENT_BPS = 100;

/**
 * The most places a split can pay. Not a product choice: every place takes a
 * whole percent of at least 1% and the places total 100%, so 100 of them is
 * the last split the arithmetic admits. Derived rather than typed, so it moves
 * if either of those two rules does.
 */
export const MAX_FIXED_PRIZE_PLACES = TOTAL_BPS / WHOLE_PERCENT_BPS;

/** Above this many places the description summarizes instead of listing. */
const LISTED_PLACES = 4;

export const FIXED_PRIZE_SPLIT_PRESETS = {
  winnerTakesAll: [10_000],
  topThree: [5_000, 3_000, 2_000],
} as const;

export function wholePercentToBps(percent: number): number {
  return percent * WHOLE_PERCENT_BPS;
}

/**
 * The next stored value for a whole-percent place field, given the box's text.
 *
 * An empty box is 0, so a place can be cleared and retyped. A box holding
 * anything else that is not one to three digits keeps the value it had: a
 * numeric field reports a half-typed "5." or a pasted "50%" as its value while
 * the digits are still on screen, and reading those as 0 empties the box under
 * the cursor.
 */
export function wholePercentFieldValue(raw: string, current: number): number {
  if (raw === "") return 0;
  if (!/^\d{1,3}$/.test(raw)) return current;
  return wholePercentToBps(Number(raw));
}

export function fixedPrizeSplitIssue(
  split: readonly number[] | null | undefined,
): string | null {
  if (!split || split.length === 0) return null;
  if (split.length > MAX_FIXED_PRIZE_PLACES) {
    return `Pay at most ${MAX_FIXED_PRIZE_PLACES} places — each place takes at least 1%.`;
  }

  let total = 0;
  for (let index = 0; index < split.length; index += 1) {
    const share = split[index] ?? 0;
    if (!Number.isInteger(share) || share < WHOLE_PERCENT_BPS) {
      return "Each paid place needs at least 1%.";
    }
    if (share % WHOLE_PERCENT_BPS !== 0) {
      return "Use whole percentages for every paid place.";
    }
    if (index > 0 && share > (split[index - 1] ?? 0)) {
      return "Each place must pay the same as or less than the place above it.";
    }
    total += share;
  }
  return total === TOTAL_BPS ? null : "The paid places must add up to 100%.";
}

/**
 * English ordinal for any place. The teens are the exception the last digit
 * cannot see: 11th, 12th and 13th, against 21st, 22nd and 23rd.
 */
export function ordinal(place: number): string {
  const teen = place % 100;
  if (teen >= 11 && teen <= 13) return `${place}th`;
  switch (place % 10) {
    case 1:
      return `${place}st`;
    case 2:
      return `${place}nd`;
    case 3:
      return `${place}rd`;
    default:
      return `${place}th`;
  }
}

export interface PrizeShapeFields {
  winner_share_bps?: number | null;
  fixed_prize_split_bps?: readonly number[] | null;
  /**
   * Cents. A free league has no fee, so it has no entry-fee minimum to drop.
   * Omitted keeps the clause, for a caller such as the custom-league form whose
   * fee is always at least $1.
   */
  entry_fee?: number | null;
}

export function prizeShapeDescription(shape: PrizeShapeFields): string {
  const split = shape.fixed_prize_split_bps;
  if (!split || split.length === 0) {
    const share =
      typeof shape.winner_share_bps === "number" && shape.winner_share_bps > 0
        ? Math.min(Math.max(shape.winner_share_bps, 100), TOTAL_BPS)
        : 3_000;
    return `About ${share / 100}% of participants share the prize pool.`;
  }
  const place = (bps: number, index: number) =>
    `${ordinal(index + 1)} ${bps / 100}%`;
  // The default ladder pays each winner at least the entry fee unless ties make
  // that impossible (FloorBps in apps/api/pkg/distribution). A fixed split has
  // no such floor (docs/DECISIONS.md 2026-10-25, decision 3), and a player
  // would not guess that.
  const noFloor =
    shape.entry_fee != null && isFreeEntry(shape.entry_fee)
      ? ""
      : "There is no entry-fee minimum. ";
  const tail = `${noFloor}Tied players share their places, and filled places receive any unused share.`;
  // A split may pay up to 100 places. Listing them all turns one sentence into
  // a table nobody reads, so past a handful it states the ends and the count,
  // which is what a player judges a payout by.
  if (split.length <= LISTED_PLACES) {
    return `Fixed place weights: ${split.map(place).join(", ")}. ${tail}`;
  }
  const last = split[split.length - 1] ?? 0;
  return `Fixed place weights, ${split.length} places: ${split
    .slice(0, 2)
    .map(place)
    .join(", ")}, down to ${last / 100}% for ${ordinal(split.length)}. ${tail}`;
}
