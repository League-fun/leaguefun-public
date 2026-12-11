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
import {
  createMemoryRouter,
  type InitialEntry,
  RouterProvider,
} from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppRoutes } from "./AppRoutes";
import { OVERLAY_SESSION } from "./lib/overlayPresentation";
import { wireBody } from "./test/leagueList";
import { type MatchMediaStub, stubMatchMedia } from "./test/matchMedia";

/**
 * Two presentations of one route table.
 *
 * On a wide viewport the DRAFT screen opened FROM the grid is drawn over the
 * grid. On a phone, and for every link that arrives from outside (a share, a
 * bookmark, a reload), it is the routed page.
 *
 * League detail is never a layer (owner, 2026-09-01): it is a full page under
 * the app header whose
 * only way out is "← Back to your Leagues". The first describe block keeps it
 * that way.
 *
 * These render the REAL pages through the REAL router, because what is worth
 * proving is that they are the same components either way.
 */

// The shell's mini-app notice needs a <HostProvider>, which has nothing to do
// with how a route is presented.
vi.mock("./components/MiniAppNotice", () => ({ MiniAppNotice: () => null }));

/**
 * Signed out by default: the presentation has nothing to do with auth, and a
 * public viewer reaches the fewest endpoints. One suite signs in, because the
 * surfaces that open sheets inside the overlay exist only for a participant.
 */
const authMock = vi.hoisted(() => ({
  did: null as string | null,
  isAuthenticated: false,
  walletAddress: null as `0x${string}` | null,
}));

vi.mock("./host/AuthProvider", () => ({
  useAuth: () => ({
    ready: true,
    did: authMock.did,
    isAuthenticated: authMock.isAuthenticated,
    walletAddress: authMock.walletAddress,
    // The real provider always supplies this and league detail's claim fan-out
    // reads it, so omitting it here would be a mock that has drifted from the
    // interface.
    embeddedWallets: [],
    linkedExternalWallets: [],
    login: () => Promise.resolve(),
    logout: () => Promise.resolve(),
    host: {},
  }),
}));

// Deterministic whether or not a local dev stack is booted. `devAccounts`
// must stay here, empty rather than omitted — `LoginPage` imports it from the
// same module, and a module mock replaces the whole thing.
vi.mock("./host/devLogin", () => ({
  devLoginAvailable: () => false,
  devAccounts: () => [],
}));

function signIn() {
  authMock.did = "did:privy:me";
  authMock.isAuthenticated = true;
  authMock.walletAddress = "0x00000000000000000000000000000000000000aa";
}

const NOW = Date.now();
const hours = (n: number) => new Date(NOW + n * 3_600_000).toISOString();

/** The card a player has already joined — its CTA links to the league. */
const JOINED_LEAGUE_NAME = "Degen Summer '26 - #7";
/** The card a player can still enter — its CTA links to the draft. */
const OPEN_LEAGUE_NAME = "Rookie Wave - #2";

function league(overrides: Partial<League> = {}): League {
  return {
    chain: "eip155:8453",
    chain_name: "Base",
    deployment_id: "base-deployment",
    id: "l1",
    name: JOINED_LEAGUE_NAME,
    entry_code: null,
    enrollment_start: hours(-1),
    enrollment_end: hours(2),
    start_time: hours(2),
    end_time: hours(24),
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
    joined: true,
    revealed: false,
    participant_count: 8,
    prize_pool: "0",
    ...overrides,
  };
}

const openLeague = league({
  id: "l2",
  name: OPEN_LEAGUE_NAME,
  joined: false,
  revealed: false,
});

/**
 * Path-matching fetch stub — the pages fan out to several endpoints. A route
 * whose value is `NO_CONTENT` answers 204, which several endpoints use for
 * "nothing here" rather than "broken".
 */
const NO_CONTENT = Symbol("204");

