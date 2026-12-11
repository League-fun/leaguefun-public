import type { League } from "@leaguefun/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_TITLE } from "../../edge/pageMeta";
import { PageTitle } from "./PageTitle";

/**
 * The client half of the Open Graph work: the tab title on every navigation
 * AFTER the first document.
 *
 * The edge (and `vite/pageMeta.ts` locally) rewrites the `<title>` of the HTML
 * a browser is handed. Every route change after that is a client-side
 * transition no server sees, so without this component the tab keeps the first
 * URL's title for the whole session — which is what mislabels the history
 * entries and names every bookmark after the wrong page.
 *
 * Nothing here re-tests the COPY: that lives in `edge/pageMeta.test.ts`,
 * against the same table. What is tested here is the wiring — that a route
 * change reaches `document.title`, and that a league's own name gets there
 * once the query the page already made resolves.
 */

const LEAGUE_ID = "11111111-1111-4111-8111-111111111111";

const league: League = {
  chain: "eip155:8453",
  chain_name: "Base",
  deployment_id: "base-deployment",
  id: LEAGUE_ID,
  name: "Crypto Clash",
  entry_code: null,
  enrollment_start: "2026-01-01T00:00:00.000Z",
  enrollment_end: "2026-01-03T00:00:00.000Z",
  start_time: "2026-01-03T00:00:00.000Z",
  end_time: "2026-01-10T00:00:00.000Z",
  entry_fee: 500,
  supported_coins: [],
  league_type: "scheduled",
  sponsor_amount_usdt: 0,
  super_subs: null,
  joined: false,
  revealed: false,
  participant_count: 10,
  prize_pool: "0",
};

/** Path-matching fetch stub, the shape every page suite here uses. */
function stubApi(routes: Record<string, unknown>) {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      const body = routes[new URL(url).pathname];
      const found = body !== undefined;
      return Promise.resolve({
        ok: found,
        status: found ? 200 : 404,
        json: () =>
          found ? Promise.resolve(body) : Promise.reject(new Error("no stub")),
        text: () => Promise.resolve(""),
      });
    }),
  );
}

function renderAt(pathname: string) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const router = createMemoryRouter([{ path: "*", element: <PageTitle /> }], {
    initialEntries: [pathname],
  });
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  document.title = "";
});

describe("PageTitle", () => {
  it("titles a static route from the shared table", async () => {
    renderAt("/leaderboard");

    await waitFor(() =>
      expect(document.title).toBe("Leaderboard — League.fun"),
    );
  });

  it("names the league once its query resolves", async () => {
    // The same key `LeagueDetailPage` mounts, so on a real navigation this is
    // a cache read rather than a second request.
    stubApi({ [`/leagues/${LEAGUE_ID}`]: league });
    renderAt(`/leagues/${LEAGUE_ID}`);

    // Synchronously after mount — no await — the fallback card's title is
    // what shows, which is right, and is the same string the edge serves when
    // the API cannot answer. A `waitFor` here would be a race with the very
    // resolution the next assertion is waiting for.
    expect(document.title).toBe("League — League.fun");
    await waitFor(() =>
      expect(document.title).toBe("Crypto Clash — League.fun"),
    );
  });

  it("gives an unmatched path the homepage card's title", async () => {
    // A non-UUID id is never fetched — `matchPageRoute` returns null for it,
    // the SPA redirects it, and the tab says what the static shell says.
    renderAt("/leagues/not-a-uuid");

    await waitFor(() => expect(document.title).toBe(DEFAULT_TITLE));
  });
});
