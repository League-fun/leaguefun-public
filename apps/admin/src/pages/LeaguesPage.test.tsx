import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdminLeagueRow, AdminPendingLeagueRow } from "../lib/api";
import { canSponsor, LeaguesPage, leaguePhase } from "./LeaguesPage";

/**
 * Covers GET /admin/leagues wired through leaguesQuery: the three non-happy
 * states (invariant 4), the decimal-companion rendering rule (invariant 2 —
 * the page shows the server's *_decimal strings, never client math), the
 * pending-on-chain card, and Previous/Next pagination.
 */

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function league(overrides: Partial<AdminLeagueRow> = {}): AdminLeagueRow {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "Degen Summer '26 - #1",
    league_type: "scheduled",
    entry_code: null,
    entry_fee: 500,
    entry_fee_decimal: "5.00",
    prize_pool: "12345678",
    prize_pool_decimal: "12.345678",
    sponsor_amount_usdt: 0,
    sponsor_amount_usdt_decimal: "0.00",
    enrollment_start: "2026-08-01T00:00:00Z",
    enrollment_end: "2026-08-02T00:00:00Z",
    start_time: "2026-08-02T12:00:00Z",
    end_time: "2026-08-09T12:00:00Z",
    contract_league_id: 42,
    wave_id: null,
    participant_count: 7,
    hidden: false,
    chain: "eip155:8453",
    chain_name: "Base",
    deployment_id: "base-deployment",
    sponsor_requested_usdt: 0,
    sponsor_requested_usdt_decimal: "0.00",
    sponsor_settled_at: null,
    sponsor_shortfall: 0,
    sponsor_shortfall_decimal: "0.00",
    ...overrides,
  };
}

function pendingLeague(): AdminPendingLeagueRow {
  return {
    id: "22222222-2222-4222-8222-222222222222",
    name: "Stuck league",
    league_type: "custom",
    entry_code: "ABCD12",
    entry_fee: 250,
    entry_fee_decimal: "2.50",
    enrollment_start: "2026-08-30T00:00:00Z",
    enrollment_end: "2026-08-31T00:00:00Z",
    start_time: "2026-08-31T12:00:00Z",
    end_time: "2026-09-07T12:00:00Z",
    created_at: "2026-08-30T09:00:00Z",
    wave_id: null,
    chain: "eip155:8453",
    chain_name: "Base",
    deployment_id: null,
  };
}

const SOLANA_DEVNET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";

const DEPLOYMENTS_BODY = {
  deployments: [
    {
      id: "evm-base",
      chain: "eip155:8453",
      chain_name: "Base",
      name: "evm-8453-gateway",
      default: true,
      schedulable: true,
    },
    {
      id: "solana-devnet-id",
      chain: SOLANA_DEVNET,
      chain_name: "Solana devnet",
      name: "solana-devnet",
      default: false,
      schedulable: true,
    },
  ],
  chains: [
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
  ],
};

function fetchRouter(body: {
  total: number;
  leagues: AdminLeagueRow[];
  pending_leagues: AdminPendingLeagueRow[];
}) {
  return vi.fn().mockImplementation((input: string) => {
    if (input === "/api/admin/deployments") {
      return Promise.resolve(jsonResponse(200, DEPLOYMENTS_BODY));
    }
    if (input.startsWith("/api/admin/leagues")) {
      return Promise.resolve(jsonResponse(200, body));
    }
    return Promise.reject(new Error(`unexpected fetch ${input}`));
  });
}

function renderLeaguesPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={["/leagues"]}>
        <LeaguesPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("leaguePhase", () => {
  const windows = {
    enrollment_start: "2026-08-01T00:00:00Z",
    enrollment_end: "2026-08-02T00:00:00Z",
    start_time: "2026-08-02T12:00:00Z",
    end_time: "2026-08-09T12:00:00Z",
  };

  it.each([
    ["2026-07-31T00:00:00Z", "upcoming"],
    ["2026-08-01T12:00:00Z", "enrolling"],
    ["2026-08-02T06:00:00Z", "starting"],
    ["2026-08-05T00:00:00Z", "in progress"],
    ["2026-08-10T00:00:00Z", "ended"],
  ] as const)("at %s the phase is %s", (now, expected) => {
    expect(leaguePhase(windows, new Date(now))).toBe(expected);
  });
});

