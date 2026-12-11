import { describe, expect, it } from "vitest";
import type {
  League,
  LeagueLeaderboardEntry,
  Reward,
  RewardState,
} from "./api/types.ts";
import {
  badgeAtLeagueEnd,
  buildLeagueReveal,
  type LeagueRevealInput,
  leagueXp,
} from "./reveal.ts";

const LEAGUE_END = "2026-08-10T00:00:00Z";

const league: Pick<
  League,
  | "name"
  | "end_time"
  | "participant_count"
  | "winner_share_bps"
  | "fixed_prize_split_bps"
  | "entry_fee"
> = {
  name: "Wave 42",
  end_time: LEAGUE_END,
  participant_count: 8,
  winner_share_bps: 3_000,
  fixed_prize_split_bps: [],
  entry_fee: 500,
};

function entry(
  overrides: Partial<LeagueLeaderboardEntry> & { id: string; rank: number },
): LeagueLeaderboardEntry {
  return {
    username: `player-${overrides.id}`,
    x_handle: null,
    pfp_index: 1,
    captain: "bitcoin",
    players: ["bitcoin", "ethereum"],
    lp: 0,
    expected_payout_usdt: "0",
    expected_payout_usdt_decimal: "0.00",
    claimed_badge: null,
    ...overrides,
  };
}

function board(count: number): LeagueLeaderboardEntry[] {
  return Array.from({ length: count }, (_, index) =>
    entry({
      id: `u${index + 1}`,
      rank: index + 1,
      lp: 100 - index * 10,
      expected_payout_usdt: index < 3 ? `${(3 - index) * 1_000_000}` : "0",
    }),
  );
}

function wonReward(overrides: Partial<Reward> = {}): RewardState {
  return {
    kind: "reward",
    reward: {
      league_id: "l1",
      user_id: "u1",
      wallet_address: "0x00000000000000000000000000000000000000aa",
      amount_bps: 3000,
      amount_usdt: "12500000",
      amount_usdt_decimal: "12.500000",
      claimed: false,
      claimed_at: null,
      claimed_tx_hash: null,
      ...overrides,
    },
  };
}

function input(overrides: Partial<LeagueRevealInput> = {}): LeagueRevealInput {
  return {
    league,
    leaderboard: board(6),
    selfId: "u1",
    reward: wonReward(),
    badge: null,
    ...overrides,
  };
}

describe("badgeAtLeagueEnd — R9/D-18: claimed BEFORE the league ended", () => {
  it("applies a badge claimed before the end", () => {
    const badge = badgeAtLeagueEnd(
      { claimed_badge: "expert", claimed_at: "2026-08-09T23:59:59Z" },
      LEAGUE_END,
    );
    expect(badge).toEqual({ tier: "expert", multiplier: 1.4, applied: true });
  });

  it("does NOT apply a badge claimed after the league ended", () => {
    const badge = badgeAtLeagueEnd(
      { claimed_badge: "pro", claimed_at: "2026-08-10T00:00:01Z" },
      LEAGUE_END,
    );
    // Held now, but the scheduler never multiplied this league's XP by it.
    expect(badge).toEqual({ tier: "pro", multiplier: 2, applied: false });
  });

  it("treats an exactly-equal timestamp as NOT applied (strictly before)", () => {
    expect(
      badgeAtLeagueEnd(
        { claimed_badge: "rookie", claimed_at: LEAGUE_END },
        LEAGUE_END,
      )?.applied,
    ).toBe(false);
  });

  it("returns null when no badge is claimed", () => {
    expect(
      badgeAtLeagueEnd({ claimed_badge: null, claimed_at: null }, LEAGUE_END),
    ).toBeNull();
    expect(badgeAtLeagueEnd(null, LEAGUE_END)).toBeNull();
    expect(badgeAtLeagueEnd(undefined, LEAGUE_END)).toBeNull();
  });

  it("refuses to apply on an unparseable timestamp, in either position", () => {
    expect(
      badgeAtLeagueEnd(
        { claimed_badge: "master", claimed_at: "not-a-date" },
        LEAGUE_END,
      )?.applied,
    ).toBe(false);
    expect(
      badgeAtLeagueEnd(
        { claimed_badge: "master", claimed_at: "2026-01-01T00:00:00Z" },
        "not-a-date",
      )?.applied,
    ).toBe(false);
    expect(
      badgeAtLeagueEnd(
        { claimed_badge: "master", claimed_at: null },
        LEAGUE_END,
      )?.applied,
    ).toBe(false);
  });

  it("knows every rung's multiplier", () => {
    const multiplierOf = (tier: "rookie" | "expert" | "master" | "pro") =>
      badgeAtLeagueEnd(
        { claimed_badge: tier, claimed_at: "2026-01-01T00:00:00Z" },
        LEAGUE_END,
      )?.multiplier;
    expect([
      multiplierOf("rookie"),
      multiplierOf("expert"),
      multiplierOf("master"),
      multiplierOf("pro"),
    ]).toEqual([1.2, 1.4, 1.6, 2.0]);
  });
});

