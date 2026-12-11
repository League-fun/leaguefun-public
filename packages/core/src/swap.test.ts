import { describe, expect, it } from "vitest";
import type { TeamParticipation } from "./api/types.ts";
import {
  canEditTeam,
  canSwapSlots,
  canSwapTeam,
  changedActiveSlots,
  editAvailability,
  editRequest,
  type Roster,
  type RosterSlot,
  sameSlot,
  slotCoin,
  swapAvailability,
  swapSlots,
} from "./swap.ts";

const NOW = Date.parse("2026-08-18T12:00:00Z");
const iso = (offsetHours: number) =>
  new Date(NOW + offsetHours * 3_600_000).toISOString();

function team(overrides: Partial<TeamParticipation> = {}): Roster {
  return {
    captain: "bitcoin",
    players: ["ethereum", "solana", "dogecoin", "cardano"],
    reserves: ["ripple", "tron", "polkadot"],
    ...overrides,
  };
}

const CAPTAIN: RosterSlot = { kind: "captain" };
const player = (index: number): RosterSlot => ({ kind: "player", index });
const reserve = (index: number): RosterSlot => ({ kind: "reserve", index });

/** Every coin on a roster, order ignored — the invariant the backend checks. */
const coinSet = (roster: {
  captain: string;
  players: string[];
  reserves?: string[];
}) => new Set([roster.captain, ...roster.players, ...(roster.reserves ?? [])]);

describe("canSwapTeam", () => {
  it("allows a swap while the league runs and the bench exists", () => {
    expect(canSwapTeam(team(), { end_time: iso(24) }, NOW)).toBe(true);
  });

  it("refuses once the league has ended — the backend rejects it too", () => {
    expect(canSwapTeam(team(), { end_time: iso(-1) }, NOW)).toBe(false);
  });

  it("refuses without reserves: the regime never allowed a bench", () => {
    expect(
      canSwapTeam(team({ reserves: [] }), { end_time: iso(24) }, NOW),
    ).toBe(false);
    // `reserves` is omitempty on the wire, so it can be absent entirely.
    expect(
      canSwapTeam({ reserves: undefined }, { end_time: iso(24) }, NOW),
    ).toBe(false);
  });

  it("refuses with no team at all", () => {
    expect(canSwapTeam(null, { end_time: iso(24) }, NOW)).toBe(false);
    expect(canSwapTeam(undefined, { end_time: iso(24) }, NOW)).toBe(false);
  });
});

describe("swapAvailability — the backend's gates, named", () => {
  it("is open while the league runs and the bench exists", () => {
    expect(swapAvailability(team(), { end_time: iso(24) }, NOW)).toEqual({
      canSwap: true,
      reason: null,
    });
  });

  it("names an ended league — HandleSwapTeam 400s on now.After(EndTime)", () => {
    expect(swapAvailability(team(), { end_time: iso(-1) }, NOW)).toEqual({
      canSwap: false,
      reason: "league_ended",
    });
  });

  it("stays open at EXACTLY end_time — `After` is strictly greater", () => {
    // The handler's gate is `now.After(league.EndTime)`, so a swap landing on
    // the boundary instant is accepted. Closing the window one tick early
    // would have this UI refuse a request the API would honour.
    expect(swapAvailability(team(), { end_time: iso(0) }, NOW)).toEqual({
      canSwap: true,
      reason: null,
    });
    // One millisecond past it, and the handler says no.
    expect(
      swapAvailability(
        team(),
        { end_time: new Date(NOW - 1).toISOString() },
        NOW,
      ).reason,
    ).toBe("league_ended");
  });

  it("names a benchless team — no legal permutation exists to send", () => {
    expect(
      swapAvailability(team({ reserves: [] }), { end_time: iso(24) }, NOW)
        .reason,
    ).toBe("no_bench");
    expect(
      swapAvailability({ reserves: undefined }, { end_time: iso(24) }, NOW)
        .reason,
    ).toBe("no_bench");
  });

  it("names a non-participant — the 404 comes out of UpdateTeamAtomic", () => {
    expect(swapAvailability(null, { end_time: iso(24) }, NOW).reason).toBe(
      "not_participating",
    );
    // Presence-only: the gate reads the row, not the captain. A missing row
    // is null or undefined — there is no captain-less shape to name.
    expect(swapAvailability(undefined, { end_time: iso(24) }, NOW).reason).toBe(
      "not_participating",
    );
  });

  it("applies the gates in the handler's own order", () => {
    // participation.go tests `now.After(EndTime)` inline (:379) and only then
    // opens the participant row inside UpdateTeamAtomic (:390+), where the
    // 404 and the reserve-count refusal live. So `league_ended` outranks BOTH
    // of the others — which is also the more useful answer: "get PRO for a
    // bench" cannot help once the league is over.
    const ended = { end_time: iso(-1) };
    expect(swapAvailability(team({ reserves: [] }), ended, NOW).reason).toBe(
      "league_ended",
    );
    expect(swapAvailability(null, ended, NOW).reason).toBe("league_ended");
    // With the league still live, the participation gate outranks the bench
    // one — same nesting the handler has.
    expect(swapAvailability(null, { end_time: iso(24) }, NOW).reason).toBe(
      "not_participating",
    );
  });

  it("keeps canSwapTeam as its boolean half", () => {
    for (const t of [team(), team({ reserves: [] }), null]) {
      const league = { end_time: iso(24) };
      expect(canSwapTeam(t, league, NOW)).toBe(
        swapAvailability(t, league, NOW).canSwap,
      );
    }
  });
});