describe("LeaguesPage", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("requests the first page and renders server-formatted money and counts", async () => {
    const fetchMock = fetchRouter({
      total: 1,
      leagues: [league()],
      pending_leagues: [],
    });
    vi.stubGlobal("fetch", fetchMock);
    renderLeaguesPage();

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/admin/leagues?limit=50&offset=0",
        expect.anything(),
      );
    });
    await screen.findByText("Degen Summer '26 - #1");
    // Invariant 2: the page shows the API's decimal companions verbatim.
    screen.getByText("5.00");
    screen.getByText("12.345678");
    screen.getByText("7");
    screen.getByText("#42");
    // No pending rows → the pending card does not render at all.
    expect(screen.queryByText("Pending on-chain confirmation")).toBeNull();
  });

  it("links each league name to its detail page", async () => {
    vi.stubGlobal(
      "fetch",
      fetchRouter({ total: 1, leagues: [league()], pending_leagues: [] }),
    );
    renderLeaguesPage();

    const link = await screen.findByRole("link", {
      name: "Degen Summer '26 - #1",
    });
    expect(link.getAttribute("href")).toBe(
      "/leagues/11111111-1111-4111-8111-111111111111",
    );
  });

  it("shows the Discord server and unlisted status", async () => {
    vi.stubGlobal(
      "fetch",
      fetchRouter({
        total: 1,
        leagues: [
          league({
            discord_gate: {
              guild_id: "guild-1",
              guild_name: "League Club",
              role_ids: [],
              role_names: [],
              channel_id: null,
              invite_url: null,
            },
            unlisted: true,
            min_xp: 100,
          }),
        ],
        pending_leagues: [],
      }),
    );
    renderLeaguesPage();

    await screen.findByText("Discord: League Club");
    screen.getByText("Unlisted");
    screen.getByText("100+ XP");
  });

  it("leads with the pending-on-chain card when a league is stuck", async () => {
    vi.stubGlobal(
      "fetch",
      fetchRouter({
        total: 1,
        leagues: [league()],
        pending_leagues: [pendingLeague()],
      }),
    );
    renderLeaguesPage();

    await screen.findByText("Pending on-chain confirmation");
    screen.getByText("Stuck league");
    screen.getByText("2.50");
  });

  it("renders the empty state when no leagues exist", async () => {
    vi.stubGlobal(
      "fetch",
      fetchRouter({ total: 0, leagues: [], pending_leagues: [] }),
    );
    renderLeaguesPage();

    await screen.findByText("No leagues");
  });

  it("renders the error state with a retry that refetches", async () => {
    const leagues = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(500, { error: "boom" }))
      .mockResolvedValue(
        jsonResponse(200, { total: 0, leagues: [], pending_leagues: [] }),
      );
    vi.stubGlobal("fetch", (input: string) =>
      input === "/api/admin/deployments"
        ? Promise.resolve(jsonResponse(200, DEPLOYMENTS_BODY))
        : leagues(input),
    );
    renderLeaguesPage();

    await screen.findByText(/Leagues failed to load/);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("No leagues");
  });

  // Each keystroke is a new search. While it loads, the box keeps its focus
  // and the last rows stay, so the operator can keep typing.
  it("keeps the search box and the rows while a search loads", async () => {
    const first = league();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: string) => {
        if (input === "/api/admin/deployments") {
          return Promise.resolve(jsonResponse(200, DEPLOYMENTS_BODY));
        }
        if (input.includes("q=")) return new Promise(() => {});
        return Promise.resolve(
          jsonResponse(200, {
            total: 1,
            leagues: [first],
            pending_leagues: [],
          }),
        );
      }),
    );
    renderLeaguesPage();

    const box = await screen.findByRole("searchbox", {
      name: "Search leagues",
    });
    await screen.findByRole("link", { name: first.name });
    box.focus();
    fireEvent.change(box, { target: { value: "t" } });

    const after = screen.getByRole("searchbox", { name: "Search leagues" });
    expect(after).toBe(box);
    expect(document.activeElement).toBe(box);
    expect(screen.getByRole("link", { name: first.name })).toBeTruthy();
  });

  it("pages forward and back with Next/Previous", async () => {
    const fetchMock = fetchRouter({
      total: 120,
      leagues: [league()],
      pending_leagues: [],
    });
    vi.stubGlobal("fetch", fetchMock);
    renderLeaguesPage();

    await waitFor(() => screen.getByRole("button", { name: "Next" }));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/admin/leagues?limit=50&offset=50",
        expect.anything(),
      );
    });

    // The next page answers before the controls are used again.
    await waitFor(() => screen.getByRole("button", { name: "Previous" }));
    fireEvent.click(screen.getByRole("button", { name: "Previous" }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/admin/leagues?limit=50&offset=0",
        expect.anything(),
      );
    });
  });
  // The seed alarm, which is the whole of issue #160 that reaches an operator.
  //
  // The scheduler degrades to unseeded rather than reverting when the treasury
  // is short — that trade is right, because a league nobody can join is worse
  // than a smaller prize. The cost is that the degradation was a WARN nobody
  // read, and players had already joined on the strength of an advertised pool.
  it("marks a league that asked for a seed and did not get it", async () => {
    vi.stubGlobal(
      "fetch",
      fetchRouter({
        total: 3,
        leagues: [
          // Asked for nothing: no alarm, nothing to say.
          league({ id: "11111111-1111-4111-8111-111111111111" }),
          // Asked and received: the amount, not an alarm.
          league({
            id: "22222222-2222-4222-8222-222222222222",
            name: "Seeded fine",
            sponsor_requested_usdt: 5000,
            sponsor_requested_usdt_decimal: "50.00",
            sponsor_amount_usdt: 5000,
            sponsor_amount_usdt_decimal: "50.00",
          }),
          // Asked and came up short: this is the one an operator must see.
          league({
            id: "33333333-3333-4333-8333-333333333333",
            name: "Opened short",
            sponsor_requested_usdt: 5000,
            sponsor_requested_usdt_decimal: "50.00",
            sponsor_amount_usdt: 0,
            sponsor_amount_usdt_decimal: "0.00",
            sponsor_shortfall: 5000,
            sponsor_shortfall_decimal: "50.00",
          }),
        ],
        pending_leagues: [],
      }),
    );
    renderLeaguesPage();

    expect(await screen.findByText("short 50.00")).toBeDefined();
    // And exactly one row carries it: a league that got what it asked for is
    // not an alarm, and neither is one that asked for nothing.
    expect(screen.getAllByText(/^short /)).toHaveLength(1);
  });

  // `leagues.hidden` exists because an operator deleted four production rows by
  // hand to stop showing duplicates, which orphaned their on-chain leagues. The
  // endpoint shipped without a control, so the operator still reached for SQL.
  it("hides a league, and says so on the row that is hidden", async () => {
    // The toggle has to CHANGE something, or the assertions below are about
    // the fixture rather than about the click.
    let hidden = false;
    const fetchMock = vi.fn().mockImplementation((input: string) => {
      if (String(input).includes("/hidden")) {
        hidden = true;
        return Promise.resolve(jsonResponse(200, { hidden }));
      }
      return Promise.resolve(
        jsonResponse(200, {
          total: 1,
          leagues: [league({ hidden })],
          pending_leagues: [],
        }),
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    renderLeaguesPage();

    // Before: visible, and the row offers to hide it.
    const hideButton = await screen.findByRole("button", { name: "Hide" });
    expect(screen.queryByText("hidden")).toBeNull();
    fireEvent.click(hideButton);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/admin/leagues/11111111-1111-4111-8111-111111111111/hidden",
        expect.objectContaining({ method: "POST" }),
      );
    });

    // After: the row says so, and offers the way back.
    expect(await screen.findByText("hidden")).toBeDefined();
    expect(await screen.findByRole("button", { name: "Show" })).toBeDefined();
  });
});

