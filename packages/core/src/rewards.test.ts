import { describe, expect, it } from "vitest";
import { lifetimeWinnings, unclaimedPrizeLeagueIds } from "./rewards.ts";

describe("lifetimeWinnings", () => {
  it("sums every reward row, claimed or not", () => {
    expect(
      lifetimeWinnings([
        { amount_usdt: "12500000" },
        { amount_usdt: "3000000" },
      ]),
    ).toBe(15_500_000n);
  });

  it("is 0 with no rewards", () => {
    expect(lifetimeWinnings([])).toBe(0n);
  });

  it("degrades a malformed wire amount to 0 instead of throwing", () => {
    // These strings come from the network; one bad row must not blank the
    // whole wallet screen.
    expect(
      lifetimeWinnings([{ amount_usdt: "oops" }, { amount_usdt: "1000000" }]),
    ).toBe(1_000_000n);
  });
});

describe("unclaimedPrizeLeagueIds", () => {
  it("keeps only the leagues whose prize is still unclaimed", () => {
    const ids = unclaimedPrizeLeagueIds([
      { league_id: "won-unclaimed", claimed: false, amount_usdt: "1" },
      { league_id: "won-claimed", claimed: true, amount_usdt: "1" },
    ]);

    expect([...ids]).toEqual(["won-unclaimed"]);
  });

  it("is empty once every prize is claimed", () => {
    expect(
      unclaimedPrizeLeagueIds([
        { league_id: "a", claimed: true, amount_usdt: "1" },
      ]).size,
    ).toBe(0);
  });

  it("ignores a row with no league id rather than adding an empty key", () => {
    expect(
      unclaimedPrizeLeagueIds([
        { league_id: "", claimed: false, amount_usdt: "1" },
      ]).size,
    ).toBe(0);
  });

  it("keeps no league for a zero-amount row: it owes nothing", () => {
    // The completed card reads the same predicate (`owesMoney`), so a card
    // kept for money owed never shows a disabled Claim.
    expect(
      unclaimedPrizeLeagueIds([
        { league_id: "a", claimed: false, amount_usdt: "0" },
      ]).size,
    ).toBe(0);
  });
});
