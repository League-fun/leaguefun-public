/**
 * The public landing pages' one decision: where the primary CTA sends a
 * visitor. The marketing home and the tutorial both end in a "Play now"
 * button, and the two must never disagree about where it goes.
 *
 * DOM-free and framework-free, like everything in this package.
 */

import type { League } from "./api/types.ts";
import { leagueGate } from "./eligibility.ts";
import { type LeagueSummary, sortLeagues, summarizeLeague } from "./leagues.ts";

/** Where the landing pages' primary CTA goes, and how. */
export interface LandingCta {
  to: "/leagues" | "/login";
  /**
   * Open the sign-in modal over the page first, and go to `to` once the
   * visitor is signed in. A link to /login would leave the page for a screen
   * whose only content is the button that opens the same modal.
   */
  signInFirst: boolean;
}

/**
 * `modalSignIn` is false on a build with no sign-in modal. There /login holds
 * the dev account picker, so the CTA links to it.
 */
export function landingCta({
  isAuthenticated,
  modalSignIn,
}: {
  isAuthenticated: boolean;
  modalSignIn: boolean;
}): LandingCta {
  if (isAuthenticated) return { to: "/leagues", signInFirst: false };
  if (modalSignIn) return { to: "/leagues", signInFirst: true };
  return { to: "/login", signInFirst: false };
}

/**
 * Where the app header's logo goes. A visitor's home is the marketing page. A
 * player's home is the dashboard: the pitch is for a product they already use
 * (docs/DECISIONS.md, 2026-12-09).
 */
export function appHomePath({
  isAuthenticated,
}: {
  isAuthenticated: boolean;
}): "/" | "/leagues" {
  return isAuthenticated ? "/leagues" : "/";
}

/** The leagues the marketing home shows. */
export interface LandingLeagues {
  /** The hero card and the "Open now" line. Null when nothing is joinable. */
  featured: LeagueSummary | null;
  /** The "Pick your league" row, the featured league first. */
  cards: LeagueSummary[];
}

const LANDING_CARD_COUNT = 4;

/**
 * A visitor cannot enter a private league without its code, and a cancelled
 * league has nothing to offer, so neither is shown. The featured league is the
 * joinable one with the largest prize pool; ties keep `sortLeagues` order.
 * A Discord or XP gate excludes a league from the featured pick: the hero
 * promises a league any visitor can enter, and a new player has no XP.
 */
export function landingLeagues(
  leagues: readonly League[],
  nowMs: number,
): LandingLeagues {
  const shown = sortLeagues(leagues, nowMs)
    .map((league) => summarizeLeague(league, nowMs))
    .filter((summary) => !summary.isCustom && summary.phase !== "cancelled");

  let featured: LeagueSummary | null = null;
  for (const summary of shown) {
    if (!summary.canJoin || leagueGate(summary.league)) continue;
    if (!featured || summary.prizePool > featured.prizePool) featured = summary;
  }

  const rest = shown.filter((summary) => summary !== featured);
  const cards = (featured ? [featured, ...rest] : rest).slice(
    0,
    LANDING_CARD_COUNT,
  );
  return { featured, cards };
}
