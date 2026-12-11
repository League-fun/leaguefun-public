import type {
  League,
  LeagueLeaderboardEntry,
  NextMatch,
  TeamParticipation,
} from "@leaguefun/core";
import { leagueCoverUrl, queryKeys } from "@leaguefun/core";
import { ToastProvider } from "@leaguefun/ui";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  createMemoryRouter,
  MemoryRouter,
  Route,
  RouterProvider,
  Routes,
} from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PROFILE_ORIGIN_STATE } from "../lib/leagueOrigin";
import { LeagueDetailPage } from "./LeagueDetailPage";

/**
 * League detail behavior, from the outside: the public view (standings, join
 * CTA), the participant view (sidebar, team, matches, next match, reward),
 * and the reserve swap, against stubbed endpoints.
 */

const ME = "did:privy:me";

interface AuthLike {
  ready: boolean;
  did: string | null;
  isAuthenticated: boolean;
  walletAddress: `0x${string}` | null;
  /** Every embedded wallet on the DID — the claim fan-out reads this. */
  embeddedWallets: readonly {
    address: `0x${string}`;
    walletIndex: number | null;
    connected: boolean;
  }[];
  login: () => Promise<void>;
  logout: () => Promise<void>;
  host: { kind?: string };
}

const signedOut: AuthLike = {
  ready: true,
  did: null,
  isAuthenticated: false,
  walletAddress: null,
  embeddedWallets: [],
  login: () => Promise.resolve(),
  logout: () => Promise.resolve(),
  host: {},
};
const signedIn: AuthLike = { ...signedOut, did: ME, isAuthenticated: true };

let authState: AuthLike = signedOut;

vi.mock("../host/AuthProvider", () => ({
  useAuth: () => authState,
}));

const NOW = Date.now();
const hours = (n: number) => new Date(NOW + n * 3_600_000).toISOString();

function league(overrides: Partial<League> = {}): League {
  return {
    chain: "eip155:8453",
    chain_name: "Base",
    deployment_id: "base-deployment",
    id: "l1",
    name: "Degen Summer '26 - #7",
    entry_code: null,
    enrollment_start: hours(-2),
    enrollment_end: hours(-1),
    start_time: hours(-1),
    end_time: hours(24),
    entry_fee: 500,
    supported_coins: [
      { id: "bitcoin", symbol: "btc", image: "" },
      { id: "ethereum", symbol: "eth", image: "" },
      { id: "solana", symbol: "sol", image: "" },
      { id: "dogecoin", symbol: "doge", image: "" },
      { id: "cardano", symbol: "ada", image: "" },
      { id: "ripple", symbol: "xrp", image: "" },
      { id: "tron", symbol: "trx", image: "" },
      { id: "polkadot", symbol: "dot", image: "" },
    ],
    league_type: "scheduled",
    sponsor_amount_usdt: 0,
    super_subs: null,
    joined: false,
    revealed: false,
    participant_count: 8,
    prize_pool: "0",
    ...overrides,
  };
}

function team(overrides: Partial<TeamParticipation> = {}): TeamParticipation {
  return {
    league_id: "l1",
    joined_at: hours(-1),
    captain: "bitcoin",
    players: ["ethereum", "solana", "dogecoin", "cardano"],
    reserves: ["ripple", "tron", "polkadot"],
    matches: [],
    ...overrides,
  };
}

function boardEntry(
  overrides: Partial<LeagueLeaderboardEntry> = {},
): LeagueLeaderboardEntry {
  return {
    id: "did:privy:other",
    username: "rival",
    x_handle: null,
    pfp_index: 2,
    captain: "ethereum",
    players: [],
    lp: 4.2,
    rank: 2,
    expected_payout_usdt: "0",
    expected_payout_usdt_decimal: "0",
    claimed_badge: null,
    ...overrides,
  };
}

const nextMatch: NextMatch = {
  round_number: 2,
  match_time: hours(3),
  bye: false,
  opponent: {
    user_id: "did:privy:other",
    wallet_address: "0x00000000000000000000000000000000000000aa",
    pfp_index: 2,
    captain: "ethereum",
    players: ["solana", "dogecoin", "cardano", "ripple"],
  },
};

interface StubRoute {
  status?: number;
  body?: unknown;
}

/**
 * Route-aware fetch stub: the page fans out to several endpoints, so the stub
 * matches on path (+ method for the swap POST) and records every call.
 */
function stubApi(routes: Record<string, StubRoute>) {
  const calls: { url: string; method: string; body: unknown }[] = [];
  const fetchMock = vi.fn(
    (url: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? "GET";
      calls.push({
        url,
        method,
        body: init?.body ? JSON.parse(init.body) : undefined,
      });
      const path = new URL(url).pathname;
      const route = routes[`${method} ${path}`] ?? routes[path];
      if (!route) {
        return Promise.resolve({
          ok: false,
          status: 404,
          json: () => Promise.resolve({ error: `no stub for ${path}` }),
          text: () => Promise.resolve(""),
        });
      }
      const status = route.status ?? 200;
      return Promise.resolve({
        ok: status >= 200 && status < 300,
        status,
        json: () =>
          route.body === undefined
            ? Promise.reject(new Error("no body"))
            : Promise.resolve(route.body),
        text: () => Promise.resolve(""),
      });
    },
  );
  vi.stubGlobal("fetch", fetchMock);
  return { calls, fetchMock };
}

/**
 * A real router instance whose history can be driven — the only way to assert
 * push versus replace, which `MemoryRouter` hides behind its own history.
 */
function renderWithRouter(
  entry: string | { pathname: string; state?: unknown } = "/leagues/l1",
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const router = createMemoryRouter(
    [
      { path: "leagues/:id", element: <LeagueDetailPage /> },
      // A stand-in for the grid, so the way out lands somewhere real rather
      // than on the router's 404.
      { path: "leagues", element: <p>the leagues grid</p> },
      { path: "profile", element: <p>the profile</p> },
    ],
    { initialEntries: [entry] },
  );
  render(
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <RouterProvider router={router} />
      </ToastProvider>
    </QueryClientProvider>,
  );
  return router;
}

function renderPage(entry = "/leagues/l1") {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <MemoryRouter initialEntries={[entry]}>
          <Routes>
            <Route path="leagues/:id" element={<LeagueDetailPage />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

/**
 * Wait for the tab strip (it only exists once the league resolves as joined)
 * and switch to a panel. Every Matches/Leaderboard assertion goes through this
 * rather than a bare click, so a test can never assert against a panel that has
 * not been mounted yet.
 */
async function openTab(name: "Team" | "Leaderboard" | "Matches") {
  const tab = await screen.findByRole("tab", { name: new RegExp(`^${name}`) });
  fireEvent.click(tab);
  return tab;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  authState = signedOut;
});

describe("LeagueDetailPage — shell", () => {
  it("renders skeletons while the league loads", () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {})),
    );
    const { container } = renderPage();
    expect(
      container.querySelectorAll('[data-slot="skeleton"]').length,
    ).toBeGreaterThan(0);
  });

  it("shows an ErrorState with retry when the league fails to load", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("ECONNREFUSED (test)"))),
    );
    renderPage();

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("ECONNREFUSED (test)");
    const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>;
    const before = fetchMock.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(fetchMock.mock.calls.length).toBeGreaterThan(before),
    );
  });
});

describe("LeagueDetailPage — from the leagues list", () => {
  // A league opened from the dashboard is already in the list cache, so the
  // reads that need `joined` must not wait for GET /leagues/:id.
  it("requests the team and the next match before the league answers", async () => {
    authState = signedIn;
    const { calls, fetchMock } = stubApi({
      "/leagues/l1/teams/me": { body: team() },
      "/leagues/l1/next-match": { body: nextMatch },
      "/leagues/l1/leaderboard": { body: [] },
    });
    const answered = fetchMock.getMockImplementation();
    fetchMock.mockImplementation((url, init) =>
      new URL(url).pathname === "/leagues/l1"
        ? new Promise(() => {})
        : // biome-ignore lint/style/noNonNullAssertion: stubApi always sets one.
          answered!(url, init),
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(queryKeys.leagues.list(), [
      league({ joined: true }),
    ]);
    render(
      <QueryClientProvider client={queryClient}>
        <ToastProvider>
          <MemoryRouter initialEntries={["/leagues/l1"]}>
            <Routes>
              <Route path="leagues/:id" element={<LeagueDetailPage />} />
            </Routes>
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      const paths = calls.map((call) => new URL(call.url).pathname);
      expect(paths).toContain("/leagues/l1/teams/me");
      expect(paths).toContain("/leagues/l1/next-match");
    });
  });
});

