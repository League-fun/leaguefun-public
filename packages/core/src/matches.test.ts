import { describe, expect, it } from "vitest";
import type { LeagueLeaderboardEntry, Match, MatchEnemy } from "./api/types.ts";
import {
  buildMatchRounds,
  filterLeaderboard,
  findOwnEntry,
  isMatchResolved,
  isMatchUpcoming,
  isShort,
  leagueStanding,
  lineupCoinIds,
  matchOutcome,
  matchRecord,
  matchTimeMs,
  resolveMatchRound,
  scoreToPercent,
  VIEWER_LABEL,
} from "./matches.ts";

const NOW = Date.UTC(2026, 2, 6, 12, 0, 0);
const hours = (n: number) => new Date(NOW + n * 3_600_000).toISOString();

function enemy(overrides: Partial<MatchEnemy> = {}): MatchEnemy {
  return {
    id: "did:privy:rival",
    username: "rival",
    pfp_index: 4,
    captain: "ripple",
    players: ["tron", "polkadot", "chainlink", "litecoin"],
    score: 0.011,
    points: 0,
    ...overrides,
  };
}

function match(overrides: Partial<Match> = {}): Match {
  return {
    captain: "bitcoin",
    players: ["ethereum", "solana", "dogecoin", "cardano"],
    score: 0.042,
    points: 3,
    time: hours(-24),
    enemy: enemy(),
    ...overrides,
  };
}

describe("matchTimeMs", () => {
  it("parses an ISO timestamp", () => {
    expect(matchTimeMs(hours(0))).toBe(NOW);
  });

  it("is NaN for the empty and malformed values the column allows", () => {
    expect(Number.isNaN(matchTimeMs(""))).toBe(true);
    expect(Number.isNaN(matchTimeMs("not a date"))).toBe(true);
    expect(Number.isNaN(matchTimeMs(null))).toBe(true);
    expect(Number.isNaN(matchTimeMs(undefined))).toBe(true);
  });
});

describe("scoreToPercent", () => {
  it("turns the API's fraction into the percent the card prints", () => {
    expect(scoreToPercent(0.042)).toBeCloseTo(4.2, 10);
    expect(scoreToPercent(-0.015)).toBeCloseTo(-1.5, 10);
    expect(scoreToPercent(0)).toBe(0);
  });

  it("keeps 'no number' distinct from zero", () => {
    expect(scoreToPercent(null)).toBeNull();
    expect(scoreToPercent(undefined)).toBeNull();
    expect(scoreToPercent(Number.NaN)).toBeNull();
    expect(scoreToPercent(Number.POSITIVE_INFINITY)).toBeNull();
  });
});

describe("isMatchResolved", () => {
  it("needs both scores when there was an opponent", () => {
    expect(isMatchResolved(match())).toBe(true);
    expect(isMatchResolved(match({ score: null }))).toBe(false);
    expect(isMatchResolved(match({ enemy: enemy({ score: null }) }))).toBe(
      false,
    );
  });

  it("needs only the viewer's score on a bye", () => {
    expect(isMatchResolved(match({ enemy: null }))).toBe(true);
    expect(isMatchResolved(match({ enemy: null, score: null }))).toBe(false);
  });
});

describe("isMatchUpcoming", () => {
  it("is true only for a future round", () => {
    expect(isMatchUpcoming(match({ time: hours(2) }), NOW)).toBe(true);
    expect(isMatchUpcoming(match({ time: hours(-2) }), NOW)).toBe(false);
  });

  it("treats an undated round as past rather than hiding it in the future", () => {
    expect(isMatchUpcoming(match({ time: "" }), NOW)).toBe(false);
  });
});

describe("matchOutcome", () => {
  it("compares scores on a resolved round", () => {
    expect(matchOutcome(match(), NOW)).toBe("win");
    expect(matchOutcome(match({ score: 0.001 }), NOW)).toBe("loss");
    expect(matchOutcome(match({ score: 0.011 }), NOW)).toBe("draw");
  });

  it("counts a bye as a win", () => {
    expect(matchOutcome(match({ enemy: null }), NOW)).toBe("win");
  });

  it("is pending for a future round even though the API seeds scores at 0", () => {
    expect(
      matchOutcome(
        match({
          time: hours(24),
          score: 0,
          points: 0,
          enemy: enemy({ score: 0, points: 0 }),
        }),
        NOW,
      ),
    ).toBe("pending");
  });

  it("is pending — not a loss — for a past round the scheduler hasn't scored", () => {
    expect(matchOutcome(match({ score: null, points: null }), NOW)).toBe(
      "pending",
    );
    expect(matchOutcome(match({ enemy: enemy({ score: null }) }), NOW)).toBe(
      "pending",
    );
  });
});

