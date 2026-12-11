import type { ChainInfo, League } from "@leaguefun/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { wireBody } from "../test/leagueList";
import { LeaguesPage } from "./LeaguesPage";

/**
 * Every chain together, each card badged, with a checkbox per chain
 * (DECISIONS 2026-10-14, all leagues #1); a URL that names a chain shows that
 * chain and no filter (2026-09-23 #15).
 */

vi.mock("../host/AuthProvider", () => ({
  useAuth: () => ({
    ready: true,
    did: null,
    isAuthenticated: false,
    walletAddress: null,
    email: null,
    login: vi.fn(),
    logout: vi.fn(),
    host: {},
  }),
}));

const SOLANA_KEY = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const NOW = Date.now();
const hours = (n: number) => new Date(NOW + n * 3_600_000).toISOString();

const CHAINS: ChainInfo[] = [
  {
    key: "eip155:8453",
    name: "Base",
    encoding: "evm",
    deployment_id: "lfd1_base",
    explorer_tx: "",
    explorer_address: "",
    payment_token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    token_decimals: 6,
  },
  {
    key: SOLANA_KEY,
    name: "Solana",
    encoding: "solana",
    deployment_id: "lfd1_solana",
    explorer_tx: "",
    explorer_address: "",
    payment_token: "Mint",
    token_decimals: 6,
    lookup_tables: [],
  },
];

function league(overrides: Partial<League>): League {
  return {
    chain: "eip155:8453",
    chain_name: "Base",
    deployment_id: "lfd1_base",
    id: "l1",
    name: "Base Cup",
    entry_code: null,
    enrollment_start: hours(-1),
    enrollment_end: hours(1),
    start_time: hours(1),
    end_time: hours(5),
    entry_fee: 500,
    supported_coins: [],
    league_type: "scheduled",
    sponsor_amount_usdt: 0,
    super_subs: null,
    joined: false,
    revealed: false,
    participant_count: 3,
    prize_pool: "0",
    ...overrides,
  };
}

const LEAGUES = [
  league({}),
  league({
    id: "l2",
    name: "Solana Cup",
    chain: SOLANA_KEY,
    chain_name: "Solana",
    deployment_id: "lfd1_solana",
  }),
];

function stubApi() {
  const routes: Record<string, unknown> = {
    "/leagues": LEAGUES,
    "/chains": CHAINS,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      const path = new URL(url).pathname;
      const body = wireBody(path, routes[path]);
      return Promise.resolve({
        ok: body !== undefined,
        status: body === undefined ? 404 : 200,
        json: () => Promise.resolve(body ?? {}),
        text: () => Promise.resolve(""),
      });
    }),
  );
}

function renderAt(path: string) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[path]}>
        <LeaguesPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  window.sessionStorage.clear();
  stubApi();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** A league's name on its CARD. The hero repeats one league's name. */
function queryCardTitle(name: string): HTMLElement | null {
  return (
    screen
      .queryAllByText(name)
      .find((el) => el.closest("li[data-league-id]")) ?? null
  );
}

function cardTitle(name: string): HTMLElement {
  const title = queryCardTitle(name);
  if (!title) throw new Error(`no league card named ${name}`);
  return title;
}

async function findCardTitle(name: string): Promise<HTMLElement> {
  await screen.findAllByText(name);
  return cardTitle(name);
}

describe("LeaguesPage — chains", () => {
  it("lists every chain together, each card badged with its chain", async () => {
    renderAt("/leagues");
    const base = await findCardTitle("Base Cup");
    const solana = cardTitle("Solana Cup");
    expect(
      within(base.closest("li") as HTMLElement).getByText("Base"),
    ).toBeTruthy();
    expect(
      within(solana.closest("li") as HTMLElement).getByText("Solana"),
    ).toBeTruthy();
  });

  it("filters the list to the checked chains, Solana first", async () => {
    renderAt("/leagues");
    await findCardTitle("Solana Cup");
    const filter = screen.getByRole("group", { name: "Show leagues on" });
    const boxes = within(filter).getAllByRole("checkbox");
    expect(boxes.map((box) => box.closest("label")?.textContent)).toEqual([
      "Solana",
      "Base",
    ]);
    fireEvent.click(within(filter).getByRole("checkbox", { name: "Solana" }));
    expect(queryCardTitle("Base Cup")).toBeNull();
    expect(cardTitle("Solana Cup")).toBeTruthy();
    fireEvent.click(within(filter).getByRole("checkbox", { name: "Base" }));
    expect(cardTitle("Base Cup")).toBeTruthy();
    fireEvent.click(within(filter).getByRole("checkbox", { name: "Solana" }));
    fireEvent.click(within(filter).getByRole("checkbox", { name: "Base" }));
    expect(cardTitle("Base Cup")).toBeTruthy();
    expect(cardTitle("Solana Cup")).toBeTruthy();
  });

  it("keeps a joined league in view whatever is checked", async () => {
    LEAGUES.push(league({ id: "l3", name: "My Base Cup", joined: true }));
    try {
      renderAt("/leagues");
      await findCardTitle("My Base Cup");
      const filter = screen.getByRole("group", { name: "Show leagues on" });
      fireEvent.click(within(filter).getByRole("checkbox", { name: "Solana" }));
      expect(queryCardTitle("Base Cup")).toBeNull();
      expect(cardTitle("My Base Cup")).toBeTruthy();
    } finally {
      LEAGUES.pop();
    }
  });

  it("draws the chain logo beside every chain name", async () => {
    renderAt("/leagues");
    const solana = await findCardTitle("Solana Cup");
    const card = solana.closest("li") as HTMLElement;
    expect(card.querySelector('[data-chain-logo="solana"]')).not.toBeNull();
    const filter = screen.getByRole("group", { name: "Show leagues on" });
    expect(filter.querySelectorAll("[data-chain-logo]")).toHaveLength(2);
  });

  it("shows the chain the URL names, with no filter and no badge", async () => {
    renderAt(`/leagues?chain=${SOLANA_KEY}`);
    const solana = await findCardTitle("Solana Cup");
    expect(queryCardTitle("Base Cup")).toBeNull();
    expect(screen.queryByRole("group", { name: "Show leagues on" })).toBeNull();
    expect(
      within(solana.closest("li") as HTMLElement).queryByText("Solana"),
    ).toBeNull();
  });

  it("draws no chain on a live card or a completed row when the URL names a chain", async () => {
    const solana = {
      chain: SOLANA_KEY,
      chain_name: "Solana",
      deployment_id: "lfd1_solana",
      joined: true,
    };
    LEAGUES.push(
      league({
        ...solana,
        id: "l-live",
        name: "Live Solana Cup",
        enrollment_start: hours(-4),
        enrollment_end: hours(-2),
        start_time: hours(-2),
        end_time: hours(2),
      }),
      league({
        ...solana,
        id: "l-done",
        name: "Done Solana Cup",
        enrollment_start: hours(-9),
        enrollment_end: hours(-7),
        start_time: hours(-7),
        end_time: hours(-3),
      }),
    );
    try {
      renderAt(`/leagues?chain=${SOLANA_KEY}`);
      await screen.findByText("Live Solana Cup");
      await screen.findByText("Done Solana Cup");
      expect(document.querySelector("[data-chain-logo]")).toBeNull();
    } finally {
      LEAGUES.splice(-2, 2);
    }
  });
});