describe("LeagueDetailPage — public view", () => {
  it("shows the fixed payout shape", async () => {
    stubApi({
      "/leagues/l1": {
        body: league({ fixed_prize_split_bps: [5_000, 3_000, 2_000] }),
      },
      "/leagues/l1/leaderboard": { body: [] },
    });
    renderPage();

    expect(
      await screen.findByText(/fixed place weights: 1st 50%/i),
    ).toBeTruthy();
  });

  it("shows header and standings without an account — and no coin pool", async () => {
    stubApi({
      "/leagues/l1": { body: league() },
      "/leagues/l1/leaderboard": {
        body: [
          boardEntry({
            id: "did:privy:one",
            username: "winner",
            x_handle: null,
            rank: 1,
            lp: 12.5,
            expected_payout_usdt: "37500000",
          }),
          boardEntry(),
        ],
      },
    });
    renderPage();

    expect(
      await screen.findByRole("heading", { name: "Degen Summer '26 - #7" }),
    ).toBeTruthy();
    // Standings are public: names, LP, and the payout for the prize zone.
    // LP renders once per width; the B2 test below pins which copy is which.
    expect(await screen.findByText("winner")).toBeTruthy();
    expect(screen.getAllByText("+12.50 LP")).toHaveLength(2);
    expect(screen.getByText("$37.50")).toBeTruthy();
    // No team panel when not joined.
    expect(screen.queryByText("Your team")).toBeNull();
    // The coin pool belongs to the draft screen (owner, 2026-09-01); the CTA
    // above is the way
    // to it.
    expect(screen.queryByText("Coin pool")).toBeNull();
    expect(screen.queryByText("BTC")).toBeNull();
  });

  it("puts LP and payout in labelled columns, and renders LP once per width (#61 B2)", async () => {
    stubApi({
      "/leagues/l1": { body: league() },
      "/leagues/l1/leaderboard": {
        body: [
          boardEntry({
            id: "did:privy:one",
            username: "winner",
            x_handle: null,
            rank: 1,
            lp: 12.5,
            expected_payout_usdt: "37500000",
          }),
        ],
      },
    });
    renderPage();

    await screen.findByText("winner");

    // Both numbers are labelled: "12.5 / $37.50" does not say which is
    // which.
    expect(screen.getByText("Player")).toBeTruthy();
    expect(screen.getByText("LP")).toBeTruthy();
    expect(screen.getByText("Payout")).toBeTruthy();

    // LP is rendered TWICE per row on purpose — once under the name for
    // mobile, once in the labelled column from `sm` up (docs/DECISIONS.md #61
    // B2, and the 2026-09-10 entry that put the mobile copy back). jsdom has
    // no viewport, so the breakpoint classes are the assertion: the two copies
    // must be exact complements, `sm:hidden` and `hidden sm:inline-block`.
    // Drop one class and the player sees LP twice on a laptop, or nowhere at
    // all on a phone — which is the bug a player reported.
    const copies = screen.getAllByText("+12.50 LP");
    expect(copies).toHaveLength(2);
    const mobile = copies.find((node) => node.className.includes("sm:hidden"));
    const desktop = copies.find((node) =>
      node.closest("span.hidden")?.className.includes("sm:inline-block"),
    );
    expect(mobile).toBeTruthy();
    expect(desktop).toBeTruthy();
    expect(mobile).not.toBe(desktop);

    // The payout is never hidden — it is the immediate money fact, which is
    // why the mobile row keeps it in the trailing column.
    const payout = screen.getByText("$37.50");
    expect(payout.closest("span.hidden")).toBeNull();
  });

  it("names a standings row by its X handle, like the global board (#61 B3)", async () => {
    // The same rule as the global board, so one player cannot be "@satoshi"
    // there and "boring_name" here. `HandleLeaderboard` already hydrates the
    // users row, so the handle costs no extra query.
    stubApi({
      "/leagues/l1": { body: league() },
      "/leagues/l1/leaderboard": {
        body: [
          boardEntry({
            id: "did:privy:one",
            username: "boring_name",
            x_handle: "satoshi",
            rank: 1,
          }),
          boardEntry({
            id: "did:privy:two",
            username: "hal_finney",
            x_handle: null,
            rank: 2,
          }),
        ],
      },
    });
    renderPage();

    expect(await screen.findByText("@satoshi")).toBeTruthy();
    expect(screen.queryByText("boring_name")).toBeNull();
    expect(screen.getByText("hal_finney")).toBeTruthy();
  });

  it("gems every claimed tier, and no gem without one", async () => {
    stubApi({
      "/leagues/l1": { body: league() },
      "/leagues/l1/leaderboard": {
        body: [
          boardEntry({
            id: "did:privy:one",
            username: "winner",
            rank: 1,
            claimed_badge: "pro",
          }),
          boardEntry({
            id: "did:privy:two",
            username: "grinder",
            rank: 2,
            claimed_badge: "rookie",
          }),
          boardEntry({
            id: "did:privy:three",
            username: "casual",
            rank: 3,
            claimed_badge: null,
          }),
        ],
      },
    });
    renderPage();

    await screen.findByText("winner");
    // The gem names its tier through the sr-only label: one tier per
    // claimed row.
    expect(screen.getByText("PRO badge")).toBeTruthy();
    expect(screen.getByText("Rookie badge")).toBeTruthy();
    // No tier, no gem: a badge on every row would pass the two queries
    // above, so the negative case is asserted on the row itself.
    const casualRow = screen.getByText("casual").closest("li");
    expect(within(casualRow as HTMLElement).queryByText(/badge/)).toBeNull();
  });

  it("keeps a long username inside its row instead of pushing the PRO pill off it", async () => {
    const longUsername = "a_username_long_enough_to_need_ellipsis_on_320px";
    stubApi({
      "/leagues/l1": { body: league() },
      "/leagues/l1/leaderboard": {
        body: [
          boardEntry({
            id: "did:privy:one",
            username: longUsername,
            rank: 1,
            claimed_badge: "pro",
          }),
        ],
      },
    });
    renderPage();

    const nameEl = await screen.findByText(longUsername);
    // The name's own span truncates rather than relying on ListRow's
    // ancestor wrapper, which stops working once the title is a flex row
    // instead of plain text.
    expect(nameEl.className).toContain("truncate");
    expect(nameEl.className).toContain("min-w-0");
    // The tier gem must still render alongside it, not clipped away.
    expect(screen.getByText("PRO badge")).toBeTruthy();
  });

  it("offers no tab strip to a visitor — Team and Matches are not theirs", async () => {
    stubApi({
      "/leagues/l1": { body: league() },
      "/leagues/l1/leaderboard": { body: [boardEntry()] },
    });
    renderPage();

    expect(await screen.findByText("Standings")).toBeTruthy();
    // A strip whose first two panels say "join to see this" is worse than no
    // strip at all.
    expect(screen.queryAllByRole("tab")).toHaveLength(0);
    expect(screen.queryByPlaceholderText("Search by user name")).toBeNull();
  });

  it("offers the draft CTA while enrolling, with the fee in the tile above it", async () => {
    // The same words the league card uses, so a player arriving from a card
    // presses the control they came for. The fee is in the `Entry` tile
    // directly above instead.
    stubApi({
      "/leagues/l1": {
        body: league({ enrollment_end: hours(1), start_time: hours(1) }),
      },
      "/leagues/l1/leaderboard": { body: [] },
    });
    renderPage();

    const cta = await screen.findByRole("link", { name: "Pick your team" });
    expect(cta.getAttribute("href")).toBe("/leagues/l1/draft");
    // The number a player is about to spend is still on screen next to it.
    expect(screen.getByText("Entry")).toBeTruthy();
    expect(screen.getByText("$5.00")).toBeTruthy();
  });

  it("wears the league's own cover art, the photo its card carries", async () => {
    stubApi({
      "/leagues/l1": { body: league() },
      "/leagues/l1/leaderboard": { body: [] },
    });
    const { container } = renderPage();

    await screen.findByText("Standings");
    const cover = container.querySelector('[data-slot="league-cover"]');
    expect(cover).toBeTruthy();
    // `leagueCoverUrl`, not a literal: the claim is "the same photo as the
    // card", and core's hash is the only thing entitled to pick it.
    expect(cover?.getAttribute("src")).toBe(leagueCoverUrl("l1"));
    // Decorative — the name is rendered as real text right below it.
    expect(cover?.getAttribute("alt")).toBe("");
  });

  it("badges the league in the card's words, never the raw phase token", async () => {
    stubApi({
      "/leagues/l1": {
        body: league({
          entry_fee: 0,
          enrollment_end: hours(1),
          start_time: hours(1),
        }),
      },
      "/leagues/l1/leaderboard": { body: [] },
    });
    renderPage();

    // core's `leagueBadge`, the same ladder the card asks — never
    // `summary.phase` printed verbatim, which reads as "enrolling".
    expect(await screen.findByText("Free entry")).toBeTruthy();
    expect(screen.queryByText("enrolling")).toBeNull();
  });

  it("names XP in a visitor's tiles for an XP-only league, not a $0 pool", async () => {
    stubApi({
      "/leagues/l1": {
        body: league({
          entry_fee: 0,
          sponsor_amount_usdt: 0,
          enrollment_end: hours(1),
          start_time: hours(1),
        }),
      },
      "/leagues/l1/leaderboard": { body: [] },
    });
    renderPage();

    expect(await screen.findByText("XP")).toBeTruthy();
    expect(screen.getByText("Prize")).toBeTruthy();
    expect(screen.queryByText("Prize pool")).toBeNull();
  });

  it("says why there is no button when a league cannot be joined", async () => {
    // Without this an upcoming paid league has no pill, no CTA, and a
    // countdown that reads "League starts in" whether or not enrollment is
    // open — so the page says nothing about why a visitor cannot act.
    stubApi({
      "/leagues/l1": {
        body: league({
          enrollment_start: hours(1),
          enrollment_end: hours(2),
          start_time: hours(2),
        }),
      },
      "/leagues/l1/leaderboard": { body: [] },
    });
    renderPage();

    expect(await screen.findByText("Not open yet")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Pick your team" })).toBeNull();
  });

  it("sends a mini app player to the browser for a Solana league", async () => {
    authState = { ...signedOut, host: { kind: "farcaster" } };
    stubApi({
      "/leagues/l1": {
        body: league({
          chain: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
          enrollment_end: hours(1),
          start_time: hours(1),
        }),
      },
      "/leagues/l1/leaderboard": { body: [] },
    });
    renderPage();

    expect(await screen.findByText(/This league is on Solana/)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Pick your team" })).toBeNull();
  });

  it("says a cancelled league is refunded and where to claim it", async () => {
    stubApi({
      "/leagues/l1": { body: league({ cancelled_at: hours(-1) }) },
      "/leagues/l1/leaderboard": { body: [] },
    });
    renderPage();

    expect(
      await screen.findByText(
        "This league was cancelled. Entries are refunded minus the 5% platform fee, and sponsorships in full. Claim yours on Rewards.",
      ),
    ).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "Go to Rewards" }).getAttribute("href"),
    ).toBe("/rewards");
    expect(screen.queryByRole("link", { name: "Pick your team" })).toBeNull();
  });

  it("records a player's visit to a cancelled league, so the dashboard can retire it", async () => {
    authState = signedIn;
    const { calls } = stubApi({
      "/leagues/l1": {
        body: league({ joined: true, cancelled_at: hours(-1) }),
      },
      "/leagues/l1/leaderboard": { body: [] },
      "POST /leagues/l1/reveal": { status: 204 },
    });
    renderPage();

    await screen.findByText(/This league was cancelled/);
    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.method === "POST" && call.url.endsWith("/leagues/l1/reveal"),
        ),
      ).toBe(true),
    );
  });

  it("never badges a signed-out viewer as Joined on stale data", async () => {
    // Sign-out invalidates the leagues query rather than removing it, so the
    // previous session's `joined: true` stays renderable for a moment. The
    // hero must trust the page's own isAuthenticated check, not the payload.
    stubApi({
      "/leagues/l1": { body: league({ joined: true }) },
      "/leagues/l1/leaderboard": { body: [] },
    });
    renderPage();

    await screen.findByText("Standings");
    expect(screen.queryByText("Joined")).toBeNull();
  });

  it("explains an empty leaderboard instead of rendering a blank card", async () => {
    stubApi({
      "/leagues/l1": { body: league() },
      "/leagues/l1/leaderboard": { body: [] },
    });
    renderPage();

    expect(await screen.findByText("No standings yet")).toBeTruthy();
  });
});