describe("resolveMatchRound", () => {
  it("marks exactly one winner and names the viewer", () => {
    const round = resolveMatchRound(match(), 3, { nowMs: NOW, username: "me" });
    expect(round.round).toBe(3);
    expect(round.outcome).toBe("win");
    expect(round.pending).toBe(false);
    expect(round.bye).toBe(false);
    expect(round.you.username).toBe("me");
    expect(round.you.winner).toBe(true);
    expect(round.opponent?.winner).toBe(false);
    expect(round.you.changePercent).toBeCloseTo(4.2, 10);
    expect(round.opponent?.changePercent).toBeCloseTo(1.1, 10);
    expect(round.points).toBe(3);
  });

  it("flips the medal to the opponent on a defeat", () => {
    const round = resolveMatchRound(match({ score: 0.001 }), 1, { nowMs: NOW });
    expect(round.outcome).toBe("loss");
    expect(round.you.winner).toBe(false);
    expect(round.opponent?.winner).toBe(true);
  });

  it("gives nobody a medal on a draw", () => {
    const round = resolveMatchRound(match({ score: 0.011 }), 1, { nowMs: NOW });
    expect(round.you.winner).toBe(false);
    expect(round.opponent?.winner).toBe(false);
  });

  it("withholds scores and points on a pending round", () => {
    const round = resolveMatchRound(match({ time: hours(24) }), 4, {
      nowMs: NOW,
    });
    expect(round.pending).toBe(true);
    expect(round.upcoming).toBe(true);
    expect(round.you.score).toBeNull();
    expect(round.you.changePercent).toBeNull();
    expect(round.opponent?.changePercent).toBeNull();
    expect(round.points).toBeNull();
  });

  it("carries both faces: the opponent's from the payload, the viewer's from the caller", () => {
    const round = resolveMatchRound(match(), 1, { nowMs: NOW, pfpIndex: 9 });
    expect(round.you.pfpIndex).toBe(9);
    expect(round.opponent?.pfpIndex).toBe(4);
  });

  it("leaves the viewer faceless when the caller cannot supply their index", () => {
    expect(
      resolveMatchRound(match(), 1, { nowMs: NOW }).you.pfpIndex,
    ).toBeNull();
  });

  it("falls back to 'You' for a blank or missing username", () => {
    expect(resolveMatchRound(match(), 1, { nowMs: NOW }).you.username).toBe(
      VIEWER_LABEL,
    );
    expect(
      resolveMatchRound(match(), 1, { nowMs: NOW, username: "   " }).you
        .username,
    ).toBe(VIEWER_LABEL);
  });

  it("reports a bye with no opponent side", () => {
    const round = resolveMatchRound(match({ enemy: null }), 2, { nowMs: NOW });
    expect(round.bye).toBe(true);
    expect(round.opponent).toBeNull();
    expect(round.you.winner).toBe(true);
  });

  it("copies the lineups rather than aliasing the API payload", () => {
    const source = match();
    const round = resolveMatchRound(source, 1, { nowMs: NOW });
    round.you.players.push("intruder");
    expect(source.players).toHaveLength(4);
  });
});

