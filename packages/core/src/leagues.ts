import type { League } from "./api/types.ts";
import { leagueGate } from "./eligibility.ts";
import {
  atomicFromCents,
  clampCents,
  estimatePrizePool,
  isFreeEntry,
  parseAtomic,
} from "./money.ts";

/**
 * League domain logic. Components render; this decides.
 *
 * The API sends four timestamps and no status field, so "is this league open?"
 * is a client-side derivation. It lives here so every surface answers it the
 * same way.
 */

export type LeaguePhase =
  /** Enrollment has not opened yet. */
  | "upcoming"
  /** Enrollment is open. This is the only phase a player can join in. */
  | "enrolling"
  /** Enrollment closed, matches running. */
  | "active"
  /** Finished; rewards may or may not be distributed yet. */
  | "completed"
  /** Cancelled on its chain (refund rule: docs/DECISIONS.md, 2026-11-18). */
  | "cancelled";

export function leaguePhase(league: League, nowMs: number): LeaguePhase {
  if (league.cancelled_at) return "cancelled";
  const enrollmentStart = Date.parse(league.enrollment_start);
  const enrollmentEnd = Date.parse(league.enrollment_end);
  const endTime = Date.parse(league.end_time);

  if (nowMs >= endTime) return "completed";
  if (nowMs >= enrollmentEnd) return "active";
  if (nowMs >= enrollmentStart) return "enrolling";
  return "upcoming";
}

/**
 * Can the current player join this league right now? Mirrors the backend's
 * gate in `HandleJoinLeague`, the enrollment window plus the already-joined
 * check, so the button state and the API cannot disagree.
 */
export function canJoin(league: League, nowMs: number): boolean {
  return !league.joined && leaguePhase(league, nowMs) === "enrolling";
}

/**
 * The instant a phase-appropriate countdown ticks toward, or null.
 *
 * `upcoming` and `enrolling` share the label "Starts in": the league has not
 * started either way. The targets stay distinct,
 * `enrollment_start` and `enrollment_end`.
 */
export function countdownTarget(
  league: League,
  nowMs: number,
): { label: string; iso: string } | null {
  switch (leaguePhase(league, nowMs)) {
    case "upcoming":
      return { label: "Starts in", iso: league.enrollment_start };
    case "enrolling":
      return { label: "Starts in", iso: league.enrollment_end };
    case "active":
      return { label: "Ends in", iso: league.end_time };
    case "completed":
    case "cancelled":
      return null;
  }
}

/** A league is "custom" (private, code-gated, no XP) iff it has an entry code. */
export function isCustomLeague(league: League): boolean {
  return league.entry_code !== null || league.league_type === "custom";
}

/**
 * Everything a league card needs, computed once. Money comes out as atomic
 * bigints: the card formats, it does not convert.
 */
export interface LeagueSummary {
  league: League;
  phase: LeaguePhase;
  /** Atomic USDC. */
  entryFee: bigint;
  /** Atomic USDC. The on-chain pool when the API carries it, else the net estimate. */
  prizePool: bigint;
  /** Atomic USDC. Non-zero only for sponsored leagues. */
  sponsorAmount: bigint;
  isFree: boolean;
  isSponsored: boolean;
  isCustom: boolean;
  canJoin: boolean;
  countdown: { label: string; iso: string } | null;
}

/**
 * The tones a league badge can carry.
 *
 * A string union rather than an import of @leaguefun/ui's `BadgeTone`, because
 * core must run under Expo and cannot depend on the web UI package. The four
 * names are a subset of that type, so `<Badge tone={badge.tone}>` typechecks.
 */
export type LeagueBadgeTone = "success" | "accent" | "brand" | "neutral";

export interface LeagueBadge {
  label: string;
  tone: LeagueBadgeTone;
  /** The live dot, on a league that is running right now. */
  dot?: boolean;
}