function stubApi(routes: Record<string, unknown>) {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      const path = new URL(url).pathname;
      const body = wireBody(path, routes[path]);
      if (body === NO_CONTENT) {
        return Promise.resolve({
          ok: true,
          status: 204,
          json: () => Promise.reject(new Error("no body")),
          text: () => Promise.resolve(""),
        });
      }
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

/** Everything the grid and both league screens ask for. */
function stubTheWholeApp() {
  stubApi({
    "/leagues": [league(), openLeague],
    "/leagues/l1": league(),
    "/leagues/l1/leaderboard": [],
    "/leagues/l2": openLeague,
    "/leagues/l2/leaderboard": [],
  });
}

function renderApp(
  entries: InitialEntry[],
  { wide }: { wide: boolean },
): { router: ReturnType<typeof createMemoryRouter>; media: MatchMediaStub } {
  // Before render: the presentation is decided on the FIRST render, which is
  // the point of useSyncExternalStore over an effect.
  const media = stubMatchMedia(wide);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const router = createMemoryRouter([{ path: "*", element: <AppRoutes /> }], {
    initialEntries: entries,
  });

  render(
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <RouterProvider router={router} />
      </ToastProvider>
    </QueryClientProvider>,
  );

  return { router, media };
}

/** The grid's own heading — proof that it is still rendered underneath. */
function gridIsRendered(): boolean {
  return screen.queryByRole("heading", { name: "Upcoming" }) !== null;
}

/** The card's join CTA: one click (owner, 2026-09-03), a plain link, to the draft screen. */
async function clickPickYourTeam() {
  // The hero offers the same link. The card's is the one under test.
  const links = await screen.findAllByRole("link", { name: "Pick your team" });
  const cardLink = links.find((link) => link.closest("[data-league-id]"));
  fireEvent.click(cardLink as HTMLElement);
}

/** Grid → draft, the one navigation that DOES produce a layer. */
async function openDraftOverlay(wide = true) {
  stubTheWholeApp();
  const app = renderApp(["/leagues"], { wide });
  await clickPickYourTeam();
  return app;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  authMock.did = null;
  authMock.isAuthenticated = false;
  authMock.walletAddress = null;
});

describe("AppRoutes — league detail is a page, never a layer", () => {
  /**
   * League detail has no scrim, panel or corner ✕: it is a full page under the
   * app header, and the way out is the sidebar's back link (see
   * `lib/overlayPresentation`). Signed in and joined, because that is the only
   * surface that draws the sidebar.
   */
  const activeJoined = league({
    joined: true,
    revealed: false,
    super_subs: true,
    enrollment_start: hours(-3),
    enrollment_end: hours(-2),
    start_time: hours(-1),
    end_time: hours(24),
  });

  async function openJoinedLeague(wide = true) {
    signIn();
    stubApi({
      "/leagues": [activeJoined],
      "/leagues/l1": activeJoined,
      "/leagues/l1/leaderboard": [],
      "/leagues/l1/teams/me": {
        league_id: "l1",
        joined_at: hours(-1),
        captain: "bitcoin",
        players: ["ethereum", "solana", "dogecoin", "cardano"],
        reserves: [],
        matches: [],
      },
      "/leagues/l1/next-match": NO_CONTENT,
      "/users/self": NO_CONTENT,
      "/notifications": [],
    });
    const app = renderApp(["/leagues"], { wide });
    fireEvent.click(
      await screen.findByRole("link", { name: "View your team" }),
    );
    // The back link is the page's first element and the proof its lazy chunk
    // landed: React Router navigates inside a transition, so the grid stays on
    // screen until it does.
    await screen.findByRole("link", { name: "Back to your Leagues" });
    return app;
  }

  it("navigates to the full page from the grid, wide viewport and all", async () => {
    const { router } = await openJoinedLeague();

    expect(router.state.location.pathname).toBe("/leagues/l1");
    expect(screen.queryByRole("dialog")).toBeNull();
    // A navigation, not a layer: the grid is gone rather than sitting behind.
    expect(gridIsRendered()).toBe(false);
  });

  it("offers the back link instead of a close affordance", async () => {
    await openJoinedLeague();

    expect(
      screen
        .getByRole("link", { name: "Back to your Leagues" })
        .getAttribute("href"),
    ).toBe("/leagues");
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
  });

  it("leaves the page scrollable — there is nothing modal about it", async () => {
    await openJoinedLeague();
    expect(document.body.style.overflow).not.toBe("hidden");
  });

  it("renders it as a page on a phone too, exactly as before", async () => {
    const { router } = await openJoinedLeague(false);

    expect(router.state.location.pathname).toBe("/leagues/l1");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(gridIsRendered()).toBe(false);
  });
});

