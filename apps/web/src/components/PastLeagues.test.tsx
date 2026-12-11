import type { League } from "@leaguefun/core";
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
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PROFILE_ORIGIN_STATE } from "../lib/leagueOrigin";
import type { PnlCardViewer } from "../lib/pnlCard";
import { wireBody } from "../test/leagueList";
import { PastLeagues } from "./PastLeagues";

/**
 * The profile's past-league history (Figma 1055:792).
 *
 * Three things carry the section: only finished leagues this player joined are
 * listed, each card reads its own placement and roster, and the list stays
 * navigable — search and a pager — once a player has a season behind them.
 */

const ME = "did:privy:me";

const VIEWER: PnlCardViewer = {
  username: "player_one",
  avatarUrl: null,
  badgeTier: null,
};

/**
 * An end_time that will not arrive.
 *
 * These fixtures are compared against the real clock, so a plausible-looking
 * date stops meaning "active" on the day it passes, turning a green suite red
 * with no source change.
 */
const STILL_RUNNING = "2099-01-01T00:00:00Z";

function league(overrides: Partial<League> = {}): League {
  return {
    chain: "eip155:8453",
    chain_name: "Base",
    deployment_id: "base-deployment",
    id: "l1",
    name: "Degen Summer '26 - #7",
    entry_code: null,
    enrollment_start: "2026-08-01T00:00:00Z",
    enrollment_end: "2026-08-02T00:00:00Z",
    start_time: "2026-08-02T00:00:00Z",
    end_time: "2026-08-09T00:00:00Z",
    entry_fee: 500,
    supported_coins: [],
    league_type: "scheduled",
    sponsor_amount_usdt: 0,
    super_subs: null,
    joined: true,
    revealed: false,
    participant_count: 8,
    prize_pool: "0",
    ...overrides,
  };
}

function coin(id: string, symbol: string) {
  return { id, symbol, image: "" };
}

function standingsRow(overrides: Record<string, unknown> = {}) {
  return {
    id: ME,
    username: "player_one",
    captain: "bitcoin",
    players: ["ethereum"],
    lp: 7.5,
    rank: 2,
    expected_payout_usdt: "10000000",
    expected_payout_usdt_decimal: "10.00",
    ...overrides,
  };
}

