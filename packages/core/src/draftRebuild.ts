import { DRAFT_PLAYER_SLOTS, type DraftState, draftCoinIds } from "./draft.ts";

/**
 * Measures how often a player empties a full team by hand. "Best 24h" and
 * "Worst 24h" build a team only on an empty team, so removing every pick is
 * the only way to auto-pick again. The count is a proxy for wanting a "Clear
 * team" control (docs/DECISIONS.md, 2026-09-25).
 */

/** What the detector remembers between two draft changes. */
export interface RebuildWatch {
  /** The team reached a full set of starters and no coin was added since. */
  readonly wasFull: boolean;
  /** Removals since the last change that added a coin. */
  readonly removals: number;
}

export const initialRebuildWatch: RebuildWatch = {
  wasFull: false,
  removals: 0,
};

export type RebuildSignal =
  | { readonly kind: "team_completed" }
  | { readonly kind: "team_emptied_by_hand"; readonly removals: number };

export interface RebuildObservation {
  readonly watch: RebuildWatch;
  readonly signal: RebuildSignal | null;
}

/** The captain and the four starters. The bench is PRO only, so it is ignored. */
function startersFull(state: DraftState): boolean {
  return state.captain !== null && state.players.length >= DRAFT_PLAYER_SLOTS;
}

/**
 * Feed every change of the draft to this function, in order.
 *
 * - A change that keeps the same coins (a direction or a role) is ignored, so
 *   it does not reset a count in progress.
 * - A change that only removes coins adds to the count.
 * - Any other change (a coin added or replaced) restarts the count.
 *
 * A team completes when an added coin makes the starters full and the watch
 * was not full. Removing a starter and adding it back, or filling the bench, is
 * not a new team. Adding a coin while below full clears `wasFull`, so filling
 * the team again after that is a new team.
 */
export function observeDraftChange(
  watch: RebuildWatch,
  previous: DraftState,
  next: DraftState,
): RebuildObservation {
  const before = new Set(draftCoinIds(previous));
  const after = new Set(draftCoinIds(next));
  const unchanged =
    before.size === after.size && [...after].every(before.has, before);
  if (unchanged) return { watch, signal: null };

  const onlyRemoved =
    after.size < before.size && [...after].every(before.has, before);
  if (!onlyRemoved) {
    const full = startersFull(next);
    return {
      watch: { wasFull: full, removals: 0 },
      signal: full && !watch.wasFull ? { kind: "team_completed" } : null,
    };
  }

  const removals = watch.removals + (before.size - after.size);
  if (after.size === 0) {
    return {
      watch: initialRebuildWatch,
      signal: watch.wasFull ? { kind: "team_emptied_by_hand", removals } : null,
    };
  }
  return { watch: { wasFull: watch.wasFull, removals }, signal: null };
}
