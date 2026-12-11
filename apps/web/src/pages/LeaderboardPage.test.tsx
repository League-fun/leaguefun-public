import type { GlobalLeaderboard, User } from "@leaguefun/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LeaderboardPage } from "./LeaderboardPage";

/**
 * Leaderboard behavior: the top-3 podium, the pinned "your global rank" card,
 * the table below both, "Load more" paging and the client-side search over
 * loaded rows.
 *
 * The page draws the production board: podium places
 * print "1°", table rows carry a rank plate ("#4"), an avatar, a tier gem read
 * off `badge_bonus`, and the four numeric columns. What is asserted here is
 * STRUCTURE — the columns exist, the right numbers land in them, the gem
 * appears only for a badged player. Whether it looks right at 320px is the
 * browser suite's kind of fact; jsdom has no layout.
 *
 * THE PINNED CARD carries the most tests here because it can fail in
 * opposite directions: absent for a player outside the fetched page, or
 * suppressed by a "don't show it twice" gate for everyone INSIDE the fetched
 * page — which, at 50 rows a page, is almost every player. It depends on the
 * viewer's profile and nothing else (core's `hasGlobalRank`), and the tests below hold it
 * there across pagination, search and rank 1.
 */

const ME = "did:privy:me";

const authMock = vi.hoisted(() => ({
  isAuthenticated: false,
}));

vi.mock("../host/AuthProvider", () => ({
  useAuth: () => ({
    ready: true,
    did: authMock.isAuthenticated ? ME : null,
    isAuthenticated: authMock.isAuthenticated,
  }),
}));

