import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdminLeagueDetail, BotAllocation } from "../lib/api";
import { LeagueDetailPage } from "./LeagueDetailPage";

/**
 * Covers GET /admin/leagues/:id wired through leagueDetailQuery: the league
 * header, the three sections (participants / leaderboard / winners & claims),
 * the DID fallback when a users row is missing, the claim-state rendering with
 * its explorer link, and the three non-happy states (invariant 4).
 */

const LEAGUE_ID = "11111111-1111-4111-8111-111111111111";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function detail(overrides: Partial<AdminLeagueDetail> = {}): AdminLeagueDetail {
  return {
    matches: [],
    league: {
      id: LEAGUE_ID,
      name: "Finalized league",
      league_type: "scheduled",
      entry_code: null,
      entry_fee: 500,
      entry_fee_decimal: "5.00",
      prize_pool: "9500000",
      prize_pool_decimal: "9.500000",
      sponsor_amount_usdt: 0,
      sponsor_amount_usdt_decimal: "0.00",
      enrollment_start: "2026-08-01T00:00:00Z",
      enrollment_end: "2026-08-02T00:00:00Z",
      start_time: "2026-08-02T12:00:00Z",
      end_time: "2026-08-09T12:00:00Z",
      contract_league_id: 42,
      wave_id: null,
      participant_count: 2,
      hidden: false,
      chain: "eip155:8453",
      chain_name: "Base",
      deployment_id: "lfd1_base",
      sponsor_requested_usdt: 0,
      sponsor_requested_usdt_decimal: "0.00",
      sponsor_settled_at: null,
      sponsor_shortfall: 0,
      sponsor_shortfall_decimal: "0.00",
    },
    participants: [
      {
        user_id: "did:privy:winner",
        username: "satoshi",
        wallet_address: "0x8ba1f109551bD432803012645Ac136ddd64DBA72",
        captain: "bitcoin",
        players: ["ethereum", "solana"],
        joined_at: "2026-08-01T10:00:00Z",
      },
      {
        // Missing users row: the API degrades username to "" and the page
        // must fall back to the DID rather than render a blank cell.
        user_id: "did:privy:ghost",
        username: "",
        wallet_address: "0x0000000000000000000000000000000000000001",
        captain: "dogecoin",
        players: ["pepe"],
        joined_at: "2026-08-01T11:00:00Z",
      },
    ],
    leaderboard: [
      {
        rank: 1,
        user_id: "did:privy:winner",
        username: "satoshi",
        wallet_address: "0x8ba1f109551bD432803012645Ac136ddd64DBA72",
        total_points: 42.5,
        lp_earned: 10,
      },
    ],
    rewards: [
      {
        rank: 1,
        user_id: "did:privy:winner",
        username: "satoshi",
        wallet_address: "0x8ba1f109551bD432803012645Ac136ddd64DBA72",
        amount_bps: 5000,
        amount: "9500000",
        amount_decimal: "9.500000",
        claimed: true,
        claimed_at: "2026-08-12T09:00:00Z",
        claimed_tx_hash: "0xdeadbeefdeadbeefdeadbeef",
      },
    ],
    ...overrides,
  };
}

const SOLANA_DEVNET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";

const CHAINS = [
  {
    key: "eip155:8453",
    name: "Base",
    explorer_tx: "https://basescan.org/tx/{}",
    explorer_address: "https://basescan.org/address/{}",
  },
  {
    key: SOLANA_DEVNET,
    name: "Solana devnet",
    explorer_tx: "https://explorer.solana.com/tx/{}?cluster=devnet",
    explorer_address: "https://explorer.solana.com/address/{}?cluster=devnet",
  },
  { key: "eip155:31337", name: "Local", explorer_tx: "", explorer_address: "" },
];

const BOTS: BotAllocation = {
  game_mode: "league",
  competition_id: LEAGUE_ID,
  target_count: 0,
  bots_joined: 0,
  bots_planned: 0,
  real_players: 2,
  refusal: "not_xp_only",
  can_remove_joined: false,
  max_bots: 500,
  updated_by: null,
  updated_at: null,
};

/** Serves the chain list the explorer links read and the bot panel; everything
 * else goes to leagueFetch. */
function stubFetch(
  leagueFetch: (input: string, init?: RequestInit) => unknown,
) {
  vi.stubGlobal("fetch", (input: string, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/admin/deployments") {
      return Promise.resolve(
        jsonResponse(200, { deployments: [], chains: CHAINS }),
      );
    }
    if (url.startsWith("/api/admin/bots/")) {
      return Promise.resolve(jsonResponse(200, BOTS));
    }
    return leagueFetch(input, init);
  });
}

function renderDetailPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[`/leagues/${LEAGUE_ID}`]}>
        <Routes>
          <Route path="/leagues/:leagueId" element={<LeagueDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("LeagueDetailPage", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("fetches the league by the route param and renders the header", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, detail()));
    stubFetch(fetchMock);
    renderDetailPage();

    await screen.findByText("Finalized league");
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/admin/leagues/${LEAGUE_ID}`,
      expect.anything(),
    );
    // Server-formatted decimals, verbatim (invariant 2). The prize pool
    // figure appears in the header and the rewards table.
    screen.getByText("5.00");
    expect(screen.getAllByText("9.500000").length).toBeGreaterThan(0);
    screen.getByText("#42");
  });

  it("renders the roster with a DID fallback for a missing users row", async () => {
    stubFetch(vi.fn().mockResolvedValue(jsonResponse(200, detail())));
    renderDetailPage();

    // The winner appears in participants, leaderboard AND rewards.
    expect(await screen.findAllByText("satoshi")).toHaveLength(3);
    screen.getByText("did:privy:ghost");
    screen.getByText("bitcoin");
    screen.getByText("ethereum, solana");
  });

  it("marks the Down coins on the roster and leaves the Up ones plain", async () => {
    // `short_coins` names the coins the player runs Down. Everything else runs
    // Up, and Up is not marked — the arrow says which coin DIFFERS.
    stubFetch(
      vi.fn().mockResolvedValue(
        jsonResponse(
          200,
          detail({
            participants: [
              {
                user_id: "did:privy:winner",
                username: "satoshi",
                wallet_address: "0x8ba1f109551bD432803012645Ac136ddd64DBA72",
                captain: "bitcoin",
                players: ["ethereum", "solana"],
                short_coins: ["bitcoin", "solana"],
                joined_at: "2026-08-01T10:00:00Z",
              },
            ],
          }),
        ),
      ),
    );
    renderDetailPage();

    await screen.findAllByText("satoshi");
    // Two Down coins on this row: the captain and one of the two players.
    expect(screen.getAllByText("↓")).toHaveLength(2);
    // The list still reads as one line of ids.
    screen.getByText("ethereum, solana");
  });

  it("marks nothing when the API sends no short_coins at all", async () => {
    // An older API, or a team that runs every coin Up. Both mean the same.
    stubFetch(vi.fn().mockResolvedValue(jsonResponse(200, detail())));
    renderDetailPage();

    await screen.findAllByText("satoshi");
    expect(screen.queryAllByText("↓")).toHaveLength(0);
  });

  it("shows claim state with an explorer link to the claim tx", async () => {
    stubFetch(vi.fn().mockResolvedValue(jsonResponse(200, detail())));
    renderDetailPage();

    await screen.findByText("✓ claimed");
    const txLink = await screen.findByRole("link", { name: /0xdeadbeef/ });
    expect(txLink.getAttribute("href")).toBe(
      "https://basescan.org/tx/0xdeadbeefdeadbeefdeadbeef",
    );
  });

  it("links every wallet address to the explorer", async () => {
    // The same question the claim-tx link answers — "did this player get
    // paid" — starts from the address. A bare <code> would make an operator
    // copy it out while the transaction beside it is one click away.
    stubFetch(vi.fn().mockResolvedValue(jsonResponse(200, detail())));
    const { container } = renderDetailPage();
    await screen.findByText("✓ claimed");
    await screen.findByRole("link", { name: /0xdeadbeef/ });

    // EVERY rendered wallet, in both tables. Matching one address with
    // `length > 0` would pass with the participants column left
    // unlinked, since the rewards row carries the same address — so this
    // walks the `<code>` cells themselves and requires each to sit inside an
    // anchor pointing at its own address.
    const cells = [...container.querySelectorAll("code")];
    expect(cells.length).toBeGreaterThanOrEqual(3);

    const seen = new Set<string>();
    for (const cell of cells) {
      const link = cell.closest("a");
      expect(
        link,
        `wallet cell ${cell.textContent} is not a link`,
      ).not.toBeNull();
      const href = link?.getAttribute("href") ?? "";
      expect(href.startsWith("https://basescan.org/address/0x")).toBe(true);
      // Opened in a new tab, like the tx link — an operator is mid-triage.
      expect(link?.getAttribute("target")).toBe("_blank");
      expect(link?.getAttribute("rel")).toBe("noreferrer");
      seen.add(href);
    }
    // The ghost participant's own address, not just the one shared with the
    // rewards row — proof both tables were walked.
    expect(
      seen.has(
        "https://basescan.org/address/0x0000000000000000000000000000000000000001",
      ),
    ).toBe(true);
  });

  it("marks an unclaimed reward and renders no tx link", async () => {
    const base = detail();
    const body = detail({
      rewards: base.rewards.map((reward) => ({
        ...reward,
        claimed: false,
        claimed_at: null,
        claimed_tx_hash: null,
      })),
    });
    stubFetch(vi.fn().mockResolvedValue(jsonResponse(200, body)));
    renderDetailPage();

    await screen.findByText("✗ unclaimed");
    // Scoped to the TX hash: wallet addresses are links too, present whether
    // or not a reward was claimed, so "no `0x…` link at all" would be the wrong
    // assertion.
    expect(screen.queryByRole("link", { name: /0xdeadbeef/ })).toBeNull();
  });

  it("badges a refund row and leaves a prize row unbadged", async () => {
    const base = detail();
    const prize = base.rewards[0];
    if (!prize) throw new Error("the fixture has no reward");
    const body = detail({
      rewards: [
        { ...prize, kind: "prize" },
        { ...prize, user_id: "", username: "", kind: "refund" },
      ],
    });
    stubFetch(vi.fn().mockResolvedValue(jsonResponse(200, body)));
    renderDetailPage();

    expect(await screen.findAllByText("Refund")).toHaveLength(1);
  });

  it("renders per-section empty states for an unfinalized league", async () => {
    stubFetch(
      vi
        .fn()
        .mockResolvedValue(
          jsonResponse(
            200,
            detail({ participants: [], leaderboard: [], rewards: [] }),
          ),
        ),
    );
    renderDetailPage();

    await screen.findByText("No participants");
    screen.getByText("Not finalized");
    screen.getByText("No rewards");
  });

  it("renders the error state with a retry that refetches", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(404, { error: "League not found" }))
      .mockResolvedValue(jsonResponse(200, detail()));
    stubFetch(fetchMock);
    renderDetailPage();

    await screen.findByText(/League failed to load: League not found/);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("Finalized league");
  });
});

it("shows match results and keeps pending scores distinct from zero", async () => {
  const data = detail();
  data.matches = [
    {
      id: "won",
      round_number: 1,
      match_time: "2026-08-01T12:00:00Z",
      is_automatic_win: false,
      participants: [
        { user_id: "a", username: "Alice", score: 0.025, points: 1 },
        { user_id: "b", username: "Bob", score: 0, points: 0 },
      ],
    },
    {
      id: "draw",
      round_number: 2,
      match_time: "2026-08-01T13:00:00Z",
      is_automatic_win: false,
      participants: [
        { user_id: "a", username: "Alice", score: 0, points: 0.5 },
        { user_id: "b", username: "Bob", score: 0, points: 0.5 },
      ],
    },
    {
      id: "bye",
      round_number: 3,
      match_time: "2026-08-01T14:00:00Z",
      is_automatic_win: true,
      participants: [{ user_id: "ghost", username: "", score: 0, points: 1 }],
    },
    {
      id: "pending",
      round_number: 4,
      match_time: "2026-08-01T15:00:00Z",
      is_automatic_win: null,
      participants: [
        { user_id: "a", username: "Alice", score: null, points: null },
      ],
    },
  ];
  stubFetch(vi.fn().mockResolvedValue(jsonResponse(200, data)));
  renderDetailPage();
  await screen.findByText("Alice won");
  screen.getByText("Draw");
  screen.getByText("ghost — bye win");
  screen.getByText("Alice: 2.50% (1 pts)");
  screen.getByText("Bob: 0.00% (0 pts)");
  screen.getByText("Alice: Pending (— pts)");
  cleanup();
  vi.unstubAllGlobals();
});

it("does not label corrupt match points as a draw", async () => {
  const data = detail();
  data.matches = [
    {
      id: "invalid",
      round_number: 1,
      match_time: "2026-08-01T12:00:00Z",
      is_automatic_win: false,
      participants: [
        { user_id: "a", username: "Alice", score: 0.1, points: 1 },
        { user_id: "b", username: "Bob", score: 0.1, points: 1 },
      ],
    },
  ];
  stubFetch(vi.fn().mockResolvedValue(jsonResponse(200, data)));
  renderDetailPage();
  await screen.findByText("Unknown result");
  expect(screen.queryByText("Draw")).toBeNull();
  cleanup();
  vi.unstubAllGlobals();
});

it("shows the league's chain and links to its cluster's explorer", async () => {
  const data = detail();
  data.league = {
    ...data.league,
    chain: SOLANA_DEVNET,
    chain_name: "Solana devnet",
    deployment_id: "solana-devnet-id",
  };
  stubFetch(vi.fn().mockResolvedValue(jsonResponse(200, data)));
  renderDetailPage();

  await screen.findByText("Finalized league");
  screen.getByText("Solana devnet");
  screen.getByText("solana-devnet-id");
  const txLink = await screen.findByRole("link", { name: /0xdeadbeef/ });
  expect(txLink.getAttribute("href")).toBe(
    "https://explorer.solana.com/tx/0xdeadbeefdeadbeefdeadbeef?cluster=devnet",
  );
  cleanup();
  vi.unstubAllGlobals();
});

it("renders plain text, not a link, when the league's chain has no explorer", async () => {
  const data = detail();
  data.league = { ...data.league, chain: "eip155:31337", chain_name: "Local" };
  stubFetch(vi.fn().mockResolvedValue(jsonResponse(200, data)));
  renderDetailPage();

  await screen.findByText("✓ claimed");
  screen.getByText("Local");
  expect(screen.queryAllByRole("link", { name: /0x/ })).toHaveLength(0);
  screen.getByTitle("0xdeadbeefdeadbeefdeadbeef");
  cleanup();
  vi.unstubAllGlobals();
});
