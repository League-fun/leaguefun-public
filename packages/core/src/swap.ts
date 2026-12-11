import type {
  League,
  SwapTeamRequest,
  TeamParticipation,
} from "./api/types.ts";

/**
 * Mid-league team editing: reserve swaps and captain switches.
 *
 * The backend's `HandleSwapTeam` accepts any PERMUTATION of the coins already
 * on the team: the new (captain, players, reserves) must use exactly the same
 * coin set, with the same reserve count, before the league ends. This module
 * mirrors that gate so the UI and the API can never disagree about whether an
 * edit is submittable — the same contract `draft.ts` keeps with
 * `HandleJoinLeague`.
 *
 * One move serves every edit: a swap of two slot values, like v1's Edit team
 * drag and drop. A reserve swap and a captain switch are the same operation on
 * different slot kinds, so there is one builder and not two. Each changed
 * active slot re-baselines at the confirm moment, so the copy must say so
 * before confirm.
 *
 * DOM-free and framework-free, like everything in this package.
 */

/**
 * Why a swap is unavailable, or null when it is. One reason per gate the
 * backend actually enforces, in the order `HandleSwapTeam` applies them —
 * which is the order below, taken from the handler rather than from what reads
 * naturally:
 *
 *  - `league_ended` — `now.After(league.EndTime)` → 400 "League has ended".
 *    FIRST, because the handler tests it inline (participation.go:379) before
 *    it ever opens the participant row. Note also that the window OPENS
 *    immediately: there is no start-time gate, so a pre-kickoff shuffle is
 *    legal.
 *  - `not_participating` — the 404 "Not participating in this league" comes
 *    out of `UpdateTeamAtomic` (participation.go:390+), i.e. strictly after
 *    the end-time check. A non-participant looking at a finished league is
 *    told the league is over, which is what the API would say too.
 *  - `no_bench` — the handler requires the reserve count to MATCH the current
 *    team's, so a benchless team has no legal RESERVE swap to send. A captain
 *    switch stays legal without a bench; see `editAvailability`. Reserves
 *    are all-or-nothing at draft time (see `reservePolicy`), which means an
 *    empty bench is a regime that never granted one, not one already spent.
 */
export type SwapUnavailableReason =
  | "league_ended"
  | "not_participating"
  | "no_bench";

export interface SwapAvailability {
  canSwap: boolean;
  reason: SwapUnavailableReason | null;
}

/**
 * Whether the swap affordance should exist for this team in this league, AND
 * why not when it should not.
 *
 * The reason is the point: a bench the player paid PRO for, with a swap button
 * that silently vanishes the moment the league ends, teaches them the feature
 * is broken. The UI says which gate closed.
 */
export function swapAvailability(
  team: Pick<TeamParticipation, "reserves"> | null | undefined,
  league: Pick<League, "end_time">,
  nowMs: number,
): SwapAvailability {
  // `>`, not `>=`: the handler's gate is `now.After(league.EndTime)`, which is
  // strictly greater, so a swap landing exactly ON end_time is accepted. A
  // UI that closed the window one instant early would refuse a request the
  // API would have honoured.
  if (nowMs > Date.parse(league.end_time)) {
    return { canSwap: false, reason: "league_ended" };
  }
  if (!team) return { canSwap: false, reason: "not_participating" };
  if ((team.reserves ?? []).length === 0) {
    return { canSwap: false, reason: "no_bench" };
  }
  return { canSwap: true, reason: null };
}

/** The boolean half of `swapAvailability`, for call sites with no copy to show. */
export function canSwapTeam(
  team: Pick<TeamParticipation, "reserves"> | null | undefined,
  league: Pick<League, "end_time">,
  nowMs: number,
): boolean {
  return swapAvailability(team, league, nowMs).canSwap;
}

export type EditUnavailableReason = "league_ended" | "not_participating";

export interface EditAvailability {
  canEdit: boolean;
  reason: EditUnavailableReason | null;
}

/**
 * Whether edit mode opens. Same gates as `swapAvailability` minus the bench:
 * a captain switch needs no reserves, so a benchless team still has a legal
 * permutation to send.
 */
export function editAvailability(
  team: Pick<TeamParticipation, "reserves"> | null | undefined,
  league: Pick<League, "end_time">,
  nowMs: number,
): EditAvailability {
  if (nowMs > Date.parse(league.end_time)) {
    return { canEdit: false, reason: "league_ended" };
  }
  if (!team) return { canEdit: false, reason: "not_participating" };
  return { canEdit: true, reason: null };
}

