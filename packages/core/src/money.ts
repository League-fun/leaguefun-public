/**
 * The money boundary.
 *
 * Invariant 2 says money is atomic USDC (6 decimals) end to end. The API does
 * NOT hold up its end of that bargain: `league.entry_fee`,
 * `league.sponsor_amount_usdt` and `user.total_volume` arrive as **cents**
 * (2-decimal minor units, a Go `uint`), while every `*_usdt` / `price` /
 * `amount` field arrives as an atomic-unit decimal string.
 *
 * This module is the single place those wire encodings become atomic bigints.
 * Convert at the client edge, keep bigints internally, format once at the UI
 * edge with `format.ts`. Nothing downstream should ever see cents again.
 *
 * The cents→atomic formula mirrors the backend's `entryFeeToTokenAmount`
 * (apps/api/api/handlers/leagues.go) exactly: `cents * 10^decimals / 100`.
 * Getting this wrong means approving the wrong USDC allowance and a reverted
 * join, so it is unit-tested against the backend's own examples.
 */

/** USDC has 6 decimals on Base. The payment token is USDC everywhere. */
export const USDC_DECIMALS = 6;

/** 1.00 USDC in atomic units. */
export const USDC_ONE = 1_000_000n;

/** Atomic units per cent: 10^6 / 100. */
const ATOMIC_PER_CENT = 10_000n;

/**
 * Cents (the `entry_fee` / `sponsor_amount_usdt` / `total_volume` wire scale)
 * → atomic USDC. `atomicFromCents(500)` → `5_000_000n` (5.00 USDC).
 */
export function atomicFromCents(cents: number | bigint): bigint {
  const value = typeof cents === "number" ? BigInt(Math.trunc(cents)) : cents;
  return value * ATOMIC_PER_CENT;
}

/** Inverse of {@link atomicFromCents}, truncating sub-cent dust. */
export function centsFromAtomic(atomic: bigint): bigint {
  return atomic / ATOMIC_PER_CENT;
}

/**
 * Parse an atomic-unit decimal string (`"5000000"`) from the API into a
 * bigint. Returns null rather than throwing on garbage — these strings come
 * from the network and a malformed one should degrade a card, not crash a
 * render.
 */
export function parseAtomic(value: string | null | undefined): bigint | null {
  if (value == null) return null;
  const trimmed = value.trim();
  if (!/^-?\d+$/.test(trimmed)) return null;
  return BigInt(trimmed);
}

/**
 * Parse decimal USDC text (`"12.5"`, as the card provider sends it) into
 * atomic units. Returns null for any other notation or more than 6 decimals.
 */
export function parseUsdcDecimal(value: string): bigint | null {
  return parseDecimalAtomic(value, USDC_DECIMALS, USDC_ONE * 10n ** 18n - 1n);
}

/** The largest value a Solana `u64` instruction argument holds. */
export const U64_MAX = 2n ** 64n - 1n;

/**
 * Parse decimal text into atomic units at `decimals` places. Returns null for
 * any other notation, for more decimals than the unit has, and above `max`,
 * so an encoder never receives a value its type cannot hold.
 */
export function parseDecimalAtomic(
  value: string,
  decimals: number,
  max: bigint = 2n ** 256n - 1n,
): bigint | null {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) return null;
  const match = /^(0|[1-9]\d*)(?:\.(\d+))?$/.exec(value);
  if (!match || (match[2]?.length ?? 0) > decimals) return null;
  const [, whole = "0", fraction = ""] = match;
  const atomic =
    BigInt(whole) * 10n ** BigInt(decimals) +
    BigInt(fraction.padEnd(decimals, "0") || "0");
  return atomic > max ? null : atomic;
}

/** {@link parseAtomic} with a 0n fallback, for display paths that can't fail. */
export function parseAtomicOr0(value: string | null | undefined): bigint {
  return parseAtomic(value) ?? 0n;
}

/** A league whose entry fee is zero — free to enter. */
export function isFreeEntry(entryFeeCents: number): boolean {
  return entryFeeCents <= 0;
}

/**
 * The entry-fee estimate of the headline prize pool, in atomic USDC.
 *
 * This is the FALLBACK, not the source: `summarizeLeague` prefers the
 * authoritative `prize_pool` the API carries and calls this only when that
 * field is `"0"` or malformed. It still nets the fee, because a fallback
 * that sums gross would overstate every league it covers.
 *
 * On-chain the pool is `sponsor seed + Σ net entry-fee contributions`:
 * `applyLeague` forwards 5% of every entry fee to the fee recipient
 * immediately and only `prizeAmount` (95%) reaches `prizepool`, so a card
 * that sums gross fees overstates every paid league by design. The sponsor
 * seed stays whole — `sponsorLeague` takes no fee.
 *
 * Each net contribution can carry sub-cent dust (a $2.50 fee nets $2.375),
 * so callers must display the pool with `formatUsdcRounded`, not `formatUsdc`.
 * Every wire field is clamped: a malformed one degrades the card, never the
 * render.
 */
export function estimatePrizePool(league: {
  entry_fee: number;
  sponsor_amount_usdt: number;
  participant_count: number;
}): bigint {
  const contributions =
    netContribution(atomicFromCents(clampCents(league.entry_fee))) *
    BigInt(clampCount(league.participant_count));
  return (
    atomicFromCents(clampCents(league.sponsor_amount_usdt)) + contributions
  );
}

/**
 * A cents wire field that cannot be trusted: non-finite becomes 0, negatives
 * clamp to 0, fractions truncate. Display paths call this so one malformed
 * column degrades a card instead of throwing out of `BigInt()` mid-render.
 */
export function clampCents(cents: number): number {
  if (!Number.isFinite(cents)) return 0;
  return Math.max(0, Math.trunc(cents));
}

/** The same guard for a participant count. */
export function clampCount(count: number): number {
  if (!Number.isFinite(count)) return 0;
  return Math.max(0, Math.trunc(count));
}

/** Basis points → a 0..1 fraction, for referral splits and payout shares. */
export function fractionFromBps(bps: number): number {
  return bps / 10_000;
}

/** Apply a basis-point share to an atomic amount, truncating like Solidity. */
export function applyBps(atomic: bigint, bps: number): bigint {
  return (atomic * BigInt(Math.trunc(bps))) / 10_000n;
}

/**
 * The entry-fee split as percents, derived from `OWNER_FEE_BPS` so
 * user-facing copy cannot drift from the contract: `pooled` reaches the
 * on-chain pool, `kept` is the platform's cut. The conformance pin fails
 * first if the contract moves.
 */
export function entryFeeSplitPercents(): { pooled: number; kept: number } {
  const kept = OWNER_FEE_BPS / 100;
  return { pooled: 100 - kept, kept };
}

/**
 * Mirrors `Gateway.sol`'s hardcoded 5% owner fee (`OWNER_FEE_BPS`) on
 * `applyLeague`. Module-private: one use only. Pinned against the contract
 * by `money.conformance.test.ts`, which fails when either side drifts.
 */
const OWNER_FEE_BPS = 500;

/**
 * One entry fee as it lands in the on-chain pool: `received - ownerFee`.
 * The fee leg runs through `applyBps`, so the truncation lives in one
 * place; the subtraction preserves Solidity's exact shape (`prizeAmount =
 * received - ownerFee`), which `received * 9500 / 10000` does not match on
 * dust amounts. Entry fees are whole cents, so the fee is always exact.
 */
function netContribution(feeAtomic: bigint): bigint {
  return feeAtomic - applyBps(feeAtomic, OWNER_FEE_BPS);
}
