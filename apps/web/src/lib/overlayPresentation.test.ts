import { describe, expect, it } from "vitest";
import {
  isOverlayRoute,
  OVERLAY_BACKGROUND_PATH,
  OVERLAY_LABEL,
  OVERLAY_MEDIA_QUERY,
  OVERLAY_SESSION,
  overlayStateFor,
  readOverlayBackground,
  resolveOverlayBackground,
} from "./overlayPresentation";

/**
 * The rule for "page or layer", pinned down without a browser. Each case is a
 * way a player arrives at a league: a card on the grid, a shared link, a
 * reload, a phone, a resized window.
 */

const SESSION = "session-a";
const OTHER_SESSION = "session-b";

/** The state a link from the grid attaches. */
function background(overrides: Record<string, unknown> = {}) {
  return {
    leagueOverlay: {
      session: SESSION,
      pathname: "/leagues",
      search: "",
      ...overrides,
    },
  };
}

describe("readOverlayBackground", () => {
  it("reads a background this document wrote", () => {
    expect(readOverlayBackground(background(), SESSION)).toEqual({
      session: SESSION,
      pathname: "/leagues",
      search: "",
    });
  });

  it("keeps the grid's query string", () => {
    const state = background({ search: "?filter=live" });
    expect(readOverlayBackground(state, SESSION)?.search).toBe("?filter=live");
  });

  it("rejects a background from a PREVIOUS document", () => {
    // This is the reload. React Router persists location state into
    // window.history.state, and the browser hands it straight back after a
    // refresh — so without the session stamp, reloading an open overlay would
    // restore the overlay and "a refresh renders the page" would be a lie.
    expect(readOverlayBackground(background(), OTHER_SESSION)).toBeNull();
  });

  it.each([
    ["nothing", null],
    ["a string", "leagues"],
    ["an unrelated state", { from: "/leagues" }],
    ["a null marker", { leagueOverlay: null }],
    ["a missing session", { leagueOverlay: { pathname: "/leagues" } }],
    [
      "a non-string pathname",
      { leagueOverlay: { session: SESSION, pathname: 7, search: "" } },
    ],
    [
      "a missing search",
      { leagueOverlay: { session: SESSION, pathname: "/leagues" } },
    ],
  ])("rejects %s", (_label, state) => {
    expect(readOverlayBackground(state, SESSION)).toBeNull();
  });

  it("rejects a background that is not the grid", () => {
    // location.state is whatever history holds, including whatever an older
    // build of the app left there. Only the grid may sit under an overlay.
    const state = background({ pathname: "/rewards" });
    expect(readOverlayBackground(state, SESSION)).toBeNull();
  });
});

describe("overlayStateFor", () => {
  it("records the grid when the link is ON the grid", () => {
    const state = overlayStateFor(
      { pathname: "/leagues", search: "" },
      SESSION,
    );
    expect(state?.leagueOverlay).toEqual({
      session: SESSION,
      pathname: "/leagues",
      search: "",
    });
  });

  it("records the grid's query string with it", () => {
    const state = overlayStateFor(
      { pathname: "/leagues", search: "?ref=abc" },
      SESSION,
    );
    expect(state?.leagueOverlay.search).toBe("?ref=abc");
  });

  it("carries the SAME background forward from inside the overlay", () => {
    // A link that stays in the layer must not stack a second panel on the
    // first, so the draft passes the GRID along rather than recording itself.
    const state = overlayStateFor(
      {
        pathname: "/leagues/l1/draft",
        search: "",
        state: background({ search: "?filter=live" }),
      },
      SESSION,
    );
    expect(state?.leagueOverlay).toEqual({
      session: SESSION,
      pathname: "/leagues",
      search: "?filter=live",
    });
  });

  it("records nothing from a page that is not the grid", () => {
    expect(
      overlayStateFor({ pathname: "/rewards", search: "" }, SESSION),
    ).toBeUndefined();
  });

  it("records nothing from a DEEP-LINKED draft screen", () => {
    // No background to go back to: this page IS where the player arrived.
    // Its links must be ordinary navigations, not layers over nothing.
    expect(
      overlayStateFor({ pathname: "/leagues/l1/draft", search: "" }, SESSION),
    ).toBeUndefined();
  });

  it("records nothing from a draft screen whose state is stale", () => {
    expect(
      overlayStateFor(
        { pathname: "/leagues/l1/draft", search: "", state: background() },
        OTHER_SESSION,
      ),
    ).toBeUndefined();
  });

  it("does NOT carry a background forward off the league page", () => {
    // The league page is reached from the grid, so it still holds the grid in
    // location.state — but it is a PAGE now (owner, 2026-09-01). Handing that
    // state to its draft link would open the draft over the grid, and closing
    // it would land on /leagues instead of on the league being read.
    expect(
      overlayStateFor(
        { pathname: "/leagues/l1", search: "", state: background() },
        SESSION,
      ),
    ).toBeUndefined();
  });
});