/**
 * The one pill a league wears: state first, then what makes it special.
 *
 * The ladder is exclusive and its order is the meaning. A joined league says
 * "Joined" even when it is also free, because a player needs to know where
 * they stand. Everything below the first match is legible elsewhere on the
 * surfaces that render this pill.
 *
 * Returns null for an ordinary paid league that has not started: the card
 * draws no banner and the countdown beneath it answers the question.
 */
export function leagueBadge(
  summary: LeagueSummary,
  /**
   * Whether this viewer is in the league. Defaults to the payload's own flag,
   * which is what a grid card wants.
   *
   * It is separable because `league.joined` is trustworthy only for a
   * signed-in viewer, and the leagues query is invalidated rather than removed
   * on sign-out, so the previous session's payload stays renderable while a
   * fresh one loads. Without the override, a player who signs out on a league
   * page sees a "Joined" pill until the refetch lands.
   */
  viewerJoined: boolean = summary.league.joined,
): LeagueBadge | null {
  const { phase } = summary;

  if (phase === "cancelled") return { label: "Cancelled", tone: "neutral" };
  if (viewerJoined) return { label: "Joined", tone: "success" };
  if (phase === "completed") return { label: "Completed", tone: "accent" };
  if (summary.isSponsored) return { label: "Sponsored", tone: "brand" };
  if (summary.isFree) return { label: "Free entry", tone: "accent" };
  if (summary.isCustom) return { label: "Private", tone: "neutral" };
  if (phase === "active") return { label: "Live", tone: "accent", dot: true };
  return null;
}

/**
 * A league's phase as a badge: the label, its tone, and the live dot.
 *
 * This serves the surfaces `leagueBadge` cannot. It names the league's state,
 * where the badge names what is interesting to this viewer. A profile lists
 * leagues the viewer joined, so the badge ladder would answer "Joined" for
 * every row and say nothing about which are still running.
 *
 * It returns a whole `LeagueBadge` rather than a bare string, so the two
 * functions share one shape (invariant 6) and the tone is not a ternary in a
 * component (invariant 5).
 *
 * The labels for `active` and `completed` must match `leagueBadge`, which is
 * where the two functions overlap; a test below covers both. `upcoming` and
 * `enrolling` stay distinct even though `groupLeagues` files both under one
 * section, because collapsing them is that grouping's call.
 *
 * Exhaustive over `LeaguePhase` with no default, so a new phase fails the
 * build here rather than shipping a blank chip.
 */
export function leaguePhaseBadge(phase: LeaguePhase): LeagueBadge {
  switch (phase) {
    case "upcoming":
      return { label: "Upcoming", tone: "neutral" };
    case "enrolling":
      return { label: "Enrolling", tone: "neutral" };
    case "active":
      return { label: "Live", tone: "accent", dot: true };
    case "completed":
      return { label: "Completed", tone: "accent" };
    case "cancelled":
      return { label: "Cancelled", tone: "neutral" };
  }
}

/**
 * Why a league cannot be joined right now, in the words a player reads.
 *
 * `leagueBadge` answers what is interesting about a league; this answers why
 * there is no button. A surface usually needs both, because the pill can be
 * null while the CTA slot still has to say something. One answer for every
 * surface (invariant 6).
 *
 * Returns null while a league is joinable: the caller has a real CTA to draw.
 */
export function leagueUnavailableReason(summary: LeagueSummary): string | null {
  if (summary.canJoin) return null;
  switch (summary.phase) {
    case "upcoming":
      return "Not open yet";
    case "enrolling":
      // Enrollment is open but this viewer still cannot join: a full league,
      // or a private one they have no code for.
      return "Not open to you";
    case "active":
      return "Enrollment closed";
    case "completed":
      return "League finished";
    case "cancelled":
      return "League cancelled";
  }
}

/**
 * The pool the contract actually holds, when the API carries it. `"0"` and
 * garbage both fall back to the estimate: an empty pool is exactly what the
 * estimate computes, and a row that predates the column has nothing better.
 * This is the `payoutPreview` rule, in the same order.
 */
