import type {
  JoinInput,
  JoinState,
  League,
  LeagueEligibility,
  User,
} from "@leaguefun/core";
import { ToastProvider } from "@leaguefun/ui";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { Link, MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DraftPage } from "./DraftPage";

/**
 * The draft screen, from the outside.
 *
 * The rules themselves are covered exhaustively in `@leaguefun/core`'s
 * draft.test.ts. This suite is about what a player can SEE and DO:
 * that the slots fill, that the running validation says the right sentence,
 * that the reserve gate explains itself instead of silently doing nothing, and
 * that the CTA hands the join flow the team that is actually on screen.
 */

const { joinMock, authMock, loginMock, unfinishedMock } = vi.hoisted(() => ({
  joinMock: {
    state: null as JoinState | null,
    error: null,
    busy: false,
    activeLeagueId: null,
    start: vi.fn(),
    payingFromWallet: false,
    payFromWallet: vi.fn(),
    retry: vi.fn(),
    resume: vi.fn(),
    reset: vi.fn(),
  },
  authMock: {
    isAuthenticated: true,
    host: {} as { kind?: string },
    x: null as null | {
      linked: boolean;
      handle: string | null;
      link: () => void;
      linkInNewTab: () => void;
      error: string | null;
    },
  },
  loginMock: vi.fn(),
  unfinishedMock: {
    input: null as JoinInput | null,
    hide: vi.fn(),
    dismiss: vi.fn(),
  },
}));

const { reportRebuildSignal } = vi.hoisted(() => ({
  reportRebuildSignal: vi.fn(),
}));

vi.mock("../hooks/useJoinFlow", () => ({
  useJoinFlow: () => joinMock,
  useFinishableFundJoin: () => unfinishedMock,
}));
vi.mock("../lib/draftMetrics", () => ({ reportRebuildSignal }));

vi.mock("../host/AuthProvider", () => ({
  useAuth: () => ({
    ready: true,
    did: authMock.isAuthenticated ? "did:privy:me" : null,
    isAuthenticated: authMock.isAuthenticated,
    walletAddress: null,
    embeddedWallets: [],
    login: loginMock,
    logout: vi.fn(),
    host: authMock.host,
    x: authMock.x,
  }),
}));

// A shipped build has a Privy app id; vitest's environment does not, and the
// signed-out CTA branches on it. Tested as it ships — `SignInCta.test.tsx`
// covers the unconfigured branch.
vi.mock("../env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../env")>()),
  authConfigured: true,
}));

const NOW = Date.now();
const hours = (n: number) => new Date(NOW + n * 3_600_000).toISOString();

/** The local stack's own seed pool, ids and tickers as the API sends them. */
const POOL = [
  { id: "bitcoin", symbol: "btc", image: "" },
  { id: "ethereum", symbol: "eth", image: "" },
  { id: "solana", symbol: "sol", image: "" },
  { id: "dogecoin", symbol: "doge", image: "" },
  { id: "cardano", symbol: "ada", image: "" },
  { id: "ripple", symbol: "xrp", image: "" },
  { id: "chainlink", symbol: "link", image: "" },
  { id: "avalanche-2", symbol: "avax", image: "" },
];

function league(overrides: Partial<League> = {}): League {
  return {
    chain: "eip155:8453",
    chain_name: "Base",
    deployment_id: "base-deployment",
    id: "l1",
    name: "Degen Summer '26 - #7",
    entry_code: null,
    enrollment_start: hours(-1),
    enrollment_end: hours(1),
    start_time: hours(1),
    end_time: hours(5),
    entry_fee: 500,
    supported_coins: [...POOL],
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

function user(overrides: Partial<User> = {}): User {
  return {
    privy_user_id: "did:privy:me",
    username: "me",
    created_at: hours(-100),
    updated_at: hours(-100),
    claimed_badge: null,
    claimed_at: null,
    pfp_index: 0,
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
    ...overrides,
  };
}

/**
 * One `/coins/simple/price` entry, keyed by coin id, as our API sends it
 * (apps/api/api/handlers/coins.go). `usd_24h_series` is hourly closes over the
 * last 24 hours; a short series is fine, the renderer needs two points.
 */
function priceEntry(
  id: string,
  change: number,
  series: number[] = [1, 2, 3],
): [string, Record<string, unknown>] {
  return [id, { usd: 100, usd_24h_change: change, usd_24h_series: series }];
}

/**
 * One fetch stub for every caller, all of them our API. Routing by URL rather
 * than by call order is what keeps a test from breaking when a query's timing
 * shifts.
 */
function stubFetch(
  options: {
    league?: League | "error" | "pending";
    self?: User;
    eligibility?: LeagueEligibility;
    /** `/coins/simple/price` entries, "error" to fail, "pending" to hang. */
    prices?: [string, Record<string, unknown>][] | "error" | "pending";
    /** What `GET /leagues/:id/x-follow` answers, read on every request. */
    xFollow?: () => string;
  } = {},
) {
  const ok = (body: unknown) =>
    Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(body),
      text: () => Promise.resolve(""),
    });

  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      if (url.includes("/coins/simple/price")) {
        if (options.prices === "pending") return new Promise(() => {});
        if (options.prices === "error") {
          return Promise.resolve({
            ok: false,
            status: 429,
            json: () => Promise.resolve({ error: "rate_limited" }),
            text: () => Promise.resolve(""),
          });
        }
        return ok(Object.fromEntries(options.prices ?? []));
      }
      if (url.includes("/x-follow")) {
        return ok({
          status: options.xFollow?.() ?? "pass",
          handle: "Leaguedotfun",
        });
      }
      if (url.includes("/users/self")) return ok(options.self ?? user());
      if (url.includes("/eligibility")) {
        return ok(options.eligibility ?? { eligible: true, refusal: null });
      }
      if (url.includes("/pro/price")) {
        return ok({
          price: "100000000",
          price_decimal: "100.00",
          token_decimals: 6,
        });
      }
      // the league
      if (options.league === "pending") return new Promise(() => {});
      if (options.league === "error") {
        return Promise.reject(new Error("ECONNREFUSED (test)"));
      }
      const response = options.league ?? league();
      return ok({
        ...response,
        discord_gate: response.discordGate
          ? {
              guild_name: response.discordGate.guildName,
              role_names: response.discordGate.roleNames,
              invite_url: response.discordGate.inviteUrl,
            }
          : null,
      });
    }),
  );
}

function renderDraft(initialEntry = "/leagues/l1/draft") {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const makeUi = () => (
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <MemoryRouter initialEntries={[initialEntry]}>
          <Routes>
            <Route path="/leagues/:id/draft" element={<DraftPage />} />
            {/* Where a finished join lands: the success sheet's one action
                goes to the leagues list, so a test that clicks it needs
                somewhere real to arrive. */}
            <Route
              path="/leagues"
              element={<div data-testid="leagues-route">the leagues</div>}
            />
            {/* The draft header's "League details" link. */}
            <Route
              path="/leagues/:id"
              element={<div data-testid="league-route">the league</div>}
            />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>
  );
  const result = render(makeUi());
  /**
   * Re-render so DraftPage re-reads `joinMock.state` — a plain object the
   * mocked `useJoinFlow` returns, not React state, so mutating it notifies
   * nothing.
   *
   * **A FRESH element every call, which is the whole point.** Re-rendering
   * the same `ui` reference would let React compare the element against the
   * one it already rendered, find it identical, and bail out of the subtree —
   * DraftPage would never re-run, and the new state would appear only when
   * something ELSE forced a render: `useNow`'s 1000ms interval, racing React
   * Testing Library's own 1000ms default wait. Building the element fresh
   * makes the commit synchronous, so the tests below can assert without
   * waiting for anything.
   */
  return { ...result, rerenderSame: () => result.rerender(makeUi()) };
}

