import { describe, expect, it } from "vitest";
import {
  assignRole,
  autoDraft,
  type DraftCoin,
  type DraftState,
  emptyDraft,
  pickCoin,
  type ReservePolicy,
  removeCoin,
  setDirection,
} from "./draft.ts";
import {
  initialRebuildWatch,
  observeDraftChange,
  type RebuildSignal,
  type RebuildWatch,
} from "./draftRebuild.ts";

const noBench: ReservePolicy = {
  allowed: false,
  slots: 0,
  lockedReason: "needs_pro",
};

const COINS: DraftCoin[] = ["a", "b", "c", "d", "e", "f", "g"].map(
  (id, index) => ({
    id,
    label: id.toUpperCase(),
    name: id.toUpperCase(),
    change24h: 10 - index,
  }),
);

function team(ids: string[]): DraftState {
  return ids.reduce((state, id) => pickCoin(state, id, noBench), emptyDraft());
}

/** Runs a list of drafts through the detector and returns every signal. */
function run(drafts: DraftState[]): {
  signals: RebuildSignal[];
  watch: RebuildWatch;
} {
  const signals: RebuildSignal[] = [];
  let watch = initialRebuildWatch;
  let previous = emptyDraft();
  for (const next of drafts) {
    const seen = observeDraftChange(watch, previous, next);
    watch = seen.watch;
    if (seen.signal) signals.push(seen.signal);
    previous = next;
  }
  return { signals, watch };
}

/** The states after removing each coin in turn from `start`. */
function removeAll(start: DraftState, ids: string[]): DraftState[] {
  const states: DraftState[] = [];
  let state = start;
  for (const id of ids) {
    state = removeCoin(state, id);
    states.push(state);
  }
  return states;
}

const FIVE = ["a", "b", "c", "d", "e"];

describe("observeDraftChange", () => {
  it("counts a full team once, when the fifth starter lands", () => {
    const steps = FIVE.map((_, i) => team(FIVE.slice(0, i + 1)));
    expect(run(steps).signals).toEqual([{ kind: "team_completed" }]);
  });

  it("counts an auto-picked team as completed", () => {
    const auto = autoDraft(COINS, noBench, "best");
    expect(run([auto]).signals).toEqual([{ kind: "team_completed" }]);
  });

  it("reports a full team removed to nothing, with the removal count", () => {
    const full = team(FIVE);
    const { signals } = run([full, ...removeAll(full, FIVE)]);
    expect(signals).toEqual([
      { kind: "team_completed" },
      { kind: "team_emptied_by_hand", removals: 5 },
    ]);
  });

  it("does not report a partial team removed to nothing", () => {
    const partial = team(["a", "b", "c"]);
    const { signals } = run([partial, ...removeAll(partial, ["a", "b", "c"])]);
    expect(signals).toEqual([]);
  });

  it("does not report when a coin is added part way through", () => {
    const full = team(FIVE);
    const twoLeft = removeAll(full, ["a", "b", "c"]).at(-1) as DraftState;
    const withAdd = pickCoin(twoLeft, "f", noBench);
    const { signals } = run([
      full,
      ...removeAll(full, ["a", "b", "c"]),
      withAdd,
      ...removeAll(withAdd, ["d", "e", "f"]),
    ]);
    expect(signals).toEqual([{ kind: "team_completed" }]);
  });

  it("does not restart the count for a direction change", () => {
    const full = team(FIVE);
    const afterTwo = removeAll(full, ["a", "b"]);
    const flipped = setDirection(afterTwo[1] as DraftState, "c", "down");
    const { signals } = run([
      full,
      ...afterTwo,
      flipped,
      ...removeAll(flipped, ["c", "d", "e"]),
    ]);
    expect(signals).toEqual([
      { kind: "team_completed" },
      { kind: "team_emptied_by_hand", removals: 5 },
    ]);
  });

  it("does not count a removed starter that comes straight back", () => {
    const full = team(FIVE);
    const oneOut = removeCoin(full, "e");
    const back = pickCoin(oneOut, "e", noBench);
    const { signals, watch } = run([full, oneOut, back]);
    expect(signals).toEqual([{ kind: "team_completed" }]);
    expect(watch).toEqual({ wasFull: true, removals: 0 });
  });

  it("counts a team that fills again after dropping below full", () => {
    const full = team(FIVE);
    const twoOut = removeAll(full, ["d", "e"]);
    const three = twoOut[1] as DraftState;
    const four = pickCoin(three, "f", noBench);
    const five = pickCoin(four, "g", noBench);
    const { signals } = run([full, ...twoOut, four, five]);
    expect(signals).toEqual([
      { kind: "team_completed" },
      { kind: "team_completed" },
    ]);
  });

  it("does not count a replaced captain as a removal", () => {
    const full = team(FIVE);
    const replaced = assignRole(full, "f", "captain", noBench);
    const { signals, watch } = run([full, replaced]);
    expect(signals).toEqual([{ kind: "team_completed" }]);
    expect(watch.removals).toBe(0);
  });

  it("returns the same watch for a change that keeps the coins", () => {
    const full = team(FIVE);
    const flipped = setDirection(full, "a", "down");
    const seen = observeDraftChange(initialRebuildWatch, full, flipped);
    expect(seen.watch).toBe(initialRebuildWatch);
    expect(seen.signal).toBeNull();
  });

  it("starts a fresh count after a team is emptied", () => {
    const full = team(FIVE);
    const { watch } = run([full, ...removeAll(full, FIVE)]);
    expect(watch).toEqual(initialRebuildWatch);
  });
});