describe("leagueXp — XP = max(lp, 0) * multiplier", () => {
  it("splits the badge's contribution out of the total", () => {
    const xp = leagueXp(100, 1.4);
    expect(xp.baseXp).toBe(100);
    expect(xp.totalXp).toBeCloseTo(140, 10);
    expect(xp.bonusXp).toBeCloseTo(40, 10);
  });

  it("clamps negative LP to zero XP — a bad league is never a debt", () => {
    const xp = leagueXp(-50, 2);
    expect(xp).toMatchObject({ lp: -50, baseXp: 0, totalXp: 0, bonusXp: 0 });
  });

  it("reports no bonus at all without a multiplier", () => {
    expect(leagueXp(80, 1).bonusXp).toBe(0);
  });

  it("falls back to ×1 for a non-finite or non-positive multiplier", () => {
    expect(leagueXp(10, Number.NaN).totalXp).toBe(10);
    expect(leagueXp(10, 0).totalXp).toBe(10);
    expect(leagueXp(Number.NaN, 1.4).totalXp).toBe(0);
  });
});

describe("buildLeagueReveal", () => {
  it("reads rank and LP from the finalized standings row", () => {
    const reveal = buildLeagueReveal(input({ selfId: "u3" }));
    expect(reveal.rank).toBe(3);
    expect(reveal.xp?.lp).toBe(80);
    expect(reveal.totalPlayers).toBe(6);
    expect(reveal.leagueName).toBe("Wave 42");
  });

  it("applies the badge multiplier to the reveal's XP only when it counted", () => {
    const applied = buildLeagueReveal(
      input({
        selfId: "u1",
        badge: { claimed_badge: "expert", claimed_at: "2026-01-01T00:00:00Z" },
      }),
    );
    expect(applied.xp?.totalXp).toBeCloseTo(140, 10);
    expect(applied.badge).toMatchObject({ tier: "expert", applied: true });

    const late = buildLeagueReveal(
      input({
        selfId: "u1",
        badge: { claimed_badge: "expert", claimed_at: "2026-09-01T00:00:00Z" },
      }),
    );
    expect(late.xp?.totalXp).toBe(100);
    expect(late.xp?.bonusXp).toBe(0);
    // Still surfaced, so the UI can explain why the bonus is zero.
    expect(late.badge).toMatchObject({ tier: "expert", applied: false });
  });

  it("shows the ledger's XP and multiplier when the server serves them", () => {
    const expert = {
      claimed_badge: "expert",
      claimed_at: "2026-01-01T00:00:00Z",
    } as const;
    const served = (xp: number, xp_multiplier: number) =>
      board(6).map((row) =>
        row.id === "u1" ? { ...row, xp, xp_multiplier } : row,
      );

    // A free league paid x1.0: no bonus, and the sheet says why.
    const free = buildLeagueReveal(
      input({
        league: { ...league, entry_fee: 0 },
        leaderboard: served(100, 1),
        badge: expert,
      }),
    );
    expect(free.freeLeague).toBe(true);
    expect(free.xp).toMatchObject({ totalXp: 100, bonusXp: 0 });
    expect(free.badge).toMatchObject({ tier: "expert", applied: false });

    // A paid league paid the badge: the split matches the formula.
    const paid = buildLeagueReveal(
      input({ leaderboard: served(140, 1.4), badge: expert }),
    );
    expect(paid.xp?.bonusXp).toBeCloseTo(40, 10);
    expect(paid.badge).toMatchObject({ tier: "expert", applied: true });

    // XP of 0 (LP of 0 or less, or a ban) still had the badge applied.
    const zero = buildLeagueReveal(
      input({ leaderboard: served(0, 1.4), badge: expert }),
    );
    expect(zero.xp).toMatchObject({ totalXp: 0, bonusXp: 0 });
    expect(zero.badge).toMatchObject({ applied: true });
  });

  it("names the badge the league paid, not one claimed after it ended", () => {
    // Rookie paid x1.2; the player claimed Expert after the league ended.
    const upgraded = buildLeagueReveal(
      input({
        leaderboard: board(6).map((row) =>
          row.id === "u1" ? { ...row, xp: 120, xp_multiplier: 1.2 } : row,
        ),
        badge: { claimed_badge: "expert", claimed_at: "2026-09-01T00:00:00Z" },
      }),
    );
    expect(upgraded.badge).toEqual({
      tier: "rookie",
      multiplier: 1.2,
      applied: true,
    });
    expect(upgraded.xp?.bonusXp).toBeCloseTo(20, 10);
  });

  it("keeps the badge rule for a free league finalized before the ledger", () => {
    const old = buildLeagueReveal(
      input({
        league: { ...league, entry_fee: 0 },
        badge: { claimed_badge: "expert", claimed_at: "2026-01-01T00:00:00Z" },
      }),
    );
    expect(old.freeLeague).toBe(false);
    expect(old.xp?.totalXp).toBeCloseTo(140, 10);
    expect(old.badge).toMatchObject({ applied: true });
  });

  it("shows the top five and puts a lower-placed viewer below them", () => {
    const reveal = buildLeagueReveal(input({ selfId: "u6" }));
    expect(reveal.standings.map((row) => row.rank)).toEqual([1, 2, 3, 4, 5]);
    expect(reveal.standings.every((row) => !row.isSelf)).toBe(true);
    expect(reveal.selfBelow).toMatchObject({ rank: 6, isSelf: true });
  });

  it("does not repeat the viewer below when they are already in the table", () => {
    const reveal = buildLeagueReveal(input({ selfId: "u2" }));
    expect(reveal.selfBelow).toBeNull();
    expect(reveal.standings.filter((row) => row.isSelf)).toHaveLength(1);
  });

  it("honours a custom topCount", () => {
    expect(buildLeagueReveal(input({ topCount: 3 })).standings).toHaveLength(3);
    expect(buildLeagueReveal(input({ topCount: 0 })).standings).toHaveLength(0);
  });

  it("parses payouts as atomic USDC, never a number", () => {
    const reveal = buildLeagueReveal(input());
    expect(reveal.standings.map((row) => row.payout)).toEqual([
      3_000_000n,
      2_000_000n,
      1_000_000n,
      0n,
      0n,
    ]);
  });

  it("marks nothing as self for a signed-out viewer", () => {
    const reveal = buildLeagueReveal(input({ selfId: null }));
    expect(reveal.rank).toBeNull();
    expect(reveal.xp).toBeNull();
    expect(reveal.selfBelow).toBeNull();
    expect(reveal.standings.some((row) => row.isSelf)).toBe(false);
    expect(reveal.outcome).toBe("unranked");
  });

  it("falls back to participant_count when the board did not load", () => {
    expect(buildLeagueReveal(input({ leaderboard: null })).totalPlayers).toBe(
      8,
    );
    expect(buildLeagueReveal(input({ leaderboard: [] })).totalPlayers).toBe(8);
  });
});

