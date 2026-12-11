import { describe, expect, it } from "vitest";
import type { League } from "./api/types.ts";
import {
  canJoin,
  countdownTarget,
  featuredLeague,
  groupLeagues,
  isCustomLeague,
  isXpOnlyLeague,
  leagueBadge,
  leaguePhase,
  leaguePhaseBadge,
  leaguePrize,
  leagueTypeLabel,
  leagueUnavailableReason,
  sortLeagues,
  summarizeLeague,
  visibleCompletedLeagues,
} from "./leagues.ts";

const NOW = Date.parse("2026-06-15T12:00:00Z");
const hours = (n: number) => new Date(NOW + n * 3_600_000).toISOString();

function league(overrides: Partial<League> = {}): League {
  return {
    id: "league-1",
    name: "Degen Summer '26 - #7",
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

describe("leaguePhase", () => {
  it("walks upcoming -> enrolling -> active -> completed", () => {
    const l = league({
      enrollment_start: hours(1),
      enrollment_end: hours(2),
      start_time: hours(2),
      end_time: hours(3),
    });
    expect(leaguePhase(l, NOW)).toBe("upcoming");
    expect(leaguePhase(l, NOW + 1.5 * 3_600_000)).toBe("enrolling");
    expect(leaguePhase(l, NOW + 2.5 * 3_600_000)).toBe("active");
    expect(leaguePhase(l, NOW + 4 * 3_600_000)).toBe("completed");
  });

  it("treats each boundary as belonging to the later phase", () => {
    // Matching the backend: enrollment is closed the instant enrollment_end
    // passes (`now.After(league.EnrollmentEnd)` rejects the join).
    const l = league({
      enrollment_start: hours(0),
      enrollment_end: hours(1),
      end_time: hours(2),
    });
    expect(leaguePhase(l, NOW)).toBe("enrolling");
    expect(leaguePhase(l, NOW + 3_600_000)).toBe("active");
    expect(leaguePhase(l, NOW + 2 * 3_600_000)).toBe("completed");
  });
});

describe("canJoin", () => {
  it("is true only while enrolling and not already joined", () => {
    expect(canJoin(league(), NOW)).toBe(true);
    expect(canJoin(league({ joined: true }), NOW)).toBe(false);
    expect(canJoin(league({ enrollment_start: hours(1) }), NOW)).toBe(false);
    expect(canJoin(league({ enrollment_end: hours(-0.5) }), NOW)).toBe(false);
  });
});

describe("countdownTarget", () => {
  it("points at the deadline that matters for the current phase", () => {
    // upcoming and enrolling share the "Starts in" wording
    // (Figma 120:16) but keep distinct targets underneath.
    expect(
      countdownTarget(league({ enrollment_start: hours(2) }), NOW),
    ).toEqual({ label: "Starts in", iso: hours(2) });
    expect(countdownTarget(league(), NOW)).toEqual({
      label: "Starts in",
      iso: league().enrollment_end,
    });
    expect(
      countdownTarget(league({ enrollment_end: hours(-1) }), NOW)?.label,
    ).toBe("Ends in");
    expect(countdownTarget(league({ end_time: hours(-1) }), NOW)).toBeNull();
  });
});

describe("isCustomLeague", () => {
  it("keys off the entry code, with league_type as a backstop", () => {
    expect(isCustomLeague(league())).toBe(false);
    expect(isCustomLeague(league({ entry_code: "ABC123" }))).toBe(true);
    expect(isCustomLeague(league({ league_type: "custom" }))).toBe(true);
  });
});

describe("summarizeLeague", () => {
  it("converts wire cents into atomic USDC once, at the edge", () => {
    const summary = summarizeLeague(
      league({ entry_fee: 2_000, participant_count: 5 }),
      NOW,
    );
    expect(summary.entryFee).toBe(20_000_000n);
    // 5 × 2000c gross → 9500c net: the card shows what the contract holds.
    expect(summary.prizePool).toBe(95_000_000n);
    expect(summary.isFree).toBe(false);
    expect(summary.isSponsored).toBe(false);
  });

  it("flags a free sponsored league with its seeded pool", () => {
    const summary = summarizeLeague(
      league({
        entry_fee: 0,
        sponsor_amount_usdt: 5_000,
        participant_count: 3,
      }),
      NOW,
    );
    expect(summary.isFree).toBe(true);
    expect(summary.isSponsored).toBe(true);
    expect(summary.sponsorAmount).toBe(50_000_000n);
    expect(summary.prizePool).toBe(50_000_000n);
  });

  it("prefers the authoritative pool the API carries over the estimate", () => {
    // 8 × 500c estimates 38_000_000n; the row says the chain holds more.
    const summary = summarizeLeague(
      league({ entry_fee: 500, participant_count: 8, prize_pool: "40000000" }),
      NOW,
    );
    expect(summary.prizePool).toBe(40_000_000n);
  });

  it("falls back to the estimate when the authoritative pool is absent", () => {
    // "0" is an empty league or a row that predates the column; garbage
    // degrades the same way instead of crashing the render.
    for (const prize_pool of ["0", "", "not-a-number"]) {
      const summary = summarizeLeague(
        league({ entry_fee: 500, participant_count: 8, prize_pool }),
        NOW,
      );
      expect(summary.prizePool).toBe(38_000_000n);
    }
  });
});

describe("sortLeagues", () => {
  it("puts actionable leagues first, then nearest deadline", () => {
    const completed = league({ id: "completed", end_time: hours(-2) });
    const active = league({ id: "active", enrollment_end: hours(-1) });
    const closingSoon = league({ id: "soon", enrollment_end: hours(0.5) });
    const closingLater = league({ id: "later", enrollment_end: hours(3) });
    const upcoming = league({
      id: "upcoming",
      enrollment_start: hours(4),
      enrollment_end: hours(5),
    });

    const order = sortLeagues(
      [completed, active, closingLater, upcoming, closingSoon],
      NOW,
    ).map((l) => l.id);

    expect(order).toEqual(["soon", "later", "upcoming", "active", "completed"]);
  });

  it("orders completed leagues newest-first", () => {
    const older = league({ id: "older", end_time: hours(-10) });
    const newer = league({ id: "newer", end_time: hours(-1) });
    expect(sortLeagues([older, newer], NOW).map((l) => l.id)).toEqual([
      "newer",
      "older",
    ]);
  });

  it("does not mutate its input", () => {
    const input = [
      league({ id: "a", end_time: hours(-2) }),
      league({ id: "b" }),
    ];
    const copy = [...input];
    sortLeagues(input, NOW);
    expect(input).toEqual(copy);
  });
});

describe("groupLeagues", () => {
  it("buckets each phase into its section — the dashboard's always-visible IA", () => {
    const active = league({ id: "active", enrollment_end: hours(-1) });
    const enrolling = league({ id: "enrolling" });
    const upcoming = league({
      id: "upcoming",
      enrollment_start: hours(2),
      enrollment_end: hours(3),
    });
    const groups = groupLeagues([active, enrolling, upcoming], NOW);

    expect(groups.active.map((s) => s.league.id)).toEqual(["active"]);
    // Both non-started phases land in "upcoming" — one pill/section for both,
    // per the Figma taxonomy (Active / Custom / Upcoming).
    expect(groups.upcoming.map((s) => s.league.id).sort()).toEqual([
      "enrolling",
      "upcoming",
    ]);
    expect(groups.custom).toEqual([]);
    expect(groups.completed).toEqual([]);
  });

  it("puts the active leagues the player joined first", () => {
    const soon = league({ id: "soon", enrollment_end: hours(-1) });
    const mine = league({
      id: "mine",
      enrollment_end: hours(-1),
      end_time: hours(48),
      joined: true,
    });
    const later = league({
      id: "later",
      enrollment_end: hours(-1),
      end_time: hours(9),
    });
    const mineSooner = league({
      id: "mine-sooner",
      enrollment_end: hours(-1),
      end_time: hours(12),
      joined: true,
    });
    const groups = groupLeagues([later, mine, soon, mineSooner], NOW);

    // Joined first; each part keeps its countdown order.
    expect(groups.active.map((s) => s.league.id)).toEqual([
      "mine-sooner",
      "mine",
      "soon",
      "later",
    ]);
  });

  it("groups a custom league by type, never alongside its phase bucket", () => {
    const customActive = league({
      id: "custom-active",
      league_type: "custom",
      enrollment_end: hours(-1),
    });
    const customUpcoming = league({
      id: "custom-upcoming",
      league_type: "custom",
    });
    const groups = groupLeagues([customActive, customUpcoming], NOW);

    expect(groups.custom.map((s) => s.league.id).sort()).toEqual([
      "custom-active",
      "custom-upcoming",
    ]);
    // Not duplicated into Active/Upcoming — one section per league.
    expect(groups.active).toEqual([]);
    expect(groups.upcoming).toEqual([]);
  });

  it("surfaces a finished league only if the player joined it, custom or not", () => {
    const joined = league({
      id: "joined-done",
      end_time: hours(-1),
      joined: true,
      revealed: false,
    });
    const notJoined = league({ id: "not-joined-done", end_time: hours(-1) });
    const joinedCustomDone = league({
      id: "joined-custom-done",
      league_type: "custom",
      end_time: hours(-1),
      joined: true,
      revealed: false,
    });
    const notJoinedCustomDone = league({
      id: "not-joined-custom-done",
      league_type: "custom",
      end_time: hours(-1),
    });
    const groups = groupLeagues(
      [joined, notJoined, joinedCustomDone, notJoinedCustomDone],
      NOW,
    );

    expect(groups.completed.map((s) => s.league.id).sort()).toEqual([
      "joined-custom-done",
      "joined-done",
    ]);
    // A finished league nobody joined appears nowhere on the dashboard.
    expect(groups.custom).toEqual([]);
  });

  it("summarizes and sorts within the whole set before bucketing", () => {
    const soon = league({ id: "soon", enrollment_end: hours(0.5) });
    const later = league({ id: "later", enrollment_end: hours(3) });
    const groups = groupLeagues([later, soon], NOW);

    expect(groups.upcoming.map((s) => s.league.id)).toEqual(["soon", "later"]);
    expect(groups.upcoming[0]?.canJoin).toBe(true);
  });
});

describe("leagueBadge", () => {
  const badgeAt = (overrides: Partial<League>, atMs = NOW) =>
    leagueBadge(summarizeLeague(league(overrides), atMs));

  it("says Joined before anything else a league also is", () => {
    // A free, sponsored, private league the player is IN still reads "Joined":
    // where they stand outranks what it cost. This is the ordering the ladder
    // exists to fix in one place.
    expect(
      badgeAt({
        joined: true,
        revealed: false,
        entry_fee: 0,
        sponsor_amount_usdt: 1000,
        entry_code: "SECRET",
      }),
    ).toEqual({ label: "Joined", tone: "success" });
  });

  it("badges a finished league Completed", () => {
    expect(badgeAt({ end_time: hours(-1) })).toEqual({
      label: "Completed",
      tone: "accent",
    });
  });

  it("prefers Sponsored to Free entry when a league is both", () => {
    expect(badgeAt({ entry_fee: 0, sponsor_amount_usdt: 2500 })).toEqual({
      label: "Sponsored",
      tone: "brand",
    });
  });

  it("says Free entry, not the phase token", () => {
    expect(badgeAt({ entry_fee: 0 })).toEqual({
      label: "Free entry",
      tone: "accent",
    });
  });

  it("says Private for a code-gated league", () => {
    expect(badgeAt({ entry_code: "SECRET" })).toEqual({
      label: "Private",
      tone: "neutral",
    });
  });

  it("says Live, with the dot, once a paid league is running", () => {
    expect(
      badgeAt(
        { enrollment_end: hours(1), start_time: hours(1), end_time: hours(5) },
        NOW + 2 * 3_600_000,
      ),
    ).toEqual({ label: "Live", tone: "accent", dot: true });
  });

  it("draws nothing for an ordinary paid league that has not started", () => {
    // League detail must not print the raw "enrolling" here, where the card it
    // was opened from draws no pill at all and lets the countdown say what is
    // happening.
    expect(badgeAt({})).toBeNull();
  });
});

describe("leaguePhaseBadge", () => {
  it("names every phase in words, never the enum", () => {
    expect(leaguePhaseBadge("upcoming").label).toBe("Upcoming");
    expect(leaguePhaseBadge("enrolling").label).toBe("Enrolling");
    expect(leaguePhaseBadge("active").label).toBe("Live");
    expect(leaguePhaseBadge("completed").label).toBe("Completed");
  });

  it("carries the live dot, so the pill matches a card's", () => {
    // The tone comes from here, not a ternary at the call site, so this pill
    // keeps the dot its counterpart on a league card has.
    expect(leaguePhaseBadge("active")).toEqual({
      label: "Live",
      tone: "accent",
      dot: true,
    });
    expect(leaguePhaseBadge("upcoming").dot).toBeUndefined();
  });

  it("agrees with leagueBadge wherever the two overlap", () => {
    // BOTH overlapping phases, not just `active`: checking only the running
    // case — the one phase where the two might happen to agree — would let
    // `completed` say "Finished" here and "Completed" there, the exact drift
    // the function exists to end.
    const live = summarizeLeague(
      league({ enrollment_end: hours(1), start_time: hours(1) }),
      NOW + 2 * 3_600_000,
    );
    expect(leaguePhaseBadge(live.phase).label).toBe(leagueBadge(live)?.label);

    const done = summarizeLeague(league({ end_time: hours(-1) }), NOW);
    expect(leaguePhaseBadge(done.phase).label).toBe(leagueBadge(done)?.label);
  });

  it("keeps Enrolling and Upcoming apart, though the grid groups them", () => {
    // `groupLeagues` files both under one "Upcoming" section. That is the
    // grouping's decision; a phase label that could not tell them apart would
    // impose it on every future caller.
    expect(leaguePhaseBadge("enrolling").label).not.toBe(
      leaguePhaseBadge("upcoming").label,
    );
  });
});

describe("leagueUnavailableReason", () => {
  it("says nothing while a league can still be joined", () => {
    const open = summarizeLeague(league({ entry_fee: 0 }), NOW);
    expect(open.canJoin).toBe(true);
    expect(leagueUnavailableReason(open)).toBeNull();
  });

  it("distinguishes not-open-yet from enrollment-closed", () => {
    // The pair `countdownTarget` cannot tell apart: it labels BOTH upcoming
    // and enrolling "Starts in", which is why a surface with no pill
    // and no button needs this sentence to say anything at all.
    const upcoming = summarizeLeague(
      league({
        enrollment_start: hours(1),
        enrollment_end: hours(2),
        start_time: hours(2),
      }),
      NOW,
    );
    expect(upcoming.phase).toBe("upcoming");
    expect(leagueUnavailableReason(upcoming)).toBe("Not open yet");

    const running = summarizeLeague(
      league({ enrollment_end: hours(-1), start_time: hours(-1) }),
      NOW,
    );
    expect(running.phase).toBe("active");
    expect(leagueUnavailableReason(running)).toBe("Enrollment closed");
  });

  it("names a finished league", () => {
    const done = summarizeLeague(league({ end_time: hours(-1) }), NOW);
    expect(leagueUnavailableReason(done)).toBe("League finished");
  });
});

describe("visibleCompletedLeagues", () => {
  const done = (id: string, revealed: boolean) =>
    summarizeLeague(
      league({ id, end_time: hours(-1), joined: true, revealed }),
      NOW,
    );
  const played = [done("revealed", true), done("unrevealed", false)];

  it("drops a league the player has revealed", () => {
    const visible = visibleCompletedLeagues(played, new Set());

    expect(visible.map((s) => s.league.id)).toEqual(["unrevealed"]);
  });

  it("keeps a revealed league while its prize is unclaimed", () => {
    // The grid is the only surface pairing a claim button with its league.
    // Hiding this card is how a won prize became unreachable in v1.
    const visible = visibleCompletedLeagues(played, new Set(["revealed"]));

    expect(visible.map((s) => s.league.id)).toEqual(["revealed", "unrevealed"]);
  });

  it("hides nothing while the reward list is unknown", () => {
    // Loading or failed. Hiding on an incomplete answer is what would take an
    // unclaimed prize off the screen with the card.
    const visible = visibleCompletedLeagues(played, null);

    expect(visible.map((s) => s.league.id)).toEqual(["revealed", "unrevealed"]);
  });

  it("keeps a revealed league this page view has already shown", () => {
    // The card counts as the reveal, so a lost league must not vanish the
    // moment its rank paints. It leaves on the next visit.
    const visible = visibleCompletedLeagues(
      played,
      new Set(),
      new Set(["revealed"]),
    );

    expect(visible.map((s) => s.league.id)).toEqual(["revealed", "unrevealed"]);
  });

  it("leaves a league nobody revealed alone", () => {
    const unseen = [done("a", false), done("b", false)];

    expect(
      visibleCompletedLeagues(unseen, new Set()).map((s) => s.league.id),
    ).toEqual(["a", "b"]);
  });
});

describe("a cancelled league", () => {
  const cancelled = (overrides: Partial<League> = {}) =>
    league({ cancelled_at: hours(-0.5), ...overrides });

  it("is cancelled in every window, and nobody can join it", () => {
    expect(leaguePhase(cancelled(), NOW)).toBe("cancelled");
    expect(leaguePhase(cancelled(), NOW + 10 * 3_600_000)).toBe("cancelled");
    expect(canJoin(cancelled(), NOW)).toBe(false);
    expect(countdownTarget(cancelled(), NOW)).toBeNull();
  });

  it("wears a Cancelled pill, even for a player who joined it", () => {
    expect(
      leagueBadge(summarizeLeague(cancelled({ joined: true }), NOW)),
    ).toEqual({ label: "Cancelled", tone: "neutral" });
    expect(leaguePhaseBadge("cancelled")).toEqual({
      label: "Cancelled",
      tone: "neutral",
    });
    expect(leagueUnavailableReason(summarizeLeague(cancelled(), NOW))).toBe(
      "League cancelled",
    );
  });

  it("stays on the dashboard for a player who joined it, and nowhere else", () => {
    const groups = groupLeagues(
      [
        cancelled({ id: "mine", joined: true }),
        cancelled({ id: "theirs" }),
        cancelled({ id: "private", entry_code: "ABCD12", joined: true }),
      ],
      NOW,
    );
    expect(groups.completed.map((s) => s.league.id).sort()).toEqual([
      "mine",
      "private",
    ]);
    expect([...groups.upcoming, ...groups.active, ...groups.custom]).toEqual(
      [],
    );
  });

  it("sorts after every finished league", () => {
    const done = league({
      id: "done",
      enrollment_start: hours(-5),
      enrollment_end: hours(-4),
      start_time: hours(-4),
      end_time: hours(-1),
    });
    expect(
      sortLeagues([cancelled({ id: "gone" }), done], NOW).map((l) => l.id),
    ).toEqual(["done", "gone"]);
  });
});

describe("featuredLeague", () => {
  it("promotes a sponsored league over one that closes sooner", () => {
    const paid = league({ id: "paid", enrollment_end: hours(1) });
    const sponsored = league({
      id: "sponsored",
      enrollment_end: hours(3),
      entry_fee: 0,
      sponsor_amount_usdt: 15_000,
    });
    const groups = groupLeagues([paid, sponsored], NOW);
    expect(featuredLeague(groups)?.league.id).toBe("sponsored");
  });

  it("promotes a league with no gate over a gated sponsored one", () => {
    // The hero's button goes to the draft, where a gate refuses a new player.
    const gated = league({
      id: "gated",
      enrollment_end: hours(1),
      entry_fee: 0,
      sponsor_amount_usdt: 15_000,
      min_xp: 100,
    });
    const paid = league({ id: "paid", enrollment_end: hours(3) });
    const groups = groupLeagues([gated, paid], NOW);
    expect(featuredLeague(groups)?.league.id).toBe("paid");
  });

  it("promotes a gated league when every open league has a gate", () => {
    const gated = league({ id: "gated", min_xp: 100 });
    const groups = groupLeagues([gated], NOW);
    expect(featuredLeague(groups)?.league.id).toBe("gated");
  });

  it("falls back to the open league that closes soonest", () => {
    const later = league({ id: "later", enrollment_end: hours(3) });
    const sooner = league({ id: "sooner", enrollment_end: hours(1) });
    const groups = groupLeagues([later, sooner], NOW);
    expect(featuredLeague(groups)?.league.id).toBe("sooner");
  });

  it("skips a league the viewer joined or cannot enter yet", () => {
    const joined = league({ id: "joined", joined: true });
    const notOpen = league({
      id: "not-open",
      enrollment_start: hours(1),
      enrollment_end: hours(2),
    });
    const groups = groupLeagues([joined, notOpen], NOW);
    expect(featuredLeague(groups)).toBeNull();
  });
});

describe("leagueTypeLabel", () => {
  it("names a league by its kind, and private first", () => {
    expect(leagueTypeLabel(summarizeLeague(league(), NOW))).toBe("Public");
    expect(
      leagueTypeLabel(
        summarizeLeague(league({ sponsor_amount_usdt: 15_000 }), NOW),
      ),
    ).toBe("Sponsored");
    expect(
      leagueTypeLabel(
        summarizeLeague(
          league({ entry_code: "ABCD12", sponsor_amount_usdt: 15_000 }),
          NOW,
        ),
      ),
    ).toBe("Private");
  });
});

describe("isXpOnlyLeague", () => {
  const xpOnly = (overrides: Parameters<typeof league>[0]) =>
    isXpOnlyLeague(summarizeLeague(league(overrides), NOW));

  it("is true for a free public league with no sponsor", () => {
    expect(xpOnly({ entry_fee: 0 })).toBe(true);
  });

  it("is false for a paid, a sponsored or a private league", () => {
    expect(xpOnly({ entry_fee: 500 })).toBe(false);
    expect(xpOnly({ entry_fee: 0, sponsor_amount_usdt: 15_000 })).toBe(false);
    expect(xpOnly({ entry_fee: 0, entry_code: "ABCD12" })).toBe(false);
  });

  it("is false for a free league whose pool holds money the sponsor amount misses", () => {
    expect(xpOnly({ entry_fee: 0, prize_pool: "1" })).toBe(false);
  });
});

describe("leaguePrize", () => {
  const prize = (overrides: Parameters<typeof league>[0]) =>
    leaguePrize(
      summarizeLeague(league(overrides), NOW),
      "Total prize",
      (atomic) => `USDC ${atomic}`,
    );

  it("names XP for an XP-only league", () => {
    expect(prize({ entry_fee: 0 })).toEqual({ label: "Prize", value: "XP" });
  });

  it("keeps the surface's label over the pool otherwise", () => {
    expect(prize({ entry_fee: 0, prize_pool: "5" })).toEqual({
      label: "Total prize",
      value: "USDC 5",
    });
  });
});
