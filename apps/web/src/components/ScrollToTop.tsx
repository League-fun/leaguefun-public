import { useEffect } from "react";

/**
 * Resets the window scroll position to the top on every real page navigation.
 * React Router restores no scroll position of its own, so without this a
 * link followed from partway down a long page — the leagues dashboard
 * scrolled to Active or Custom, say — lands on the next page already
 * scrolled down to match.
 *
 * `pathname` is the location the matched ROUTE TABLE renders against, not the
 * raw router location: `AppRoutes` passes the background's while the desktop
 * draft overlay is open, so opening or closing it never resets the grid's own
 * scroll underneath — only a navigation that actually changes the page does.
 *
 * A URL with a fragment names where the page should land, so the page scrolls
 * itself and this component stays out of the way.
 */
export function ScrollToTop({
  pathname,
  hash = "",
}: {
  pathname: string;
  hash?: string;
}) {
  // biome-ignore lint/correctness/useExhaustiveDependencies: pathname drives re-firing on every route change; hash is read at that moment, not a trigger.
  useEffect(() => {
    if (hash === "") window.scrollTo(0, 0);
  }, [pathname]);

  return null;
}