describe("buildMatchRounds", () => {
  /** Rounds arrive out of order, exactly as the DB hands them over. */
  const schedule: Match[] = [
    match({ time: hours(24), score: 0, points: 0 }), // round 4 (future)
    match({ time: hours(-48), score: 0.03 }), // round 1
    match({ time: hours(48), score: 0, points: 0 }), // round 5 (further future)
    match({ time: hours(-24), score: 0.001 }), // round 2
    match({ time: hours(-2), score: null, points: null }), // round 3 (unscored)
  ];

  it("numbers rounds chronologically over the FULL schedule", () => {
    const rounds = buildMatchRounds(schedule, { nowMs: NOW });
    const byTime = new Map(rounds.map((r) => [r.time, r.round]));
    expect(byTime.get(hours(-48))).toBe(1);
    expect(byTime.get(hours(-24))).toBe(2);
    expect(byTime.get(hours(-2))).toBe(3);
    expect(byTime.get(hours(24))).toBe(4);
  });

  it("shows the next round first, then played rounds newest to oldest", () => {
    const rounds = buildMatchRounds(schedule, { nowMs: NOW });
    expect(rounds.map((r) => r.round)).toEqual([4, 3, 2, 1]);
  });

  it("hides the schedule beyond the next round", () => {
    const rounds = buildMatchRounds(schedule, { nowMs: NOW });
    expect(rounds.some((r) => r.round === 5)).toBe(false);
  });

  it("reveals more future rounds when asked, and none at limit 0", () => {
    expect(
      buildMatchRounds(schedule, { nowMs: NOW, upcomingLimit: 2 }).map(
        (r) => r.round,
      ),
    ).toEqual([4, 5, 3, 2, 1]);
    expect(
      buildMatchRounds(schedule, { nowMs: NOW, upcomingLimit: 0 }).map(
        (r) => r.round,
      ),
    ).toEqual([3, 2, 1]);
  });

  it("returns nothing for an empty schedule", () => {
    expect(buildMatchRounds([], { nowMs: NOW })).toEqual([]);
  });

  it("keeps an undated round in the list instead of dropping it", () => {
    const rounds = buildMatchRounds([match({ time: "" })], { nowMs: NOW });
    expect(rounds).toHaveLength(1);
    expect(Number.isNaN(rounds[0]?.timeMs as number)).toBe(true);
  });

  it("surfaces an undated round at the TOP of the played list, not the bottom", () => {
    // An undated row is a data bug. The list ends with the oldest round, which
    // is where a bug is easiest to miss, so it must not sort earliest.
    const rounds = buildMatchRounds(
      [
        match({ time: hours(-48), score: 0.03 }),
        match({ time: "" }),
        match({ time: hours(-24), score: 0.001 }),
      ],
      { nowMs: NOW },
    );
    expect(rounds.map((r) => r.time)).toEqual(["", hours(-24), hours(-48)]);
    // ...and it does not claim to have been round 1.
    expect(rounds[0]?.round).toBe(3);
  });

  it("orders deterministically when several rounds are undated", () => {
    // Two undated rows make a subtracting comparator return NaN, which leaves
    // the order to the engine — the same data rendering differently per
    // browser. Sorting twice must agree.
    const schedule = [
      match({ time: "", score: 0.01 }),
      match({ time: hours(-24), score: 0.001 }),
      match({ time: "not a date", score: 0.02 }),
    ];
    const once = buildMatchRounds(schedule, { nowMs: NOW });
    const twice = buildMatchRounds(schedule, { nowMs: NOW });
    expect(once.map((r) => r.time)).toEqual(twice.map((r) => r.time));
    expect(once).toHaveLength(3);
    // The dated round is still the oldest-shown, i.e. last.
    expect(once[2]?.time).toBe(hours(-24));
  });
});

describe("matchRecord", () => {
  it("counts resolved rounds only, so a pending round is not a loss", () => {
    const rounds = buildMatchRounds(
      [
        match({ time: hours(-48), score: 0.03 }), // win
        match({ time: hours(-24), score: 0.001 }), // loss
        match({ time: hours(-12), score: 0.011 }), // draw
        match({ time: hours(-2), score: null, points: null }), // unscored
        match({ time: hours(24), score: 0, points: 0 }), // future
      ],
      { nowMs: NOW },
    );
    expect(matchRecord(rounds)).toEqual({
      wins: 1,
      losses: 1,
      draws: 1,
      played: 3,
      winRate: 1 / 3,
    });
  });

  it("has no win rate before anything is scored", () => {
    expect(matchRecord([])).toEqual({
      wins: 0,
      losses: 0,
      draws: 0,
      played: 0,
      winRate: null,
    });
  });
});

describe("findOwnEntry", () => {
  const entries: LeagueLeaderboardEntry[] = [
    {
      id: "did:privy:me",
      username: "me",
      x_handle: null,
      pfp_index: 1,
      captain: "bitcoin",
      players: [],
      lp: 5,
      rank: 1,
      expected_payout_usdt: "0",
      expected_payout_usdt_decimal: "0",
      claimed_badge: null,
    },
    {
      id: "did:privy:rival",
      username: "rival",
      x_handle: null,
      pfp_index: 2,
      captain: "ethereum",
      players: [],
      lp: 2,
      rank: 2,
      expected_payout_usdt: "0",
      expected_payout_usdt_decimal: "0",
      claimed_badge: null,
    },
  ];

  it("keys off the DID", () => {
    expect(findOwnEntry(entries, "did:privy:me")?.username).toBe("me");
  });

  it("is null without a DID, without entries, or when absent", () => {
    expect(findOwnEntry(entries, null)).toBeNull();
    expect(findOwnEntry(null, "did:privy:me")).toBeNull();
    expect(findOwnEntry(undefined, "did:privy:me")).toBeNull();
    expect(findOwnEntry(entries, "did:privy:ghost")).toBeNull();
  });

  it("filters standings case-insensitively and returns the list untouched when idle", () => {
    expect(filterLeaderboard(entries, "RIV").map((e) => e.username)).toEqual([
      "rival",
    ]);
    expect(filterLeaderboard(entries, "  ")).toBe(entries);
    expect(filterLeaderboard(entries, "nobody")).toEqual([]);
  });
});