describe("buildLeagueReveal — the prize, and whether to offer the button", () => {
  it("distinguishes 'still loading' from 'won nothing'", () => {
    expect(buildLeagueReveal(input({ reward: undefined })).prize).toEqual({
      kind: "unknown",
    });
    expect(
      buildLeagueReveal(input({ reward: { kind: "none" } })).prize,
    ).toEqual({ kind: "none" });
  });

  it("offers the claim only for an unclaimed, non-zero, distributed prize", () => {
    expect(buildLeagueReveal(input()).canClaim).toBe(true);
    expect(
      buildLeagueReveal(input({ reward: wonReward({ claimed: true }) }))
        .canClaim,
    ).toBe(false);
    expect(
      buildLeagueReveal(input({ reward: wonReward({ amount_usdt: "0" }) }))
        .canClaim,
    ).toBe(false);
    expect(
      buildLeagueReveal(input({ reward: { kind: "pending" } })).canClaim,
    ).toBe(false);
    expect(buildLeagueReveal(input({ reward: undefined })).canClaim).toBe(
      false,
    );
    expect(
      buildLeagueReveal(input({ reward: { kind: "none" } })).canClaim,
    ).toBe(false);
  });

  it("keeps the prize in atomic units, and names the wallet it was credited to", () => {
    const prize = buildLeagueReveal(input()).prize;
    expect(prize).toEqual({
      kind: "won",
      amount: 12_500_000n,
      claimed: false,
      // `Gateway.claim()` pays msg.sender, so the claim UI needs the wallet
      // the row names to choose a signer.
      wallet: "0x00000000000000000000000000000000000000aa",
    });
  });

  it("drops a credited address that is not a valid address", () => {
    const prize = buildLeagueReveal(
      input({
        reward: {
          kind: "reward",
          reward: {
            league_id: "l1",
            user_id: "u1",
            wallet_address: "not-an-address",
            amount_bps: 5000,
            amount_usdt: "12500000",
            amount_usdt_decimal: "12.50",
            claimed: false,
            claimed_at: null,
            claimed_tx_hash: null,
          },
        },
      }),
    ).prize;
    // null, never the raw string: this becomes a transaction's `from`.
    expect(prize).toMatchObject({ kind: "won", wallet: null });
  });
});

