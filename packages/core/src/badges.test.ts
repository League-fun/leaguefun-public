import { describe, expect, it } from "vitest";
import {
  BADGE_LADDER,
  badgeRank,
  badgeTierForMultiplier,
  badgeTileHeldWithoutStreak,
  badgeTileStatus,
  claimableBadges,
  formatMultiplier,
  tierDisplayName,
} from "./badges.ts";

type TileStreak = Parameters<typeof badgeTileStatus>[1];

describe("badge ladder", () => {
  it("matches the backend's thresholds and multipliers", () => {
    expect(BADGE_LADDER.map((rung) => [rung.streak, rung.multiplier])).toEqual([
      [2, 1.2],
      [4, 1.4],
      [8, 1.6],
      [16, 2.0],
    ]);
  });

  it("ranks tiers for the no-downgrade comparison", () => {
    expect(badgeRank(null)).toBe(0);
    expect(badgeRank("rookie")).toBe(1);
    expect(badgeRank("pro")).toBe(4);
  });
});

describe("claimableBadges", () => {
  it("offers everything earned when nothing is claimed", () => {
    expect(
      claimableBadges({
        earned_badges: ["rookie", "expert"],
        claimed_badge: null,
      }),
    ).toEqual(["rookie", "expert"]);
  });

  it("never offers the held tier (idempotent no-op server-side) or below (no-downgrade)", () => {
    expect(
      claimableBadges({
        earned_badges: ["rookie", "expert", "master"],
        claimed_badge: "expert",
      }),
    ).toEqual(["master"]);
    expect(
      claimableBadges({
        earned_badges: ["rookie", "expert", "master"],
        claimed_badge: "master",
      }),
    ).toEqual([]);
  });

  it("trusts the server's earned list over any streak math", () => {
    // A purchased PRO shows up in claimed_badge without earned_badges ever
    // listing it — and nothing below it becomes claimable.
    expect(
      claimableBadges({ earned_badges: ["rookie"], claimed_badge: "pro" }),
    ).toEqual([]);
  });
});

describe("formatMultiplier", () => {
  it("prints the × form", () => {
    expect(formatMultiplier(1.2)).toBe("×1.2");
    expect(formatMultiplier(2)).toBe("×2.0");
  });
});

describe("tierDisplayName", () => {
  it("names all four tiers, with PRO in full caps", () => {
    expect(tierDisplayName("rookie")).toBe("Rookie");
    expect(tierDisplayName("expert")).toBe("Expert");
    expect(tierDisplayName("master")).toBe("Master");
    expect(tierDisplayName("pro")).toBe("PRO");
  });
});

describe("badgeTileHeldWithoutStreak", () => {
  it("holds PRO below 16 waves and reads it as ordinary progress from 16 on", () => {
    for (const [waves, held] of [
      [0, true],
      [15, true],
      [16, false],
      [40, false],
    ] as const) {
      expect(badgeTileHeldWithoutStreak("pro", waves), `${waves} waves`).toBe(
        held,
      );
    }
  });

  it("never holds a lower tier, however far under its threshold", () => {
    // Demotion runs at wave-close, not with the streak, so an EARNED master
    // legitimately reads `current_streak: 0` until the sweep clears it. Its
    // real 0/8 is the state; calling it held would hide the lost streak.
    for (const tier of ["rookie", "expert", "master"] as const) {
      expect(badgeTileHeldWithoutStreak(tier, 0)).toBe(false);
      expect(badgeTileHeldWithoutStreak(tier, 7)).toBe(false);
      expect(badgeTileHeldWithoutStreak(tier, 40)).toBe(false);
    }
  });
});

describe("badgeTierForMultiplier", () => {
  it("reads every ladder rung back out of its multiplier", () => {
    // The exact inverse of the ladder — the leaderboard row's `badge_bonus`
    // IS `badges.MultiplierFor(claimed_badge)` on the Go side, so this must
    // round-trip for all four tiers or the board draws the wrong gem.
    for (const rung of BADGE_LADDER) {
      expect(badgeTierForMultiplier(rung.multiplier)).toBe(rung.tier);
    }
  });

  it("treats 1.0 — the no-badge multiplier — as no tier", () => {
    expect(badgeTierForMultiplier(1)).toBeNull();
    expect(badgeTierForMultiplier(1.0)).toBeNull();
  });

  it("tolerates float64 drift on the wire", () => {
    // The multiplier crosses JSON as a float64; 1.4 is not exactly
    // representable, and an === comparison would silently drop the gem.
    expect(badgeTierForMultiplier(1.4000000000000001)).toBe("expert");
    expect(badgeTierForMultiplier(1.5999999999999999)).toBe("master");
  });

  it("returns null for anything off the ladder", () => {
    expect(badgeTierForMultiplier(1.3)).toBeNull();
    expect(badgeTierForMultiplier(0)).toBeNull();
    expect(badgeTierForMultiplier(Number.NaN)).toBeNull();
    expect(badgeTierForMultiplier(null)).toBeNull();
    expect(badgeTierForMultiplier(undefined)).toBeNull();
  });
});

describe("badgeTileStatus", () => {
  it("reads the held tier and everything below it as claimed", () => {
    const streak: TileStreak = {
      earned_badges: ["rookie", "expert"],
      claimed_badge: "expert",
    };
    expect(badgeTileStatus("rookie", streak)).toBe("claimed");
    expect(badgeTileStatus("expert", streak)).toBe("claimed");
  });

  it("offers an earned tier above the held one, and locks the rest", () => {
    const streak: TileStreak = {
      earned_badges: ["rookie", "expert"],
      claimed_badge: "rookie",
    };
    expect(badgeTileStatus("expert", streak)).toBe("claimable");
    expect(badgeTileStatus("master", streak)).toBe("locked");
    expect(badgeTileStatus("pro", streak)).toBe("locked");
  });

  it("locks every tile for a player with no streak, and claims every tile for a PRO", () => {
    expect(
      badgeTileStatus("rookie", { earned_badges: [], claimed_badge: null }),
    ).toBe("locked");
    const pro: TileStreak = { earned_badges: [], claimed_badge: "pro" };
    for (const tier of ["rookie", "expert", "master", "pro"] as const) {
      expect(badgeTileStatus(tier, pro)).toBe("claimed");
    }
  });
});