describe("AppRoutes — desktop overlay", () => {
  it("draws the draft screen opened from the grid OVER the grid", async () => {
    const { router } = await openDraftOverlay();

    const dialog = await screen.findByRole("dialog", {
      name: "Build your team",
    });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    // The draft screen itself, inside the layer.
    expect(
      await screen.findByRole("heading", { name: "Build your team" }),
    ).toBeTruthy();
    // ...and the grid, still mounted underneath it.
    expect(gridIsRendered()).toBe(true);
    expect(router.state.location.pathname).toBe("/leagues/l2/draft");
  });

  it("keeps the URL canonical", async () => {
    // The overlay is a presentation of `/leagues/:id/draft`, not a state of its
    // own: what is in the address bar has to be a link worth sharing.
    const { router } = await openDraftOverlay();
    await screen.findByRole("dialog");
    expect(router.state.location.pathname).toBe("/leagues/l2/draft");
  });

  it("closes on Escape, back to the grid", async () => {
    const { router } = await openDraftOverlay();
    await screen.findByRole("dialog");

    fireEvent.keyDown(document, { key: "Escape" });

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(router.state.location.pathname).toBe("/leagues");
    expect(gridIsRendered()).toBe(true);
  });

  it("REPLACES on close, so Back does not reopen what was dismissed", async () => {
    // The same asymmetry the winners reveal uses for `?reveal=1`.
    const { router } = await openDraftOverlay();
    await screen.findByRole("dialog");

    fireEvent.keyDown(document, { key: "Escape" });

    await waitFor(() => expect(router.state.historyAction).toBe("REPLACE"));
  });

  it("closes from the corner affordance", async () => {
    const { router } = await openDraftOverlay();
    await screen.findByRole("dialog");

    const closers = screen.getAllByRole("button", { name: "Close" });
    fireEvent.click(closers[closers.length - 1] as HTMLElement);

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(router.state.location.pathname).toBe("/leagues");
  });

  it("closes when the browser Back button is pressed", async () => {
    const { router } = await openDraftOverlay();
    await screen.findByRole("dialog");

    await act(async () => {
      await router.navigate(-1);
    });

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(router.state.location.pathname).toBe("/leagues");
    expect(gridIsRendered()).toBe(true);
  });

  it("moves focus into the layer", async () => {
    // Restoration on close belongs to `useDialogSurface` and is pinned in
    // packages/ui/src/Overlay.test.tsx. It cannot be asserted from here: the
    // opener is a link on a card the layer is drawn over, and the grid
    // re-renders underneath.
    await openDraftOverlay();
    const dialog = await screen.findByRole("dialog");
    expect(document.activeElement).toBe(dialog);
  });

  it("locks the grid behind it, and unlocks on close", async () => {
    await openDraftOverlay();
    await screen.findByRole("dialog");
    expect(document.body.style.overflow).toBe("hidden");

    fireEvent.keyDown(document, { key: "Escape" });

    await waitFor(() =>
      expect(document.body.style.overflow).not.toBe("hidden"),
    );
  });

  it("asks before Escape closes a draft with a pick on it, and Keep Building stays open", async () => {
    // `useUnsavedDraftGuard`'s click-capture covers the header nav and the tab
    // bar; Escape on the OVERLAY is the desktop-only path only
    // `lib/draftExitGuard`'s registry can reach.
    stubTheWholeApp();
    const { router } = renderApp(["/leagues"], { wide: true });
    await clickPickYourTeam();
    await screen.findByRole("dialog", { name: "Build your team" });

    const captainButtons = await screen.findAllByRole("button", {
      name: /^Captain: /i,
    });
    fireEvent.click(captainButtons[0] as HTMLElement);

    fireEvent.keyDown(document, { key: "Escape" });

    const confirm = await screen.findByRole("dialog", {
      name: "Leave the draft?",
    });
    // Nothing navigated — the draft is still the dialog underneath.
    expect(router.state.location.pathname).toBe("/leagues/l2/draft");

    fireEvent.click(
      within(confirm).getByRole("button", { name: "Keep Building" }),
    );
    await waitFor(() =>
      expect(screen.queryByText("Leave the draft?")).toBeNull(),
    );
    expect(
      await screen.findByRole("dialog", { name: "Build your team" }),
    ).toBeTruthy();
  });

  it("Exit finishes the very close Escape started", async () => {
    stubTheWholeApp();
    const { router } = renderApp(["/leagues"], { wide: true });
    await clickPickYourTeam();
    await screen.findByRole("dialog", { name: "Build your team" });

    const captainButtons2 = await screen.findAllByRole("button", {
      name: /^Captain: /i,
    });
    fireEvent.click(captainButtons2[0] as HTMLElement);
    fireEvent.keyDown(document, { key: "Escape" });
    const confirm = await screen.findByRole("dialog", {
      name: "Leave the draft?",
    });

    fireEvent.click(within(confirm).getByRole("button", { name: "Exit" }));

    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/leagues"),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(gridIsRendered()).toBe(true);
  });

  it("LEAVES the layer for the league page, without stacking a panel", async () => {
    // Draft → league details is a step OUT of the overlay: the destination is
    // a page, so the layer closes rather than swapping its contents or
    // stacking a second panel.
    stubTheWholeApp();
    const { router } = renderApp(["/leagues"], { wide: true });
    await clickPickYourTeam();
    await screen.findByRole("dialog", { name: "Build your team" });

    fireEvent.click(
      await screen.findByRole("link", { name: "League details" }),
    );

    expect(
      await screen.findByRole("heading", { name: OPEN_LEAGUE_NAME }),
    ).toBeTruthy();
    expect(screen.queryAllByRole("dialog")).toHaveLength(0);
    expect(router.state.location.pathname).toBe("/leagues/l2");
    expect(gridIsRendered()).toBe(false);
  });

  it("leaves the grid's own state alone underneath", async () => {
    // The grid must not RELOAD when a league opens on top of it, and that is
    // invisible from outside except through state the grid holds. React Router
    // wraps the matched tree in a context provider only when `<Routes
    // location>` is given one, so a `location` prop that appears on open
    // remounts the whole app underneath and resets the current section pill.
    stubTheWholeApp();
    renderApp(["/leagues"], { wide: true });

    const active = await screen.findByRole("button", { name: /^Live/ });
    fireEvent.click(active);
    await waitFor(() =>
      expect(active.getAttribute("aria-current")).toBe("true"),
    );

    await clickPickYourTeam();
    await screen.findByRole("dialog", { name: "Build your team" });

    expect(
      screen
        .getByRole("button", { name: /^Live/ })
        .getAttribute("aria-current"),
    ).toBe("true");
  });

  it("falls back to the page when the window narrows under it", async () => {
    // The media query drives the presentation, rather than deciding it once at
    // click time, so a resize cannot strand a dialog with no grid behind it.
    const { media } = await openDraftOverlay();
    await screen.findByRole("dialog");

    media.resize(false);

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(
      await screen.findByRole("heading", { name: "Build your team" }),
    ).toBeTruthy();
    expect(gridIsRendered()).toBe(false);
  });
});