describe("slotCoin", () => {
  it("reads each slot kind, and reports one out of range", () => {
    expect(slotCoin(team(), CAPTAIN)).toBe("bitcoin");
    expect(slotCoin(team(), player(1))).toBe("solana");
    expect(slotCoin(team(), reserve(2))).toBe("polkadot");
    expect(slotCoin(team(), player(9))).toBeUndefined();
    // `reserves` is omitempty on the wire, so it can be absent entirely.
    expect(slotCoin({ captain: "bitcoin", players: [] }, reserve(0))).toBe(
      undefined,
    );
  });
});

describe("sameSlot", () => {
  it("matches on kind and index only", () => {
    expect(sameSlot(CAPTAIN, CAPTAIN)).toBe(true);
    expect(sameSlot(CAPTAIN, player(0))).toBe(false);
    expect(sameSlot(player(2), player(2))).toBe(true);
    expect(sameSlot(player(2), player(3))).toBe(false);
    expect(sameSlot(player(2), reserve(2))).toBe(false);
  });
});

describe("canSwapSlots — the legal pairs", () => {
  it("allows a move that changes what a coin does", () => {
    expect(canSwapSlots(CAPTAIN, player(0))).toBe(true);
    expect(canSwapSlots(player(0), CAPTAIN)).toBe(true);
    expect(canSwapSlots(CAPTAIN, reserve(0))).toBe(true);
    expect(canSwapSlots(reserve(0), CAPTAIN)).toBe(true);
    expect(canSwapSlots(player(3), reserve(2))).toBe(true);
    expect(canSwapSlots(reserve(2), player(3))).toBe(true);
  });

  it("blocks a reorder and a slot on itself", () => {
    // A reorder has zero effect on the game, and the backend would still
    // re-baseline both starters (owner, 2026-09-08).
    expect(canSwapSlots(player(0), player(1))).toBe(false);
    expect(canSwapSlots(reserve(0), reserve(1))).toBe(false);
    expect(canSwapSlots(CAPTAIN, CAPTAIN)).toBe(false);
    expect(canSwapSlots(player(2), player(2))).toBe(false);
    expect(canSwapSlots(reserve(1), reserve(1))).toBe(false);
  });
});