/**
 * The rule that decides whether the Sponsor action is offered at all.
 *
 * It mirrors what the contract enforces — sponsorLeague reverts
 * LeagueNotSponsorable on anything but an Active league — so the panel refuses
 * before spending gas to be told no.
 */
describe("canSponsor", () => {
  it("offers a league that is on chain and still running", () => {
    expect(
      canSponsor(
        league({
          contract_league_id: 42,
          end_time: new Date(Date.now() + 3_600_000).toISOString(),
        }),
      ),
    ).toBe(true);
  });

  it("refuses a league that never reached the chain", () => {
    expect(
      canSponsor(
        league({
          contract_league_id: null,
          end_time: new Date(Date.now() + 3_600_000).toISOString(),
        }),
      ),
    ).toBe(false);
  });

  it("refuses a league that has ended", () => {
    expect(
      canSponsor(
        league({
          contract_league_id: 42,
          end_time: new Date(Date.now() - 1_000).toISOString(),
        }),
      ),
    ).toBe(false);
  });
});

describe("LeaguesPage chains", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("names each league's chain and filters by chain key on the server", async () => {
    const fetchMock = fetchRouter({
      total: 1,
      leagues: [
        league({
          chain: SOLANA_DEVNET,
          chain_name: "Solana devnet",
          deployment_id: "solana-devnet-id",
        }),
      ],
      pending_leagues: [],
    });
    vi.stubGlobal("fetch", fetchMock);
    renderLeaguesPage();

    await screen.findByText("Degen Summer '26 - #1");
    expect(screen.getByTitle("solana-devnet-id").textContent).toBe(
      "Solana devnet",
    );

    const filter = screen.getByLabelText<HTMLSelectElement>("Chain");
    await screen.findByRole("option", { name: "Solana devnet" });
    expect(
      Array.from(filter.options).map((option) => option.textContent),
    ).toEqual(["All chains", "Base", "Solana devnet"]);
    fireEvent.change(filter, { target: { value: SOLANA_DEVNET } });
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        `/api/admin/leagues?limit=50&offset=0&chain=${encodeURIComponent(SOLANA_DEVNET)}`,
        expect.anything(),
      );
    });
  });

  it("opens a one-off league on the chosen deployment", async () => {
    const fetchMock = vi
      .fn()
      .mockImplementation((input: string, init?: RequestInit) => {
        const url = String(input);
        if (url === "/api/admin/deployments") {
          return Promise.resolve(jsonResponse(200, DEPLOYMENTS_BODY));
        }
        if (url.includes("/payout-preview")) {
          return Promise.resolve(
            jsonResponse(200, {
              players: 100,
              winners: 30,
              top: [],
              last_winner: { rank: 30, bps: 210, percent: "2.1%" },
              summary: "Of 100 players, the top 30 are paid.",
            }),
          );
        }
        if (init?.method === "POST") {
          return Promise.resolve(
            jsonResponse(201, {
              league_name: "Solana Special - #1",
              opens_in: "about a minute",
              schedule_id: "33333333-3333-4333-8333-333333333333",
              deployment_id: "solana-devnet-id",
            }),
          );
        }
        return Promise.resolve(
          jsonResponse(200, { total: 0, leagues: [], pending_leagues: [] }),
        );
      });
    vi.stubGlobal("fetch", fetchMock);
    renderLeaguesPage();

    fireEvent.click(await screen.findByRole("button", { name: "New league" }));
    const dialog = screen.getByRole("dialog");
    await within(dialog).findByRole("option", { name: "Solana devnet" });
    const chain = within(dialog).getByLabelText<HTMLSelectElement>("Chain");
    expect(chain.value).toBe("evm-base");
    fireEvent.change(chain, { target: { value: "solana-devnet-id" } });
    fireEvent.change(within(dialog).getByLabelText("Name"), {
      target: { value: "Solana Special" },
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Open the league" }),
    );

    await waitFor(() => {
      const sent = fetchMock.mock.calls.some((call) => {
        const init = call[1] as RequestInit | undefined;
        return (
          String(call[0]) === "/api/admin/leagues" &&
          init?.method === "POST" &&
          JSON.parse(String(init.body)).deployment_id === "solana-devnet-id"
        );
      });
      expect(sent).toBe(true);
    });
  });
});
