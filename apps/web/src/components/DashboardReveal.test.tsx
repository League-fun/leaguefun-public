import { type League, queryKeys } from "@leaguefun/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DashboardReveal } from "./DashboardReveal";

/**
 * The dashboard's reveal is the URL: `?reveal=<id>` opens it, and closing
 * removes the parameter and keeps the rest. The sheet itself, its reads and
 * its claim are `LeagueRevealSheet`'s, which league detail shares, so it is
 * stubbed here.
 */

const authMock = vi.hoisted(() => ({ isAuthenticated: true }));
vi.mock("../host/AuthProvider", () => ({ useAuth: () => authMock }));

const sheet = vi.hoisted(() => ({
  props: null as null | { league: League; live: boolean; open: boolean },
}));
vi.mock("./LeagueRevealSheet", () => ({
  LeagueRevealSheet: (props: {
    league: League;
    live: boolean;
    open: boolean;
    onClose: () => void;
  }) => {
    sheet.props = props;
    return props.open ? (
      <button type="button" onClick={props.onClose}>
        close reveal of {props.league.name}
      </button>
    ) : null;
  },
}));

const hoursAgo = (n: number) =>
  new Date(Date.now() - n * 3_600_000).toISOString();

function finished(over: Partial<League> = {}): League {
  return {
    chain: "eip155:8453",
    chain_name: "Base",
    deployment_id: "base-deployment",
    id: "done",
    name: "Finished one",
    entry_code: null,
    enrollment_start: hoursAgo(48),
    enrollment_end: hoursAgo(47),
    start_time: hoursAgo(47),
    end_time: hoursAgo(1),
    entry_fee: 500,
    supported_coins: [],
    league_type: "scheduled",
    sponsor_amount_usdt: 0,
    super_subs: null,
    joined: true,
    revealed: false,
    participant_count: 3,
    prize_pool: "0",
    ...over,
  };
}

function SearchProbe() {
  const { search } = useLocation();
  return <output data-testid="search">{search}</output>;
}

function renderAt(url: string, leagues: League[]) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  queryClient.setQueryData(queryKeys.leagues.list(), leagues);
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[url]}>
        <DashboardReveal />
        <SearchProbe />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  sheet.props = null;
  authMock.isAuthenticated = true;
  cleanup();
});

describe("DashboardReveal", () => {
  it("opens the named league's reveal, and closing keeps the other parameters", () => {
    renderAt("/leagues?chain=base&reveal=done", [finished()]);

    expect(sheet.props?.league.id).toBe("done");
    expect(sheet.props?.open).toBe(true);
    expect(sheet.props?.live).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: /close reveal/ }));
    expect(screen.getByTestId("search").textContent).toBe("?chain=base");
    expect(screen.queryByRole("button", { name: /close reveal/ })).toBeNull();
  });

  it("keeps a closed reveal mounted, so its claim's in-flight state survives a reopen", () => {
    // `useClaim` holds the in-flight state inside the sheet. An unmount on
    // close would let a reopen send a second claim before the first confirms.
    renderAt("/leagues?reveal=done", [finished()]);
    fireEvent.click(screen.getByRole("button", { name: /close reveal/ }));

    expect(sheet.props?.league.id).toBe("done");
    expect(sheet.props?.open).toBe(false);
  });

  it("opens nothing for a league that has not finished", () => {
    renderAt("/leagues?reveal=done", [
      finished({ end_time: new Date(Date.now() + 3_600_000).toISOString() }),
    ]);
    expect(sheet.props).toBeNull();
  });

  it("opens nothing for a league the player did not join", () => {
    renderAt("/leagues?reveal=done", [finished({ joined: false })]);
    expect(sheet.props).toBeNull();
  });

  it("opens nothing signed out", () => {
    authMock.isAuthenticated = false;
    renderAt("/leagues?reveal=done", [finished()]);
    expect(sheet.props).toBeNull();
  });

  it("opens nothing for an id the list does not hold", () => {
    renderAt("/leagues?reveal=nope", [finished()]);
    expect(sheet.props).toBeNull();
  });
});
