import { describe, expect, it } from "vitest";
import type { League } from "./api/types.ts";
import { appHomePath, landingCta, landingLeagues } from "./landing.ts";

describe("landingCta", () => {
  it("sends a signed-in player to the dashboard", () => {
    expect(landingCta({ isAuthenticated: true, modalSignIn: true })).toEqual({
      to: "/leagues",
      signInFirst: false,
    });
  });

  // Signup is open: no invite screen sits before sign-in (docs/DECISIONS.md,
  // 2026-10-06).
  it("signs a visitor in over the page, then sends them to the dashboard", () => {
    expect(landingCta({ isAuthenticated: false, modalSignIn: true })).toEqual({
      to: "/leagues",
      signInFirst: true,
    });
  });

  it("sends a visitor to /login when the build has no sign-in modal", () => {
    expect(landingCta({ isAuthenticated: false, modalSignIn: false })).toEqual({
      to: "/login",
      signInFirst: false,
    });
  });
});

describe("appHomePath", () => {
  it("sends a visitor home to the marketing page", () => {
    expect(appHomePath({ isAuthenticated: false })).toBe("/");
  });

  it("sends a signed-in player home to the dashboard", () => {
    expect(appHomePath({ isAuthenticated: true })).toBe("/leagues");
  });
});

const NOW = Date.parse("2026-06-15T12:00:00Z");
const hours = (n: number) => new Date(NOW + n * 3_600_000).toISOString();

function league(overrides: Partial<League> = {}): League {
  return {
    id: "league-1",
    name: "Degen Summer #32",
    entry_code: null,
    enrollment_start: hours(-1),
    enrollment_end: hours(1),
    start_time: hours(1),
    end_time: hours(5),
    entry_fee: 500,
    supported_coins: [{ id: "bitcoin", symbol: "btc", image: "" }],
    league_type: "scheduled",
    sponsor_amount_usdt: 0,
    super_subs: null,
    joined: false,
    revealed: false,
    participant_count: 8,
    chain: "eip155:8453",
    chain_name: "Base",
    deployment_id: "base-deployment",
    prize_pool: "0",
    discordGate: null,
    unlisted: false,
    ...overrides,
  };
}

const ids = (summaries: { league: League }[]) =>
  summaries.map((summary) => summary.league.id);

describe("landingLeagues", () => {
  it("features the joinable league with the largest prize pool", () => {
    const { featured, cards } = landingLeagues(
      [
        league({ id: "small", prize_pool: "4750000" }),
        league({ id: "big", prize_pool: "150000000", entry_fee: 0 }),
      ],
      NOW,
    );
    expect(featured?.league.id).toBe("big");
    expect(ids(cards)).toEqual(["big", "small"]);
  });

  it("never features a league a visitor cannot join", () => {
    const { featured, cards } = landingLeagues(
      [
        league({
          id: "running",
          prize_pool: "900000000",
          enrollment_end: hours(-2),
          start_time: hours(-2),
        }),
        league({ id: "open", prize_pool: "1000000" }),
      ],
      NOW,
    );
    expect(featured?.league.id).toBe("open");
    expect(ids(cards)).toEqual(["open", "running"]);
  });

  it("has no featured league when nothing is open, and still lists cards", () => {
    const { featured, cards } = landingLeagues(
      [
        league({
          id: "soon",
          enrollment_start: hours(2),
          enrollment_end: hours(3),
          start_time: hours(3),
        }),
      ],
      NOW,
    );
    expect(featured).toBeNull();
    expect(ids(cards)).toEqual(["soon"]);
  });

  it("leaves out private leagues", () => {
    const { featured, cards } = landingLeagues(
      [league({ id: "private", league_type: "custom", entry_code: "ABC" })],
      NOW,
    );
    expect(featured).toBeNull();
    expect(cards).toEqual([]);
  });

  it("shows at most four cards", () => {
    const many = Array.from({ length: 6 }, (_, index) =>
      league({ id: `league-${index}` }),
    );
    expect(landingLeagues(many, NOW).cards).toHaveLength(4);
  });

  // A new visitor has no XP and no linked Discord, so the hero cannot promise
  // a gated league. The cards still list it, with its gate badges.
  it("does not feature a Discord-gated or XP-gated league", () => {
    const { featured, cards } = landingLeagues(
      [
        league({ id: "open", prize_pool: "4750000" }),
        league({
          id: "discord",
          prize_pool: "900000000",
          discordGate: { guildName: "Degens", roleNames: [], inviteUrl: null },
        }),
        league({ id: "xp", prize_pool: "800000000", min_xp: 100 }),
      ],
      NOW,
    );
    expect(featured?.league.id).toBe("open");
    expect(ids(cards)).toContain("discord");
    expect(ids(cards)).toContain("xp");
  });

  it("features nothing when every joinable league is gated", () => {
    const { featured } = landingLeagues(
      [league({ id: "xp", min_xp: 100 })],
      NOW,
    );
    expect(featured).toBeNull();
  });
});
