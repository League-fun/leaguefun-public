import { describe, expect, it } from "vitest";
import type { GlobalLeaderboard, LeaderboardEntry } from "./api/types.ts";
import {
  hasGlobalRank,
  mergeLeaderboardPages,
  nextLeaderboardOffset,
  searchLeaderboard,
} from "./leaderboard.ts";

function entry(overrides: Partial<LeaderboardEntry> = {}): LeaderboardEntry {
  return {
    rank: 1,
    privy_user_id: "did:privy:p1",
    username: "player_one",
    pfp_index: 0,
    x_handle: null,
    rank_change: null,
    xp: 100,
    leagues_won: 1,
    leagues_lost: 0,
    win_rate: 1,
    badge_bonus: 1,
    xp_earned: 100,
    ...overrides,
  };
}

function page(count: number, total: number, startRank = 1): GlobalLeaderboard {
  return {
    total,
    entries: Array.from({ length: count }, (_, i) =>
      entry({
        rank: startRank + i,
        privy_user_id: `did:privy:r${startRank + i}`,
        username: `player_${startRank + i}`,
      }),
    ),
  };
}

describe("nextLeaderboardOffset", () => {
  it("advances by the rows actually received", () => {
    expect(nextLeaderboardOffset(page(50, 300), 0, 50)).toBe(50);
    expect(nextLeaderboardOffset(page(50, 300), 50, 50)).toBe(100);
  });

  it("stops on a short page even when total claims more", () => {
    // total is re-counted per request, so a board that shrank between pages
    // could promise an offset that answers with zero rows forever.
    expect(nextLeaderboardOffset(page(20, 300), 100, 50)).toBeNull();
    expect(nextLeaderboardOffset(page(0, 300), 100, 50)).toBeNull();
  });

  it("stops when everything is loaded, including on an exact page boundary", () => {
    // 100 players, page size 50: the second page comes back full, so without
    // the loaded >= total check the walk costs one empty request.
    expect(nextLeaderboardOffset(page(50, 100), 50, 50)).toBeNull();
    expect(nextLeaderboardOffset(page(50, 40), 0, 50)).toBeNull();
  });
});

describe("mergeLeaderboardPages", () => {
  it("flattens pages in order", () => {
    const merged = mergeLeaderboardPages([page(2, 4, 1), page(2, 4, 3)]);
    expect(merged.entries.map((e) => e.rank)).toEqual([1, 2, 3, 4]);
    expect(merged.total).toBe(4);
  });

  it("is empty (total 0) with no pages", () => {
    expect(mergeLeaderboardPages([])).toEqual({ entries: [], total: 0 });
  });

  it("dedupes a player served by two pages, keeping the earlier (better) row", () => {
    // Offset pagination over a moving board: the player at rank 50 dropped to
    // 51 while page 2 was in flight and arrives twice. One row per DID, the
    // first one, or React's key by privy_user_id collides.
    const first = page(2, 4, 1);
    const second: GlobalLeaderboard = {
      total: 4,
      entries: [
        entry({ rank: 3, privy_user_id: "did:privy:r2", username: "moved" }),
        entry({ rank: 4, privy_user_id: "did:privy:r4", username: "p4" }),
      ],
    };
    const merged = mergeLeaderboardPages([first, second]);
    expect(merged.entries.map((e) => e.privy_user_id)).toEqual([
      "did:privy:r1",
      "did:privy:r2",
      "did:privy:r4",
    ]);
    // The kept copy is page 1's (rank 2), not the stale re-serve (rank 3).
    expect(merged.entries[1]?.rank).toBe(2);
  });

  it("reports the freshest total — the last page's", () => {
    const merged = mergeLeaderboardPages([page(50, 300), page(50, 301, 51)]);
    expect(merged.total).toBe(301);
  });
});

describe("searchLeaderboard", () => {
  const entries = [
    entry({ privy_user_id: "did:privy:a", username: "satoshi_fan" }),
    entry({
      privy_user_id: "did:privy:b",
      username: "hal_finney",
      x_handle: "HalFinney",
    }),
    entry({ privy_user_id: "did:privy:c", username: "third" }),
  ];

  it("returns the SAME array for an empty or whitespace query", () => {
    // Identity, not a copy — a non-searching render must do no work.
    expect(searchLeaderboard(entries, "")).toBe(entries);
    expect(searchLeaderboard(entries, "   ")).toBe(entries);
  });

  it("matches usernames case-insensitively", () => {
    expect(
      searchLeaderboard(entries, "SATOSHI").map((e) => e.username),
    ).toEqual(["satoshi_fan"]);
  });

  it("matches the X handle, with or without the @", () => {
    // A player displayed as @HalFinney must be findable by the handle the
    // screen shows and by their username.
    expect(searchLeaderboard(entries, "@halfin")).toHaveLength(1);
    expect(searchLeaderboard(entries, "halfinney")).toHaveLength(1);
    expect(searchLeaderboard(entries, "hal_fin")).toHaveLength(1);
  });

  it("matches the DID (v1 back-compat)", () => {
    expect(
      searchLeaderboard(entries, "did:privy:c").map((e) => e.username),
    ).toEqual(["third"]);
  });

  it("returns nothing rather than everything on a miss", () => {
    expect(searchLeaderboard(entries, "nobody")).toEqual([]);
  });
});

describe("hasGlobalRank", () => {
  it("says yes for a ranked player, whatever the rank is", () => {
    // The profile is the only input, so a player inside the loaded pages still
    // gets the pinned line: rank 1 and rank 275 answer identically.
    expect(hasGlobalRank({ global_rank: 1, xp: 900 })).toBe(true);
    expect(hasGlobalRank({ global_rank: 15, xp: 120 })).toBe(true);
    expect(hasGlobalRank({ global_rank: 275, xp: 5 })).toBe(true);
  });

  it("says yes for a player with XP but no rank yet", () => {
    // Every account is ranked, so this arm is defensive: a board that went
    // back to ranking only scorers must not answer a player's XP with silence.
    expect(hasGlobalRank({ global_rank: 0, xp: 42 })).toBe(true);
  });

  it("says no for a fresh account and for no profile at all", () => {
    // `undefined` is what an unresolved query, or one disabled for a
    // signed-out visitor, hands over.
    expect(hasGlobalRank({ global_rank: 0, xp: 0 })).toBe(false);
    expect(hasGlobalRank(undefined)).toBe(false);
    expect(hasGlobalRank(null)).toBe(false);
  });
});