/**
 * `ScrollToTop` resets the window scroll on a real page navigation, and the
 * pathname it watches is the one the ROUTE TABLE renders against — the
 * background's while the draft overlay is open. Both directions are pinned
 * here, because either alone passes on a broken implementation: watching the
 * raw router location scrolls when it must not, and removing the component
 * scrolls never.
 */
describe("AppRoutes — scroll on navigation", () => {
  function spyOnScroll() {
    const scrollTo = vi.fn();
    vi.stubGlobal("scrollTo", scrollTo);
    return scrollTo;
  }

  it("leaves the grid's scroll alone when the draft opens as a layer", async () => {
    // The grid stays mounted under the dialog, so a scroll to the top here
    // would yank the section the player was reading out from under it.
    const scrollTo = spyOnScroll();
    stubTheWholeApp();
    renderApp(["/leagues"], { wide: true });
    await screen.findAllByRole("link", { name: "Pick your team" });
    const onMount = scrollTo.mock.calls.length;

    await clickPickYourTeam();
    await screen.findByRole("dialog", { name: "Build your team" });

    expect(scrollTo.mock.calls).toHaveLength(onMount);
  });

  it("scrolls to the top when the draft is a real navigation instead", async () => {
    // Same click on a phone, where there is no layer: the next page must not
    // open already scrolled to wherever the grid was.
    const scrollTo = spyOnScroll();
    stubTheWholeApp();
    renderApp(["/leagues"], { wide: false });
    await screen.findAllByRole("link", { name: "Pick your team" });
    const onMount = scrollTo.mock.calls.length;

    await clickPickYourTeam();
    await screen.findByRole("heading", { name: "Build your team" });

    expect(scrollTo.mock.calls.length).toBeGreaterThan(onMount);
    expect(scrollTo).toHaveBeenLastCalledWith(0, 0);
  });
});