function authoritativePrizePool(league: League): bigint | null {
  const pool = parseAtomic(league.prize_pool);
  if (pool === null || pool <= 0n) return null;
  return pool;
}

export function summarizeLeague(league: League, nowMs: number): LeagueSummary {
  return {
    league,
    phase: leaguePhase(league, nowMs),
    entryFee: atomicFromCents(clampCents(league.entry_fee)),
    prizePool: authoritativePrizePool(league) ?? estimatePrizePool(league),
    sponsorAmount: atomicFromCents(clampCents(league.sponsor_amount_usdt)),
    isFree: isFreeEntry(league.entry_fee),
    isSponsored: league.sponsor_amount_usdt > 0,
    isCustom: isCustomLeague(league),
    canJoin: canJoin(league, nowMs),
    countdown: countdownTarget(league, nowMs),
  };
}

/** Phase ordering for the default sort: actionable first, dead last. */
const PHASE_RANK: Record<LeaguePhase, number> = {
  enrolling: 0,
  upcoming: 1,
  active: 2,
  completed: 3,
  cancelled: 4,
};

/**
 * The dashboard's default ordering: leagues you can act on first, then by
 * whichever deadline is nearest. Completed leagues sort newest-first, because
 * an old finished league is the least interesting thing on the page.
 */
export function sortLeagues(
  leagues: readonly League[],
  nowMs: number,
): League[] {
  return [...leagues].sort((a, b) => {
    const phaseA = leaguePhase(a, nowMs);
    const phaseB = leaguePhase(b, nowMs);
    if (PHASE_RANK[phaseA] !== PHASE_RANK[phaseB]) {
      return PHASE_RANK[phaseA] - PHASE_RANK[phaseB];
    }
    if (phaseA === "completed") {
      return Date.parse(b.end_time) - Date.parse(a.end_time);
    }
    const targetA = countdownTarget(a, nowMs);
    const targetB = countdownTarget(b, nowMs);
    if (targetA && targetB) {
      return Date.parse(targetA.iso) - Date.parse(targetB.iso);
    }
    return 0;
  });
}

/**
 * The dashboard's information architecture (Figma 120:16): every category is
 * stacked and always visible, so there is no selected filter. The pills above
 * the sections are scroll-to anchors. This groups once, in sorted order, for
 * the page to render as-is.
 *
 * Custom wins the section a league appears in: a private, code-gated league is
 * grouped by what it is, not by its phase. A running custom league goes under
 * Custom only, so it never renders twice.
 */
export interface LeagueGroups {
  /** Enrollment closed, matches running. The Figma "ACTIVE LEAGUES" carousel. */
  active: LeagueSummary[];
  /** Not yet running, open for enrollment or not. "UPCOMING LEAGUES". */
  upcoming: LeagueSummary[];
  /** Private and code-gated, not yet finished. "CUSTOM LEAGUES". */
  custom: LeagueSummary[];
  /**
   * Finished leagues the player joined. Absent from the Figma frame and from
   * the pill row, but dropping it leaves "Reveal winners" with no way in.
   */
  completed: LeagueSummary[];
}

export function groupLeagues(
  leagues: readonly League[],
  nowMs: number,
): LeagueGroups {
  const groups: LeagueGroups = {
    active: [],
    upcoming: [],
    custom: [],
    completed: [],
  };
  for (const league of sortLeagues(leagues, nowMs)) {
    const summary = summarizeLeague(league, nowMs);
    if (summary.isCustom) {
      if (summary.phase === "completed" || summary.phase === "cancelled") {
        if (league.joined) groups.completed.push(summary);
      } else {
        groups.custom.push(summary);
      }
      continue;
    }
    switch (summary.phase) {
      case "active":
        groups.active.push(summary);
        break;
      case "enrolling":
      case "upcoming":
        groups.upcoming.push(summary);
        break;
      case "completed":
        if (league.joined) groups.completed.push(summary);
        break;
      case "cancelled":
        if (league.joined) groups.completed.push(summary);
        break;
    }
  }
  groups.active = joinedFirst(groups.active);
  return groups;
}

