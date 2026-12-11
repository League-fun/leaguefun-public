import { useLocation } from "react-router";
import {
  OVERLAY_MEDIA_QUERY,
  OVERLAY_SESSION,
  type OverlayBackground,
  type OverlayLinkState,
  overlayStateFor,
  resolveOverlayBackground,
} from "../lib/overlayPresentation";
import { useMediaQuery } from "./useMediaQuery";

/**
 * The two ends of the desktop overlay, bound to the router.
 *
 * Every rule lives in `lib/overlayPresentation` as plain functions; these read
 * the location and the viewport and hand them over. That is what lets "a reload
 * renders the page" and "a narrow window never overlays" be tested as
 * arithmetic rather than through a rendered router.
 */

/**
 * What to render UNDERNEATH the current location, or `null` when it is a page.
 */
export function useOverlayBackground(): OverlayBackground | null {
  const location = useLocation();
  const wide = useMediaQuery(OVERLAY_MEDIA_QUERY);

  return resolveOverlayBackground({
    pathname: location.pathname,
    state: location.state,
    session: OVERLAY_SESSION,
    wide,
  });
}

/**
 * The `state` a `<Link>` to a league screen should carry. It is read from
 * wherever the link renders: on the grid it records the grid, inside an overlay
 * it carries that same grid forward, and anywhere else it is `undefined` and
 * the link is an ordinary navigation.
 */
export function useOverlayLinkState(): OverlayLinkState | undefined {
  const location = useLocation();
  return overlayStateFor(location, OVERLAY_SESSION);
}
