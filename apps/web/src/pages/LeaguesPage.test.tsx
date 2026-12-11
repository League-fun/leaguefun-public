import { type League, leagueCoverUrl } from "@leaguefun/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  MemoryRouter,
  Route,
  Routes,
  useLocation,
  useNavigate,
} from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { leagueListBody, wireBody } from "../test/leagueList";
import { LeaguesPage } from "./LeaguesPage";

/**
 * Dashboard behavior, from the outside: skeleton → data → error, the
 * always-visible sections, and the money the cards actually print.
 *
 * The IA is stacked sections + scroll-to pills (Figma 120:16) — every
 * fixture below is placed in the section it lands
 * in via `groupLeagues` (core's own tests cover the grouping rules
 * directly), and a single-league fixture is enough to prove a section
 * renders because every OTHER section just shows its own EmptyState instead
 * of disappearing.
 *
 * The auth layer is mocked at the module boundary — this suite is about what
 * the page renders. The join sequence has its own (much more detailed) tests
 * in packages/core, and it does not start here at all: the card's CTA is a
 * plain `<Link>` to the draft screen, which owns the join.
 */

const loginMock = vi.hoisted(() => vi.fn());
const authMock = vi.hoisted(() => ({
  did: null as string | null,
  isAuthenticated: false,
  walletAddress: null as string | null,
  email: null as string | null,
}));

/**
 * The dashboard's reveal, stubbed to count its unmounts. Its own behavior is
 * `DashboardReveal.test.tsx`'s; here only its lifetime on this page matters.
 */
const revealLife = vi.hoisted(() => ({ mounts: 0, unmounts: 0 }));
vi.mock("../components/DashboardReveal", async () => {
  const { useEffect } = await import("react");
  return {
    DashboardReveal: () => {
      useEffect(() => {
        revealLife.mounts += 1;
        return () => {
          revealLife.unmounts += 1;
        };
      }, []);
      return null;
    },
  };
});

vi.mock("../host/AuthProvider", () => ({
  useAuth: () => ({
    ready: true,
    did: authMock.did,
    isAuthenticated: authMock.isAuthenticated,
    walletAddress: authMock.walletAddress,
    email: authMock.email,
    login: loginMock,
    logout: vi.fn(),
    host: {},
  }),
}));

/** Signs in a player. */
function signIn() {
  authMock.did = "did:privy:me";
  authMock.isAuthenticated = true;
  authMock.walletAddress = "0x00000000000000000000000000000000000000aa";
}

// A shipped build has a Privy app id; vitest's environment does not, and the
// sheet's sign-in CTA branches on it. Tested as it ships — `SignInCta.test.tsx`
// covers the unconfigured branch.
vi.mock("../env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../env")>()),
  authConfigured: true,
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
    // Default fixture is mid-enrollment — lands in the Upcoming section
    // (core's groupLeagues folds "enrolling" and "upcoming" together there).
    enrollment_start: hours(-1),
    enrollment_end: hours(1),
    start_time: hours(1),
    end_time: hours(5),
    entry_fee: 500,
    supported_coins: [
      { id: "bitcoin", symbol: "btc", image: "" },
      { id: "ethereum", symbol: "eth", image: "" },
      { id: "solana", symbol: "sol", image: "" },
      { id: "dogecoin", symbol: "doge", image: "" },
      { id: "cardano", symbol: "ada", image: "" },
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

/** Enrollment closed, match running — lands in the Active section. */
function activeLeague(overrides: Partial<League> = {}): League {
  return league({
    id: "active-1",
    enrollment_end: hours(-1),
    end_time: hours(2),
    ...overrides,
  });
}

/** Private/code-gated — lands in the Custom section regardless of phase. */
function customLeague(overrides: Partial<League> = {}): League {
  return league({
    id: "custom-1",
    league_type: "custom",
    ...overrides,
  });
}

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <LeaguesPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** Reports the path and the `leagueOverlay` state a navigation landed with. */
function DraftRouteProbe() {
  const location = useLocation();
  const overlay =
    typeof location.state === "object" &&
    location.state !== null &&
    "leagueOverlay" in location.state
      ? (location.state as { leagueOverlay: { pathname: string } })
          .leagueOverlay
      : null;
  return (
    <div data-testid="draft-route" data-overlay-pathname={overlay?.pathname}>
      on the draft screen
    </div>
  );
}

/**
 * A real `<Routes>` table (unlike `renderPage`'s bare `LeaguesPage`) so the
 * card's join link actually lands somewhere observable, `state` and all.
 */
function renderPageWithDraftRoute() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={["/leagues"]}>
        <Routes>
          <Route path="/leagues" element={<LeaguesPage />} />
          <Route path="/leagues/:id/draft" element={<DraftRouteProbe />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** Stub fetch with a leagues payload (or a failure). */
function stubLeagues(leagues: League[] | "error" | "pending") {
  if (leagues === "pending") {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {})),
    );
    return;
  }
  if (leagues === "error") {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("ECONNREFUSED (test)"))),
    );
    return;
  }
  vi.stubGlobal(
    "fetch",
    vi.fn(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(leagueListBody(leagues)),
        text: () => Promise.resolve(""),
      }),
    ),
  );
}