/** The leagues the player joined first; each part keeps its order. */
function joinedFirst(summaries: LeagueSummary[]): LeagueSummary[] {
  return [
    ...summaries.filter((summary) => summary.league.joined),
    ...summaries.filter((summary) => !summary.league.joined),
  ];
}

/**
 * The league the dashboard's hero promotes, or null.
 *
 * A league the viewer can join now. A league with no gate comes first: the
 * hero's button goes to the draft, and a gated league shows a new player a
 * refusal there. Then a sponsored league, the offer with no cost to the
 * player. `upcoming` is sorted by deadline, so the fallback is the league
 * that closes soonest.
 */
export function featuredLeague(groups: LeagueGroups): LeagueSummary | null {
  const open = groups.upcoming.filter((summary) => summary.canJoin);
  const ungated = open.filter((summary) => leagueGate(summary.league) === null);
  const pool = ungated.length > 0 ? ungated : open;
  return pool.find((summary) => summary.isSponsored) ?? pool[0] ?? null;
}

export type LeagueTypeLabel = "Sponsored" | "Private" | "Public";

/** The league's kind, for the tag every league surface carries. */
export function leagueTypeLabel(summary: LeagueSummary): LeagueTypeLabel {
  if (summary.isCustom) return "Private";
  if (summary.isSponsored) return "Sponsored";
  return "Public";
}

/**
 * A league whose only prize is XP: free, public, not sponsored, and holding
 * no pool. A free league pays XP at x1.0 (`docs/WHITEPAPER.md` section 2.4),
 * and a private league pays none. The pool check keeps "XP" off a league
 * whose pool the sponsor amount understates, such as a sub-cent sponsorship.
 */
export function isXpOnlyLeague(summary: LeagueSummary): boolean {
  return (
    summary.isFree &&
    !summary.isSponsored &&
    !summary.isCustom &&
    summary.prizePool === 0n
  );
}

/**
 * The prize row a league surface shows: "Prize: XP" for an XP-only league,
 * because "$0" reads as a league that pays nothing (`docs/DECISIONS.md`,
 * 2026-11-27). Otherwise the surface's own label over the pool.
 */
export function leaguePrize(
  summary: LeagueSummary,
  moneyLabel: string,
  format: (atomic: bigint) => string,
): { label: string; value: string } {
  if (isXpOnlyLeague(summary)) return { label: "Prize", value: "XP" };
  return { label: moneyLabel, value: format(summary.prizePool) };
}

/**
 * The completed leagues the dashboard still shows.
 *
 * A finished league drops off the grid once the player has revealed it, so the
 * dashboard keeps showing what they can still act on. `league.revealed` comes
 * from the API, so the rule holds on every device. The exception is money:
 * an unclaimed prize keeps its card, because the grid is the only surface
 * where the claim button sits next to the league it belongs to.
 *
 * `unclaimedPrizeIds` is `null` while the reward list is unknown — still
 * loading, or the request failed. Nothing is hidden then. Hiding on an
 * incomplete answer is how a revealed league takes an unclaimed prize with it.
 *
 * `keep` holds the leagues this page view has already shown. The card itself
 * counts as the reveal (`docs/DECISIONS.md`, 2026-12-01), so without it a lost
 * league would vanish under the player's eyes the moment its rank painted.
 * It leaves on the next visit instead.
 */
export function visibleCompletedLeagues(
  completed: readonly LeagueSummary[],
  unclaimedPrizeIds: ReadonlySet<string> | null,
  keep: ReadonlySet<string> = new Set(),
): LeagueSummary[] {
  if (unclaimedPrizeIds === null) return [...completed];
  return completed.filter(
    ({ league }) =>
      !league.revealed ||
      unclaimedPrizeIds.has(league.id) ||
      keep.has(league.id),
  );
}
