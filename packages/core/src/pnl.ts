import {
  type League,
  type LeagueLeaderboardEntry,
  shortCoinsOf,
} from "./api/types.ts";
import {
  atomicFromCents,
  isFreeEntry,
  parseAtomicOr0,
  USDC_ONE,
} from "./money.ts";

/**
 * The share-PnL card — what a player's own finished-league row becomes when
 * they tap "Share" on the profile. The arithmetic and the art-tier pick live
 * here (not in the component) so the web canvas renderer and a future Expo
 * surface draw the same card from the same numbers, per invariant 5.
 */

/**
 * Which background art the card uses — the four Figma frames, picked off the
 * WIN, not the raw payout: a $12 return on a $5 entry is a bigger win than
 * the same $12 on a $100 entry, and the art should say so. `none` (no net
 * gain), `win` (up to +50% net), `good` (+51% to +200% net), `high` (+201%
 * net and up).
 */
export type PnlTier = "none" | "win" | "good" | "high";

/**
 * A free entry has no stake to express a return on — `roiPercent` is `null`
 * — so it falls back to the raw payout in dollars at $50 / $100 / $250
 * breakpoints. Highest tier first — the first threshold
 * `totalPrizeAtomic` clears wins.
 */
const DOLLAR_TIER_THRESHOLDS: readonly { tier: PnlTier; min: bigint }[] = [
  { tier: "high", min: 250n * USDC_ONE },
  { tier: "good", min: 100n * USDC_ONE },
  { tier: "win", min: 50n * USDC_ONE },
  { tier: "none", min: 0n },
];

/** Tier thresholds use net return, while the card reports 100 as break-even. */
function netRoiPercent(grossRoiPercent: number): number {
  return grossRoiPercent - 100;
}

export function pnlTier(
  roiPercent: number | null,
  totalPrizeAtomic: bigint,
): PnlTier {
  if (roiPercent === null) {
    const hit = DOLLAR_TIER_THRESHOLDS.find(
      ({ min }) => totalPrizeAtomic >= min,
    );
    return hit?.tier ?? "none";
  }
  // A non-finite ROI (NaN, ±Infinity) has no ordering against the
  // breakpoints — every `<=` below is false for NaN, which would otherwise
  // fall through to "high" for garbage input. Treat it as no win.
  if (!Number.isFinite(roiPercent)) return "none";
  const net = netRoiPercent(roiPercent);
  if (net <= 0) return "none";
  if (net <= 50) return "win";
  if (net <= 200) return "good";
  return "high";
}

export interface SharePnLCardInput {
  league: Pick<League, "name" | "end_time" | "participant_count" | "entry_fee">;
  /**
   * This viewer's row on the league's (finalized) standings. `null`/`undefined`
   * means there is nothing of theirs to share — the row hasn't loaded, or they
   * have no standings entry.
   */
  entry:
    | Pick<
        LeagueLeaderboardEntry,
        | "rank"
        | "lp"
        | "expected_payout_usdt"
        | "captain"
        | "players"
        | "short_coins"
      >
    | null
    | undefined;
}

export interface SharePnLCard {
  leagueName: string;
  /** ISO end time — the renderer formats this at its own edge. */
  endedIso: string;
  players: number;
  rank: number;
  /**
   * Captain first, then starters, empty slots dropped (not padded) — the
   * renderer draws however many the roster actually has, up to its own cap.
   */
  teamCoinIds: string[];
  /**
   * Which of `teamCoinIds` ran Down. A set of ids rather than a parallel
   * array: the renderer caps the roster at five, and a parallel array would
   * have to be sliced in step with it.
   */
  teamShortCoinIds: string[];
  /** Signed per-league LP, exactly as the standings row carries it. */
  pointsEarned: number;
  /** Atomic USDC. Format at the UI edge — never here (invariant 2). */
  totalPrizeAtomic: bigint;
  /**
   * Payout as a percent of the entry fee paid (e.g. a $5 entry returning
   * $12.20 is `244`, not the net-profit `144`) — the card shows what came
   * back for the stake, not the margin over it. `null` for a free entry: with
   * no stake, a percent has no denominator.
   */
  roiPercent: number | null;
  tier: PnlTier;
}

/** Builds the card, or `null` when there is no standings row to share. */
export function buildSharePnLCard(
  input: SharePnLCardInput,
): SharePnLCard | null {
  const { league, entry } = input;
  if (!entry) return null;

  // parseAtomicOr0 accepts a leading "-" (it's the general atomic-string
  // parser), but a payout is never actually negative — clamp defensively so
  // a malformed wire value can't paint the card with negative "earnings".
  const parsedPayout = parseAtomicOr0(entry.expected_payout_usdt);
  const totalPrizeAtomic = parsedPayout > 0n ? parsedPayout : 0n;
  const teamCoinIds = [entry.captain, ...entry.players].filter(
    (id) => id.length > 0,
  );
  // Narrowed to the roster the card draws, so a wider set cannot mark a coin
  // the card never shows.
  const onTeam = new Set(teamCoinIds);
  const teamShortCoinIds = shortCoinsOf(entry).filter((id) => onTeam.has(id));
  const entryFeeAtomic = atomicFromCents(league.entry_fee);
  const roiPercent = isFreeEntry(league.entry_fee)
    ? null
    : (Number(totalPrizeAtomic) / Number(entryFeeAtomic)) * 100;

  return {
    leagueName: league.name,
    endedIso: league.end_time,
    players: league.participant_count,
    rank: entry.rank,
    teamCoinIds,
    teamShortCoinIds,
    pointsEarned: entry.lp,
    totalPrizeAtomic,
    roiPercent,
    tier: pnlTier(roiPercent, totalPrizeAtomic),
  };
}

/**
 * `leaguefun-pnl-<slug>.png` — the download/share filename: lowercase,
 * non-alphanumeric runs collapsed to one hyphen, leading/trailing hyphens
 * trimmed, "league" when nothing survives.
 */
export function sharePnlFilename(leagueName: string): string {
  const slug =
    leagueName
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "league";
  return `leaguefun-pnl-${slug}.png`;
}
