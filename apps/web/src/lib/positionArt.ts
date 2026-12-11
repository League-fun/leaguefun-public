/**
 * Resolves a rank to its position pill artwork (`public/position/`): gold,
 * silver and bronze for the podium, one shared plate for everyone else.
 *
 * Like `cryptoIcon.ts` and `playerMascot.ts`, this only resolves a path, so a
 * caller that cannot use the image still has a rank number to print. Text is
 * dark over the podium plates and white over the plain one, and
 * `isPodiumRank` is what a component branches its token colour on, so the rule
 * lives here instead of being re-derived per surface.
 */

/** Ranks 1–3 get their own plate and dark text over it. */
export function isPodiumRank(rank: number): boolean {
  return Number.isInteger(rank) && rank >= 1 && rank <= 3;
}

/**
 * `/position/...` — served from `apps/web/public/position/`. Every rank
 * resolves to something: a rank outside the podium, including a 0 or a
 * fraction the API should never send, gets the shared plate rather than
 * `null`, because one plateless row among plated ones reads as a bug.
 */
export function positionArtUrl(rank: number): string {
  if (!isPodiumRank(rank)) return "/position/other_position.png";
  return `/position/${rank}_position.png`;
}