function entry(overrides: Partial<GlobalLeaderboard["entries"][number]> = {}) {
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

function user(overrides: Partial<User> = {}): User {
  return {
    privy_user_id: ME,
    username: "player_one",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    claimed_badge: null,
    claimed_at: null,
    pfp_index: 0,
    status: null,
    x_handle: null,
    rank_change: null,
    onboarded_at: null,
    total_volume: 0,
    xp: 5,
    global_rank: 275,
    leagues_won: 1,
    leagues_lost: 1,
    win_rate: 0.5,
    ...overrides,
  };
}

/**
 * Stubs fetch by pathname. A route value may be a FUNCTION of the parsed URL
 * — how the paginated `/leaderboard` serves a different body per `offset`.
 */
function stubApi(routes: Record<string, unknown>) {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      const parsed = new URL(url);
      const path = parsed.pathname;
      const route = routes[path];
      const body = typeof route === "function" ? route(parsed) : route;
      if (body === undefined) {
        return Promise.resolve({
          ok: false,
          status: 404,
          json: () => Promise.resolve({ error: `no stub for ${path}` }),
          text: () => Promise.resolve(""),
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(body),
        text: () => Promise.resolve(""),
      });
    }),
  );
}

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <LeaderboardPage />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  authMock.isAuthenticated = false;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("LeaderboardPage", () => {
  it("renders a top-3 podium above the table", async () => {
    stubApi({
      "/leaderboard": {
        total: 5,
        entries: [
          entry({
            rank: 1,
            privy_user_id: "did:privy:first",
            username: "first_place",
            xp: 500,
          }),
          entry({
            rank: 2,
            privy_user_id: "did:privy:second",
            username: "second_place",
            xp: 400,
          }),
          entry({
            rank: 3,
            privy_user_id: "did:privy:third",
            username: "third_place",
            xp: 300,
          }),
          entry({
            rank: 4,
            privy_user_id: "did:privy:fourth",
            username: "fourth_place",
            xp: 200,
          }),
        ],
      },
    });
    renderPage();

    // The production podium prints a degree mark, not an ordinal.
    expect(await screen.findByText("1°")).toBeTruthy();
    expect(screen.getByText("2°")).toBeTruthy();
    expect(screen.getByText("3°")).toBeTruthy();
    // XP renders to two decimals (founder, 2026-09-01) — "500.00", not "500".
    expect(screen.getByText("500.00 XP")).toBeTruthy();

    // Rank 4 is in the table below.
    expect(screen.getByText("fourth_place")).toBeTruthy();
  });

  it("keeps ranks 1–3 in the table as well as on the podium", async () => {
    // The table must not open at #4 with the podium's three sliced off the top.
    // Production shows the same three in both places, and the TABLE is where their
    // gold / silver / bronze plates live — sliced out, those plates rendered
    // nowhere on the page at all.
    stubApi({
      "/leaderboard": {
        total: 4,
        entries: [
          entry({ rank: 1, privy_user_id: "did:privy:a", username: "alpha" }),
          entry({ rank: 2, privy_user_id: "did:privy:b", username: "beta" }),
          entry({ rank: 3, privy_user_id: "did:privy:c", username: "gamma" }),
          entry({ rank: 4, privy_user_id: "did:privy:d", username: "delta" }),
        ],
      },
    });
    const { container } = renderPage();

    await screen.findByText("1°");
    // Every rank, in order, on the plate the rows use. Built rather than
    // written out: `check-style.sh` reads a literal "#123" as a hex colour.
    expect(
      [...container.querySelectorAll("tbody tr")].map((row) =>
        row.querySelector("td")?.textContent?.slice(0, 2),
      ),
    ).toEqual([`#${1}`, `#${2}`, `#${3}`, `#${4}`]);
    // …and the podium's three are the metallic plates, not the shared one.
    const plates = [...container.querySelectorAll("tbody img")].map((img) =>
      img.getAttribute("src"),
    );
    expect(plates).toEqual([
      "/position/1_position.png",
      "/position/2_position.png",
      "/position/3_position.png",
      "/position/other_position.png",
    ]);
  });

  it("draws the board as one panel with a sentence-case header", async () => {
    // Production's table is a filled panel whose rows reach its edges under a
    // muted, sentence-case header. A shouted admin header and card padding
    // holding every row separator short of the panel read as loose bars on
    // the page rather than as a table.
    stubApi({
      "/leaderboard": {
        total: 1,
        entries: [entry({ rank: 1, privy_user_id: "did:privy:a" })],
      },
    });
    const { container } = renderPage();

    await screen.findByText("player_one");
    const head = container.querySelector("thead tr")?.className ?? "";
    expect(head).toContain("normal-case");
    expect(head).not.toContain("uppercase");
    // The panel itself carries no padding — the rows do.
    const panel = container.querySelector("table")?.closest("section");
    expect(panel?.className).not.toMatch(/\bp-[0-9]/);
  });

  it("draws the v1 board's five columns, in v1's order", async () => {
    stubApi({
      "/leaderboard": {
        total: 1,
        entries: [
          entry({
            rank: 4,
            privy_user_id: "did:privy:solo",
            username: "solo_player",
            xp: 135.07,
            leagues_won: 3,
            leagues_lost: 1,
            win_rate: 0.75,
          }),
        ],
      },
    });
    renderPage();

    await screen.findByText("solo_player");
    expect(
      screen.getAllByRole("columnheader").map((header) => header.textContent),
    ).toEqual([
      "Ranking & User name",
      "Total XP",
      "Win rate",
      "Leagues",
      "Wins",
    ]);

    // Every number the row carries is shown — none is derived by the client
    // beyond leagues played (won + lost), which core owns.
    expect(screen.getByText("135.07")).toBeTruthy();
    expect(screen.getByText("75%")).toBeTruthy();
    expect(screen.getByText("4")).toBeTruthy(); // leagues played: 3 + 1
    expect(screen.getByText("3")).toBeTruthy(); // wins
    // And the rank plate, which the podium's degree mark replaces up top.
    expect(screen.getByText("#4")).toBeTruthy();
  });

  it("draws the tier gem from badge_bonus, with no per-row user fetch", async () => {
    // No fan-out to GET /users/:id per row to learn `claimed_badge`:
    // `badge_bonus` IS that tier's multiplier, so the gem
    // costs nothing — and a row with no badge (1.0) draws none.
    stubApi({
      "/leaderboard": {
        total: 2,
        entries: [
          entry({
            rank: 1,
            privy_user_id: "did:privy:badged",
            username: "badged",
            badge_bonus: 1.6,
          }),
          entry({
            rank: 2,
            privy_user_id: "did:privy:plain",
            username: "plain",
            badge_bonus: 1,
          }),
        ],
      },
    });
    const { container } = renderPage();

    await screen.findByText("badged");
    // One gem on the board, on the master-tier row.
    const gems = container.querySelectorAll("svg rect[transform]");
    expect(gems.length).toBe(1);
    const badgedRow = screen.getByText("badged").closest("tr");
    expect(badgedRow?.querySelector("svg rect[transform]")).toBeTruthy();
    const plainRow = screen.getByText("plain").closest("tr");
    expect(plainRow?.querySelector("svg rect[transform]")).toBeNull();

    // No user was fetched to draw any of it.
    const calls = (global.fetch as unknown as { mock: { calls: string[][] } })
      .mock.calls;
    expect(calls.some(([url]) => url?.includes("/users/"))).toBe(false);
  });

  it("calls out a strong win rate and leaves an ordinary one plain", async () => {
    // Thresholds: >=60% reads as success, >=50% as a warning
    // highlight, below that plain. A board where every cell shouted would
    // say nothing.
    stubApi({
      "/leaderboard": {
        total: 7,
        entries: [
          // Ranks 1–3 are the podium's; the cells under test are in the
          // table below it.
          ...rankedEntries(3, 1),
          entry({
            rank: 4,
            privy_user_id: "did:privy:hot",
            username: "hot",
            win_rate: 0.8,
          }),
          entry({
            rank: 5,
            privy_user_id: "did:privy:even",
            username: "even",
            win_rate: 0.5,
          }),
          entry({
            rank: 6,
            privy_user_id: "did:privy:cold",
            username: "cold",
            win_rate: 0.2,
          }),
          entry({
            rank: 7,
            privy_user_id: "did:privy:none",
            username: "none",
            win_rate: null,
          }),
        ],
      },
    });
    renderPage();

    await screen.findByText("none");
    expect(screen.getByText("80%").className).toContain("text-success");
    expect(screen.getByText("50%").className).toContain("text-warn");
    expect(screen.getByText("20%").className).toContain("text-text-secondary");
    // No leagues played: an em dash, not a 0% that claims a losing record.
    expect(screen.getByText("—").className).toContain("text-text-muted");
  });

  it("does not render a podium with fewer than 3 ranked players", async () => {
    stubApi({
      "/leaderboard": {
        total: 1,
        entries: [
          entry({
            rank: 1,
            privy_user_id: "did:privy:only",
            username: "only_player",
          }),
        ],
      },
    });
    renderPage();

    await screen.findByText("only_player");
    expect(screen.queryByText("1°")).toBeNull();
  });

  it("names players — X handle when linked, username otherwise, never a DID (#61 B3)", async () => {
    stubApi({
      "/leaderboard": {
        total: 2,
        entries: [
          entry({
            rank: 1,
            privy_user_id: "did:privy:withx",
            username: "boring_name",
            x_handle: "satoshi",
          }),
          entry({
            rank: 2,
            privy_user_id: "did:privy:nox",
            username: "hal_finney",
            x_handle: null,
            rank_change: null,
          }),
        ],
      },
    });
    renderPage();

    // The rule (docs/DECISIONS.md): "Show the X handle for a player who links
    // an X account. Show the player's chosen username otherwise."
    expect(await screen.findByText("@satoshi")).toBeTruthy();
    expect(screen.queryByText("boring_name")).toBeNull();
    expect(screen.getByText("hal_finney")).toBeTruthy();

    // Nothing on this page may show a DID fragment.
    expect(screen.queryByText(/withx/)).toBeNull();
    expect(screen.queryByText(/did:privy/)).toBeNull();
  });

  it("draws a rank arrow only when the movement was measured (#61 C1)", async () => {
    stubApi({
      "/leaderboard": {
        total: 4,
        entries: [
          entry({
            rank: 1,
            privy_user_id: "did:privy:up",
            username: "climber",
            rank_change: 3,
          }),
          entry({
            rank: 2,
            privy_user_id: "did:privy:down",
            username: "slider",
            rank_change: -2,
          }),
          entry({
            rank: 3,
            privy_user_id: "did:privy:flat",
            username: "steady",
            rank_change: 0,
          }),
          entry({
            rank: 4,
            privy_user_id: "did:privy:new",
            username: "newcomer",
            rank_change: null,
          }),
        ],
      },
    });
    renderPage();

    await screen.findAllByText("climber");

    // Up and down are the only two that draw anything, and each says which in
    // words for assistive tech — an arrow glyph alone is not readable. Two of
    // each, because ranks 1–3 are on the podium AND in the table: the podium
    // is production's duplicate, not a carve-out.
    expect(screen.getAllByText("Up 3 places since yesterday")).toHaveLength(2);
    expect(screen.getAllByText("Down 2 places since yesterday")).toHaveLength(
      2,
    );

    // Flat draws nothing: a board where most rows held still would otherwise
    // be a column of identical dashes.
    expect(screen.queryByText(/No change since yesterday/)).toBeNull();

    // And UNKNOWN draws nothing either — the case that matters. A player
    // whose account is newer than the last snapshot has no measured movement,
    // and a neutral glyph would state that they did not move.
    const newcomerRow = screen.getByText("newcomer").closest("tr");
    expect(newcomerRow?.textContent).not.toMatch(/since yesterday/);
  });

  it("pins Your Global Rank when the signed-in player is outside the fetched page", async () => {
    authMock.isAuthenticated = true;
    stubApi({
      "/leaderboard": {
        total: 300,
        entries: [
          entry({ rank: 1, privy_user_id: "did:privy:a" }),
          entry({ rank: 2, privy_user_id: "did:privy:b" }),
          entry({ rank: 3, privy_user_id: "did:privy:c" }),
        ],
      },
      "/users/self": user({ global_rank: 275 }),
      "/users/self/streak": {
        current_streak: 0,
        earned_badges: [],
        claimed_badge: null,
        claimed_at: null,
      },
    });
    renderPage();

    expect(await screen.findByText("Your global rank")).toBeTruthy();
    // On the same rank plate the table rows use. Built rather than written
    // out: `check-style.sh` reads a literal "#275" as a hex colour.
    expect(screen.getByText(`#${275}`)).toBeTruthy();
    // …and with the four figures the table's columns carry, labelled,
    // because the table scrolls horizontally and a pinned row could only
    // line up with those columns at some widths.
    expect(screen.getByText("50%")).toBeTruthy();
    expect(screen.getByText("5.00")).toBeTruthy();
  });

  it("draws the pinned player's own claimed tier, not one inferred from a row", async () => {
    // `/users/self` STATES the tier, so nothing is inferred here — this is
    // the one place on the page that does not go through badge_bonus.
    authMock.isAuthenticated = true;
    stubApi({
      "/leaderboard": {
        total: 300,
        entries: [
          entry({ rank: 1, privy_user_id: "did:privy:a" }),
          entry({ rank: 2, privy_user_id: "did:privy:b" }),
          entry({ rank: 3, privy_user_id: "did:privy:c" }),
        ],
      },
      "/users/self": user({ global_rank: 275, claimed_badge: "pro" }),
      "/users/self/streak": {
        current_streak: 0,
        earned_badges: [],
        claimed_badge: null,
        claimed_at: null,
      },
    });
    const { container } = renderPage();

    await screen.findByText("Your global rank");
    expect(container.querySelectorAll("svg rect[transform]").length).toBe(1);
  });

  it("pins Your Global Rank for a player who IS on the loaded page", async () => {
    // The pinned row must not be suppressed the moment the viewer turns up in
    // `entries`, on the theory that showing them twice reads as a bug: the
    // first page is 50 rows, so that would suppress it for every ordinary
    // player. Production pins the line for everyone, rank 1 included.
    authMock.isAuthenticated = true;
    stubApi({
      "/leaderboard": {
        total: 3,
        entries: [
          entry({ rank: 1, privy_user_id: ME, xp: 900 }),
          entry({ rank: 2, privy_user_id: "did:privy:b" }),
          entry({ rank: 3, privy_user_id: "did:privy:c" }),
        ],
      },
      "/users/self": user({ global_rank: 1, xp: 900 }),
      "/users/self/streak": {
        current_streak: 0,
        earned_badges: [],
        claimed_badge: null,
        claimed_at: null,
      },
    });
    renderPage();

    expect(await screen.findByText("Your global rank")).toBeTruthy();
    // The pinned line names the viewer "You" — the table row does too, so
    // both are present and neither is the other.
    expect(screen.getAllByText("You").length).toBeGreaterThanOrEqual(2);
  });

  it("keeps the pinned rank on screen while a search filters the table", async () => {
    // Search is a filter over loaded ROWS. "What rank am I" is not a row, so
    // no query can take it away — a gate that read `entries`, which a search
    // narrows, could lose it mid-typing.
    authMock.isAuthenticated = true;
    stubApi({
      "/leaderboard": {
        total: 3,
        entries: [
          entry({ rank: 1, privy_user_id: "did:privy:a", username: "alpha" }),
          entry({ rank: 2, privy_user_id: "did:privy:b", username: "beta" }),
          entry({ rank: 3, privy_user_id: "did:privy:c", username: "gamma" }),
        ],
      },
      "/users/self": user({ global_rank: 15, xp: 120 }),
      "/users/self/streak": {
        current_streak: 0,
        earned_badges: [],
        claimed_badge: null,
        claimed_at: null,
      },
    });
    renderPage();

    await screen.findByText("Your global rank");
    fireEvent.change(screen.getByPlaceholderText("Search by username"), {
      target: { value: "alpha" },
    });

    expect(screen.getByText("Your global rank")).toBeTruthy();
    // Built rather than written out: `check-style.sh` reads a literal "#15"
    // as a hex colour.
    expect(screen.getByText(`#${15}`)).toBeTruthy();
  });

  it("skips the pinned card for a signed-in player with no rank and no XP", async () => {
    // A brand-new account is told about the board, not about its absence from
    // it. Every account is ranked, so this is the defensive arm rather than the
    // common one.
    authMock.isAuthenticated = true;
    stubApi({
      "/leaderboard": {
        total: 3,
        entries: [
          entry({ rank: 1, privy_user_id: "did:privy:a" }),
          entry({ rank: 2, privy_user_id: "did:privy:b" }),
          entry({ rank: 3, privy_user_id: "did:privy:c" }),
        ],
      },
      "/users/self": user({ global_rank: 0, xp: 0 }),
      "/users/self/streak": {
        current_streak: 0,
        earned_badges: [],
        claimed_badge: null,
        claimed_at: null,
      },
    });
    renderPage();

    await screen.findByText("1°");
    expect(screen.queryByText("Your global rank")).toBeNull();
  });

  it("skips the pinned card entirely for a signed-out visitor", async () => {
    stubApi({
      "/leaderboard": {
        total: 3,
        entries: [
          entry({ rank: 1, privy_user_id: "did:privy:a" }),
          entry({ rank: 2, privy_user_id: "did:privy:b" }),
          entry({ rank: 3, privy_user_id: "did:privy:c" }),
        ],
      },
    });
    renderPage();

    await screen.findByText("1°");
    expect(screen.queryByText("Your global rank")).toBeNull();
  });

  it("shortens a v1 DID-artifact username into a per-player identifier", async () => {
    // Auto-registration can store the raw DID as the username for an account
    // with no linked email; every DID shares its first ten characters, so
    // rendering the column verbatim paints an identical "did:priv…" on every
    // such row. The fallback must be per-player — first-4…last-4 of the DID
    // suffix.
    stubApi({
      "/leaderboard": {
        total: 2,
        entries: [
          entry({
            rank: 1,
            privy_user_id: "did:privy:cmqzabcdefngsc",
            username: "did:priv…",
          }),
          entry({
            rank: 2,
            privy_user_id: "did:privy:zzz111222333",
            username: "did:privy:zzz111222333",
          }),
        ],
      },
    });
    renderPage();

    expect(await screen.findByText("cmqz…ngsc")).toBeTruthy();
    expect(screen.getByText("zzz1…2333")).toBeTruthy();
    // The stored artifact never reaches the screen.
    expect(screen.queryByText(/did:priv/)).toBeNull();
  });

  it("ellipsizes a long name and keeps the full name readable via title", async () => {
    // jsdom has no layout, so what this pins is the MECHANISM: the name is
    // rendered through a truncating element that carries the full text as a
    // title attribute. Whether the ellipsis actually appears at 320px is the
    // browser suite's kind of fact.
    const long = "NEWWALLETDARIO".repeat(4);
    stubApi({
      "/leaderboard": {
        total: 1,
        entries: [
          entry({ rank: 1, privy_user_id: "did:privy:long", username: long }),
        ],
      },
    });
    renderPage();

    const name = await screen.findByTitle(long);
    expect(name.className).toContain("truncate");
    expect(name.textContent).toBe(long);
  });

  // A full first page (the page requests 50) with more behind it.
  function rankedEntries(count: number, startRank = 1) {
    return Array.from({ length: count }, (_, i) =>
      entry({
        rank: startRank + i,
        privy_user_id: `did:privy:r${startRank + i}`,
        username: `player_${startRank + i}`,
      }),
    );
  }

  it("loads the next page on Load more, then retires the button when exhausted", async () => {
    stubApi({
      "/leaderboard": (url: URL) =>
        url.searchParams.get("offset") === "50"
          ? { total: 60, entries: rankedEntries(10, 51) }
          : { total: 60, entries: rankedEntries(50, 1) },
    });
    renderPage();

    // Page 1 ends at rank 50; rank 51 is not on screen yet — rows a one-shot
    // {limit: 50} read cannot reach.
    await screen.findByText("player_50");
    expect(screen.queryByText("player_51")).toBeNull();
    expect(screen.getByText(/Showing 50 of 60 ranked players/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Load more" }));

    // Page 2 appends below page 1 — nothing already rendered is replaced.
    expect(await screen.findByText("player_51")).toBeTruthy();
    expect(screen.getByText("player_60")).toBeTruthy();
    expect(screen.getByText("player_50")).toBeTruthy();
    expect(screen.getByText(/Showing 60 of 60 ranked players/)).toBeTruthy();

    // 60 of 60 loaded: nothing left to ask for.
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  });

  it("filters loaded rows by name as the search input changes, and hides the podium", async () => {
    stubApi({
      "/leaderboard": {
        total: 4,
        entries: [
          entry({ rank: 1, privy_user_id: "did:privy:a", username: "alpha" }),
          entry({ rank: 2, privy_user_id: "did:privy:b", username: "beta" }),
          entry({
            rank: 3,
            privy_user_id: "did:privy:c",
            username: "boring",
            x_handle: "gamma",
          }),
          entry({ rank: 4, privy_user_id: "did:privy:d", username: "delta" }),
        ],
      },
    });
    renderPage();
    await screen.findByText("1°");

    fireEvent.change(screen.getByPlaceholderText("Search by username"), {
      target: { value: "gamma" },
    });

    // The match is shown by its display identity (the linked handle), the
    // non-matches are gone, and so is the podium — three giant cards for
    // whoever happens to match would read as a claim about rank.
    expect(screen.getByText("@gamma")).toBeTruthy();
    expect(screen.queryByText("alpha")).toBeNull();
    expect(screen.queryByText("delta")).toBeNull();
    expect(screen.queryByText("1°")).toBeNull();
    expect(screen.getByText("1 of 4 loaded players match")).toBeTruthy();

    // Clearing the query restores the full board, podium included.
    fireEvent.change(screen.getByPlaceholderText("Search by username"), {
      target: { value: "" },
    });
    expect(screen.getByText("1°")).toBeTruthy();
    expect(screen.getByText("delta")).toBeTruthy();
  });

  it("says when a search matches nothing, scoped to what has been loaded", async () => {
    stubApi({
      "/leaderboard": (url: URL) =>
        url.searchParams.get("offset") === "50"
          ? { total: 51, entries: rankedEntries(1, 51) }
          : { total: 51, entries: rankedEntries(50, 1) },
    });
    renderPage();
    // Two of them: rank 1 is on the podium AND in the table.
    await screen.findAllByText("player_1");

    fireEvent.change(screen.getByPlaceholderText("Search by username"), {
      target: { value: "nobody_by_that_name" },
    });

    // The copy owns up to the search's blind spot — only loaded rows are
    // searched — and the load-more control doubles as "widen the search".
    expect(
      screen.getByText(/No players match .* among the 50 loaded so far/),
    ).toBeTruthy();
    const widen = screen.getByRole("button", {
      name: "Load more to widen the search",
    });

    fireEvent.click(widen);
    expect(await screen.findByText(/among the 51 loaded so far/)).toBeTruthy();
  });
});