describe("LeagueDetailPage — participant view", () => {
  const joinedRoutes = () => ({
    "/leagues/l1": { body: league({ joined: true }) },
    "/leagues/l1/leaderboard": {
      body: [
        boardEntry({
          id: ME,
          username: "me_user",
          x_handle: null,
          rank: 1,
          lp: 12.5,
          expected_payout_usdt: "40000000",
        }),
        boardEntry(),
      ],
    },
    "/leagues/l1/teams/me": {
      body: team({
        matches: [
          {
            captain: "bitcoin",
            players: ["ethereum", "solana", "dogecoin", "cardano"],
            score: 3.21,
            points: 2.5,
            time: hours(-20),
            enemy: {
              id: "did:privy:other",
              username: "rival",
              pfp_index: 2,
              captain: "ethereum",
              players: ["solana", "tron"],
              score: 1.1,
              points: -2.5,
            },
          },
          {
            captain: "bitcoin",
            players: ["ethereum", "solana", "dogecoin", "cardano"],
            score: 0.5,
            points: 1.0,
            time: hours(-10),
            enemy: null,
          },
          {
            captain: "bitcoin",
            players: ["ethereum", "solana", "dogecoin", "cardano"],
            score: null,
            points: null,
            time: hours(2),
            enemy: {
              id: "did:privy:third",
              username: "next_up",
              pfp_index: 5,
              captain: "solana",
              players: [],
              score: null,
              points: null,
            },
          },
        ],
      }),
    },
    "/leagues/l1/next-match": { body: nextMatch },
  });

  it("opens on the Team tab with the roster, captain and reserves marked", async () => {
    authState = signedIn;
    stubApi(joinedRoutes());
    renderPage();

    expect(await screen.findByText("Your team")).toBeTruthy();
    expect(await screen.findByText("2× Captain")).toBeTruthy();
    expect(screen.getAllByText("Reserve")).toHaveLength(3);
    // Roster labels come from the league's own symbols.
    expect(screen.getAllByText("XRP").length).toBeGreaterThan(0);
    // The Team tab leads with this sentence before the roster.
    expect(
      screen.getByText(/Manage your team\. Name a new captain/),
    ).toBeTruthy();
    // Team is the landing tab, and it is the selected one.
    expect(
      screen.getByRole("tab", { name: "Team" }).getAttribute("aria-selected"),
    ).toBe("true");
  });

  it("renders the roster as a pitch — captain alone, starters below, reserves dimmed under a hairline", async () => {
    authState = signedIn;
    stubApi(joinedRoutes());
    renderPage();

    const container = (await screen.findByText("2× Captain")).closest(
      '[data-slot="team-pitch"]',
    );
    expect(container).toBeTruthy();

    // Every roster coin (captain + 4 starters + 3 reserves) renders as its
    // own pitch slot, not a single flat list of rows.
    const slots = container?.querySelectorAll('[data-slot="pitch-coin"]');
    expect(slots?.length).toBe(8);

    // Starters and reserves are their own labelled groups, one row each.
    expect(
      within(container as HTMLElement).getByRole("list", { name: "Starters" })
        .children.length,
    ).toBe(4);
    expect(
      within(container as HTMLElement).getByRole("list", { name: "Reserves" })
        .children.length,
    ).toBe(3);
  });

  it("draws captain, starters and reserves at the same avatar size", async () => {
    // Owner correction, 2026-09-09: "there is no difference between the
    // captain, team and reserves' icons, they are all exactly the same" —
    // only the crown (captain) and the dimmed opacity (reserves) differ. An
    // earlier version of this test asserted a smaller reserve avatar, which
    // was the wrong read of a reference screenshot.
    authState = signedIn;
    stubApi(joinedRoutes());
    renderPage();

    const container = (await screen.findByText("2× Captain")).closest(
      '[data-slot="team-pitch"]',
    ) as HTMLElement;

    const captainAvatar = screen
      .getByText("2× Captain")
      .closest('[data-slot="pitch-coin"]')
      ?.querySelector('[data-slot="coin-avatar"]');
    const starterAvatar = within(container)
      .getByRole("list", { name: "Starters" })
      .querySelector('[data-slot="coin-avatar"]');
    const reserveAvatar = within(container)
      .getByRole("list", { name: "Reserves" })
      .querySelector('[data-slot="coin-avatar"]');

    for (const avatar of [captainAvatar, starterAvatar, reserveAvatar]) {
      expect(avatar?.className).toContain("size-[53px]");
      expect(avatar?.className).toContain("sm:size-[58px]");
    }
  });

  it("badges every pitch coin with its direction, bench included", async () => {
    authState = signedIn;
    stubApi({
      ...joinedRoutes(),
      "/leagues/l1/teams/me": {
        body: team({ short_coins: ["bitcoin", "solana", "polkadot"] }),
      },
    });
    renderPage();

    const container = (await screen.findByText("2× Captain")).closest(
      '[data-slot="team-pitch"]',
    ) as HTMLElement;

    // Eight coins on the pitch, every one of them badged — the captain and one
    // starter Down, plus a Down coin on the bench, because a reserve carries a
    // direction too.
    expect(
      container.querySelectorAll('[data-slot="coin-direction"]'),
    ).toHaveLength(8);
    expect(container.querySelectorAll('[data-direction="down"]')).toHaveLength(
      3,
    );
    expect(within(container).getAllByText("Down")).toHaveLength(3);
  });

  it("draws the whole pitch Up when the team carries no short_coins", async () => {
    // The shape every team had before directions existed, and the shape an
    // older API still sends. Neither is missing data.
    authState = signedIn;
    stubApi(joinedRoutes());
    renderPage();

    const container = (await screen.findByText("2× Captain")).closest(
      '[data-slot="team-pitch"]',
    ) as HTMLElement;
    expect(container.querySelectorAll('[data-direction="down"]')).toHaveLength(
      0,
    );
    expect(container.querySelectorAll('[data-direction="up"]')).toHaveLength(8);
  });

  it("stands the formation ON the pitch, not above a picture of one", async () => {
    // jsdom computes no layout, so it cannot see a pitch. What it can pin is
    // the structure that makes one: the markings exist and are decorative, and
    // every row is a positioned descendant of the same ratio-locked box the
    // markings fill. A regression to a flex stack fails on `absolute`;
    // dropping the field fails on the img.
    authState = signedIn;
    stubApi(joinedRoutes());
    renderPage();

    const container = (await screen.findByText("2× Captain")).closest(
      '[data-slot="team-pitch"]',
    ) as HTMLElement;

    const markings = container.querySelector<HTMLImageElement>(
      'img[src="/pitch.svg"]',
    );
    expect(markings).toBeTruthy();
    // Decoration, not content — it must not reach the accessibility tree.
    expect(markings?.getAttribute("alt")).toBe("");
    expect(markings?.getAttribute("aria-hidden")).toBe("true");

    // The box the markings fill: ratio-locked (so the percentages below mean
    // the same thing at every width) and carrying the pitch ground token.
    const field = markings?.parentElement as HTMLElement;
    expect(field.className).toMatch(/\baspect-square\b/);
    expect(field.className).toMatch(/\bbg-pitch-surface\b/);
    expect(field.className).toMatch(/\boverflow-hidden\b/);

    const captain = screen.getByText("2× Captain").closest("[class*=absolute]");
    const starters = within(container).getByRole("list", { name: "Starters" });
    const reserves = within(container).getByRole("list", { name: "Reserves" });
    for (const row of [captain, starters, reserves]) {
      expect(row?.className).toMatch(/\babsolute\b/);
      expect(field.contains(row as Node)).toBe(true);
    }
  });

  it("keeps the coin's full name accessible on the pitch — not just a title attribute", async () => {
    // `title` never surfaces on touch and is unreliable for screen readers,
    // so the full name reaches an sr-only text node beside the ticker.
    authState = signedIn;
    stubApi(joinedRoutes());
    renderPage();

    await screen.findByText("2× Captain");
    expect(screen.getByText("(Bitcoin)")).toBeTruthy();
    expect(screen.getByText("(Ripple)")).toBeTruthy();

    const captainCoin = screen
      .getByText("(Bitcoin)")
      .closest('[data-slot="pitch-coin"]');
    expect(captainCoin?.hasAttribute("title")).toBe(false);
  });

  it("leads the sidebar with the way out, not a close control", async () => {
    // This page has NO close affordance: the app header stays put above it
    // and the back link is the dismiss.
    authState = signedIn;
    stubApi(joinedRoutes());
    renderPage();

    const back = await screen.findByRole("link", {
      name: "Back to your Leagues",
    });
    expect(back.getAttribute("href")).toBe("/leagues");
    expect(screen.queryByRole("button", { name: /close/i })).toBeNull();
  });

  /**
   * The way out REPLACES its history entry, like every other close in this
   * app. A push would leave the league page one Back away, so a player who
   * left it and pressed Back would land straight back on the screen they had
   * just dismissed.
   */
  it("leaves the league by replacing, so Back does not reopen it", async () => {
    authState = signedIn;
    stubApi(joinedRoutes());
    // A real router instance: MemoryRouter keeps its own history, and this
    // test is entirely about push versus replace on that history.
    const router = renderWithRouter();

    fireEvent.click(
      await screen.findByRole("link", { name: "Back to your Leagues" }),
    );
    await screen.findByText("the leagues grid");
    expect(router.state.historyAction).toBe("REPLACE");

    // The league page was replaced rather than stacked on, so there is no
    // entry behind the grid that would resurrect it.
    await act(async () => {
      await router.navigate(-1);
    });
    expect(router.state.location.pathname).not.toBe("/leagues/l1");
  });

  it("leads back to the profile when the league was opened from it", async () => {
    authState = signedIn;
    stubApi(joinedRoutes());
    const router = renderWithRouter({
      pathname: "/leagues/l1",
      state: PROFILE_ORIGIN_STATE,
    });

    const back = await screen.findByRole("link", {
      name: "Back to my profile",
    });
    expect(back.getAttribute("href")).toBe("/profile#past-leagues");
    expect(
      screen.queryByRole("link", { name: "Back to your Leagues" }),
    ).toBeNull();

    fireEvent.click(back);
    await screen.findByText("the profile");
    expect(router.state.location.hash).toBe("#past-leagues");
  });

  it("offers exactly the three tabs legacy's manage modal had", async () => {
    authState = signedIn;
    stubApi(joinedRoutes());
    renderPage();

    await screen.findByText("2× Captain");
    // Three BARE pills. A count chip on Matches would show `rounds.length`,
    // the rounds already SCORED, so a live league would read "Matches 0" on
    // the one tab whose job is to promise the next fixture. The exact
    // textContent is what keeps one from creeping back in.
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "Team",
      "Leaderboard",
      "Matches",
    ]);
  });

  it("reads the sidebar's five stats off the leaderboard row and the league", async () => {
    // A LIST, not a two-across tile grid: five display-font tiles in 280px
    // clip every label longer than "Entry".
    authState = signedIn;
    stubApi({
      ...joinedRoutes(),
      // A payout that cannot be confused with this fixture's net prize pool
      // ($38.00 = 8 × $5 entries less the 5% owner fee).
      "/leagues/l1/leaderboard": {
        body: [
          boardEntry({
            id: ME,
            username: "me_user",
            rank: 1,
            lp: 12.5,
            expected_payout_usdt: "37500000",
          }),
          boardEntry(),
        ],
      },
    });
    renderPage();

    const stats = (await screen.findByText("Your current rank")).closest(
      "dl",
    ) as HTMLElement;
    // Every "your" number comes from the standings, so wait for one of them
    // rather than asserting against the in-flight "…" placeholders.
    await waitFor(() => expect(within(stats).getByText("#1")).toBeTruthy());

    expect(
      [...stats.querySelectorAll("dt")].map((dt) => dt.textContent),
    ).toEqual([
      "Your current rank",
      "League points",
      "Total players",
      "Ends in",
      "Prize pool",
    ]);
    // Two decimals AND the unit.
    expect(within(stats).getByText("+12.50 LP")).toBeTruthy();
    expect(within(stats).getByText("8")).toBeTruthy();
    // The label's trailing colon is drawn with `::after`, so it stays out of
    // the accessible name — which the `<dt>` textContent check above proves.
    expect(
      [...stats.querySelectorAll("dt")].every((dt) =>
        dt.className.includes("after:content-[':']"),
      ),
    ).toBe(true);
    // The rank number alone does not say whether it pays.
    expect(within(stats).getByText("Prize zone")).toBeTruthy();

    // The money the sidebar leads with, above the list.
    expect(screen.getByText("Expected winnings")).toBeTruthy();
    expect(screen.getByText("$37.50")).toBeTruthy();
  });

  it("names XP in the sidebar of an XP-only league, not a $0 pool", async () => {
    authState = signedIn;
    stubApi({
      ...joinedRoutes(),
      "/leagues/l1": {
        body: league({ joined: true, entry_fee: 0, sponsor_amount_usdt: 0 }),
      },
    });
    renderPage();

    const stats = (await screen.findByText("Your current rank")).closest(
      "dl",
    ) as HTMLElement;
    expect(
      [...stats.querySelectorAll("dt")].map((dt) => dt.textContent),
    ).toContain("Prize");
    expect(within(stats).getByText("XP")).toBeTruthy();
    expect(within(stats).queryByText("Prize pool")).toBeNull();
  });

  it("counts the league down to the minute, the way production does", async () => {
    // The sidebar buys a third magnitude, where a league card takes
    // `formatCountdown`'s default two: this is where a player decides whether
    // there is still time to swap a reserve in, and "3d 4h" is the same string
    // for fifty-nine minutes. The default fixture ends in 24h, which prints
    // the same in BOTH modes, so this league is far enough out to show days.
    authState = signedIn;
    stubApi({
      ...joinedRoutes(),
      "/leagues/l1": {
        body: league({
          joined: true,
          enrollment_start: hours(-72),
          enrollment_end: hours(-70),
          start_time: hours(-70),
          end_time: hours(76),
        }),
      },
    });
    renderPage();

    const stats = (await screen.findByText("Your current rank")).closest(
      "dl",
    ) as HTMLElement;
    expect(within(stats).getByText("Ends in")).toBeTruthy();
    expect(within(stats).getByText(/^3d \d+h \d+m$/)).toBeTruthy();
  });

  it("dashes the rank while nothing is scored, rather than crowning row one", async () => {
    // Pre-scoring every LP is 0 and competition ranking hands everyone rank
    // 1. The sidebar has to agree with the standings, or the same player is
    // "#1" in one half of the screen and unranked in the other.
    authState = signedIn;
    stubApi({
      ...joinedRoutes(),
      "/leagues/l1/leaderboard": {
        body: [
          boardEntry({ id: ME, username: "me_user", rank: 1, lp: 0 }),
          boardEntry({ lp: 0 }),
        ],
      },
    });
    renderPage();

    const stats = (await screen.findByText("Your current rank")).closest(
      "dl",
    ) as HTMLElement;
    // "0.00 LP" is the league-points row filled in, so it is the signal that
    // the standings landed and the rank row had its chance at "#1".
    await waitFor(() =>
      expect(within(stats).getByText("0.00 LP")).toBeTruthy(),
    );
    expect(within(stats).queryByText("#1")).toBeNull();
    expect(within(stats).getAllByText("—")).toHaveLength(1);
  });

  it("renders the Matches tab: victory, bye auto-win, and Result/Pending", async () => {
    authState = signedIn;
    stubApi(joinedRoutes());
    renderPage();

    await openTab("Matches");

    // Two resolved wins: the head-to-head and the bye.
    expect(await screen.findAllByText("Victory")).toHaveLength(2);
    expect(screen.getByText("Bye · auto-win")).toBeTruthy();
    // The stacked label on a round that has not been played.
    expect(screen.getByText("Result")).toBeTruthy();
    expect(screen.getByText("Pending")).toBeTruthy();
    // ...and no percentages invented for it.
    expect(screen.queryByText("0.0%")).toBeNull();
    // A future round is "Scheduled" — it has not happened at all.
    expect(screen.getByText("Scheduled")).toBeTruthy();
    // 100% shows twice: here, and as the hint under the Record tile above
    // the tabs.
    expect(screen.getByText("Win rate")).toBeTruthy();
    expect(screen.getAllByText("100%").length).toBeGreaterThan(0);
  });

  it("tells a late result apart from an unplayed round", async () => {
    authState = signedIn;
    stubApi({
      ...joinedRoutes(),
      "/leagues/l1/teams/me": {
        body: team({
          matches: [
            // Kicked off two hours ago, still unscored: the scheduler is
            // behind. Calling this "Scheduled" would tell a player looking for
            // yesterday's result that it hasn't happened yet.
            {
              captain: "bitcoin",
              players: ["ethereum", "solana", "dogecoin", "cardano"],
              score: null,
              points: null,
              time: hours(-2),
              enemy: {
                id: "did:privy:other",
                username: "rival",
                pfp_index: 2,
                captain: "ethereum",
                players: [],
                score: null,
                points: null,
              },
            },
          ],
        }),
      },
    });
    renderPage();

    await openTab("Matches");

    expect(await screen.findByText("Awaiting result")).toBeTruthy();
    expect(screen.queryByText("Scheduled")).toBeNull();
    // Still pending, so still the stacked label — and never a Defeat.
    expect(screen.getByText("Pending")).toBeTruthy();
    expect(screen.queryByText("Defeat")).toBeNull();
  });

  it("numbers rounds chronologically and shows the newest played first", async () => {
    authState = signedIn;
    stubApi(joinedRoutes());
    renderPage();

    await openTab("Matches");

    const cards = await screen.findAllByRole("listitem");
    const rounds = cards
      .map((card) => card.textContent ?? "")
      .filter((text) => text.startsWith("Round "))
      .map((text) => text.slice(0, 7));
    // Round 3 is the unplayed one and leads; then 2, then 1.
    expect(rounds).toEqual(["Round 3", "Round 2", "Round 1"]);
  });

  it("puts the winner's medal on the winner and the LP it earned underneath", async () => {
    authState = signedIn;
    stubApi(joinedRoutes());
    renderPage();

    await openTab("Matches");

    // One medal per resolved round (two), and none on the pending one.
    expect(await screen.findAllByRole("img", { name: "Winner" })).toHaveLength(
      2,
    );
    expect(screen.getAllByText("League points earned")).toHaveLength(2);
    expect(screen.getByText("+2.50")).toBeTruthy();
  });

  it("shows both lineups on a match card, opponent's included", async () => {
    authState = signedIn;
    stubApi(joinedRoutes());
    renderPage();

    await openTab("Matches");
    await screen.findAllByText("Victory");

    // The opponent's captain + starters, from the match payload — SOL appears
    // on the rival's row as a starter as well as on our own roster.
    const coins = document.querySelectorAll('[data-slot="coin-avatar"]');
    expect(coins.length).toBeGreaterThan(5);
  });

  it("names the next opponent by borrowing the leaderboard's username", async () => {
    authState = signedIn;
    stubApi(joinedRoutes());
    renderPage();

    await openTab("Matches");

    // The next-match payload has no username; the row for did:privy:other on
    // the leaderboard says "rival".
    expect(await screen.findByText("vs rival")).toBeTruthy();
  });

  // The matchmaker writes no row for an odd-N bye until the round resolves.
  // The panel read that as "No match scheduled".
  it("shows the bye when the round did not pair the viewer", async () => {
    authState = signedIn;
    stubApi({
      ...joinedRoutes(),
      "/leagues/l1/next-match": {
        body: {
          round_number: 1,
          match_time: hours(3),
          bye: true,
          opponent: null,
        } satisfies NextMatch,
      },
    });
    renderPage();

    await openTab("Matches");

    expect(await screen.findByText("You have a bye this round")).toBeTruthy();
    expect(screen.queryByText(/No match scheduled/)).toBeNull();
  });

  it("highlights the viewer's own standings row on the Leaderboard tab", async () => {
    authState = signedIn;
    stubApi(joinedRoutes());
    renderPage();

    await openTab("Leaderboard");

    const you = await screen.findByText("(you)");
    expect(you).toBeTruthy();
    // Standings rows carry the position plate.
    const plates = document.querySelectorAll('img[src^="/position/"]');
    expect(plates.length).toBe(2);
  });

  it("badges every standings-row coin with its direction, off the row's own short_coins", async () => {
    // The owner's rule 7: every view of a team shows each coin's direction.
    // The standings row is the smallest of those views (a 20px avatar on a
    // phone), and it is the one a rival looks at, so it reads the SERVER's
    // starter-filtered set for that row — not the viewer's own team.
    authState = signedIn;
    stubApi({
      ...joinedRoutes(),
      "/leagues/l1/leaderboard": {
        body: [
          boardEntry({
            id: ME,
            username: "me_user",
            rank: 1,
            lp: 12.5,
            captain: "bitcoin",
            players: ["ethereum", "solana", "dogecoin", "cardano"],
            short_coins: ["bitcoin", "cardano"],
          }),
          boardEntry({
            captain: "ethereum",
            players: ["solana", "tron", "ripple", "polkadot"],
            short_coins: [],
          }),
        ],
      },
    });
    renderPage();

    await openTab("Leaderboard");
    await screen.findByText("(you)");

    const badgesIn = (row: Element, direction: "up" | "down") =>
      row.querySelectorAll(
        `[data-slot="coin-direction"][data-direction="${direction}"]`,
      ).length;
    // The row is whichever list item or table row carries the username.
    const rowOf = (name: string): Element => {
      const cell = screen.getByText(name);
      const row = cell.closest("li") ?? cell.closest("tr");
      if (!row) throw new Error(`no standings row around "${name}"`);
      return row;
    };
    const mine = rowOf("me_user");
    const rivals = rowOf("rival");
    // Five coins on each row, every one badged; two of mine run Down.
    expect(badgesIn(mine as Element, "down")).toBe(2);
    expect(badgesIn(mine as Element, "up")).toBe(3);
    expect(badgesIn(rivals as Element, "down")).toBe(0);
    expect(badgesIn(rivals as Element, "up")).toBe(5);
    // And the word is there for a screen reader, not only the colour.
    expect(
      within(mine as HTMLElement).getAllByText("Down", {
        selector: ".sr-only",
      }),
    ).toHaveLength(2);
  });

  it("badges both lineups on a match card with the FROZEN row's directions", async () => {
    // A match card shows the team as it stood at pairing time, directions
    // included — the match payload carries its own short_coins, and the card
    // must read those rather than the live team's.
    authState = signedIn;
    stubApi({
      ...joinedRoutes(),
      "/leagues/l1/teams/me": {
        body: team({
          short_coins: [],
          matches: [
            {
              captain: "bitcoin",
              players: ["ethereum", "solana", "dogecoin", "cardano"],
              short_coins: ["ethereum"],
              score: 3.21,
              points: 2.5,
              time: hours(-20),
              enemy: {
                id: "did:privy:other",
                username: "rival",
                pfp_index: 2,
                captain: "ethereum",
                players: ["solana", "tron"],
                short_coins: ["solana", "tron"],
                score: 1.1,
                points: -2.5,
              },
            },
          ],
        }),
      },
    });
    renderPage();

    await openTab("Matches");
    await screen.findAllByText("Victory");

    const down = document.querySelectorAll(
      '[data-slot="coin-direction"][data-direction="down"]',
    );
    // ethereum on our side, solana and tron on the rival's — three, and no
    // more, even though the live team above carries no short_coins at all.
    expect(down.length).toBe(3);
  });

  it("filters the standings by name, and says so when nothing matches", async () => {
    authState = signedIn;
    stubApi(joinedRoutes());
    renderPage();

    await openTab("Leaderboard");
    const search = await screen.findByPlaceholderText("Search by user name");

    fireEvent.change(search, { target: { value: "riv" } });
    await waitFor(() => expect(screen.queryByText("me_user")).toBeNull());
    expect(screen.getByText("rival")).toBeTruthy();

    fireEvent.change(search, { target: { value: "nobody" } });
    expect(await screen.findByText("No players match")).toBeTruthy();
  });
});