describe("leagueStanding", () => {
  function board(
    ...rows: Partial<LeagueLeaderboardEntry>[]
  ): LeagueLeaderboardEntry[] {
    return rows.map((row, i) => ({
      id: `did:privy:p${i}`,
      username: `p${i}`,
      x_handle: null,
      pfp_index: 0,
      captain: "bitcoin",
      players: [],
      lp: 0,
      rank: i + 1,
      expected_payout_usdt: "0",
      expected_payout_usdt_decimal: "0",
      claimed_badge: null,
      ...row,
    }));
  }

  it("reads the rank and the payout off the SAME row", () => {
    const entries = board(
      { id: "did:privy:leader", expected_payout_usdt: "30000000" },
      { id: "did:privy:me", expected_payout_usdt: "12500000" },
      { id: "did:privy:tail" },
    );
    expect(leagueStanding(entries, "did:privy:me")).toEqual({
      rank: 2,
      fieldSize: 3,
      expectedPayout: 12_500_000n,
    });
  });

  it("counts the field from the board, not from a participant count", () => {
    // `participant_count` on the league row and this board are two different
    // backend queries; "#1 of 1" must be internally consistent regardless.
    expect(
      leagueStanding(board({ id: "did:privy:me" }), "did:privy:me"),
    ).toEqual({ rank: 1, fieldSize: 1, expectedPayout: 0n });
  });

  it("survives a payout the API did not send as an integer string", () => {
    // parseAtomicOr0's contract, asserted at this call site because a card
    // printing NaN is worse than one printing $0.00.
    const entries = board({
      id: "did:privy:me",
      expected_payout_usdt: "not-a-number",
    });
    expect(leagueStanding(entries, "did:privy:me")?.expectedPayout).toBe(0n);
  });

  it("is null with no board, no DID, or no row for this player", () => {
    const entries = board({ id: "did:privy:me" });
    expect(leagueStanding(entries, "did:privy:ghost")).toBeNull();
    expect(leagueStanding(entries, null)).toBeNull();
    expect(leagueStanding(undefined, "did:privy:me")).toBeNull();
    expect(leagueStanding([], "did:privy:me")).toBeNull();
  });
});

describe("lineupCoinIds", () => {
  it("puts the captain first and caps the lineup", () => {
    expect(
      lineupCoinIds({
        captain: "bitcoin",
        players: ["ethereum", "solana", "dogecoin", "cardano", "ripple"],
      }),
    ).toEqual(["bitcoin", "ethereum", "solana", "dogecoin", "cardano"]);
  });

  it("drops empty slots rather than rendering a blank circle", () => {
    expect(
      lineupCoinIds({ captain: "bitcoin", players: ["", "solana"] }),
    ).toEqual(["bitcoin", "solana"]);
  });

  it("honours an explicit limit", () => {
    expect(
      lineupCoinIds({ captain: "bitcoin", players: ["ethereum"] }, 1),
    ).toEqual(["bitcoin"]);
  });
});

describe("MatchSide.shortCoins / isShort — the direction on a match card", () => {
  it("carries the Down set through both sides of the card", () => {
    const round = resolveMatchRound(
      match({
        short_coins: ["solana"],
        enemy: enemy({ short_coins: ["ripple", "tron"] }),
      }),
      1,
      { nowMs: NOW },
    );
    expect(round.you.shortCoins).toEqual(["solana"]);
    expect(round.opponent?.shortCoins).toEqual(["ripple", "tron"]);
  });

  it("reads a missing set as an all-Up team, not as missing data", () => {
    // An older API, a cached response, or a team drafted before directions
    // existed. All three mean the same thing.
    const round = resolveMatchRound(match(), 1, { nowMs: NOW });
    expect(round.you.shortCoins).toEqual([]);
    expect(round.opponent?.shortCoins).toEqual([]);
  });

  it("keeps the direction on an UNRESOLVED round, where the scores are null", () => {
    // The scores wait for the scheduler; the directions were fixed at the
    // draft and are what the lineup shows in the meantime.
    const round = resolveMatchRound(
      match({ time: hours(24), short_coins: ["solana"] }),
      2,
      { nowMs: NOW },
    );
    expect(round.pending).toBe(true);
    expect(round.you.score).toBeNull();
    expect(round.you.shortCoins).toEqual(["solana"]);
  });

  it("answers isShort per coin, and false for a bye's missing side", () => {
    const round = resolveMatchRound(match({ short_coins: ["solana"] }), 1, {
      nowMs: NOW,
    });
    expect(isShort(round.you, "solana")).toBe(true);
    expect(isShort(round.you, "bitcoin")).toBe(false);
    expect(isShort(round.opponent, "ripple")).toBe(false);
    expect(isShort(null, "solana")).toBe(false);
    expect(isShort(undefined, "solana")).toBe(false);
  });

  it("copies the array, so a caller cannot mutate the response", () => {
    const row = match({ short_coins: ["solana"] });
    const round = resolveMatchRound(row, 1, { nowMs: NOW });
    round.you.shortCoins.push("bitcoin");
    expect(row.short_coins).toEqual(["solana"]);
  });
});