/** Route-aware fetch stub that records calls (method + parsed body). */
function stubApi(routes: Record<string, unknown>) {
  const calls: { url: string; method: string; body: unknown }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? "GET";
      const path = new URL(url).pathname;
      calls.push({
        url: path,
        method,
        body: init?.body ? JSON.parse(init.body) : undefined,
      });
      const body = wireBody(path, routes[`${method} ${path}`] ?? routes[path]);
      if (body === undefined) {
        return Promise.resolve({
          ok: false,
          status: 404,
          json: () =>
            Promise.resolve({ error: `no stub for ${method} ${path}` }),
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
  return calls;
}

/** An empty board for every id, so no card 404s. */
function quietLeagueRoutes(ids: string[]): Record<string, unknown> {
  const routes: Record<string, unknown> = {};
  for (const id of ids) {
    routes[`/leagues/${id}/leaderboard`] = [];
  }
  return routes;
}

/**
 * A runtime whose default locale is not English. A container's ICU default is
 * not guaranteed to be en-US, and a date formatted without an explicit locale
 * follows it — so this is what an English assertion has to survive.
 */
function stubForeignDefaultLocale() {
  const Real = Intl.DateTimeFormat;
  function ForeignDefault(
    locale?: string | string[],
    options?: Intl.DateTimeFormatOptions,
  ) {
    return new Real(locale ?? "fr-FR", options);
  }
  vi.stubGlobal(
    "Intl",
    Object.create(Intl, { DateTimeFormat: { value: ForeignDefault } }),
  );
}

/** Stands in for the league page and shows the state the link handed it. */
function LeagueProbe() {
  return <p data-testid="origin">{JSON.stringify(useLocation().state)}</p>;
}

function renderSection(did: string | null = ME) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <MemoryRouter initialEntries={["/profile"]}>
          <Routes>
            <Route
              path="/profile"
              element={
                <PastLeagues did={did} viewer={VIEWER} nowMs={Date.now()} />
              }
            />
            <Route path="/leagues/:id" element={<LeagueProbe />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("PastLeagues — which leagues appear", () => {
  it("lists finished joined leagues only", async () => {
    stubApi({
      "/leagues": [
        league({ id: "done", name: "Finished League" }),
        // Joined, but still running — it belongs to "Active teams".
        league({
          id: "running",
          name: "Running League",
          end_time: STILL_RUNNING,
        }),
        // Finished, but never joined — someone else's history.
        league({ id: "other", name: "Other League", joined: false }),
      ],
      ...quietLeagueRoutes(["done"]),
    });
    renderSection();

    expect(await screen.findByText("Finished League")).toBeTruthy();
    expect(screen.queryByText("Running League")).toBeNull();
    expect(screen.queryByText("Other League")).toBeNull();
  });
});

describe("PastLeagues — one card", () => {
  it("names XP as the prize of a finished XP-only league, not $0.00", async () => {
    stubApi({
      "/leagues": [league({ entry_fee: 0, sponsor_amount_usdt: 0 })],
      "/leagues/l1/leaderboard": [standingsRow({ expected_payout_usdt: "0" })],
    });
    renderSection();

    const card = (await screen.findByText("Degen Summer '26 - #7")).closest(
      "article",
    ) as HTMLElement;
    // The figure waits on the standings, as the other one does.
    expect(await within(card).findByText("XP")).toBeTruthy();
    expect(within(card).getByText("Prize")).toBeTruthy();
    expect(within(card).queryByText("Total prize")).toBeNull();
    expect(within(card).queryByText("$0.00")).toBeNull();
  });

  it("names the month, the players, the rank, the two figures and the team", async () => {
    const calls = stubApi({
      "/leagues": [
        league({
          supported_coins: [
            coin("bitcoin", "btc"),
            coin("ethereum", "eth"),
            coin("solana", "sol"),
            coin("dogecoin", "doge"),
            coin("cardano", "ada"),
          ],
        }),
      ],
      "/leagues/l1/leaderboard": [
        standingsRow({
          players: ["ethereum", "solana", "dogecoin", "cardano"],
          // Sub-cent dust is cut, as the claim cuts it.
          expected_payout_usdt: "4749525",
        }),
      ],
    });
    renderSection();

    const card = (await screen.findByText("Degen Summer '26 - #7")).closest(
      "article",
    ) as HTMLElement;

    expect(within(card).getByText("August 2026 | 8 Players")).toBeTruthy();
    // The name is the way into the league.
    expect(
      within(card)
        .getByRole("link", { name: "Degen Summer '26 - #7" })
        .getAttribute("href"),
    ).toBe("/leagues/l1");

    expect(await within(card).findByText("#2")).toBeTruthy();
    expect(within(card).getByText("League points earned")).toBeTruthy();
    expect(within(card).getByText("+7.50 LP")).toBeTruthy();
    expect(within(card).getByText("Total prize")).toBeTruthy();
    expect(within(card).getByText("$4.74")).toBeTruthy();

    // The circles are decorative, so the roster is asserted through the text
    // a screen reader gets — captain first, tickers from the league's own
    // supported coins.
    expect(within(card).getByText("Captain BTC")).toBeTruthy();
    expect(within(card).getByText("Player ETH")).toBeTruthy();
    expect(within(card).getByText("Player ADA")).toBeTruthy();
    expect(within(card).queryByText("Empty slot")).toBeNull();
    // The lineup is the standings row's own; no second read per card.
    expect(calls.some((call) => call.url.endsWith("/teams/me"))).toBe(false);
  });

  it("names the month in English whatever the runtime's locale is", async () => {
    stubForeignDefaultLocale();
    stubApi({ "/leagues": [league()], "/leagues/l1/leaderboard": [] });
    renderSection();

    // The line around the date is English, so the date is too. Left to the
    // runtime this reads "août 2026" on a container with a French default.
    expect(await screen.findByText("August 2026 | 8 Players")).toBeTruthy();
  });

  it("shows dashes, empty slots and no Share without a standings row", async () => {
    stubApi({
      "/leagues": [league({ supported_coins: [coin("bitcoin", "btc")] })],
      // Somebody else's board: this player has no row on it.
      "/leagues/l1/leaderboard": [standingsRow({ id: "did:privy:someone" })],
    });
    renderSection();

    const card = (await screen.findByText("Degen Summer '26 - #7")).closest(
      "article",
    ) as HTMLElement;

    // Rank, points and prize: three figures with nothing behind them.
    await waitFor(() => expect(within(card).getAllByText("—")).toHaveLength(3));
    // No row, no lineup: all five slots open.
    expect(within(card).getAllByText("Empty slot")).toHaveLength(5);
    expect(within(card).queryByRole("button", { name: /Share/ })).toBeNull();
  });

  it("reads a board only once the card reaches the screen", async () => {
    // A stub observer that fires when the test says so. jsdom has none, and
    // without one every card counts as on screen.
    let sighting: ((entries: { isIntersecting: boolean }[]) => void) | null =
      null;
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(cb: (entries: { isIntersecting: boolean }[]) => void) {
          sighting = cb;
        }
        observe() {}
        disconnect() {}
      },
    );
    const calls = stubApi({
      "/leagues": [league()],
      "/leagues/l1/leaderboard": [standingsRow()],
    });
    renderSection();

    const card = (await screen.findByText("Degen Summer '26 - #7")).closest(
      "article",
    ) as HTMLElement;
    // Off screen: the placeholders, and no read.
    expect(within(card).queryByText("+7.50 LP")).toBeNull();
    expect(calls.some((call) => call.url.endsWith("/leaderboard"))).toBe(false);

    act(() => sighting?.([{ isIntersecting: true }]));
    expect(await within(card).findByText("+7.50 LP")).toBeTruthy();
    expect(calls.some((call) => call.url.endsWith("/leaderboard"))).toBe(true);
  });

  it("reads no board without a DID: there is no row to find", async () => {
    const calls = stubApi({ "/leagues": [league()] });
    renderSection(null);

    const card = (await screen.findByText("Degen Summer '26 - #7")).closest(
      "article",
    ) as HTMLElement;
    await waitFor(() =>
      expect(calls.some((call) => call.url === "/leagues")).toBe(true),
    );
    expect(calls.some((call) => call.url.endsWith("/leaderboard"))).toBe(false);

    // A disabled query reports `isPending` forever, so the card has to settle
    // on "no row" — the same state a board without this player produces.
    expect(within(card).getAllByText("—")).toHaveLength(3);
    expect(within(card).getAllByText("Empty slot")).toHaveLength(5);
    expect(card.querySelector('[aria-busy="true"]')).toBeNull();
    expect(within(card).queryByRole("button", { name: /Share/ })).toBeNull();
  });

  it("says a league's result could not load, with a retry, rather than showing an empty roster", async () => {
    // No team or board route: both reads fail. The card must not fall back
    // to the "not on this board" placeholders.
    stubApi({ "/leagues": [league()] });
    renderSection();

    const card = (await screen.findByText("Degen Summer '26 - #7")).closest(
      "article",
    ) as HTMLElement;
    expect(
      await within(card).findByText("Couldn't load this league's result."),
    ).toBeTruthy();
    expect(within(card).getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(within(card).queryByText("Empty slot")).toBeNull();
    expect(within(card).queryByText("—")).toBeNull();
  });

  it("opens the PnL card from Share", async () => {
    stubApi({
      "/leagues": [league()],
      "/leagues/l1/leaderboard": [standingsRow()],
    });
    renderSection();

    fireEvent.click(await screen.findByRole("button", { name: /Share/ }));

    expect(
      await screen.findByRole("dialog", { name: "Share your results" }),
    ).toBeTruthy();
  });
});

describe("PastLeagues — finding one", () => {
  it("filters by name, and says when nothing matches", async () => {
    stubApi({
      "/leagues": [
        league({ id: "a", name: "Degen Summer" }),
        league({ id: "b", name: "Winter Cup" }),
      ],
      ...quietLeagueRoutes(["a", "b"]),
    });
    renderSection();

    const field = await screen.findByLabelText("Search by league name");
    expect(screen.getByText("Winter Cup")).toBeTruthy();

    // Case-insensitive, and a partial name is enough.
    fireEvent.change(field, { target: { value: "winter" } });
    expect(screen.getByText("Winter Cup")).toBeTruthy();
    expect(screen.queryByText("Degen Summer")).toBeNull();

    fireEvent.change(field, { target: { value: "nothing like it" } });
    expect(screen.getByText("No league matches that name.")).toBeTruthy();
    // The field stays, or there is no way back to the list.
    expect(screen.getByLabelText("Search by league name")).toBeTruthy();
  });

  it("pages at five, and page 2 carries the rest", async () => {
    const ids = ["l1", "l2", "l3", "l4", "l5", "l6", "l7"];
    stubApi({
      "/leagues": ids.map((id, index) =>
        league({
          id,
          name: `League ${index + 1}`,
          // Newest first, so League 1 is the most recent.
          end_time: `2026-0${8 - index}-09T00:00:00Z`,
        }),
      ),
      ...quietLeagueRoutes(ids),
    });
    renderSection();

    expect(await screen.findByText("League 1")).toBeTruthy();
    expect(screen.getByText("League 5")).toBeTruthy();
    expect(screen.queryByText("League 6")).toBeNull();

    const pager = screen.getByRole("navigation", {
      name: "Past leagues pages",
    });
    fireEvent.click(within(pager).getByRole("button", { name: "Page 2" }));

    expect(await screen.findByText("League 6")).toBeTruthy();
    expect(screen.getByText("League 7")).toBeTruthy();
    expect(screen.queryByText("League 1")).toBeNull();

    // A new search starts on page 1 of ITS list: from page 2, a name on
    // page 1 of the unfiltered list is found without a stale page in between.
    fireEvent.change(screen.getByLabelText("Search by league name"), {
      target: { value: "League 1" },
    });
    expect(await screen.findByText("League 1")).toBeTruthy();
    expect(screen.queryByText("League 6")).toBeNull();
  });

  it("keys the page to the filtered list, not to the typed text", async () => {
    const ids = ["l1", "l2", "l3", "l4", "l5", "l6", "l7"];
    stubApi({
      "/leagues": ids.map((id, index) =>
        league({
          id,
          name: `League ${index + 1}`,
          end_time: `2026-0${8 - index}-09T00:00:00Z`,
        }),
      ),
      ...quietLeagueRoutes(ids),
    });
    renderSection();

    await screen.findByText("League 1");
    const field = screen.getByLabelText("Search by league name");
    const goToPage2 = () =>
      fireEvent.click(
        within(
          screen.getByRole("navigation", { name: "Past leagues pages" }),
        ).getByRole("button", { name: "Page 2" }),
      );

    goToPage2();
    expect(await screen.findByText("League 6")).toBeTruthy();

    // Search, then clear it: page 2 counted the filtered list, so the reader
    // lands on page 1 of the full one rather than back where they were.
    fireEvent.change(field, { target: { value: "League 6" } });
    fireEvent.change(field, { target: { value: "" } });
    expect(await screen.findByText("League 1")).toBeTruthy();
    expect(screen.queryByText("League 6")).toBeNull();

    // Every league matches "league", so this pager runs over seven cards.
    fireEvent.change(field, { target: { value: "league" } });
    goToPage2();
    expect(await screen.findByText("League 6")).toBeTruthy();

    // A trailing space filters nothing out. The list did not move, so the
    // page must not move either.
    fireEvent.change(field, { target: { value: "League " } });
    expect(await screen.findByText("League 6")).toBeTruthy();
    expect(screen.queryByText("League 1")).toBeNull();
  });

  it("draws no pager for a single page", async () => {
    stubApi({ "/leagues": [league()], ...quietLeagueRoutes(["l1"]) });
    renderSection();

    await screen.findByText("Degen Summer '26 - #7");
    expect(
      screen.queryByRole("navigation", { name: "Past leagues pages" }),
    ).toBeNull();
  });
});

describe("PastLeagues — nothing to show", () => {
  it("says so when no league has finished", async () => {
    stubApi({
      "/leagues": [league({ end_time: STILL_RUNNING })],
    });
    renderSection();

    expect(await screen.findByText("No finished leagues yet")).toBeTruthy();
    expect(
      screen.getByText("Play a league to the end and it shows up here."),
    ).toBeTruthy();
    // Nothing to search through, so no field.
    expect(screen.queryByLabelText("Search by league name")).toBeNull();
  });

  it("offers a retry when the list fails", async () => {
    stubApi({});
    renderSection();

    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });
});

describe("PastLeagues — the way back from a league", () => {
  it("tells the league page it was opened from the profile", async () => {
    stubApi({ "/leagues": [league()], "/leagues/l1/leaderboard": [] });
    renderSection();

    fireEvent.click(
      await screen.findByRole("link", { name: "Degen Summer '26 - #7" }),
    );

    expect((await screen.findByTestId("origin")).textContent).toBe(
      JSON.stringify(PROFILE_ORIGIN_STATE),
    );
  });
});
