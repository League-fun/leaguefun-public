import type { League } from "@leaguefun/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setAuthTokenSource } from "../lib/api";
import { leagueListBody } from "../test/leagueList";
import { LeaguesPage } from "./LeaguesPage";

/**
 * A returning player's first paint. The session restore holds the token for
 * over a second, so the page draws the anonymous list and waits only where
 * the answer depends on the viewer.
 */

vi.mock("../host/AuthProvider", () => ({
  useAuth: () => ({
    ready: false,
    did: "did:privy:returning",
    isAuthenticated: true,
    walletAddress: null,
    login: vi.fn(),
    logout: vi.fn(),
    host: {},
  }),
}));

const NOW = Date.now();
const hours = (n: number) => new Date(NOW + n * 3_600_000).toISOString();

function enrollingLeague(joined: boolean): League {
  return {
    chain: "eip155:8453",
    chain_name: "Base",
    deployment_id: "base-deployment",
    id: "l1",
    name: "Morning League",
    entry_code: null,
    enrollment_start: hours(-1),
    enrollment_end: hours(2),
    start_time: hours(2),
    end_time: hours(26),
    entry_fee: 500,
    supported_coins: [{ id: "bitcoin", symbol: "btc", image: "" }],
    league_type: "scheduled",
    sponsor_amount_usdt: 0,
    super_subs: null,
    joined,
    revealed: false,
    participant_count: 8,
    prize_pool: "0",
  };
}

/** The API answers by viewer: `joined` is only true with a token. */
function stubApi() {
  const fetchFn = vi.fn((input: unknown, init?: RequestInit) => {
    const url = String(input);
    const authed = Boolean(
      (init?.headers as Record<string, string> | undefined)?.Authorization,
    );
    if (!url.includes("/leagues")) {
      return Promise.resolve({
        ok: false,
        status: 404,
        json: () => Promise.reject(new Error("not this suite")),
        text: () => Promise.resolve(""),
      });
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(leagueListBody([enrollingLeague(authed)])),
      text: () => Promise.resolve(""),
    });
  });
  vi.stubGlobal("fetch", fetchFn);
  return fetchFn;
}

function renderPage() {
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <MemoryRouter>
        <LeaguesPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setAuthTokenSource(() => Promise.resolve(null));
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

describe("LeaguesPage while a session restores", () => {
  it("draws the leagues before the token exists, and holds back the join CTA", async () => {
    let releaseToken: (token: string) => void = () => {};
    const token = new Promise<string>((resolve) => {
      releaseToken = resolve;
    });
    setAuthTokenSource(() => token);
    const fetchFn = stubApi();
    renderPage();

    expect(await findCardTitle("Morning League")).toBeTruthy();
    // The anonymous list says nobody joined; that is not this player's answer.
    expect(screen.queryByText("Pick your team")).toBeNull();
    expect(screen.queryByText("View your team")).toBeNull();
    // Only anonymous reads have left; the viewer's list waits for the token.
    for (const [, init] of fetchFn.mock.calls) {
      expect(
        (init?.headers as Record<string, string> | undefined)?.Authorization,
      ).toBeUndefined();
    }

    await act(async () => releaseToken("jwt-restored"));

    expect(await screen.findByText("View your team")).toBeTruthy();
    expect(screen.queryByText("Pick your team")).toBeNull();
  });
});
