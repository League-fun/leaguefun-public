import { describe, expect, it } from "vitest";
import type { Reward } from "./api/types.ts";
import {
  completedPrize,
  leagueResultShareUrl,
  owedBeyondReveal,
} from "./completedLeague.ts";
import { xPostUrl } from "./identity.ts";
import { unclaimedPrizeLeagueIds } from "./rewards.ts";

function reward(over: Partial<Reward> = {}): Reward {
  return {
    league_id: "l1",
    user_id: "did:privy:me",
    wallet_address: "0x00000000000000000000000000000000000000aa",
    amount_bps: 5000,
    amount_usdt: "4750000",
    amount_usdt_decimal: "4.75",
    claimed: false,
    claimed_at: null,
    claimed_tx_hash: null,
    ...over,
  };
}

describe("completedPrize", () => {
  it("is unknown while the reward list is unknown, whatever the standings say", () => {
    expect(completedPrize(null, "l1", 5n)).toEqual({ kind: "unknown" });
  });

  it("offers the claim for an unclaimed prize row", () => {
    expect(completedPrize([reward()], "l1", 0n)).toEqual({ kind: "owed" });
  });

  it("reads a claimed row as claimed", () => {
    expect(completedPrize([reward({ claimed: true })], "l1", null)).toEqual({
      kind: "claimed",
    });
  });

  it("reads another league's row as no row", () => {
    expect(completedPrize([reward({ league_id: "l2" })], "l1", 0n)).toEqual({
      kind: "none",
    });
  });

  it("ignores a refund row, which belongs to a cancelled league", () => {
    expect(completedPrize([reward({ kind: "refund" })], "l1", 0n)).toEqual({
      kind: "none",
    });
  });

  it("reads a claimed zero-amount row as no prize", () => {
    expect(
      completedPrize([reward({ claimed: true, amount_usdt: "0" })], "l1", null),
    ).toEqual({ kind: "none" });
  });

  it("reads a zero-amount row as no prize, never as a claim", () => {
    expect(completedPrize([reward({ amount_usdt: "0" })], "l1", null)).toEqual({
      kind: "none",
    });
  });

  it("offers the claim when any row is owed, whichever row sorts first", () => {
    // The list resolves Merkle leaves for every wallet on the account, so a
    // league can hold a claimed leaf and an owed one.
    expect(
      completedPrize(
        [
          reward({ claimed: true, amount_usdt: "1000000" }),
          reward({ amount_usdt: "4750000" }),
        ],
        "l1",
        null,
      ),
    ).toEqual({ kind: "owed" });
  });

  it("agrees with the dashboard's keep rule on every row shape", () => {
    // The grid keeps a revealed card while `unclaimedPrizeLeagueIds` has its
    // league. The card's Claim must be live in exactly those cases.
    const shapes: Reward[][] = [
      [reward()],
      [reward({ claimed: true })],
      [reward({ amount_usdt: "0" })],
      [reward({ claimed: true }), reward()],
      [reward(), reward({ claimed: true })],
      [reward({ kind: "refund" })],
    ];
    for (const rows of shapes) {
      const kept = unclaimedPrizeLeagueIds(
        rows.filter((row) => row.kind !== "refund"),
      ).has("l1");
      expect(completedPrize(rows, "l1", null).kind === "owed").toBe(kept);
    }
  });

  it("is pending when the standings pay the player and the row has not landed", () => {
    expect(completedPrize([], "l1", 1n)).toEqual({ kind: "pending" });
  });

  it("is unknown with no row and no standings, rather than 'no prize'", () => {
    expect(completedPrize([], "l1", null)).toEqual({ kind: "unknown" });
  });
});

describe("leagueResultShareUrl", () => {
  const leagueUrl = "https://league.fun/leagues/l1";

  it("names the rank and the prize, and links the league", () => {
    const url = new URL(
      leagueResultShareUrl({
        leagueName: "Weekly #3",
        rank: 2,
        totalPlayers: 40,
        prize: 12_500_000n,
        leagueUrl,
      }),
    );
    expect(url.origin + url.pathname).toBe("https://x.com/intent/post");
    expect(url.searchParams.get("text")).toBe(
      "I finished #2 of 40 in Weekly #3 and won $12.50 on @Leaguedotfun",
    );
    expect(url.searchParams.get("url")).toBe(leagueUrl);
  });

  it("leaves the prize out of a result that paid nothing", () => {
    const url = new URL(
      leagueResultShareUrl({
        leagueName: "Weekly #3",
        rank: 12,
        totalPlayers: 40,
        prize: 0n,
        leagueUrl,
      }),
    );
    expect(url.searchParams.get("text")).toBe(
      "I finished #12 of 40 in Weekly #3 on @Leaguedotfun",
    );
  });
});

describe("xPostUrl", () => {
  it("encodes characters that would end the query early", () => {
    const url = new URL(xPostUrl("a & b #1 ?", "https://x.test/?a=1&b=2"));
    expect(url.searchParams.get("text")).toBe("a & b #1 ?");
    expect(url.searchParams.get("url")).toBe("https://x.test/?a=1&b=2");
  });
});

describe("owedBeyondReveal", () => {
  const owed = [reward()];
  const won = (claimed: boolean) =>
    ({ kind: "won", amount: 1n, claimed, wallet: null }) as const;

  it("points to Rewards when the sheet finds no prize and the list owes one", () => {
    // The list holds a leaf on another wallet of the account; the sheet's
    // per-league read resolves only the joining wallet's leaf.
    expect(owedBeyondReveal({ kind: "none" }, owed, "l1")).toBe(true);
  });

  it("points to Rewards when the sheet's prize is claimed and the list owes one", () => {
    expect(owedBeyondReveal(won(true), owed, "l1")).toBe(true);
  });

  it("stays quiet while the sheet's own claim can pay", () => {
    expect(owedBeyondReveal(won(false), owed, "l1")).toBe(false);
  });

  it("stays quiet while the sheet's prize is not known yet", () => {
    expect(owedBeyondReveal({ kind: "pending" }, owed, "l1")).toBe(false);
    expect(owedBeyondReveal({ kind: "unknown" }, owed, "l1")).toBe(false);
  });

  it("stays quiet when the list owes nothing", () => {
    expect(
      owedBeyondReveal({ kind: "none" }, [reward({ claimed: true })], "l1"),
    ).toBe(false);
    expect(owedBeyondReveal({ kind: "none" }, null, "l1")).toBe(false);
  });
});
