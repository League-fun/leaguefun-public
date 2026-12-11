import { type League, leagueQuery } from "@leaguefun/core";
import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { useLocation } from "react-router";
import {
  matchPageRoute,
  type PageMeta,
  pageMetaFor,
} from "../../edge/pageMeta";
import { apiClient } from "../lib/api";

/**
 * The browser tab's title, from the same route→meta table the scrapers get.
 *
 * The edge rewrite titles only the first document of a session; every
 * navigation after it is a client-side route change no server sees, so without
 * this the tab, the bookmarks and the history entries all keep the first URL's
 * title. Mounted once in `AppRoutes`; it needs the router and
 * nothing else.
 *
 * A `title` prop per page would be a second table, free to disagree with the
 * card a scraper renders for the same URL and with nothing comparing them.
 */
export function PageTitle() {
  const { pathname } = useLocation();
  const route = matchPageRoute(pathname);
  const leagueId =
    route !== null && (route.kind === "league" || route.kind === "draft")
      ? route.id
      : null;

  /**
   * The same query and key the league and draft pages mount, so this is a cache
   * read or a deduplicated request, never a second fetch.
   *
   * The empty-string id off a non-league route is inert: `enabled` is false, and
   * `queryOptions` needs an id to build a key at all.
   */
  const { data: league } = useQuery({
    ...leagueQuery(apiClient, leagueId ?? ""),
    enabled: leagueId !== null,
  });

  const meta = resolveMeta(route, league, pathname);

  /**
   * `document.title` is DOM lifecycle, not server state, so invariant 4 does
   * not apply. Keyed on the title alone, so a re-render that changes nothing
   * visible does not touch the document.
   */
  useEffect(() => {
    document.title = meta.title;
  }, [meta.title]);

  return null;
}

/**
 * Only `title` is read, but the whole `PageMeta` is built — one function, one
 * set of copy, no second shape to keep in step.
 */
function resolveMeta(
  route: ReturnType<typeof matchPageRoute>,
  league: League | undefined,
  pathname: string,
): PageMeta {
  // `pageMetaFor` is the same decision the Pages Function and the vite plugin
  // make; this component supplies only the query. An unfetched league yields
  // the fallback title, the same string the edge serves when the API cannot
  // answer.
  return pageMetaFor({
    route,
    // The request's own origin, not a baked constant: test.league.fun and
    // league.fun each canonicalize to themselves.
    origin: window.location.origin,
    pathname,
    league,
    nowMs: Date.now(),
  });
}