/** Path-aware fetch stub, for tests where `/leagues` and `/users/self` must
 * answer differently. */
function stubApi(routes: Record<string, unknown>) {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      const path = new URL(url).pathname;
      const body = wireBody(path, routes[path]);
      const found = body !== undefined;
      return Promise.resolve({
        ok: found,
        status: found ? 200 : 404,
        json: () =>
          found
            ? Promise.resolve(body)
            : Promise.reject(new Error(`no stub for ${path}`)),
        text: () => Promise.resolve(""),
      });
    }),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  loginMock.mockClear();
  authMock.did = null;
  authMock.isAuthenticated = false;
  authMock.walletAddress = null;
  authMock.email = null;
});

describe("LeaguesPage — loading and failure", () => {
  it("renders skeletons while the request is in flight", () => {
    stubLeagues("pending");
    const { container } = renderPage();

    expect(
      container.querySelectorAll('[data-slot="skeleton"]').length,
    ).toBeGreaterThan(0);
    // The real sections (and their EmptyState fallbacks) haven't rendered yet.
    expect(screen.queryByRole("region", { name: "Active leagues" })).toBeNull();
  });

  it("shows an ErrorState with a working retry when the API is down", async () => {
    stubLeagues("error");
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

  it("shows each section's own EmptyState when the API returns no leagues", async () => {
    stubLeagues([]);
    renderPage();

    expect(await screen.findByText("No leagues in progress")).toBeTruthy();
    expect(
      screen.getByText("You're not in any private leagues yet."),
    ).toBeTruthy();
    expect(screen.getByText("No leagues open right now")).toBeTruthy();
  });
});

describe("LeaguesPage — headline and hero", () => {
  it("names the page for a screen reader, with no league to promote", async () => {
    stubLeagues([]);
    renderPage();
    await screen.findByText("No leagues open right now");

    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      "Leagues",
    );
    expect(
      screen.queryByRole("region", { name: "Featured league" }),
    ).toBeNull();
  });

  it("promotes an open league in the hero, with its numbers and the way in", async () => {
    stubLeagues([league({ entry_fee: 0, sponsor_amount_usdt: 5_000 })]);
    renderPage();

    const hero = await screen.findByRole("region", { name: "Featured league" });
    expect(within(hero).getByRole("heading", { level: 2 }).textContent).toBe(
      "Degen Summer '26 - #7",
    );
    expect(within(hero).getByText("Free entry")).toBeTruthy();
    expect(within(hero).getByText("$50.00")).toBeTruthy();
    expect(
      within(hero)
        .getByRole("link", { name: "Pick your team" })
        .getAttribute("href"),
    ).toBe("/leagues/l1/draft");
  });

  it("names XP as the prize of an XP-only league in the hero, not $0", async () => {
    stubLeagues([league({ entry_fee: 0, sponsor_amount_usdt: 0 })]);
    renderPage();

    const hero = await screen.findByRole("region", { name: "Featured league" });
    expect(within(hero).getByText("Prize")).toBeTruthy();
    expect(within(hero).getByText("XP")).toBeTruthy();
    expect(
      within(hero).getByText(
        "No entry fee. Each league point you score is 1 XP. Draft before kick-off.",
      ),
    ).toBeTruthy();
    expect(within(hero).queryByText(/USDC/)).toBeNull();
  });

  it("draws no hero for a league the player already joined", async () => {
    stubLeagues([league({ joined: true })]);
    renderPage();
    await screen.findByRole("listitem");

    expect(
      screen.queryByRole("region", { name: "Featured league" }),
    ).toBeNull();
  });
});

describe("LeaguesPage — stacked sections", () => {
  it("renders Active, Custom and Upcoming simultaneously — no tab switch needed", async () => {
    stubLeagues([
      activeLeague({ name: "Live one" }),
      customLeague({ name: "Custom one" }),
      league({ id: "upcoming-1", name: "Upcoming one" }),
    ]);
    renderPage();

    // All three headings on screen at once, and every card visible without
    // clicking anything — the whole point of the "always visible" IA.
    const live = await screen.findByRole("region", { name: "Active leagues" });
    const custom = screen.getByRole("region", { name: "Custom leagues" });
    const upcoming = screen.getByRole("region", { name: "Upcoming leagues" });
    expect(within(live).getByText("Live one")).toBeTruthy();
    expect(within(custom).getByText("Custom one")).toBeTruthy();
    expect(within(upcoming).getByText("Upcoming one")).toBeTruthy();
  });

  it("stacks the sections Upcoming → Active → Custom (owner, 2026-09-01)", async () => {
    // Upcoming is at the top, matching the pill order (docs/DECISIONS.md).
    // This pins the DOM order so a revert to Figma 120:16's stacking fails.
    stubLeagues([activeLeague(), customLeague(), league({ id: "upcoming-1" })]);
    renderPage();
    await screen.findByRole("region", { name: "Active leagues" });

    // The first h2 is the hero's league name.
    const headings = screen
      .getAllByRole("heading", { level: 2 })
      .map((h) => h.textContent);
    expect(headings).toEqual([
      "Degen Summer '26 - #7",
      "Upcoming",
      "Live now",
      "Private leagues",
    ]);
  });

  it("keeps a custom league out of the Active grid even while its match is running", async () => {
    stubLeagues([
      customLeague({ enrollment_end: hours(-1), end_time: hours(2) }),
    ]);
    renderPage();
    await screen.findByRole("region", { name: "Custom leagues" });

    // Grouped by type, not phase — appears once, under Custom.
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    expect(screen.getByText("No leagues in progress")).toBeTruthy();
  });
});

describe("LeaguesPage — pill taxonomy and anchor scroll", () => {
  // Order: Upcoming SECOND (docs/DECISIONS.md). The labels are Figma's.
  it("labels the pills per the CCG mockup, each with its league count", async () => {
    stubLeagues([]);
    renderPage();
    await screen.findByText("No leagues open right now");

    const nav = screen.getByRole("navigation", {
      name: "Jump to a league section",
    });
    expect(
      within(nav)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["All leagues0", "Upcoming0", "Live0", "Private0", "Completed0"]);

    expect(screen.queryByText("Enrolling")).toBeNull();
    expect(screen.queryByText("Finished")).toBeNull();
  });

  it("scrolls to the section instead of filtering the others away", async () => {
    stubLeagues([
      activeLeague({ name: "Live one" }),
      customLeague({ name: "Custom one" }),
      league({ id: "upcoming-1", name: "Upcoming one" }),
    ]);
    renderPage();
    await screen.findAllByText("Live one");

    const scrollSpy = vi.fn();
    vi.stubGlobal("scrollTo", scrollSpy);

    const activePill = screen.getByRole("button", { name: /^Live/ });
    fireEvent.click(activePill);

    expect(scrollSpy).toHaveBeenCalledWith(
      expect.objectContaining({ behavior: "smooth" }),
    );
    expect(activePill.getAttribute("aria-current")).toBe("true");
    // Not a filter: the other sections' cards are still on the page.
    expect(screen.getAllByText("Custom one").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Upcoming one").length).toBeGreaterThan(0);
  });
});

describe("LeaguesPage — live leagues", () => {
  it("lists every live league at once, with no carousel to page through", async () => {
    stubLeagues([
      activeLeague({ id: "a1", name: "First" }),
      activeLeague({ id: "a2", name: "Second" }),
      activeLeague({ id: "a3", name: "Third" }),
    ]);
    renderPage();
    await screen.findByText("First");

    const live = screen.getByRole("region", { name: "Active leagues" });
    expect(within(live).getAllByRole("listitem")).toHaveLength(3);
    expect(screen.queryByRole("button", { name: /^Go to league/ })).toBeNull();
  });
});

describe("LeaguesPage — countdown label", () => {
  it("labels the pre-start countdown 'Starts in', matching the design", async () => {
    stubLeagues([league({ name: "Not started yet" })]);
    renderPage();

    const card = (await screen.findByRole("listitem")) as HTMLElement;
    expect(within(card).getByText(/^Starts in /)).toBeTruthy();
  });

  it("leaves the in-progress countdown as 'Ends in' — undemonstrated in the design", async () => {
    stubLeagues([activeLeague({ name: "Running now" })]);
    renderPage();

    const card = (await screen.findByRole("listitem")) as HTMLElement;
    expect(within(card).getByText("Ends in")).toBeTruthy();
  });
});

describe("LeaguesPage — custom league entry point", () => {
  it("opens the custom-league sheet from the private leagues section", async () => {
    stubLeagues([]);
    renderPage();
    await screen.findByText("You're not in any private leagues yet.");

    // Not in the page header — no ghost button up top.
    expect(screen.queryByRole("button", { name: "Custom league" })).toBeNull();

    const customSection = screen.getByRole("region", {
      name: "Custom leagues",
    });
    fireEvent.click(
      within(customSection).getByRole("button", { name: "Create league" }),
    );

    const dialog = screen.getByRole("dialog", { name: "Custom league" });
    // Signed out (this suite's auth mock), the sheet gates on sign-in — and
    // the gate signs them in HERE rather than routing to /login, which would
    // close the sheet they just opened.
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));

    expect(loginMock).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("dialog", { name: "Custom league" })).toBeTruthy();
  });
});

