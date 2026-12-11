/**
 * When the draft screen is a layer over the leagues grid, and when it is a page.
 *
 * The route stays canonical and the presentation changes: on a wide viewport,
 * arriving at `/leagues/:id/draft` from the grid draws it in a dialog over the
 * grid instead of replacing it, so the grid the player was reading does not
 * disappear every time they build a team. These are plain functions, so the
 * rule can be pinned down without a browser.
 *
 * Three inputs decide it:
 *
 *  1. Width, as a CSS media query, never a user-agent guess.
 *  2. The route. Only the draft screen overlays, so a link out of an overlay
 *     can never leave an empty panel.
 *  3. Where the navigation came from. A link from the grid carries the grid in
 *     `location.state`; a deep link, a shared URL and a reload do not, and
 *     those render the full page.
 *
 * `/leagues/:id` is deliberately not on that list: league detail is a full
 * page under the app header, with the sidebar's "← Back to your Leagues" as
 * the way out and no close affordance. `Overlay` would give it a scrim and a
 * corner ✕, which reads as a modal.
 */

/**
 * The width at which the draft screen becomes a layer.
 *
 * 768px (`md`), not the 640px the header uses for "desktop": this is a dialog
 * question, and 768px is where the app already answers it twice — `Sheet`
 * stops being a bottom sheet, and the leagues grid stops being one column.
 * Below it there is no grid to overlay.
 *
 * A media query evaluated by `matchMedia`, so resizing the window changes the
 * answer and nothing sniffs a user agent.
 */
export const OVERLAY_MEDIA_QUERY = "(min-width: 768px)";

/** The only route that can sit UNDER an overlay: the leagues grid. */
export const OVERLAY_BACKGROUND_PATH = "/leagues";

/** `/leagues/:id/draft` — the one screen that overlays. */
const OVERLAY_ROUTE = /^\/leagues\/[^/]+\/draft\/?$/;

/**
 * Is this pathname the screen that overlays? One matcher, used by everything
 * that answers a question about that route: a second one can disagree about a
 * trailing slash, and then the layer opens the draft screen while announcing
 * it as something else (invariant 6).
 */
export function isOverlayRoute(pathname: string): boolean {
  return OVERLAY_ROUTE.test(pathname);
}

/**
 * Identifies this page load.
 *
 * React Router persists `location.state` into `window.history.state`, and the
 * browser hands that back after a reload. A stamp that lives only for one
 * document makes a restored background recognisable as stale, so refreshing an
 * open overlay renders the full page.
 */
export const OVERLAY_SESSION = newSessionId();

function newSessionId(): string {
  const source = globalThis.crypto;
  if (source && typeof source.randomUUID === "function")
    return source.randomUUID();
  // Only has to differ from the last document's value; nothing depends on it
  // being unguessable.
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/** The grid, as recorded on the navigation that opened an overlay. */
export interface OverlayBackground {
  readonly session: string;
  readonly pathname: string;
  readonly search: string;
}

/** What a link attaches to `location.state` to request an overlay. */
export interface OverlayLinkState {
  readonly leagueOverlay: OverlayBackground;
}

/** The part of a router location these rules read. */
export interface LocationLike {
  readonly pathname: string;
  readonly search: string;
  readonly state?: unknown;
}

/**
 * The background recorded on a location, if this document wrote it.
 *
 * Every field is validated rather than trusted: `location.state` is whatever
 * `history.state` holds, including anything a previous version of the app left
 * there.
 */
export function readOverlayBackground(
  state: unknown,
  session: string,
): OverlayBackground | null {
  if (typeof state !== "object" || state === null) return null;
  const candidate = (state as { leagueOverlay?: unknown }).leagueOverlay;
  if (typeof candidate !== "object" || candidate === null) return null;

  const {
    session: from,
    pathname,
    search,
  } = candidate as Partial<OverlayBackground>;
  if (typeof from !== "string") return null;
  if (typeof pathname !== "string" || typeof search !== "string") return null;

  // A different document wrote this: a reload, or a restored session.
  if (from !== session) return null;
  // Only the grid may sit underneath.
  if (pathname !== OVERLAY_BACKGROUND_PATH) return null;

  return { session: from, pathname, search };
}

/**
 * The state a link should carry so its destination opens as an overlay, or
 * `undefined` for an ordinary navigation. Called at the location the link
 * lives on: the grid records itself; a link already inside the overlay carries
 * the same background forward, so it does not stack a second panel on the
 * first; anywhere else returns nothing.
 *
 * The carry-forward is gated on `isOverlayRoute`, not merely on there being
 * state to read. That gate stops a league page — reached from the grid, so it
 * still holds the grid in `location.state` — from handing its draft link a
 * background, which would draw the draft over the grid and land the player on
 * `/leagues` when they closed it.
 *
 * Attaching the state is unconditional on width. The renderer decides whether
 * to honour it, so a phone ignores it, and a window narrowed while an overlay
 * is open falls back to the full page rather than stranding a dialog with no
 * grid behind it.
 */
export function overlayStateFor(
  location: LocationLike,
  session: string,
): OverlayLinkState | undefined {
  if (isOverlayRoute(location.pathname)) {
    const carried = readOverlayBackground(location.state, session);
    return carried ? { leagueOverlay: carried } : undefined;
  }

  if (location.pathname !== OVERLAY_BACKGROUND_PATH) return undefined;
  return {
    leagueOverlay: {
      session,
      pathname: location.pathname,
      search: location.search,
    },
  };
}

/**
 * How to draw the current location. Returns what to render underneath it, or
 * `null` for the page presentation — one value rather than a mode plus a
 * background, so there is no way to describe a state that cannot happen.
 */
export function resolveOverlayBackground(input: {
  pathname: string;
  state: unknown;
  session: string;
  /** Does the viewport satisfy `OVERLAY_MEDIA_QUERY`? */
  wide: boolean;
}): OverlayBackground | null {
  if (!input.wide) return null;
  if (!isOverlayRoute(input.pathname)) return null;

  return readOverlayBackground(input.state, input.session);
}

/**
 * What a screen-reader user hears when the overlay opens. A constant, not a
 * lookup on the pathname: exactly one route overlays, and a single-answer
 * lookup is one more thing that can disagree with `isOverlayRoute`.
 */
export const OVERLAY_LABEL = "Build your team";