describe("LeagueDetailPage — reserve swap", () => {
  it("submits the permuted roster and preserves the coin set", async () => {
    authState = signedIn;
    const { calls } = stubApi({
      "/leagues/l1": { body: league({ joined: true }) },
      "/leagues/l1/leaderboard": { body: [] },
      "/leagues/l1/teams/me": { body: team() },
      "/leagues/l1/next-match": { status: 204 },
      "POST /leagues/l1/teams/me/swap": { status: 200, body: null },
    });
    renderPage();

    // Edit team is on screen from the first paint, disabled until the team
    // payload arrives — so wait for the gate to open rather than clicking a
    // control that is still deciding.
    const edit = await screen.findByRole("button", { name: "Edit team" });
    await waitFor(() => expect(edit).toHaveProperty("disabled", false));
    fireEvent.click(edit);

    // Confirm stays disabled until a legal change is chosen.
    const confirm = screen.getByRole("button", { name: "Confirm choice" });
    expect(confirm).toHaveProperty("disabled", true);

    // The edit happens on the pitch: hold a starter, then its new slot.
    fireEvent.click(screen.getByRole("button", { name: "SOL, starter 2" }));
    fireEvent.click(screen.getByRole("button", { name: "TRX, super sub 2" }));
    expect(confirm).toHaveProperty("disabled", false);
    fireEvent.click(confirm);

    await waitFor(() => {
      const swap = calls.find((call) => call.method === "POST");
      expect(swap).toBeTruthy();
      expect(swap?.body).toEqual({
        captain: "bitcoin",
        players: ["ethereum", "tron", "dogecoin", "cardano"],
        reserves: ["ripple", "solana", "polkadot"],
      });
    });
  });

  it("keeps Edit team open without reserves — captain switch needs no bench", async () => {
    authState = signedIn;
    const { calls } = stubApi({
      "/leagues/l1": { body: league({ joined: true }) },
      "/leagues/l1/leaderboard": { body: [] },
      "/leagues/l1/teams/me": {
        body: team({ reserves: undefined }),
      },
      "/leagues/l1/next-match": { status: 204 },
      "POST /leagues/l1/teams/me/swap": { status: 200, body: null },
    });
    renderPage();

    // The bench notice still explains the shut reserve half, but edit mode
    // opens anyway: v1's Edit team always allowed a captain move.
    expect(await screen.findByText(/No bench on this team/)).toBeTruthy();
    const edit = screen.getByRole("button", { name: "Edit team" });
    expect(edit).toHaveProperty("disabled", false);
    fireEvent.click(edit);

    fireEvent.click(screen.getByRole("button", { name: "ETH, starter 1" }));
    fireEvent.click(screen.getByRole("button", { name: "BTC, captain" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm choice" }));

    await waitFor(() => {
      const swap = calls.find((call) => call.method === "POST");
      expect(swap).toBeTruthy();
      expect(swap?.body).toEqual({
        captain: "ethereum",
        players: ["bitcoin", "solana", "dogecoin", "cardano"],
        reserves: undefined,
      });
    });
    // No reserves means no reserve row on the pitch at all — not an empty one.
    expect(screen.queryByRole("list", { name: "Reserves" })).toBeNull();
  });

  it("closes the swap window when the league ends, and names that gate", async () => {
    // `HandleSwapTeam` 400s "League has ended" on now.After(EndTime). A bench
    // the player paid PRO for must not just lose its button in silence.
    authState = signedIn;
    stubApi({
      "/leagues/l1": {
        body: league({
          joined: true,
          enrollment_start: hours(-72),
          enrollment_end: hours(-70),
          start_time: hours(-70),
          end_time: hours(-1),
        }),
      },
      "/leagues/l1/leaderboard": { body: [] },
      "/leagues/l1/teams/me": { body: team() },
      "/leagues/l1/next-match": { status: 204 },
      "/leagues/l1/reward": { status: 204 },
    });
    renderPage();

    expect(await screen.findByText(/This league is over/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Edit team" })).toHaveProperty(
      "disabled",
      true,
    );
  });

  it("keeps an unsaved draft through a look at the standings", async () => {
    // The Team panel is hidden between tabs rather than unmounted: a player
    // who checks their rank mid-edit must come back to the lineup they built.
    authState = signedIn;
    stubApi({
      "/leagues/l1": { body: league({ joined: true }) },
      "/leagues/l1/leaderboard": { body: [] },
      "/leagues/l1/teams/me": { body: team() },
      "/leagues/l1/next-match": { status: 204 },
      "POST /leagues/l1/teams/me/swap": { status: 200, body: null },
    });
    renderPage();

    const edit = await screen.findByRole("button", { name: "Edit team" });
    await waitFor(() => expect(edit).toHaveProperty("disabled", false));
    fireEvent.click(edit);

    fireEvent.click(screen.getByRole("button", { name: "SOL, starter 2" }));
    fireEvent.click(screen.getByRole("button", { name: "TRX, super sub 2" }));
    // A hold is not a draft: it belongs to the pitch in front of the player.
    fireEvent.click(screen.getByRole("button", { name: "ETH, starter 1" }));

    await openTab("Leaderboard");
    // A hidden panel leaves the accessibility tree, so the pitch is gone from
    // the standings tab rather than sitting under it.
    expect(screen.queryByRole("button", { name: "Confirm choice" })).toBeNull();

    await openTab("Team");

    expect(
      screen.getByRole("button", { name: "Confirm choice" }),
    ).toHaveProperty("disabled", false);
    expect(screen.getByRole("button", { name: "TRX, starter 2" })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "SOL, super sub 2" }),
    ).toBeTruthy();
    // The hold went with the tab, so the editor stopped listening on the
    // document while the standings were in front.
    expect(
      screen
        .getByRole("button", { name: "ETH, starter 1" })
        .getAttribute("aria-pressed"),
    ).toBe("false");
  });
});

describe("LeagueDetailPage — completed league reward", () => {
  const completed = () =>
    league({
      joined: true,
      enrollment_start: hours(-48),
      enrollment_end: hours(-47),
      start_time: hours(-47),
      end_time: hours(-1),
    });

  it("announces a win with the amount and a claim button that opens the reveal", async () => {
    authState = signedIn;
    stubApi({
      "/leagues/l1": { body: completed() },
      "/leagues/l1/leaderboard": { body: [] },
      "/leagues/l1/teams/me": { body: team() },
      "/leagues/l1/rewards": {
        body: {
          league_id: "l1",
          user_id: ME,
          wallet_address: "0x00000000000000000000000000000000000000aa",
          amount_bps: 5000,
          amount_usdt: "12500000",
          amount_usdt_decimal: "12.50",
          claimed: false,
          claimed_at: null,
          claimed_tx_hash: null,
        },
      },
    });
    renderPage();

    expect(await screen.findByText("12.50 USDC")).toBeTruthy();
    // The claim opens the reveal: the money is claimable on the screen that
    // says what was won, not on a payout list that never names the league.
    const claim = screen.getByRole("button", { name: "Claim rewards" });
    expect(screen.queryByRole("link", { name: "Claim it" })).toBeNull();

    fireEvent.click(claim);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Your final rank")).toBeTruthy();
  });

  it("prints a dusty prize as the same figure in Expected winnings and the win", async () => {
    authState = signedIn;
    const dusty = "13395000";
    stubApi({
      "/leagues/l1": { body: completed() },
      "/leagues/l1/leaderboard": {
        body: [boardEntry({ id: ME, rank: 1, expected_payout_usdt: dusty })],
      },
      "/leagues/l1/teams/me": { body: team() },
      "/leagues/l1/rewards": {
        body: {
          league_id: "l1",
          user_id: ME,
          wallet_address: "0x00000000000000000000000000000000000000aa",
          amount_bps: 5000,
          amount_usdt: dusty,
          amount_usdt_decimal: "13.395000",
          claimed: true,
          claimed_at: null,
          claimed_tx_hash: null,
        },
      },
    });
    renderPage();

    expect(await screen.findByText("13.39 USDC")).toBeTruthy();
    expect(await screen.findAllByText("$13.39")).not.toHaveLength(0);
    expect(screen.queryByText("$13.40")).toBeNull();
  });

  it("says distribution is pending on a 202", async () => {
    authState = signedIn;
    stubApi({
      "/leagues/l1": { body: completed() },
      "/leagues/l1/leaderboard": { body: [] },
      "/leagues/l1/teams/me": { body: team() },
      "/leagues/l1/rewards": { status: 202 },
    });
    renderPage();

    expect(
      await screen.findByText(/Prize distribution is in progress/),
    ).toBeTruthy();
  });

  it("says so honestly when the league paid this player nothing (204)", async () => {
    authState = signedIn;
    stubApi({
      "/leagues/l1": { body: completed() },
      "/leagues/l1/leaderboard": { body: [] },
      "/leagues/l1/teams/me": { body: team() },
      "/leagues/l1/rewards": { status: 204 },
    });
    renderPage();

    expect(await screen.findByText(/didn't pay out/)).toBeTruthy();
    // Losing is still a result worth seeing — the reveal is offered anyway.
    expect(screen.getByRole("button", { name: "Reveal winners" })).toBeTruthy();
  });

  it("gives the sentence its own row and the action the card's full width", async () => {
    authState = signedIn;
    stubApi({
      "/leagues/l1": { body: completed() },
      "/leagues/l1/leaderboard": { body: [] },
      "/leagues/l1/teams/me": { body: team() },
      "/leagues/l1/rewards": {
        body: {
          league_id: "l1",
          user_id: ME,
          wallet_address: "0x00000000000000000000000000000000000000aa",
          amount_bps: 9500,
          amount_usdt: "4750000",
          amount_usdt_decimal: "4.75",
          claimed: true,
          claimed_at: hours(-1),
          claimed_tx_hash: `0x${"1".repeat(64)}`,
        },
      },
    });
    renderPage();

    const reveal = await screen.findByRole("button", {
      name: "Reveal winners",
    });
    // The action must not be the sentence's flex sibling: one wrapping flex
    // row with the sentence on `flex-1` (basis 0) never wraps, and squeezes
    // the sentence to about 60px in the 280px sidebar. jsdom has no layout, so
    // the widths are measured in tests/e2e/league-sidebar.spec; a unit test
    // can hold that the action is its own full-width row and clears 44px,
    // which is packages/ui's rule that `sm` is never the only thing to press.
    const sentence = screen.getByText(/in this league\./);
    expect(sentence.parentElement).not.toBe(reveal.parentElement);
    expect(reveal.className).toContain("w-full");
    expect(reveal.className).toContain("min-h-11");
    expect(reveal.className).not.toContain("min-h-9");
  });
});

describe("LeagueDetailPage — the winners reveal", () => {
  const completed = () =>
    league({
      joined: true,
      enrollment_start: hours(-48),
      enrollment_end: hours(-47),
      start_time: hours(-47),
      end_time: hours(-1),
    });

  const board: LeagueLeaderboardEntry[] = [
    {
      id: "someone",
      username: "winner",
      x_handle: null,
      pfp_index: 2,
      captain: "bitcoin",
      players: ["bitcoin", "ethereum"],
      lp: 120,
      rank: 1,
      expected_payout_usdt: "9000000",
      expected_payout_usdt_decimal: "9.000000",
      claimed_badge: null,
    },
    {
      id: ME,
      username: "me",
      x_handle: null,
      pfp_index: 1,
      captain: "solana",
      players: ["solana", "cardano"],
      lp: 40,
      rank: 2,
      expected_payout_usdt: "3000000",
      expected_payout_usdt_decimal: "3.000000",
      claimed_badge: null,
    },
  ];

  function stubCompleted(
    customBoard: LeagueLeaderboardEntry[] = board,
    leagueBody: League = completed(),
    rewardsStatus = 204,
  ) {
    return stubApi({
      "/leagues/l1": { body: leagueBody },
      "POST /leagues/l1/reveal": { status: 204 },
      "/leagues/l1/leaderboard": { body: customBoard },
      "/leagues/l1/teams/me": { body: team() },
      "/leagues/l1/rewards": { status: rewardsStatus },
      "/users/self": {
        body: {
          privy_user_id: ME,
          username: "me",
          created_at: hours(-100),
          updated_at: hours(-100),
          claimed_badge: null,
          claimed_at: null,
          pfp_index: 1,
          status: null,

          x_handle: null,
          rank_change: null,
          onboarded_at: null,
          total_volume: 0,
          xp: 0,
          global_rank: 1,
          leagues_won: 0,
          leagues_lost: 0,
          win_rate: null,
        },
      },
    });
  }

  /**
   * `?reveal=1` is the url a `league_completed` notification and a finished
   * league's card both point at (core's `notificationTarget`). Arriving on it
   * must open the reveal without a click, or those two entry points land on a
   * page that says nothing happened.
   */
  it("opens on arrival at ?reveal=1", async () => {
    authState = signedIn;
    stubCompleted();
    renderPage("/leagues/l1?reveal=1");

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Your final rank")).toBeTruthy();
    // Awaited: the standings arrive after the sheet mounts, and a rank without
    // a reward must not promise a share of the pool.
    expect(await within(dialog).findByText("League finished")).toBeTruthy();
    expect(within(dialog).getByText("of 2")).toBeTruthy();
    // The viewer's own LP, converted with no badge held.
    expect(within(dialog).getByText("+40.00")).toBeTruthy();
    expect(within(dialog).getByText("40.00 XP")).toBeTruthy();
  });

  it("keeps the profile as the way back once the reveal opens and closes", async () => {
    authState = signedIn;
    stubCompleted();
    renderWithRouter({ pathname: "/leagues/l1", state: PROFILE_ORIGIN_STATE });

    fireEvent.click(
      await screen.findByRole("button", { name: "Reveal winners" }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(
      screen.getByRole("link", { name: "Back to my profile", hidden: true }),
    ).toBeTruthy();

    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(
      screen.getByRole("link", { name: "Back to my profile" }),
    ).toBeTruthy();
  });

  const revealPosts = (calls: { url: string; method: string }[]) =>
    calls.filter(
      (c) => c.method === "POST" && c.url.endsWith("/leagues/l1/reveal"),
    );

  /**
   * Seeing the result is what retires the league from the dashboard. The
   * record follows the url, so a notification and a card click both count.
   */
  it("records the reveal once on arrival at ?reveal=1", async () => {
    authState = signedIn;
    const { calls } = stubCompleted();
    renderPage("/leagues/l1?reveal=1");

    await screen.findByRole("dialog");
    await waitFor(() => expect(revealPosts(calls)).toHaveLength(1));
  });

  it("records nothing while the prize is still distributing", async () => {
    // 202: no reward row yet. A record now would hide a winner's card on the
    // dashboard until the row lands (docs/DECISIONS.md, 2026-12-01 #2).
    authState = signedIn;
    const { calls } = stubCompleted(board, completed(), 202);
    renderPage("/leagues/l1?reveal=1");

    const dialog = await screen.findByRole("dialog");
    expect(
      await within(dialog).findByText(/Prize distribution is in progress/),
    ).toBeTruthy();
    expect(revealPosts(calls)).toHaveLength(0);
  });

  it("records nothing for a visit that never opens the reveal", async () => {
    // Reading the standings is not seeing your result.
    authState = signedIn;
    const { calls } = stubCompleted();
    renderPage("/leagues/l1");

    await screen.findByRole("tab", { name: /^Team/ });
    expect(revealPosts(calls)).toHaveLength(0);
  });

  it("sends nothing for a league the API already reports revealed", async () => {
    authState = signedIn;
    const { calls } = stubCompleted(board, { ...completed(), revealed: true });
    renderPage("/leagues/l1?reveal=1");

    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(revealPosts(calls)).toHaveLength(0);
  });

  /**
   * A league leaderboard is never paginated, so this page has the FULL board
   * loaded and the reveal must show every player rather than
   * `buildLeagueReveal`'s default top-5 slice with the viewer spliced in below
   * a "⋯" gap.
   */
  it("shows every player in the final standings, not just a top-5 slice", async () => {
    authState = signedIn;
    const bigBoard: LeagueLeaderboardEntry[] = Array.from(
      { length: 8 },
      (_, i) => ({
        id: i === 7 ? ME : `player-${i}`,
        username: i === 7 ? "me" : `player-${i}`,
        x_handle: null,
        pfp_index: 1,
        captain: "bitcoin",
        players: [],
        lp: 100 - i * 5,
        rank: i + 1,
        expected_payout_usdt: "0",
        expected_payout_usdt_decimal: "0",
        claimed_badge: null,
      }),
    );
    stubCompleted(bigBoard);
    renderPage("/leagues/l1?reveal=1");

    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("Final standings");

    for (let i = 0; i < 8; i++) {
      const name = i === 7 ? "me" : `player-${i}`;
      expect(within(dialog).getByText(name)).toBeTruthy();
    }
    // The gap marker only appears when the viewer's row falls outside the
    // shown slice — it must not, now that every row is shown.
    expect(within(dialog).queryByText("⋯")).toBeNull();
  });

  it("stays shut on a plain league url, and closes back to one", async () => {
    authState = signedIn;
    stubCompleted();
    renderPage();

    expect(await screen.findByText(/didn't pay out/)).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Reveal winners" }));
    const dialog = await screen.findByRole("dialog");

    fireEvent.click(within(dialog).getByRole("button", { name: /close/i }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  /**
   * Opening PUSHES a history entry, so Back closes the sheet instead of
   * leaving the league — the reveal is a layer over the page, not a trapdoor.
   * Closing REPLACES, so Back does not reopen what was just dismissed.
   */
  it("Back closes the sheet; Back after closing does not reopen it", async () => {
    authState = signedIn;
    stubCompleted();
    // A real router instance, because MemoryRouter keeps its own history and
    // this test is entirely about push versus replace on that history.
    const router = renderWithRouter();

    fireEvent.click(
      await screen.findByRole("button", { name: "Reveal winners" }),
    );
    await screen.findByRole("dialog");

    await act(async () => {
      await router.navigate(-1);
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(router.state.location.search).toBe("");

    // Open again, then dismiss with the sheet's own control.
    fireEvent.click(screen.getByRole("button", { name: "Reveal winners" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /close/i }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // The close REPLACED its entry, so this Back lands before the reveal was
    // ever opened rather than resurrecting it.
    await act(async () => {
      await router.navigate(-1);
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("never opens for a league that has not finished", async () => {
    authState = signedIn;
    stubApi({
      "/leagues/l1": { body: league({ joined: true }) },
      "/leagues/l1/leaderboard": { body: board },
      "/leagues/l1/teams/me": { body: team() },
    });
    renderPage("/leagues/l1?reveal=1");

    await screen.findByRole("tab", { name: /^Team/ });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