/** Click a role button on the row for `ticker`, waiting for the list first. */
async function assign(
  ticker: string,
  role: "Captain" | "Starter" | "Super Sub",
) {
  const button = await screen.findByRole("button", {
    name: `${role}: ${ticker}`,
  });
  fireEvent.click(button);
}

/** The tickers currently in the team panel, in slot order. */
function teamSlots(): string[] {
  return screen
    .queryAllByRole("button", { name: /^Remove / })
    .map((button) => button.getAttribute("aria-label") ?? "");
}

/** The sentence under the CTA — the running "what's still wrong" line. */
function blockerText(): string | null {
  return (
    document.querySelector('[data-slot="draft-blocker"]')?.textContent ?? null
  );
}

/** Coin rows only — the team panel's slots are list items too. */
function coinRows(): Element[] {
  return Array.from(document.querySelectorAll('[data-slot="draft-coin-row"]'));
}

/** Tickers currently visible in the coin list, in DOM order. */
function coinOrder(): string[] {
  return coinRows().map((row) => {
    const captain = row.querySelector('button[aria-label^="Captain: "]');
    return captain?.getAttribute("aria-label")?.replace("Captain: ", "") ?? "";
  });
}

beforeEach(() => {
  joinMock.start.mockClear();
  joinMock.reset.mockClear();
  reportRebuildSignal.mockClear();
  joinMock.busy = false;
  joinMock.state = null;
  authMock.isAuthenticated = true;
  authMock.host = {};
  authMock.x = null;
  loginMock.mockClear();
  unfinishedMock.input = null;
  unfinishedMock.dismiss.mockClear();
  unfinishedMock.hide.mockClear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("DraftPage — a wallet payment a reload stopped", () => {
  const saved: JoinInput = {
    leagueId: "l1",
    team: { captain: "btc", players: ["eth", "sol", "doge", "pepe"] },
    expectedFee: 5_000_000n,
    fund: {
      from: "0x00000000000000000000000000000000000000bb",
      amount: 2_000_000n,
    },
  };

  it("offers to finish it with the saved team and fund", async () => {
    stubFetch();
    unfinishedMock.input = saved;
    renderDraft();
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Finish paying from your wallet",
      }),
    );
    expect(joinMock.start).toHaveBeenCalledWith(saved);
    // The offer goes away, so it does not return after the join finishes.
    expect(unfinishedMock.hide).toHaveBeenCalled();
  });

  it("lets the player put it aside", async () => {
    stubFetch();
    unfinishedMock.input = saved;
    renderDraft();
    fireEvent.click(await screen.findByRole("button", { name: "Not now" }));
    expect(unfinishedMock.dismiss).toHaveBeenCalled();
  });

  it("offers no join and no finish on a Solana league in the mini app", async () => {
    authMock.host = { kind: "farcaster" };
    stubFetch({
      league: league({ chain: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" }),
    });
    unfinishedMock.input = saved;
    renderDraft();
    expect(
      await screen.findByText(
        "This league is on Solana. Open league.fun in a browser to play it.",
      ),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Finish paying from your wallet" }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: /^Join/ })).toBeNull();
  });

  it("shows nothing when no payment waits", async () => {
    stubFetch();
    renderDraft();
    await screen.findByLabelText("Sort coins");
    expect(
      screen.queryByRole("button", { name: "Finish paying from your wallet" }),
    ).toBeNull();
  });
});

describe("DraftPage — loading and failure", () => {
  it("renders skeletons while the league is in flight", () => {
    stubFetch({ league: "pending" });
    const { container } = renderDraft();
    expect(
      container.querySelectorAll('[data-slot="skeleton"]').length,
    ).toBeGreaterThan(0);
  });

  it("shows an ErrorState with a working retry when the league can't load", async () => {
    stubFetch({ league: "error" });
    renderDraft();

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("ECONNREFUSED (test)");

    const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>;
    const before = fetchMock.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(fetchMock.mock.calls.length).toBeGreaterThan(before),
    );
  });

  it("shows an EmptyState when the league has no coin pool", async () => {
    stubFetch({ league: league({ supported_coins: [] }) });
    renderDraft();
    expect(
      await screen.findByText("This league has no coins yet"),
    ).toBeTruthy();
  });

  it("keeps drafting available when the price source is rate-limited", async () => {
    // Prices are decoration. A 429 from our own rate limiter must not take the page down.
    stubFetch({ prices: "error" });
    renderDraft();

    expect(
      await screen.findByText(
        "Live prices are unavailable right now — drafting still works.",
        {},
        { timeout: 4000 },
      ),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Captain: BTC" })).toBeTruthy();
  });
});

describe("DraftPage — the prize split", () => {
  it("states a fixed split before the player pays", async () => {
    stubFetch({ league: league({ fixed_prize_split_bps: [10_000] }) });
    renderDraft();

    expect(
      await screen.findByText(
        /Fixed place weights: 1st 100%\. There is no entry-fee minimum\./,
      ),
    ).toBeTruthy();
  });

  it("states the default ladder when the league sets no split", async () => {
    stubFetch({});
    renderDraft();

    expect(
      await screen.findByText(
        "About 30% of participants share the prize pool.",
      ),
    ).toBeTruthy();
  });
});

describe("DraftPage — the sort control", () => {
  it("names the default order by what it is, not by where it came from", async () => {
    stubFetch({});
    renderDraft();

    const select = (await screen.findByLabelText(
      "Sort coins",
    )) as HTMLSelectElement;
    const options = [...select.options].map((option) => option.textContent);
    expect(options).toEqual(["Market Cap", "A–Z", "Top gainers", "Top losers"]);
    expect(select.value).toBe("default");
  });
});

describe("DraftPage — the 24h trend line", () => {
  /** Distinct moves with both signs, so best/worst have one right answer. */
  const MOVES: readonly [string, number][] = [
    ["bitcoin", 1],
    ["ethereum", 9],
    ["solana", -7],
    ["dogecoin", 5],
    ["cardano", -1],
    ["ripple", 7],
    ["chainlink", -9],
    ["avalanche-2", 3],
  ];

  const priced = () => MOVES.map(([id, change]) => priceEntry(id, change));

  it("draws a sparkline in every row that has history", async () => {
    stubFetch({ prices: priced() });
    renderDraft();

    await screen.findByRole("button", { name: "Captain: BTC" });
    await waitFor(() =>
      expect(
        document.querySelectorAll(
          '[data-slot="draft-coin-row"] [data-slot="sparkline"]',
        ).length,
      ).toBe(MOVES.length),
    );
  });

  it("gives the chart a text alternative that names the direction", async () => {
    // The svg is aria-hidden, so this sentence is all a screen reader gets —
    // and it must not leave the direction to the colour.
    stubFetch({ prices: [priceEntry("bitcoin", -3.2)] });
    renderDraft();

    expect(await screen.findByText("24h trend: down 3.20%")).toBeTruthy();
  });

  it("draws no chart for a coin the API sent no history for", async () => {
    // A flat line pretending to be data is worse than no line.
    stubFetch({ prices: [priceEntry("bitcoin", 2, [])] });
    renderDraft();

    await screen.findByRole("button", { name: "Captain: BTC" });
    await waitFor(() =>
      expect(screen.getByText(/no chart available/)).toBeTruthy(),
    );
    expect(document.querySelectorAll('[data-slot="sparkline"]').length).toBe(0);
  });
});

describe("DraftPage — auto-pick", () => {
  const MOVES: readonly [string, number][] = [
    ["bitcoin", 1],
    ["ethereum", 9],
    ["solana", -7],
    ["dogecoin", 5],
    ["cardano", -1],
    ["ripple", 7],
    ["chainlink", -9],
    ["avalanche-2", 3],
  ];

  const priced = () => MOVES.map(([id, change]) => priceEntry(id, change));

  /** The auto-pick button, by the sentence it says to a screen reader. */
  async function autoPickButton(label: "Best 24h" | "Worst 24h") {
    return await screen.findByRole("button", {
      name:
        label === "Best 24h"
          ? "Auto-pick the best performers of the last 24h, all Up"
          : "Auto-pick the worst performers of the last 24h, all Up",
    });
  }

  /** Clicks auto-pick once prices have landed and the button is live. */
  async function autoPick(label: "Best 24h" | "Worst 24h") {
    const button = await autoPickButton(label);
    await waitFor(() =>
      expect((button as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(button);
    return button;
  }

  it("fills the captain and all four starters from the top gainers, in order", async () => {
    stubFetch({ prices: priced() });
    renderDraft();

    await autoPick("Best 24h");

    // Captain first, then the four starters, ranked — the slot panel renders
    // them in exactly that order.
    await waitFor(() =>
      expect(teamSlots()).toEqual([
        "Remove ETH from your captain slot",
        "Remove XRP from your starter slot",
        "Remove DOGE from your starter slot",
        "Remove AVAX from your starter slot",
        "Remove BTC from your starter slot",
      ]),
    );
    // A complete five: nothing left to say about the roster.
    expect(blockerText()).toBeNull();
  });

  it("captains the worst performer for Worst 24h", async () => {
    stubFetch({ prices: priced() });
    renderDraft();

    await autoPick("Worst 24h");

    await waitFor(() =>
      expect(teamSlots()[0]).toBe("Remove LINK from your captain slot"),
    );
  });

  it("fills the bench too when the league allows one", async () => {
    stubFetch({ prices: priced(), self: user({ claimed_badge: "pro" }) });
    renderDraft();

    await autoPick("Best 24h");

    // Five starters plus the three Super Subs the PRO regime REQUIRES.
    await waitFor(() => expect(teamSlots()).toHaveLength(8));
    expect(teamSlots().slice(5)).toEqual([
      "Remove ADA from your super sub slot",
      "Remove SOL from your super sub slot",
      "Remove LINK from your super sub slot",
    ]);
  });

  it("leaves the bench alone when reserves are locked", async () => {
    // Non-PRO scheduled league: a bench the backend would reject is worse than
    // no bench, and `reconcileDraft` would strip it anyway.
    stubFetch({ prices: priced() });
    renderDraft();

    await autoPick("Best 24h");

    await waitFor(() => expect(teamSlots()).toHaveLength(5));
  });

  it("keeps the picks already on the team and only sorts the list", async () => {
    // Players click the buttons to look at the movers. A click that
    // discarded the team lost their work.
    stubFetch({ prices: priced() });
    renderDraft();

    await autoPickButton("Best 24h");
    await assign("SOL", "Captain");
    await waitFor(() =>
      expect(teamSlots()).toEqual(["Remove SOL from your captain slot"]),
    );

    const button = await screen.findByRole("button", {
      name: "Sort the coins by the best performers of the last 24h",
    });
    await waitFor(() =>
      expect((button as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(button);

    const select = (await screen.findByLabelText(
      "Sort coins",
    )) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe("gainers"));
    expect(teamSlots()).toEqual(["Remove SOL from your captain slot"]);
    expect(button.getAttribute("title")).toContain("keeps your team");
  });

  it("keeps an auto-picked team when the other button is clicked", async () => {
    stubFetch({ prices: priced() });
    renderDraft();

    await autoPick("Best 24h");
    await waitFor(() => expect(teamSlots()).toHaveLength(5));
    const best = [...teamSlots()];

    fireEvent.click(
      screen.getByRole("button", {
        name: "Sort the coins by the worst performers of the last 24h",
      }),
    );

    const select = screen.getByLabelText("Sort coins") as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe("losers"));
    expect(teamSlots()).toEqual(best);
  });

  it("sorts the coin list to match, so the just-picked coins need no scroll", async () => {
    // Ranking the team and sorting the list are separate state, so a click
    // that only fills `rawDraft` would leave the picks wherever the PREVIOUS
    // sort had scattered them.
    stubFetch({ prices: priced() });
    renderDraft();

    await autoPick("Best 24h");

    const select = (await screen.findByLabelText(
      "Sort coins",
    )) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe("gainers"));
    expect(coinOrder().slice(0, 5)).toEqual([
      "ETH",
      "XRP",
      "DOGE",
      "AVAX",
      "BTC",
    ]);
  });

  it("sorts the coin list by worst performers for Worst 24h", async () => {
    stubFetch({ prices: priced() });
    renderDraft();

    await autoPick("Worst 24h");

    const select = (await screen.findByLabelText(
      "Sort coins",
    )) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe("losers"));
    expect(coinOrder().slice(0, 5)).toEqual([
      "LINK",
      "SOL",
      "ADA",
      "BTC",
      "AVAX",
    ]);
  });

  it("is disabled, with the reason, until prices arrive", async () => {
    stubFetch({ prices: "pending" });
    renderDraft();

    const button = await autoPickButton("Best 24h");
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(button.getAttribute("title")).toContain("Waiting for live prices");
    // And the page is still perfectly usable by hand.
    expect(screen.getByRole("button", { name: "Captain: BTC" })).toBeTruthy();
  });

  it("stays disabled when prices arrive WITHOUT a 24h figure — there is nothing to rank", async () => {
    // `coinMarket.ts` keeps a missing 24h change ABSENT (never 0). A map of
    // priced-but-unranked coins must not enable the buttons: a click would
    // replace a hand-built team with an empty one. The whole input of
    // auto-pick is the 24h table, so the table is what "ready" means.
    const rows = ["bitcoin", "ethereum", "solana"].map(
      (id): [string, Record<string, unknown>] => [
        id,
        { usd: 100, usd_24h_change: null },
      ],
    );
    stubFetch({ prices: rows });
    renderDraft();

    // Prices did land — the row shows one — and the button still waits.
    await screen.findAllByText("$ 100.00", {}, { timeout: 4000 });
    const button = await autoPickButton("Best 24h");
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(button.getAttribute("title")).toContain("Waiting for live prices");
  });

  it("stays disabled when the price source is rate-limited", async () => {
    stubFetch({ prices: "error" });
    renderDraft();

    await screen.findByText(
      "Live prices are unavailable right now — drafting still works.",
      {},
      { timeout: 4000 },
    );
    const button = await autoPickButton("Worst 24h");
    expect((button as HTMLButtonElement).disabled).toBe(true);
  });

  it("says on the button that it builds a team while the team is empty", async () => {
    stubFetch({ prices: priced() });
    renderDraft();

    const button = await autoPickButton("Best 24h");
    await waitFor(() =>
      expect((button as HTMLButtonElement).disabled).toBe(false),
    );
    expect(button.getAttribute("title")).toContain("Build a team");
    expect(screen.getByText("Auto-pick:")).toBeTruthy();
  });
});

describe("DraftPage — the rebuild metric", () => {
  const MOVES: readonly [string, number][] = [
    ["bitcoin", 1],
    ["ethereum", 9],
    ["solana", -7],
    ["dogecoin", 5],
    ["cardano", -1],
    ["ripple", 7],
  ];

  async function autoPickBest() {
    stubFetch({ prices: MOVES.map(([id, change]) => priceEntry(id, change)) });
    renderDraft();
    const button = await screen.findByRole("button", {
      name: "Auto-pick the best performers of the last 24h, all Up",
    });
    await waitFor(() =>
      expect((button as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(button);
    await waitFor(() => expect(teamSlots()).toHaveLength(5));
  }

  /** Clicks the first "Remove" button `count` times, as a player does. */
  function removeFirst(count: number) {
    for (let done = 0; done < count; done += 1) {
      const [first] = screen.getAllByRole("button", { name: /^Remove / });
      if (!first) throw new Error("no pick left to remove");
      fireEvent.click(first);
    }
  }

  it("counts a full team, then a full team emptied by hand", async () => {
    await autoPickBest();
    expect(reportRebuildSignal.mock.calls).toEqual([
      [{ kind: "team_completed" }],
    ]);

    removeFirst(5);

    expect(teamSlots()).toEqual([]);
    expect(reportRebuildSignal.mock.calls).toEqual([
      [{ kind: "team_completed" }],
      [{ kind: "team_emptied_by_hand", removals: 5 }],
    ]);
  });

  it("does not count a team that is not emptied", async () => {
    await autoPickBest();
    removeFirst(4);

    expect(teamSlots()).toHaveLength(1);
    expect(reportRebuildSignal.mock.calls).toEqual([
      [{ kind: "team_completed" }],
    ]);
  });

  it("does not count a partial team emptied by hand", async () => {
    stubFetch();
    renderDraft();
    await assign("BTC", "Captain");
    await assign("ETH", "Starter");

    removeFirst(2);

    expect(teamSlots()).toEqual([]);
    expect(reportRebuildSignal).not.toHaveBeenCalled();
  });
});

describe("DraftPage — drafting", () => {
  it("heads the screen without a coin-pool size", async () => {
    stubFetch();
    renderDraft();

    await screen.findByRole("button", { name: "Captain: BTC" });
    expect(screen.getByText("Build your team")).toBeTruthy();
    expect(screen.queryByText(/\d+ coins/)).toBeNull();
  });

  it("fills the captain slot first, then the players", async () => {
    stubFetch();
    renderDraft();

    await assign("BTC", "Captain");
    expect(teamSlots()).toEqual(["Remove BTC from your captain slot"]);

    await assign("ETH", "Starter");
    await assign("SOL", "Starter");
    expect(teamSlots()).toEqual([
      "Remove BTC from your captain slot",
      "Remove ETH from your starter slot",
      "Remove SOL from your starter slot",
    ]);
  });

  it("leaves the first Starter a starter, not a captain", async () => {
    // Only the player sets the captain (docs/DECISIONS.md, "2026-09-06 —
    // Owner: only the player sets the captain"). The roster on screen is the
    // reconciled one, so a repair during render would set this coin as captain.
    stubFetch();
    renderDraft();

    await assign("ETH", "Starter");

    expect(teamSlots()).toEqual(["Remove ETH from your starter slot"]);
    expect(
      screen
        .getByRole("button", { name: "Starter: ETH" })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    expect(
      screen
        .getByRole("button", { name: "Captain: ETH" })
        .getAttribute("aria-pressed"),
    ).toBe("false");
    expect(blockerText()).toBe("Pick a captain — they score double.");
  });

  it("completes a team built four starters first, then a captain", async () => {
    // Setting a starter as captain with no captain to swap with vacates its
    // slot. A null there would count as a filled slot and the fifth coin
    // would have nowhere to go.
    stubFetch();
    renderDraft();

    for (const ticker of ["ETH", "SOL", "DOGE", "ADA"]) {
      await assign(ticker, "Starter");
    }
    await assign("SOL", "Captain");

    expect(teamSlots()).toEqual([
      "Remove SOL from your captain slot",
      "Remove ETH from your starter slot",
      "Remove DOGE from your starter slot",
      "Remove ADA from your starter slot",
    ]);
    expect(blockerText()).toBe("Pick 1 more player.");

    await assign("BTC", "Starter");

    expect(teamSlots()).toHaveLength(5);
    expect(blockerText()).toBeNull();
    expect(
      screen.getByRole("button", { name: "Join for $5.00" }),
    ).toHaveProperty("disabled", false);
  });

  it("draws one glyph per role on the buttons, the counters and the legend alike", async () => {
    // Below `sm` a role button is its glyph alone, so the glyph has to be the
    // same mark the counter row and the toolbar legend print beside the word.
    // Pinned by `data-glyph`: three surfaces that could each draw their own.
    stubFetch();
    renderDraft();
    await screen.findByRole("button", { name: "Captain: BTC" });

    const glyphOn = (element: Element | null) =>
      element?.querySelector("[data-glyph]")?.getAttribute("data-glyph");
    for (const [role, buttonName, counter, legend] of [
      ["captain", "Captain: BTC", "Captain", "Captain"],
      ["player", "Starter: BTC", "Starters", "Starter"],
      ["reserve", "Super Sub: BTC", "Super Sub", "Super Sub"],
    ] as const) {
      expect(glyphOn(screen.getByRole("button", { name: buttonName }))).toBe(
        role,
      );
      const panel = screen.getByRole("region", { name: "Your team" });
      expect(glyphOn(within(panel).getByText(counter).parentElement)).toBe(
        role,
      );
      const key = screen.getByRole("list", { name: "Role icons" });
      expect(glyphOn(within(key).getByText(legend).closest("li"))).toBe(role);
    }
  });

  it("counts down what is still missing, in the CTA and beside it", async () => {
    stubFetch();
    renderDraft();

    await screen.findByRole("button", { name: "Captain: BTC" });
    expect(blockerText()).toBe("Pick a captain — they score double.");

    await assign("BTC", "Captain");
    expect(blockerText()).toBe("Pick 4 more players.");

    await assign("ETH", "Starter");
    await assign("SOL", "Starter");
    await assign("DOGE", "Starter");
    expect(blockerText()).toBe("Pick 1 more player.");
  });

  it("enables the join CTA only once the team is legal", async () => {
    stubFetch();
    renderDraft();

    await assign("BTC", "Captain");
    expect(
      screen.getByRole("button", { name: "Pick 4 more players." }),
    ).toHaveProperty("disabled", true);

    for (const ticker of ["ETH", "SOL", "DOGE", "ADA"]) {
      await assign(ticker, "Starter");
    }
    const cta = screen.getByRole("button", { name: "Join for $5.00" });
    expect(cta).toHaveProperty("disabled", false);
  });

  it("names the league's chain beside the CTA, and only once it can join", async () => {
    stubFetch();
    renderDraft();

    await assign("BTC", "Captain");
    const chainLine = () => document.querySelector('[data-slot="join-chain"]');
    expect(chainLine()).toBeNull();

    for (const ticker of ["ETH", "SOL", "DOGE", "ADA"]) {
      await assign(ticker, "Starter");
    }
    expect(chainLine()?.textContent).toContain("Base");
    expect(chainLine()?.querySelector('[data-chain-logo="base"]')).toBeTruthy();
  });

  it("hands the join flow the team that is actually on screen", async () => {
    // The whole point of the page: the lineup the player built is the lineup
    // that gets a voucher.
    stubFetch();
    renderDraft();

    await assign("SOL", "Captain");
    for (const ticker of ["BTC", "ETH", "DOGE", "ADA"]) {
      await assign(ticker, "Starter");
    }
    fireEvent.click(screen.getByRole("button", { name: "Join for $5.00" }));

    expect(joinMock.start).toHaveBeenCalledWith({
      leagueId: "l1",
      chain: "eip155:8453",
      expectedFee: 5_000_000n,
      team: {
        captain: "solana",
        players: ["bitcoin", "ethereum", "dogecoin", "cardano"],
      },
    });
  });

  it("removes a coin when its slot is clicked", async () => {
    stubFetch();
    renderDraft();

    await assign("BTC", "Captain");
    await assign("ETH", "Starter");
    fireEvent.click(
      screen.getByRole("button", { name: "Remove ETH from your starter slot" }),
    );
    expect(teamSlots()).toEqual(["Remove BTC from your captain slot"]);
  });

  it("swaps the captain when Captain is clicked on a player", async () => {
    stubFetch();
    renderDraft();

    await assign("BTC", "Captain");
    await assign("ETH", "Starter");
    await assign("ETH", "Captain");

    expect(teamSlots()).toEqual([
      "Remove ETH from your captain slot",
      "Remove BTC from your starter slot",
    ]);
  });

  it("filters the list by ticker and offers a way out of an empty result", async () => {
    stubFetch();
    renderDraft();

    const search = await screen.findByPlaceholderText(
      "Search by name or ticker",
    );
    fireEvent.change(search, { target: { value: "eth" } });
    expect(coinRows()).toHaveLength(1);

    fireEvent.change(search, { target: { value: "zzz" } });
    expect(screen.getByText('No coins match "zzz"')).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(coinRows().length).toBeGreaterThan(1);
  });
});

describe("DraftPage — Up or Down", () => {
  /** The direction pill on the row for `ticker`. */
  function directionButton(which: "Up" | "Down", ticker: string) {
    return screen.queryByRole("button", { name: `${which}: ${ticker}` });
  }

  it("offers the direction only once the coin holds a role", async () => {
    // A direction with no pick behind it is a decision about nothing, and
    // core's `setDirection` refuses it — so the control is not offered.
    stubFetch();
    renderDraft();

    await screen.findByRole("button", { name: "Captain: BTC" });
    expect(directionButton("Down", "BTC")).toBeNull();
    expect(screen.queryByText("Are you bullish or bearish?")).toBeNull();

    await assign("BTC", "Captain");

    expect(screen.getByText("Are you bullish or bearish?")).toBeTruthy();
    expect(directionButton("Down", "BTC")).toBeTruthy();
  });

  it("takes the direction away again when the coin leaves the team", async () => {
    stubFetch();
    renderDraft();

    await assign("BTC", "Captain");
    expect(directionButton("Down", "BTC")).toBeTruthy();

    await assign("BTC", "Captain"); // clicking the held role removes the coin

    expect(directionButton("Down", "BTC")).toBeNull();
  });

  it("starts every picked coin Up and flips it on one click", async () => {
    stubFetch();
    renderDraft();

    await assign("BTC", "Captain");
    expect(directionButton("Up", "BTC")).toHaveProperty("ariaPressed", "true");
    expect(directionButton("Down", "BTC")).toHaveProperty(
      "ariaPressed",
      "false",
    );

    fireEvent.click(directionButton("Down", "BTC") as HTMLElement);

    expect(directionButton("Down", "BTC")).toHaveProperty(
      "ariaPressed",
      "true",
    );
    expect(directionButton("Up", "BTC")).toHaveProperty("ariaPressed", "false");
  });

  it("shows the direction on the team panel's own slot", async () => {
    // The badge on the preview is the one indicator, so a player reading their
    // team sees the same fact the row states.
    stubFetch();
    renderDraft();

    await assign("BTC", "Captain");
    fireEvent.click(directionButton("Down", "BTC") as HTMLElement);

    expect(
      screen.getByRole("button", {
        name: "Remove BTC from your captain slot — running Down",
      }),
    ).toBeTruthy();
  });

  it("fills a selected direction softly, so it cannot be mistaken for the solid role pill", async () => {
    // docs/DECISIONS.md, 2026-09-07: solid means role, soft means direction.
    // A green Captain and a green Up sit one line apart on the same row.
    stubFetch();
    renderDraft();

    await assign("BTC", "Captain");
    const captain = screen.getByRole("button", { name: "Captain: BTC" });
    const up = directionButton("Up", "BTC") as HTMLElement;
    expect(captain.className).toContain("bg-accent");
    expect(captain.className).not.toContain("bg-accent-soft");
    const classes = (el: HTMLElement) => el.className.split(/\s+/);
    expect(classes(up)).toContain("bg-accent-soft");
    expect(classes(up)).not.toContain("bg-accent");

    fireEvent.click(directionButton("Down", "BTC") as HTMLElement);
    const down = directionButton("Down", "BTC") as HTMLElement;
    expect(classes(down)).toContain("bg-danger-soft");
    expect(classes(down)).not.toContain("bg-danger");
    // Back to unselected: no fill at all.
    expect(
      classes(directionButton("Up", "BTC") as HTMLElement).filter((c) =>
        c.startsWith("bg-accent"),
      ),
    ).toEqual([]);
  });

  it("sends short_coins with the join, and only for the Down coins", async () => {
    stubFetch();
    renderDraft();

    await assign("SOL", "Captain");
    for (const ticker of ["BTC", "ETH", "DOGE", "ADA"]) {
      await assign(ticker, "Starter");
    }
    fireEvent.click(directionButton("Down", "SOL") as HTMLElement);
    fireEvent.click(directionButton("Down", "DOGE") as HTMLElement);
    fireEvent.click(screen.getByRole("button", { name: "Join for $5.00" }));

    expect(joinMock.start).toHaveBeenCalledWith({
      leagueId: "l1",
      chain: "eip155:8453",
      expectedFee: 5_000_000n,
      team: {
        captain: "solana",
        players: ["bitcoin", "ethereum", "dogecoin", "cardano"],
        short_coins: ["solana", "dogecoin"],
      },
    });
  });

  it("leaves an auto-picked team entirely Up", async () => {
    // The 24h ranking picks the coins; it does not decide the direction.
    stubFetch({
      prices: [
        priceEntry("bitcoin", 12),
        priceEntry("ethereum", 8),
        priceEntry("solana", 4),
        priceEntry("dogecoin", 2),
        priceEntry("cardano", 1),
      ],
    });
    renderDraft();

    const button = await screen.findByRole("button", {
      name: "Auto-pick the best performers of the last 24h, all Up",
    });
    await waitFor(() =>
      expect((button as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(button);

    expect(teamSlots()).toEqual([
      "Remove BTC from your captain slot",
      "Remove ETH from your starter slot",
      "Remove SOL from your starter slot",
      "Remove DOGE from your starter slot",
      "Remove ADA from your starter slot",
    ]);
    for (const ticker of ["BTC", "ETH", "SOL", "DOGE", "ADA"]) {
      expect(directionButton("Up", ticker)).toHaveProperty(
        "ariaPressed",
        "true",
      );
    }
  });
});

describe("DraftPage — leaving with an unsaved team", () => {
  // The page itself never renders a stray <a>; this stands in for the app
  // shell's own nav (header pills, logo, tab bar), which is outside DraftPage
  // and therefore outside this render tree, but the guard listens on
  // `document` precisely so those links are covered too.
  //
  // A REAL react-router `<Link>`, and INSIDE the same `MemoryRouter` — not a
  // bare `<a>` outside it. The whole point of the guard is winning a race
  // against `Link`'s own bubble-phase click handler
  // (`if (!event.defaultPrevented) { ...navigate... }`); a plain anchor has
  // no such handler to race, so a test built on one could stay green while
  // that race is actually lost.
  //
  // `onLinkClick` stands in for an anchor that carries a handler of its own —
  // the app shell's links dismiss their own panel on the way out. That handler
  // is what `stopPropagation()` exists to stop; see the test that passes one.
  function renderWithOutsideLink(
    initialEntry = "/leagues/l1/draft",
    onLinkClick?: () => void,
  ) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    return render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={[initialEntry]}>
          <Link to="/leagues" onClick={onLinkClick}>
            Leagues
          </Link>
          <Routes>
            <Route path="/leagues/:id/draft" element={<DraftPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  }

  it("lets an empty draft navigate away without asking", async () => {
    stubFetch();
    renderWithOutsideLink();
    await screen.findByText("Your team");

    fireEvent.click(screen.getByRole("link", { name: "Leagues" }));
    expect(screen.queryByText("Leave the draft?")).toBeNull();
  });

  it("asks before leaving once a slot is filled, and Keep Building stays put", async () => {
    stubFetch();
    renderWithOutsideLink();
    await assign("BTC", "Captain");

    fireEvent.click(screen.getByRole("link", { name: "Leagues" }));
    expect(await screen.findByText("Leave the draft?")).toBeTruthy();
    // The draft screen is still here — the click never navigated.
    expect(screen.getByText("Your team")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Keep Building" }));
    expect(screen.queryByText("Leave the draft?")).toBeNull();
    expect(screen.getByText("Your team")).toBeTruthy();
  });

  it("Exit lets the click through and the draft screen unmounts", async () => {
    stubFetch();
    renderWithOutsideLink();
    await assign("BTC", "Captain");

    fireEvent.click(screen.getByRole("link", { name: "Leagues" }));
    fireEvent.click(await screen.findByRole("button", { name: "Exit" }));

    await waitFor(() => expect(screen.queryByText("Your team")).toBeNull());
  });

  /**
   * The finished join's ways out share one accessible name, because they are
   * one action (JoinSheet's `closeLabel`). Inside the dialog the header ✕
   * comes before the footer action; the scrim sits outside the dialog element.
   */
  function doneExits() {
    const dialog = screen.getByRole("dialog", { name: "You're in!" });
    const inDialog = within(dialog).getAllByRole("button", {
      name: "Back to leagues",
    });
    return {
      close: inDialog[0] as HTMLElement,
      action: inDialog[1] as HTMLElement,
    };
  }

  /** Draft a full team, submit it, report the join done, return the CTA. */
  async function reachSuccessSheet(): Promise<HTMLElement> {
    stubFetch();
    const { rerenderSame } = renderDraft();

    await assign("SOL", "Captain");
    for (const ticker of ["BTC", "ETH", "DOGE", "ADA"]) {
      await assign(ticker, "Starter");
    }
    fireEvent.click(screen.getByRole("button", { name: "Join for $5.00" }));
    expect(joinMock.start).toHaveBeenCalled();

    joinMock.state = {
      leagueId: "l1",
      step: "done",
      voucher: null,
      approveHash: null,
      applyHash: null,
      blocker: null,
      error: null,
    };
    rerenderSame();
    // Synchronous, deliberately. `rerenderSame` commits the mutated state
    // before it returns, so there is nothing to wait for — and a `findBy*`
    // here would quietly reintroduce the race by passing on a later clock
    // tick instead of failing when the rerender does not take.
    return doneExits().action;
  }

  it("commits a mutated join state on rerender, with no clock tick", async () => {
    // The rerender contract, pinned directly. `reachSuccessSheet` sets
    // `joinMock.state` to done and calls `rerenderSame`; if that rerender does
    // not actually re-render, the success sheet's CTA is simply absent here.
    //
    // Synchronous on purpose — no `findBy*`, no `waitFor`, no timer. Against
    // a same-reference `rerender(ui)` this fails immediately with "expected
    // null not to be null"; a `findBy*` would instead PASS about a second
    // later, on `useNow`'s unrelated interval.
    const cta = await reachSuccessSheet();

    expect(cta.textContent).toBe("Back to leagues");
    expect(screen.queryByText("Continue in background")).toBeNull();
  });

  it("does not ask on the post-payment success screen", async () => {
    // A completed join is not "unsaved work" — `rawDraft` never clears (a
    // paid-for team is by definition a full draft), so without disarming on
    // `step === "done"` the guard would fire on the way OUT of a join that
    // already succeeded, asking someone who just paid whether they want to
    // save work they turned into a league entry.
    //
    // "Back to leagues" is the sheet's own exit, so the guard would fire on
    // the one button the screen offers.
    const exit = await reachSuccessSheet();

    fireEvent.click(exit);

    expect(screen.queryByText("Leave the draft?")).toBeNull();
    expect(await screen.findByTestId("leagues-route")).toBeTruthy();
  });

  it("sends the sheet's ✕ to the leagues list too, with no guard", async () => {
    // A close that only dismissed the sheet left the player on the draft of a
    // league they had joined, with the guard off and nothing to do.
    await reachSuccessSheet();

    fireEvent.click(doneExits().close);

    expect(screen.queryByText("Leave the draft?")).toBeNull();
    expect(await screen.findByTestId("leagues-route")).toBeTruthy();
  });

  it("does not ask on a REAL anchor either, once the join is done", async () => {
    // The other half, and the one that exercises the click-capture listener
    // itself: "Back to leagues" is a button, so it could never have reached
    // that listener. The draft header's "League details" is a genuine in-app `<a>`
    // — exactly what the guard intercepts mid-draft — and after a successful
    // join it has to go straight through.
    await reachSuccessSheet();

    fireEvent.click(screen.getByRole("link", { name: "League details" }));

    expect(screen.queryByText("Leave the draft?")).toBeNull();
    expect(await screen.findByTestId("league-route")).toBeTruthy();
  });

  it("stops an anchor's own onClick from firing while the confirm is up", async () => {
    // `preventDefault()` alone does not stop the click from reaching the
    // anchor and bubbling into React's own delegated `onClick` — only
    // `stopPropagation()` does. Every link in the app shell that dismisses
    // something on its way out depends on this: without it the dismissal runs
    // underneath the confirm, and "Keep Building" strands the player in a
    // half-closed surface.
    stubFetch();
    const onLinkClick = vi.fn();
    renderWithOutsideLink("/leagues/l1/draft", onLinkClick);

    await assign("BTC", "Captain");
    fireEvent.click(screen.getByRole("link", { name: "Leagues" }));

    expect(await screen.findByText("Leave the draft?")).toBeTruthy();
    // The click never reached the Link's own handler.
    expect(onLinkClick).not.toHaveBeenCalled();
    expect(screen.getByText("Your team")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Keep Building" }));
    expect(screen.queryByText("Leave the draft?")).toBeNull();
    expect(onLinkClick).not.toHaveBeenCalled();
  });
});

describe("DraftPage — the reserve gate", () => {
  it("EXPLAINS the lock instead of silently disabling it", async () => {
    // The requirement: a non-PRO pressing Reserve gets an answer, not a dead
    // control.
    stubFetch();
    renderDraft();

    const reserve = await screen.findByRole("button", {
      name: "Super Sub: BTC",
    });
    expect(reserve).toHaveProperty("disabled", false);

    fireEvent.click(reserve);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Super Sub is a PRO feature")).toBeTruthy();
    // Nothing was added to the bench.
    expect(teamSlots()).toEqual([]);
  });

  it("quotes the PRO price from the contract, not a hardcoded number", async () => {
    // One source for the price, so two strings cannot disagree.
    stubFetch();
    renderDraft();

    fireEvent.click(
      await screen.findByRole("button", { name: "Super Sub: BTC" }),
    );
    expect(
      await screen.findByText(/Buy it once for 100\.00 USDC/),
    ).toBeTruthy();
  });

  it("sells PRO in place, keeping the team the player already built", async () => {
    // "Get PRO" must not navigate to /profile: the draft is component state,
    // so that would throw away the lineup — and the bench is WHY they clicked.
    // This opens the shared BuyProModal (the same one the profile card and the
    // referral page open: one way to buy PRO) over the draft.
    stubFetch();
    renderDraft();

    await assign("BTC", "Captain");
    await assign("ETH", "Starter");
    expect(teamSlots()).toHaveLength(2);

    fireEvent.click(
      await screen.findByRole("button", { name: "Super Sub: SOL" }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Get PRO" }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("PRO badge")).toBeTruthy();
    // Still on the draft, still holding the two picks.
    expect(teamSlots()).toHaveLength(2);
    expect(screen.getByText("Build your team")).toBeTruthy();
  });

  it("sets a Super Sub as captain when no captain exists, and the blocker asks for the rest", async () => {
    // Captain on a reserve is the same move as Starter on a reserve: the coin
    // leaves the bench, and validation says what is still missing.
    stubFetch({ self: user({ claimed_badge: "pro" }) });
    renderDraft();

    await assign("BTC", "Captain");
    await assign("DOGE", "Super Sub");
    await assign("BTC", "Captain"); // empties the captain slot
    await assign("DOGE", "Captain");

    expect(teamSlots()).toEqual(["Remove DOGE from your captain slot"]);
    expect(
      screen
        .getByRole("button", { name: "Super Sub: DOGE" })
        .getAttribute("aria-pressed"),
    ).toBe("false");
    expect(blockerText()).toBe("Pick 4 more players.");
  });

  it("renders the bench as locked slots rather than hiding it", async () => {
    stubFetch();
    const { container } = renderDraft();
    await screen.findByRole("button", { name: "Captain: BTC" });

    expect(
      container.querySelectorAll('[data-slot="draft-slot-locked"]'),
    ).toHaveLength(3);
    expect(screen.getByText("PRO")).toBeTruthy();
    expect(screen.getByText(/Super Sub needs PRO\./)).toBeTruthy();
  });

  it("opens the bench for a PRO user and then REQUIRES all three", async () => {
    // The backend rejects a PRO team with 0 reserves ("Pro users must provide
    // exactly 3 reserves"), so a complete five is not enough here.
    stubFetch({ self: user({ claimed_badge: "pro" }) });
    renderDraft();

    await assign("BTC", "Captain");
    for (const ticker of ["ETH", "SOL", "DOGE", "ADA"]) {
      await assign(ticker, "Starter");
    }
    expect(blockerText()).toBe(
      "Fill all 3 reserve slots — this league needs a full bench.",
    );

    for (const ticker of ["XRP", "LINK", "AVAX"]) {
      await assign(ticker, "Super Sub");
    }
    fireEvent.click(screen.getByRole("button", { name: "Join for $5.00" }));

    expect(joinMock.start).toHaveBeenCalledWith({
      leagueId: "l1",
      chain: "eip155:8453",
      expectedFee: 5_000_000n,
      team: {
        captain: "bitcoin",
        players: ["ethereum", "solana", "dogecoin", "cardano"],
        reserves: ["ripple", "chainlink", "avalanche-2"],
      },
    });
  });

  it("says a custom league without super subs simply has no bench", async () => {
    const custom = league({
      entry_code: "ABCD12",
      league_type: "custom",
      super_subs: false,
    });
    stubFetch({ league: custom, self: user({ claimed_badge: "pro" }) });
    renderDraft();

    fireEvent.click(
      await screen.findByRole("button", { name: "Super Sub: BTC" }),
    );
    expect(
      await screen.findByText("This league runs without Super Sub"),
    ).toBeTruthy();
  });
});

describe("DraftPage — who can join", () => {
  it("requires sign-in before showing a gated draft", async () => {
    authMock.isAuthenticated = false;
    stubFetch({
      league: league({
        discordGate: {
          guildName: "League.fun Club",
          roleNames: ["Diamond Hands"],
          inviteUrl: "https://discord.gg/leaguefun",
        },
      }),
    });
    renderDraft();

    expect(
      await screen.findByRole("button", {
        name: "Sign in to check eligibility",
      }),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Captain: BTC" })).toBeNull();
  });

  it("checks Discord eligibility before showing a gated draft", async () => {
    stubFetch({
      league: league({
        discordGate: {
          guildName: "League.fun Club",
          roleNames: ["Diamond Hands"],
          inviteUrl: "https://discord.gg/leaguefun",
        },
      }),
      eligibility: { eligible: false, refusal: "discord_missing_role" },
    });
    renderDraft();

    expect(
      await screen.findByText(
        "You need the Diamond Hands role in League.fun Club.",
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Captain: BTC" })).toBeNull();
  });

  it("checks XP eligibility before showing an XP-gated draft", async () => {
    stubFetch({
      league: league({ discordGate: null, min_xp: 100 }),
      eligibility: { eligible: false, refusal: "xp_too_low", xp: 99.9 },
    });
    renderDraft();

    expect(
      await screen.findByText(
        "You need 100 XP to enter this league. You have 99.90. Play public leagues to earn XP.",
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Captain: BTC" })).toBeNull();
  });

  it("opens an XP-gated draft once the player is eligible", async () => {
    stubFetch({ league: league({ discordGate: null, min_xp: 100 }) });
    renderDraft();

    expect(
      await screen.findByRole("button", { name: "Captain: BTC" }),
    ).toBeTruthy();
  });

  it("sends a signed-out visitor to sign in rather than to a wallet prompt", async () => {
    authMock.isAuthenticated = false;
    stubFetch();
    renderDraft();

    const cta = await screen.findByRole("button", { name: "Sign in to join" });
    fireEvent.click(cta);

    expect(loginMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: /Join for/ })).toBeNull();
  });

  it("signs a visitor in over the draft, keeping the team they picked", async () => {
    // Signing in is not leaving. As a `<Link to=\"/login\">` this CTA lost the
    // whole lineup and raised "Leave the draft?" on the way out — the exit
    // guard cannot tell one in-app anchor from another, so the CTA is a
    // button that opens Privy's modal in place.
    authMock.isAuthenticated = false;
    stubFetch();
    renderDraft();

    await assign("BTC", "Captain");
    fireEvent.click(screen.getByRole("button", { name: "Sign in to join" }));

    expect(loginMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Leave the draft?")).toBeNull();
    expect(teamSlots()).toEqual(["Remove BTC from your captain slot"]);
  });

  it("refuses a league that is already joined, with the team still complete", async () => {
    stubFetch({ league: league({ joined: true }) });
    renderDraft();

    await assign("BTC", "Captain");
    for (const ticker of ["ETH", "SOL", "DOGE", "ADA"]) {
      await assign(ticker, "Starter");
    }
    expect(
      screen.getByRole("button", { name: "You're already in this league." }),
    ).toHaveProperty("disabled", true);
  });

  it("refuses a league whose enrollment has closed", async () => {
    // A league blocker leads, ahead of roster advice that cannot help.
    stubFetch({ league: league({ enrollment_end: hours(-1) }) });
    renderDraft();

    await screen.findByRole("button", { name: "Captain: BTC" });
    expect(blockerText()).toBe("Enrollment isn't open for this league.");
  });

  it("says so when the league lists too few coins to field a team", async () => {
    stubFetch({
      league: league({ supported_coins: POOL.slice(0, 3) }),
    });
    renderDraft();

    await screen.findByRole("button", { name: "Captain: BTC" });
    expect(blockerText()).toBe(
      "This league only lists 3 coins — not enough to field a team.",
    );
  });
});

describe("DraftPage — join by code (?code=)", () => {
  it("loads the league through by-code and re-attaches the redacted code", async () => {
    // A custom league's detail endpoint 404s for outsiders, and the by-code
    // response strips entry_code. The URL carries the typed code; the join
    // payload must carry it back, or the backend's entry-code gate rejects the join.
    stubFetch({
      league: league({ id: "c1", league_type: "custom", entry_code: null }),
    });
    renderDraft("/leagues/c1/draft?code=abcd12");

    await assign("BTC", "Captain");
    for (const ticker of ["ETH", "SOL", "DOGE", "ADA"]) {
      await assign(ticker, "Starter");
    }
    fireEvent.click(screen.getByRole("button", { name: /Join for/ }));

    const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>;
    expect(
      fetchMock.mock.calls.some(([url]) =>
        String(url).includes("/leagues/by-code/ABCD12"),
      ),
    ).toBe(true);
    expect(joinMock.start).toHaveBeenCalledWith(
      expect.objectContaining({
        leagueId: "c1",
        team: expect.objectContaining({ entry_code: "ABCD12" }),
      }),
    );
  });

  it("refuses a code that resolves to a different league than the URL", async () => {
    // A stale link must not quietly draft into the wrong league.
    stubFetch({
      league: league({ id: "other", league_type: "custom" }),
    });
    renderDraft("/leagues/c1/draft?code=abcd12");

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(
      "This invite code doesn't match this league",
    );
  });
});

describe("the X follow gate", () => {
  const free = () => league({ entry_fee: 0 });
  const xFollowCalls = () =>
    vi
      .mocked(fetch)
      .mock.calls.map(([url]) => String(url))
      .filter((url) => url.includes("/x-follow"));

  async function draftAFullTeam() {
    await assign("SOL", "Captain");
    for (const ticker of ["BTC", "ETH", "DOGE", "ADA"]) {
      await assign(ticker, "Starter");
    }
  }

  afterEach(() => {
    joinMock.error = null;
    joinMock.state = null;
  });

  it("blocks the join on a free public league until the player follows", async () => {
    let status = "x_not_following";
    stubFetch({ league: free(), xFollow: () => status });
    renderDraft();

    const notice = await screen.findByTestId("x-follow-notice");
    await draftAFullTeam();
    const footer = document.querySelector(
      '[data-slot="draft-footer"]',
    ) as HTMLElement;
    // The footer runs the gate's next step rather than sitting disabled.
    const follow = within(footer).getByRole("link", {
      name: "Follow @Leaguedotfun on X to join",
    });
    expect(follow.getAttribute("href")).toBe(
      "https://x.com/intent/follow?screen_name=Leaguedotfun",
    );
    expect(follow.getAttribute("target")).toBe("_blank");
    fireEvent.click(follow);
    expect(
      within(notice).getByRole("button", { name: "I followed" }),
    ).toBeTruthy();

    // "I followed" asks X again rather than reusing the refusal.
    status = "pass";
    fireEvent.click(within(footer).getByRole("button", { name: "I followed" }));
    await waitFor(() =>
      expect(screen.queryByTestId("x-follow-notice")).toBeNull(),
    );
    expect(xFollowCalls().at(-1)).toContain("x-follow?recheck=1");
    expect(
      (
        screen.getByRole("button", {
          name: "Join for free",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(false);
  });

  it("connects X in a new tab from the footer", async () => {
    const x = {
      linked: false,
      handle: null,
      link: vi.fn(),
      linkInNewTab: vi.fn(),
      error: null,
    };
    authMock.x = x;
    stubFetch({ league: free(), xFollow: () => "x_not_linked" });
    renderDraft();

    await screen.findByTestId("x-follow-notice");
    const footer = document.querySelector(
      '[data-slot="draft-footer"]',
    ) as HTMLElement;
    const connect = within(footer).getByRole("button", {
      name: "Connect X to join",
    }) as HTMLButtonElement;
    expect(connect.disabled).toBe(false);
    fireEvent.click(connect);
    expect(x.linkInNewTab).toHaveBeenCalledOnce();
    expect(x.link).not.toHaveBeenCalled();
  });

  it("connects X from the mini app too", async () => {
    authMock.host = { kind: "farcaster" };
    const x = {
      linked: false,
      handle: null,
      link: vi.fn(),
      linkInNewTab: vi.fn(),
      error: null,
    };
    authMock.x = x;
    stubFetch({ league: free(), xFollow: () => "x_not_linked" });
    renderDraft();

    await screen.findByTestId("x-follow-notice");
    const footer = document.querySelector(
      '[data-slot="draft-footer"]',
    ) as HTMLElement;
    fireEvent.click(
      within(footer).getByRole("button", { name: "Connect X to join" }),
    );
    expect(x.linkInNewTab).toHaveBeenCalledOnce();
  });

  it("keeps Connect X disabled where X cannot be linked", async () => {
    authMock.x = null;
    stubFetch({ league: free(), xFollow: () => "x_not_linked" });
    renderDraft();

    await screen.findByTestId("x-follow-notice");
    const footer = document.querySelector(
      '[data-slot="draft-footer"]',
    ) as HTMLElement;
    const connect = within(footer).getByRole("button", {
      name: "Connect X to join",
    }) as HTMLButtonElement;
    expect(connect.disabled).toBe(true);
  });

  it("names the refusal next to its button, and answers every press", async () => {
    stubFetch({ league: free(), xFollow: () => "x_account_not_eligible" });
    renderDraft();
    await draftAFullTeam();

    const footer = document.querySelector(
      '[data-slot="draft-footer"]',
    ) as HTMLElement;
    const button = await within(footer).findByRole("button", {
      name: "Check my X account again",
    });
    expect((button as HTMLButtonElement).disabled).toBe(false);
    // Next to the button, not in a notice at the top of the page.
    expect(screen.queryByTestId("x-follow-notice")).toBeNull();
    expect(footer.textContent).toMatch(/Your X account can't join yet/);
    expect(footer.textContent).toMatch(/active, established X account/);
    expect(footer.textContent).not.toMatch(/Checked at/);

    fireEvent.click(button);
    await within(footer).findByText(/^Checked at /);
    expect(xFollowCalls().at(-1)).toContain("x-follow?recheck=1");
  });

  it("shows the new refusal and the check time when a press changes it", async () => {
    let status = "x_check_unavailable";
    stubFetch({ league: free(), xFollow: () => status });
    renderDraft();
    await screen.findByRole("button", { name: "Check my X account again" });

    const footer = document.querySelector(
      '[data-slot="draft-footer"]',
    ) as HTMLElement;
    await within(footer).findByText("Try again in a minute");
    expect(screen.queryByTestId("x-follow-notice")).toBeNull();
    // The gate does not hide what the team still lacks.
    expect(
      footer.querySelector('[data-slot="draft-blocker"]')?.textContent,
    ).toMatch(/captain/i);

    status = "x_account_not_eligible";
    fireEvent.click(
      within(footer).getByRole("button", { name: "Check my X account again" }),
    );
    await within(footer).findByText("Your X account can't join yet");
    await within(footer).findByText(/^Checked at /);
    expect(footer.textContent).not.toMatch(/Try again in a minute/);
  });

  it("answers the notice's I followed when the answer stays the same", async () => {
    stubFetch({ league: free(), xFollow: () => "x_not_following" });
    renderDraft();

    const notice = await screen.findByTestId("x-follow-notice");
    const footer = document.querySelector(
      '[data-slot="draft-footer"]',
    ) as HTMLElement;
    expect(footer.textContent).not.toMatch(/Checked at/);
    fireEvent.click(within(notice).getByRole("button", { name: "I followed" }));
    await within(footer).findByText(/^Checked at /);
    expect(xFollowCalls().at(-1)).toContain("x-follow?recheck=1");
  });

  it("never asks for a free private league or a paid one", async () => {
    stubFetch({ league: free(), xFollow: () => "x_not_following" });
    renderDraft("/leagues/l1/draft?code=ABCD12");
    await screen.findByRole("searchbox", { name: /search coins/i });
    cleanup();

    stubFetch({ league: league(), xFollow: () => "x_not_following" });
    renderDraft();
    await screen.findByRole("searchbox", { name: /search coins/i });

    expect(xFollowCalls()).toEqual([]);
    expect(screen.queryByTestId("x-follow-notice")).toBeNull();
  });

  it("asks again when the sheet closes on a follow refusal", async () => {
    stubFetch({ league: free(), xFollow: () => "pass" });
    const { rerenderSame } = renderDraft();
    await draftAFullTeam();
    await waitFor(() => expect(xFollowCalls()).toHaveLength(1));

    fireEvent.click(screen.getByRole("button", { name: "Join for free" }));
    Object.assign(joinMock, {
      error: {
        kind: "x_not_following",
        step: "voucher",
        retryable: false,
        message: "Follow League.fun on X to join this free league.",
      },
    });
    rerenderSame();
    const sheet = screen.getByRole("dialog");
    fireEvent.click(
      within(sheet).getAllByRole("button", { name: "Close" })[0] as HTMLElement,
    );

    await waitFor(() => expect(xFollowCalls()).toHaveLength(2));
  });
});
