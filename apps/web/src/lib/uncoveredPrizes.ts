/**
 * The leagues whose prize foil the player cleared in this tab.
 *
 * In memory on purpose: the foil is the moment, not a record. A reload that
 * shows it again costs one more scratch, and a stored latch would need a
 * key per account (invariant 1) for no gain.
 */
const uncovered = new Set<string>();

export function isPrizeUncovered(leagueId: string): boolean {
  return uncovered.has(leagueId);
}

export function markPrizeUncovered(leagueId: string): void {
  uncovered.add(leagueId);
}