describe("AppRoutes — mobile", () => {
  it("navigates to the draft as a full page, exactly as before", async () => {
    await openDraftOverlay(false);

    expect(
      await screen.findByRole("heading", { name: "Build your team" }),
    ).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    // The grid is GONE — this is a navigation, not a layer.
    expect(gridIsRendered()).toBe(false);
  });

  it("leaves the page scrollable", async () => {
    await openDraftOverlay(false);
    await screen.findByRole("heading", { name: "Build your team" });
    expect(document.body.style.overflow).not.toBe("hidden");
  });
});

describe("AppRoutes — a dialog inside the overlay", () => {
  /**
   * A dialog inside a dialog is the case `dialogStack` exists for, composed
   * here out of REAL screens rather than two stand-in panels (packages/ui
   * covers the stand-in version). The pairing is the draft's own exit
   * confirmation inside the draft overlay, which is what stops Escape from
   * throwing away a lineup.
   */
  async function openConfirmInsideOverlay() {
    const app = await openDraftOverlay();
    await screen.findByRole("dialog", { name: "Build your team" });

    // A pick is what arms the guard; without one Escape closes at once.
    const captains = await screen.findAllByRole("button", {
      name: /^Captain: /i,
    });
    fireEvent.click(captains[0] as HTMLElement);
    fireEvent.keyDown(document, { key: "Escape" });
    return app;
  }

  it("opens the exit confirmation as a layer on top of the overlay", async () => {
    const { router } = await openConfirmInsideOverlay();

    const confirm = await screen.findByRole("dialog", {
      name: "Leave the draft?",
    });
    const overlay = screen.getByRole("dialog", { name: "Build your team" });
    expect(overlay.contains(confirm)).toBe(true);
    expect(router.state.location.pathname).toBe("/leagues/l2/draft");
  });

  it("Escape closes the confirmation and LEAVES the draft open", async () => {
    // Both handlers are on `document`. Without the dialog stack, one Escape
    // closes the confirmation and the draft under it — the discarded lineup
    // the confirmation exists to prevent.
    const { router } = await openConfirmInsideOverlay();
    await screen.findByRole("dialog", { name: "Leave the draft?" });

    fireEvent.keyDown(document, { key: "Escape" });

    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Leave the draft?" }),
      ).toBeNull(),
    );
    expect(
      screen.getByRole("dialog", { name: "Build your team" }),
    ).toBeTruthy();
    expect(router.state.location.pathname).toBe("/leagues/l2/draft");
    // Still modal: the grid underneath must not become scrollable again.
    expect(document.body.style.overflow).toBe("hidden");
  });
});

