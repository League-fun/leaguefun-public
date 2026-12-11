import { useCallback, useMemo, useSyncExternalStore } from "react";

/**
 * Subscribe to a CSS media query.
 *
 * The app's breakpoints live in CSS, so anything branching in JavaScript asks
 * the same CSS rather than the user agent string. Sniffing the UA is how a
 * screen ends up with two markup trees, one of them unreachable.
 *
 * `useSyncExternalStore` rather than `useEffect` + `useState`: the browser
 * already owns this value, and the store gives the right answer on the FIRST
 * render instead of a frame of `false` — for the route overlay, the difference
 * between a page that flashes and one that does not.
 *
 * The server snapshot is `false` because there is no viewport to measure;
 * "narrow until proven otherwise" is the mobile-first answer.
 */
export function useMediaQuery(query: string): boolean {
  const list = useMemo(() => matchMediaOrNull(query), [query]);

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!list) return () => {};
      list.addEventListener("change", onStoreChange);
      return () => list.removeEventListener("change", onStoreChange);
    },
    [list],
  );

  const getSnapshot = useCallback(() => list?.matches ?? false, [list]);

  return useSyncExternalStore(subscribe, getSnapshot, () => false);
}

/**
 * `matchMedia` is missing in a non-browser environment, and some jsdom builds
 * ship without it. A missing implementation must read as "the query does not
 * match", never as a crash on the render path.
 */
function matchMediaOrNull(query: string): MediaQueryList | null {
  if (typeof window === "undefined") return null;
  if (typeof window.matchMedia !== "function") return null;
  return window.matchMedia(query);
}