describe("buildLeagueReveal — outcome", () => {
  const outcomeAt = (rank: number, reward?: RewardState) =>
    buildLeagueReveal(
      input({
        selfId: `u${rank}`,
        leaderboard: board(6),
        reward: reward ?? { kind: "none" },
      }),
    ).outcome;

  it("crowns rank 1 and puts 2–3 on the podium", () => {
    expect(outcomeAt(1)).toBe("champion");
    expect(outcomeAt(2, wonReward())).toBe("podium");
    expect(outcomeAt(3, wonReward())).toBe("podium");
  });

  it.each([
    [2, [10_000]],
    [3, [10_000]],
    [3, [6_000, 4_000]],
  ])("places unpaid rank %i for fixed split %j", (rank, split) => {
    expect(
      buildLeagueReveal(
        input({
          league: { ...league, fixed_prize_split_bps: split },
          selfId: `u${rank}`,
          reward: { kind: "none" },
        }),
      ).outcome,
    ).toBe("placed");
  });

  it("separates 'off the podium but paid' from 'placed'", () => {
    expect(outcomeAt(4, wonReward())).toBe("paid");
    expect(outcomeAt(4)).toBe("placed");
    // A zero-value reward row is not a win, whatever its shape says.
    expect(outcomeAt(4, wonReward({ amount_usdt: "0" }))).toBe("placed");
  });

  it("reports unranked when the viewer has no row on the board", () => {
    expect(buildLeagueReveal(input({ selfId: "nobody" })).outcome).toBe(
      "unranked",
    );
  });
});
