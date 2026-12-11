import {
  type League,
  type Reward,
  revealLeagueMutation,
} from "@leaguefun/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiClient } from "../lib/api";
import { leagueListBody } from "../test/leagueList";
import { LeaguesPage } from "./LeaguesPage";

/**
 * The Completed section's hide rule, from the outside.
 *
 * A finished league leaves the dashboard once the API reports it revealed, and
 * stays while its prize is unclaimed. The second half is the money half: the
 * grid is where a claim button sits next to the league it belongs to.
 *
 * Signed in, unlike `LeaguesPage.test.tsx` — the rule needs a reward list to
 * except from it.
 */

const DID = "did:privy:winner";

vi.mock("../host/AuthProvider", () => ({
  useAuth: () => ({
    ready: true,
    did: DID,
    isAuthenticated: true,
    walletAddress: null,
    login: vi.fn(),
    logout: vi.fn(),
    host: {},
  }),
}));

const NOW = Date.now();
const hours = (n: number) => new Date(NOW + n * 3_600_000).toISOString();

/** Finished, and this player was in it — the only leagues Completed holds. */
function playedLeague(id: string, name: string, revealed = false): League {
  return {
    chain: "eip155:8453",
    chain_name: "Base",
    deployment_id: "base-deployment",
    id,
    name,
    entry_code: null,
    enrollment_start: hours(-9),
    enrollment_end: hours(-8),
    start_time: hours(-8),
    end_time: hours(-1),
    entry_fee: 500,
    supported_coins: [{ id: "bitcoin", symbol: "btc", image: "" }],
    league_type: "scheduled",
    sponsor_amount_usdt: 0,
    super_subs: null,
    joined: true,
    revealed,
    participant_count: 8,
    prize_pool: "0",
  };
}

function reward(leagueId: string, claimed: boolean): Reward {
  return {
    league_id: leagueId,
    user_id: DID,
    wallet_address: "0x0000000000000000000000000000000000000001",
    amount_bps: 5000,
    amount_usdt: "12500000",
    amount_usdt_decimal: "12.5",
    claimed,
    claimed_at: claimed ? hours(-0.5) : null,
    claimed_tx_hash: claimed ? "0xabc" : null,
  };
}

/** Routes by path, because this page now reads three endpoints. */
function stubApi(leagues: League[], rewards: Reward[] | "pending" | "failed") {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: unknown) => {
      const url = String(input);
      const isRewards = url.includes("/users/self/rewards");
      if (isRewards && rewards === "failed") {
        return Promise.reject(new Error("ECONNREFUSED (test)"));
      }
      // The greeting's own profile read. Not this suite's subject — a 404
      // is exactly what a signed-in account with no profile row yet gets —
      // and it must not answer with the leagues array below, which
      // `displayIdentity` cannot read a username off.
      if (!isRewards && url.includes("/users/self")) {
        return Promise.resolve({
          ok: false,
          status: 404,
          json: () => Promise.reject(new Error("no profile")),
          text: () => Promise.resolve(""),
        });
      }
      // Each completed card reads its own standings. Nobody is ranked here,
      // so no card paints a position and none records a reveal.
      const body = isRewards
        ? rewards
        : url.includes("/leaderboard")
          ? []
          : leagueListBody(leagues);
      if (body === "pending") return new Promise(() => {});
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(body),
        text: () => Promise.resolve(""),
      });
    }),
  );
}

function renderPage(
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  }),
) {
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <LeaguesPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return queryClient;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("LeaguesPage — completed leagues", () => {
  it("shows a finished league the player has not revealed", async () => {
    stubApi([playedLeague("l1", "Unrevealed League")], []);
    renderPage();

    expect(await screen.findByText("Unrevealed League")).toBeTruthy();
  });

  it("hides it once revealed and its prize is claimed", async () => {
    stubApi(
      [playedLeague("l1", "Revealed League", true)],
      [reward("l1", true)],
    );
    renderPage();

    // The section itself goes with the last card in it.
    await waitFor(() => {
      expect(screen.queryByLabelText("Completed leagues")).toBeNull();
    });
    expect(screen.queryByText("Revealed League")).toBeNull();
  });

  it("keeps a revealed league while its prize is unclaimed", async () => {
    stubApi([playedLeague("l1", "Owed League", true)], [reward("l1", false)]);
    renderPage();

    expect(await screen.findByText("Owed League")).toBeTruthy();
  });

  it("holds the completed section while the reward list is still loading", async () => {
    // A fetch in flight is not an answer. Showing the unfiltered list first
    // flashes cards that the rule is about to remove.
    stubApi([playedLeague("l1", "Unknown Prize League", true)], "pending");
    renderPage();

    expect(await screen.findByLabelText("Completed leagues")).toBeTruthy();
    expect(screen.queryByText("Unknown Prize League")).toBeNull();
  });

  it("hides nothing once the reward list has failed", async () => {
    // Failed is unknown, and an unknown list hides nothing: hiding on it is
    // how a revealed card takes an unclaimed prize off the screen with it.
    stubApi([playedLeague("l1", "Failed Rewards League", true)], "failed");
    renderPage();

    expect(await screen.findByText("Failed Rewards League")).toBeTruthy();
  });

  it("hides one revealed league without touching another", async () => {
    stubApi(
      [
        playedLeague("l1", "Seen League", true),
        playedLeague("l2", "Unseen League"),
      ],
      [reward("l1", true)],
    );
    renderPage();

    expect(await screen.findByText("Unseen League")).toBeTruthy();
    expect(screen.queryByText("Seen League")).toBeNull();
  });

  it("keeps a card on screen when its reveal lands, and drops it on the next visit", async () => {
    // The card's own position is the reveal (docs/DECISIONS.md, 2026-12-01),
    // so a reveal can land while the player is reading this grid. The card
    // must not vanish under them. The next mount reads the cache write.
    stubApi([playedLeague("l1", "Live Hide League")], [reward("l1", true)]);
    const queryClient = renderPage();

    expect(await screen.findByText("Live Hide League")).toBeTruthy();
    act(() => {
      revealLeagueMutation(apiClient, "l1", queryClient).onSuccess();
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByText("Live Hide League")).toBeTruthy();

    cleanup();
    renderPage(queryClient);
    await screen.findByRole("heading", { name: "Leagues" });
    await waitFor(() => {
      expect(screen.queryByText("Live Hide League")).toBeNull();
    });
  });
});