/** The boolean half of `editAvailability`, for call sites with no copy to show. */
export function canEditTeam(
  team: Pick<TeamParticipation, "reserves"> | null | undefined,
  league: Pick<League, "end_time">,
  nowMs: number,
): boolean {
  return editAvailability(team, league, nowMs).canEdit;
}

/**
 * One position on the pitch. The words are `draft.ts`'s: `captain`, `player`,
 * `reserve`. The captain holds a single value, so it carries no index.
 */
export type RosterSlot =
  | { kind: "captain" }
  | { kind: "player" | "reserve"; index: number };

/** The three roster fields an edit rearranges. */
export type Roster = Pick<
  TeamParticipation,
  "captain" | "players" | "reserves"
>;

/** The coin in a slot, or undefined when the slot is out of range. */
export function slotCoin(roster: Roster, slot: RosterSlot): string | undefined {
  if (slot.kind === "captain") return roster.captain;
  const list =
    slot.kind === "player" ? roster.players : (roster.reserves ?? []);
  return list[slot.index];
}

/** Whether two slots name the same position. */
export function sameSlot(a: RosterSlot, b: RosterSlot): boolean {
  if (a.kind === "captain" || b.kind === "captain") return a.kind === b.kind;
  return a.kind === b.kind && a.index === b.index;
}

/**
 * Whether a coin may move between these two slots.
 *
 * Legal: captain with a starter, captain with a reserve, starter with a
 * reserve. Illegal: two slots of the same kind, which also covers a slot on
 * itself. A starter reorder changes nothing about the game, and the backend
 * would still re-baseline both starters, so this UI refuses it (owner,
 * 2026-09-08; v1 allowed it).
 */
export function canSwapSlots(a: RosterSlot, b: RosterSlot): boolean {
  return a.kind !== b.kind;
}

/**
 * Trade the two slot values.
 *
 * Returns null for an illegal pair or an index the roster does not hold, so
 * an illegal move cannot reach the mutation. A move is always a swap and never
 * an insert, so the coin SET and the reserve COUNT survive by construction —
 * the two invariants the backend checks.
 */
export function swapSlots(
  roster: Roster,
  a: RosterSlot,
  b: RosterSlot,
): SwapTeamRequest | null {
  if (!canSwapSlots(a, b)) return null;
  const aCoin = slotCoin(roster, a);
  const bCoin = slotCoin(roster, b);
  if (aCoin === undefined || bCoin === undefined) return null;
  const next: SwapTeamRequest = {
    captain: roster.captain,
    players: [...roster.players],
    reserves: roster.reserves ? [...roster.reserves] : roster.reserves,
  };
  writeSlot(next, a, bCoin);
  writeSlot(next, b, aCoin);
  return next;
}

function writeSlot(
  target: SwapTeamRequest,
  slot: RosterSlot,
  coinId: string,
): void {
  if (slot.kind === "captain") {
    target.captain = coinId;
    return;
  }
  const list = slot.kind === "player" ? target.players : target.reserves;
  if (list) list[slot.index] = coinId;
}

/**
 * The payload for a finished edit, or null when the draft matches the team
 * slot for slot.
 *
 * The null is the dirty check that gates Confirm: the backend accepts a no-op
 * and reports success, so a UI that sent one would report a save that changed
 * nothing (v1 did).
 */
export function editRequest(
  team: Roster,
  draft: Roster,
): SwapTeamRequest | null {
  if (sameRoster(team, draft)) return null;
  return {
    captain: draft.captain,
    players: draft.players,
    reserves: draft.reserves,
  };
}

function sameRoster(a: Roster, b: Roster): boolean {
  return (
    a.captain === b.captain &&
    sameOrder(a.players, b.players) &&
    sameOrder(a.reserves ?? [], b.reserves ?? [])
  );
}

function sameOrder(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

/**
 * The active slots whose occupant changes: 0 for the captain, 1..4 for the
 * players, ascending.
 *
 * This mirrors `diffActiveSlots` in `apps/api/api/handlers/participation.go`,
 * which is the external contract that decides how many slots restart scoring.
 */
export function changedActiveSlots(team: Roster, draft: Roster): number[] {
  const changed: number[] = [];
  if (team.captain !== draft.captain) changed.push(0);
  const count = Math.min(team.players.length, draft.players.length);
  for (let index = 0; index < count; index++) {
    if (team.players[index] !== draft.players[index]) changed.push(index + 1);
  }
  return changed;
}