describe("resolveOverlayBackground", () => {
  /** A grid → draft navigation on a desktop: the overlay case. */
  const wideFromGrid = {
    pathname: "/leagues/l1/draft",
    state: background(),
    session: SESSION,
    wide: true,
  };

  it("overlays the draft screen opened from the grid on a wide viewport", () => {
    expect(resolveOverlayBackground(wideFromGrid)).toEqual({
      session: SESSION,
      pathname: "/leagues",
      search: "",
    });
  });

  it("renders LEAGUE DETAIL as a page, grid state and wide viewport and all", () => {
    // Owner, 2026-09-01: production's league detail is a full page under the
    // app header — "← Back to your Leagues", no ✕, no scrim. It overlaid here
    // for eleven days and that is the whole bug this pins.
    expect(
      resolveOverlayBackground({ ...wideFromGrid, pathname: "/leagues/l1" }),
    ).toBeNull();
  });

  it("renders a PAGE on a narrow viewport", () => {
    // Mobile keeps the routed pages exactly as they were. A phone has no grid
    // to overlay: the leagues list is one column at this width.
    expect(
      resolveOverlayBackground({ ...wideFromGrid, wide: false }),
    ).toBeNull();
  });

  it("renders a PAGE for a deep link", () => {
    expect(
      resolveOverlayBackground({ ...wideFromGrid, state: undefined }),
    ).toBeNull();
  });

  it("renders a PAGE after a reload", () => {
    expect(
      resolveOverlayBackground({ ...wideFromGrid, session: OTHER_SESSION }),
    ).toBeNull();
  });

  it.each([
    "/leagues",
    "/leagues/l1",
    "/leagues/l1/draft/extra",
    "/rewards",
    "/profile",
    "/",
  ])("renders %s as a page even with a background attached", (pathname) => {
    // A link out of an overlay must never leave an empty panel behind.
    expect(resolveOverlayBackground({ ...wideFromGrid, pathname })).toBeNull();
  });

  it("tolerates a trailing slash on the draft route", () => {
    expect(
      resolveOverlayBackground({
        ...wideFromGrid,
        pathname: "/leagues/l1/draft/",
      }),
    ).not.toBeNull();
  });
});

describe("isOverlayRoute", () => {
  it.each(["/leagues/l1/draft", "/leagues/l1/draft/"])(
    "matches %s",
    (pathname) => {
      expect(isOverlayRoute(pathname)).toBe(true);
    },
  );

  it.each([
    "/leagues/l1",
    "/leagues/l1/",
    "/leagues",
    "/leagues/l1/draft/extra",
    "/rewards/draft",
  ])("refuses %s", (pathname) => {
    expect(isOverlayRoute(pathname)).toBe(false);
  });

  it("is the SAME matcher the presentation uses", () => {
    // They briefly were not: the overlay's label asked `endsWith("/draft")`
    // while the presentation matched an optional trailing slash, so
    // `/leagues/l1/draft/` opened the draft screen and announced it as
    // "League". One matcher is what closed that, and this is what keeps the
    // two answers from drifting apart again.
    const wide = { state: background(), session: SESSION, wide: true };
    for (const pathname of [
      "/leagues/l1/draft",
      "/leagues/l1/draft/",
      "/leagues/l1",
      "/leagues/l1/draft/extra",
    ]) {
      expect(resolveOverlayBackground({ ...wide, pathname }) !== null).toBe(
        isOverlayRoute(pathname),
      );
    }
  });
});

describe("constants", () => {
  it("uses the app's dialog breakpoint, not the header's", () => {
    // 768px is where Sheet stops being a bottom sheet and where the leagues
    // grid stops being one column. Both are the same question this is.
    expect(OVERLAY_MEDIA_QUERY).toBe("(min-width: 768px)");
  });

  it("has a session id that is a non-empty string", () => {
    expect(OVERLAY_SESSION.length).toBeGreaterThan(0);
  });

  it("puts the grid under the overlay", () => {
    expect(OVERLAY_BACKGROUND_PATH).toBe("/leagues");
  });

  it("names the layer after the only screen that can be in it", () => {
    expect(OVERLAY_LABEL).toBe("Build your team");
  });
});