describe("AppRoutes — the front door", () => {
  /**
   * `/` is the marketing homepage and it is NOT under the app shell. For a
   * visitor, the app header's logo is the only link to it.
   */
  it("renders the marketing home at `/`, outside the app shell", async () => {
    stubTheWholeApp();
    renderApp(["/"], { wide: true });

    expect(
      await screen.findByRole("heading", { level: 1, name: /draft coins/i }),
    ).toBeTruthy();
    // No app chrome: the shell's nav and its bottom tab bar are the tell.
    expect(screen.queryByRole("navigation", { name: "Main" })).toBeNull();
    expect(screen.queryByTestId("bottom-tab-bar")).toBeNull();
  });

  it("renders it for a signed-in player too", async () => {
    signIn();
    stubTheWholeApp();
    renderApp(["/"], { wide: true });

    expect(
      await screen.findByRole("heading", { level: 1, name: /draft coins/i }),
    ).toBeTruthy();
    expect(gridIsRendered()).toBe(false);
  });

  it("points the app header's logo at `/`, the only link to it in the app", async () => {
    stubTheWholeApp();
    renderApp(["/leagues"], { wide: true });

    await screen.findByRole("heading", { name: "Upcoming" });
    expect(
      screen.getByRole("link", { name: "League.fun" }).getAttribute("href"),
    ).toBe("/");
  });

  it("keeps the app shell on every other route", async () => {
    stubTheWholeApp();
    renderApp(["/leagues"], { wide: true });

    await screen.findByRole("heading", { name: "Upcoming" });
    // Two "Main" landmarks, one per breakpoint: the header pills (hidden below
    // 640px) and the tab bar (hidden above it). jsdom applies no CSS, so both
    // are present here.
    expect(screen.getAllByRole("navigation", { name: "Main" })).toHaveLength(2);
    expect(screen.getByTestId("bottom-tab-bar")).toBeTruthy();
  });

  // Links in the wild use v1's second alias. Without the route, the catch-all
  // sends it to the dashboard.
  it("serves the tutorial at /how-to-play", async () => {
    stubTheWholeApp();
    renderApp(["/how-to-play"], { wide: true });

    expect(
      await screen.findByRole("heading", {
        level: 1,
        name: /master fantasy crypto/i,
      }),
    ).toBeTruthy();
  });
});

describe("AppRoutes — arriving from outside", () => {
  it("renders the full page for a deep link, wide viewport and all", async () => {
    // A shared URL has no grid behind it to go back to, so a layer would be a
    // trapdoor: closing it would have nowhere to land.
    stubTheWholeApp();
    renderApp(["/leagues/l1"], { wide: true });

    expect(
      await screen.findByRole("heading", { name: JOINED_LEAGUE_NAME }),
    ).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("renders the full page after a hard refresh of an open overlay", async () => {
    // The browser hands `history.state` back across a reload, so the request
    // for an overlay survives one. The session stamp is what makes it
    // recognizably stale — see lib/overlayPresentation.
    stubTheWholeApp();
    renderApp(
      [
        {
          pathname: "/leagues/l2/draft",
          state: {
            leagueOverlay: {
              session: "a-previous-document",
              pathname: "/leagues",
              search: "",
            },
          },
        },
      ],
      { wide: true },
    );

    expect(
      await screen.findByRole("heading", { name: "Build your team" }),
    ).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("still overlays when the state belongs to THIS document", async () => {
    // The mirror of the test above: same shape, current session. Without the
    // pair, a guard that rejected everything would look correct.
    stubTheWholeApp();
    renderApp(
      [
        "/leagues",
        {
          pathname: "/leagues/l2/draft",
          state: {
            leagueOverlay: {
              session: OVERLAY_SESSION,
              pathname: "/leagues",
              search: "",
            },
          },
        },
      ],
      { wide: true },
    );

    expect(
      await screen.findByRole("dialog", { name: "Build your team" }),
    ).toBeTruthy();
  });
});

/**
 * Signup is open (docs/DECISIONS.md, 2026-10-06): a first visit with empty
 * storage reaches the app, and the old gate URL lands on the dashboard.
 */
describe("no invite gate", () => {
  it("shows the marketing page on a first, storage-cleared visit to /", async () => {
    renderApp(["/"], { wide: true });

    expect(
      await screen.findByRole("heading", { name: "Pick your league" }),
    ).toBeTruthy();
  });

  it("sends /maintenance home once maintenance is off", async () => {
    const { router } = renderApp(["/maintenance"], { wide: true });

    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
  });

  it("sends the old /invite URL to the dashboard", async () => {
    const { router } = renderApp(["/invite"], { wide: true });

    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/leagues"),
    );
  });
});

describe("AppRoutes — notification targets", () => {
  it("opens the xp_awarded target on the Reward Hub, not the catch-all", async () => {
    const { router } = renderApp(["/reward-hub"], { wide: true });

    expect(
      await screen.findByRole("heading", { level: 1, name: "Reward Hub" }),
    ).toBeTruthy();
    expect(router.state.location.pathname).toBe("/reward-hub");
  });
});