describe("swapSlots", () => {
  it("trades one starter with one reserve, preserving the coin set", () => {
    const request = swapSlots(team(), player(1), reserve(1));
    expect(request).toEqual({
      captain: "bitcoin",
      players: ["ethereum", "tron", "dogecoin", "cardano"],
      reserves: ["ripple", "solana", "polkadot"],
    });
    expect(coinSet(request as NonNullable<typeof request>)).toEqual(
      coinSet(team()),
    );
  });

  it("keeps slot ORDER stable for the untouched positions", () => {
    const request = swapSlots(team(), player(0), reserve(2));
    expect(request?.players).toEqual([
      "polkadot",
      "solana",
      "dogecoin",
      "cardano",
    ]);
    expect(request?.reserves).toEqual(["ripple", "tron", "ethereum"]);
  });

  it("swaps the captain with a starter, positionally", () => {
    expect(swapSlots(team(), CAPTAIN, player(1))).toEqual({
      captain: "solana",
      players: ["ethereum", "bitcoin", "dogecoin", "cardano"],
      reserves: ["ripple", "tron", "polkadot"],
    });
  });

  it("swaps the captain with a reserve, starters untouched", () => {
    expect(swapSlots(team(), reserve(1), CAPTAIN)).toEqual({
      captain: "tron",
      players: ["ethereum", "solana", "dogecoin", "cardano"],
      reserves: ["ripple", "bitcoin", "polkadot"],
    });
  });

  it("names a new captain without a bench", () => {
    const request = swapSlots(team({ reserves: [] }), CAPTAIN, player(0));
    expect(request?.captain).toBe("ethereum");
    expect(request?.players).toEqual([
      "bitcoin",
      "solana",
      "dogecoin",
      "cardano",
    ]);
    expect(coinSet(request as NonNullable<typeof request>)).toEqual(
      coinSet(team({ reserves: [] })),
    );
  });

  it("leaves an absent bench absent rather than minting one", () => {
    const request = swapSlots(
      { captain: "bitcoin", players: ["ethereum", "solana"] },
      CAPTAIN,
      player(1),
    );
    expect(request?.reserves).toBeUndefined();
  });

  it("refuses an illegal pair", () => {
    expect(swapSlots(team(), player(0), player(2))).toBeNull();
    expect(swapSlots(team(), reserve(0), reserve(2))).toBeNull();
    expect(swapSlots(team(), CAPTAIN, CAPTAIN)).toBeNull();
  });

  it("refuses a slot the roster does not hold", () => {
    expect(swapSlots(team(), CAPTAIN, player(4))).toBeNull();
    expect(swapSlots(team(), player(0), reserve(5))).toBeNull();
    // A benchless team has no reserve slot to move a starter into.
    expect(swapSlots(team({ reserves: [] }), player(1), reserve(1))).toBeNull();
    expect(
      swapSlots(
        { captain: "bitcoin", players: ["ethereum"] },
        CAPTAIN,
        reserve(0),
      ),
    ).toBeNull();
  });
});

describe("editRequest — the dirty check that gates Confirm", () => {
  it("returns null when the draft matches the team slot for slot", () => {
    expect(editRequest(team(), team())).toBeNull();
    // An absent bench and an empty one are the same roster.
    expect(
      editRequest(team({ reserves: [] }), team({ reserves: undefined })),
    ).toBeNull();
  });

  it("returns the draft once one slot differs", () => {
    const draft = swapSlots(team(), CAPTAIN, player(1)) as Roster;
    expect(editRequest(team(), draft)).toEqual({
      captain: "solana",
      players: ["ethereum", "bitcoin", "dogecoin", "cardano"],
      reserves: ["ripple", "tron", "polkadot"],
    });
  });

  it("sees a bench-only change, which the active-slot diff does not", () => {
    const draft = swapSlots(team(), player(1), reserve(1)) as Roster;
    const back = swapSlots(draft, player(1), reserve(1)) as Roster;
    expect(editRequest(team(), back)).toBeNull();
  });
});

describe("changedActiveSlots — the mirror of diffActiveSlots", () => {
  it("reports both slots of a captain-and-starter swap", () => {
    for (const index of [0, 1, 2, 3]) {
      const draft = swapSlots(team(), CAPTAIN, player(index)) as Roster;
      expect(changedActiveSlots(team(), draft)).toEqual([0, index + 1]);
    }
  });

  it("reports the captain alone when a reserve takes the armband", () => {
    const draft = swapSlots(team(), CAPTAIN, reserve(0)) as Roster;
    expect(changedActiveSlots(team(), draft)).toEqual([0]);
  });

  it("reports one starter slot when a reserve comes on", () => {
    for (const index of [0, 1, 2, 3]) {
      const draft = swapSlots(team(), player(index), reserve(0)) as Roster;
      expect(changedActiveSlots(team(), draft)).toEqual([index + 1]);
    }
  });

  it("reports nothing for an unchanged draft", () => {
    expect(changedActiveSlots(team(), team())).toEqual([]);
  });
});

describe("editAvailability — the dialog gate, bench or not", () => {
  it("stays open without a bench: a captain switch needs none", () => {
    expect(
      editAvailability(team({ reserves: [] }), { end_time: iso(24) }, NOW),
    ).toEqual({ canEdit: true, reason: null });
  });

  it("closes when the league ends, for bench or not", () => {
    expect(editAvailability(team(), { end_time: iso(-1) }, NOW)).toEqual({
      canEdit: false,
      reason: "league_ended",
    });
  });

  it("names a non-participant", () => {
    expect(editAvailability(null, { end_time: iso(24) }, NOW).reason).toBe(
      "not_participating",
    );
  });

  it("keeps canEditTeam as its boolean half", () => {
    expect(
      canEditTeam(team({ reserves: [] }), { end_time: iso(24) }, NOW),
    ).toBe(true);
    expect(canEditTeam(team(), { end_time: iso(-1) }, NOW)).toBe(false);
  });
});