describe("LeaguesPage — invite code", () => {
  it("rejects a malformed code without a request", async () => {
    signIn();
    stubApi({ "/leagues": [] });
    renderPage();
    await screen.findByText("You're not in any private leagues yet.");
    const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>;
    const before = fetchMock.mock.calls.length;

    fireEvent.change(screen.getByPlaceholderText("e.g. ABCD12"), {
      target: { value: "abc" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Join" }));

    expect((await screen.findByRole("alert")).textContent).toContain(
      "4 letters followed by 2 digits",
    );
    expect(fetchMock.mock.calls.length).toBe(before);
  });

  it("looks the code up in place, and says when no league has it", async () => {
    signIn();
    stubApi({ "/leagues": [] });
    renderPage();
    await screen.findByText("You're not in any private leagues yet.");

    fireEvent.change(screen.getByPlaceholderText("e.g. ABCD12"), {
      target: { value: "abcd12" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Join" }));

    expect((await screen.findByRole("alert")).textContent).toContain(
      "No league found for this code.",
    );
    // The sheet stays shut: the form answers where the player typed.
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("sends a signed-out visitor to the sheet, which holds the sign-in", async () => {
    stubLeagues([]);
    renderPage();
    await screen.findByText("You're not in any private leagues yet.");

    fireEvent.click(screen.getByRole("button", { name: "Join" }));

    expect(screen.getByRole("dialog", { name: "Custom league" })).toBeTruthy();
  });
});

describe("LeaguesPage — data", () => {
  it("renders a league card with real money, converted from wire cents", async () => {
    // entry_fee 500 cents = $5.00; pool = 8 players x $5 net of the 5%
    // owner fee = $38.00. If the cents->atomic conversion regresses, these
    // strings are what change.
    stubLeagues([league()]);
    renderPage();

    const card = (await screen.findByRole("listitem")) as HTMLElement;
    expect(within(card).getByText("$5.00")).toBeTruthy();
    expect(within(card).getByText("$38.00")).toBeTruthy();
    expect(within(card).getByText("8 players joined")).toBeTruthy();
    expect(
      within(card).getByRole("link", { name: "Pick your team" }),
    ).toBeTruthy();
  });

  it("renders the card's three layers: cover art, uppercase title, panel", async () => {
    stubLeagues([league()]);
    renderPage();

    const card = (await screen.findByRole("listitem")) as HTMLElement;
    const cover = card.querySelector('[data-slot="league-cover"]');
    expect(cover?.getAttribute("src")).toMatch(/^\/cover\/\d+\.webp$/);
    expect(cover?.getAttribute("alt")).toBe("");

    const heading = within(card).getByRole("heading", { level: 3 });
    expect(heading.textContent).toBe("Degen Summer '26 - #7");
    expect(heading.className).toContain("uppercase");
    expect(heading.className).toContain("font-display");

    expect(within(card).getByText("Total prize")).toBeTruthy();
    expect(within(card).getByText("Players")).toBeTruthy();
    expect(within(card).getByText("Entry")).toBeTruthy();
  });

  it("wires the cover to the deterministic helper, not a random pick", async () => {
    stubLeagues([league()]);
    const { container } = renderPage();
    await screen.findByRole("listitem");

    expect(
      container
        .querySelector('[data-slot="league-cover"]')
        ?.getAttribute("src"),
    ).toBe(leagueCoverUrl("l1"));
  });

  it("badges a free league and shows its sponsored pool", async () => {
    stubLeagues([
      league({
        id: "free",
        entry_fee: 0,
        sponsor_amount_usdt: 5_000,
        participant_count: 12,
      }),
    ]);
    renderPage();

    const card = (await screen.findByRole("listitem")) as HTMLElement;
    expect(within(card).getByText("Sponsored")).toBeTruthy();
    expect(within(card).getByText("Free")).toBeTruthy();
    expect(within(card).getByText("$50.00")).toBeTruthy();
    // The CTA says "Pick your team" at every price (owner, 2026-09-03): the
    // Entry fee row above it is where "Free" is stated, and the number belongs
    // on the click that spends it — the draft screen's own CTA.
    expect(
      within(card).getByRole("link", { name: "Pick your team" }),
    ).toBeTruthy();
  });

  it("offers the team view instead of a join button once joined", async () => {
    stubLeagues([league({ joined: true })]);
    renderPage();

    const card = (await screen.findByRole("listitem")) as HTMLElement;
    expect(within(card).getByText("Joined")).toBeTruthy();
    expect(
      within(card).getByRole("link", { name: "View your team" }),
    ).toBeTruthy();
    expect(within(card).queryByRole("link", { name: /^Join/ })).toBeNull();
    expect(within(card).queryByRole("button", { name: /^Join/ })).toBeNull();
  });

  it("offers View and Claim on a league you played that has finished — no tab click needed", async () => {
    stubLeagues([
      league({
        id: "done",
        name: "Finished one",
        joined: true,
        revealed: false,
        enrollment_start: hours(-48),
        enrollment_end: hours(-47),
        start_time: hours(-47),
        end_time: hours(-1),
      }),
    ]);
    renderPage();

    expect(
      await screen.findByRole("region", { name: "Completed leagues" }),
    ).toBeTruthy();
    // Both open the winners reveal over the dashboard, not on another page.
    const view = screen.getByRole("link", {
      name: "View final standings of Finished one",
    });
    expect(view.getAttribute("href")).toMatch(/\?reveal=done$/);
    // The reward list is unknown in this test, so Claim stays live.
    expect(
      screen.getByRole("link", { name: "Claim" }).getAttribute("href"),
    ).toMatch(/\?reveal=done$/);
    expect(screen.queryByRole("link", { name: "View your team" })).toBeNull();
  });

  it("hides a finished league nobody joined — not actionable, not history", async () => {
    stubLeagues([league({ id: "done", end_time: hours(-1), joined: false })]);
    renderPage();
    await screen.findByText("No leagues open right now");

    expect(
      screen.queryByRole("region", { name: "Completed leagues" }),
    ).toBeNull();
    expect(screen.queryByRole("listitem")).toBeNull();
  });

  it("sends an in-progress league to its table, with no join action", async () => {
    stubLeagues([activeLeague()]);
    renderPage();

    // A live card links to the table. It offers no way to join.
    const card = (await screen.findByRole("listitem")) as HTMLElement;
    expect(
      within(card).getByRole("link", { name: /View leaderboard/ }),
    ).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Pick your team" })).toBeNull();
    expect(within(card).queryByRole("button", { name: /join/i })).toBeNull();
  });
});

describe("LeaguesPage — join", () => {
  it("takes ONE click from the grid to the draft screen", async () => {
    // Joining is two clicks, and this is the first: a link, not a `<Button>`
    // opening a modal whose stat card would repeat the prize, players,
    // countdown and fee the card already shows.
    stubLeagues([league()]);
    renderPageWithDraftRoute();

    const card = (await screen.findByRole("listitem")) as HTMLElement;
    fireEvent.click(within(card).getByRole("link", { name: "Pick your team" }));

    const probe = await screen.findByTestId("draft-route");
    // And it carries the overlay state, so a wide viewport draws the draft
    // over the grid instead of replacing it.
    expect(probe.dataset.overlayPathname).toBe("/leagues");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens no dialog on the way, and offers nothing to dismiss", async () => {
    stubLeagues([league()]);
    renderPage();

    const card = (await screen.findByRole("listitem")) as HTMLElement;
    expect(
      within(card)
        .getByRole("link", { name: "Pick your team" })
        .getAttribute("href"),
    ).toBe("/leagues/l1/draft");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(within(card).queryByRole("button", { name: /^Join/ })).toBeNull();
  });

  it("shows an anonymous visitor the leagues and NO sign-in banner", async () => {
    // No full-width "Sign in to join a league and track your team." strip. The
    // header's Sign in button is the one sign-in affordance on this page; the join
    // CTAs still gate themselves. Asserted by its copy rather than by a testid, so
    // a re-implementation under a different component name would still fail this.
    stubLeagues([league()]);
    renderPage();

    expect(await screen.findByRole("listitem")).toBeTruthy();
    expect(
      screen.queryByText("Sign in to join a league and track your team."),
    ).toBeNull();
    expect(screen.queryByRole("link", { name: "Sign in" })).toBeNull();
  });
});

/**
 * Which cover the browser is told to fetch first.
 *
 * The topmost league card's photo is this page's Largest Contentful Paint
 * element, and a cover shipped `loading="lazy"` is requested only after
 * layout has proved it is on screen. `LeagueCardShell` takes a `priority`
 * flag; these tests
 * pin the part that lives HERE, which is the harder half: exactly one card
 * gets it, and it is the first card of the first section that actually has
 * cards in it.
 *
 * The section order is fixed (upcoming → active → custom → completed;
 * docs/DECISIONS.md) and
 * each empty group collapses to an EmptyState rather than disappearing, so
 * "topmost card" is a derivation, not a constant. A dashboard with no live
 * league — which is every dashboard between cadences — is the case that
 * makes hardcoding "active" wrong, and it has its own test below.
 */
describe("LeaguesPage — LCP cover priority", () => {
  const covers = (container: HTMLElement) =>
    Array.from(
      container.querySelectorAll<HTMLImageElement>(
        '[data-slot="league-cover"]',
      ),
    );
  const prioritised = (container: HTMLElement) =>
    covers(container).filter(
      (img) => img.getAttribute("fetchpriority") === "high",
    );

  it("marks exactly one cover on the page, and eagerly", async () => {
    stubLeagues([activeLeague(), customLeague(), league({ id: "upcoming-1" })]);
    const { container } = renderPage();

    await screen.findByRole("region", { name: "Active leagues" });
    // Three cards and the hero, which repeats the upcoming league's cover.
    await waitFor(() => expect(covers(container).length).toBe(4));

    const first = prioritised(container);
    expect(first.length).toBe(1);
    expect(first[0]?.getAttribute("loading")).toBe("eager");

    // Every other cover stays lazy — sixteen competing high-priority hero
    // photos are slower than one, which is the whole reason this is opt-in.
    for (const img of covers(container)) {
      if (img === first[0]) continue;
      expect(img.getAttribute("loading")).toBe("lazy");
      expect(img.hasAttribute("fetchpriority")).toBe(false);
    }
  });

  it("gives it to the hero, which is the topmost image", async () => {
    // The hero promotes an open league, so its cover is the LCP element even
    // while another league is live.
    stubLeagues([activeLeague(), league({ id: "upcoming-1" })]);
    const { container } = renderPage();

    await screen.findByRole("region", { name: "Active leagues" });
    await waitFor(() => expect(prioritised(container).length).toBe(1));

    expect(prioritised(container)[0]?.getAttribute("src")).toBe(
      leagueCoverUrl("upcoming-1"),
    );
  });

  it("moves it down to the topmost card when there is no hero", async () => {
    // No upcoming league: the Upcoming section renders its EmptyState, and
    // the first real card on the page is Custom's (Active is empty too).
    // Pinning "upcoming" would leave this page's true LCP image lazy — the
    // exact defect the flag exists to fix.
    stubLeagues([customLeague()]);
    const { container } = renderPage();

    await screen.findByText("No leagues open right now");
    await waitFor(() => expect(prioritised(container).length).toBe(1));

    expect(prioritised(container)[0]?.getAttribute("src")).toBe(
      leagueCoverUrl("custom-1"),
    );
  });

  it("marks nothing when there are no leagues at all", async () => {
    stubLeagues([]);
    const { container } = renderPage();

    await screen.findByText("No leagues in progress");
    expect(covers(container).length).toBe(0);
    expect(prioritised(container).length).toBe(0);
  });
});

describe("LeaguesPage — the dashboard reveal's lifetime", () => {
  /** Closes the sheet the way `DashboardReveal` does: the parameter goes. */
  function CloseReveal() {
    const navigate = useNavigate();
    return (
      <button type="button" onClick={() => navigate("/", { replace: true })}>
        close the reveal
      </button>
    );
  }

  it("keeps the reveal mounted after a close, so a claim in flight is not forgotten", async () => {
    // The claim's in-flight state lives in the sheet. Unmounting it on close
    // would let a reopen send a second claim before the first confirms.
    revealLife.mounts = 0;
    revealLife.unmounts = 0;
    stubLeagues([]);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/?reveal=done"]}>
          <CloseReveal />
          <LeaguesPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(revealLife.mounts).toBe(1));
    fireEvent.click(screen.getByRole("button", { name: "close the reveal" }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(revealLife.unmounts).toBe(0);
  });
});
