import { useIsFetching, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { useLocation, useNavigate } from "react-router";
import { PAST_LEAGUES_HASH, PAST_LEAGUES_ID } from "../lib/leagueOrigin";

/**
 * Lands `/profile#past-leagues` on the past-leagues section.
 *
 * The sections above it own their queries and change height as each one
 * settles, so the scroll waits until nothing is fetching. `ScrollToTop`
 * skips a URL with a fragment, so a profile that failed to load scrolls to
 * the top here instead.
 */
export function useRevealPastLeagues(profileSettled: boolean): void {
  const { pathname, search, hash } = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const fetching = useIsFetching();

  useEffect(() => {
    if (!profileSettled || hash !== PAST_LEAGUES_HASH) return;
    // The rendered count can be stale: a child mounted in this commit starts
    // its fetch before this effect runs.
    if (fetching !== 0 || queryClient.isFetching() !== 0) return;
    const section = document.getElementById(PAST_LEAGUES_ID);
    if (section) section.scrollIntoView?.();
    else window.scrollTo(0, 0);
    // Dropping the fragment stops a later refetch from scrolling again.
    navigate(`${pathname}${search}`, { replace: true });
  }, [profileSettled, hash, fetching, queryClient, pathname, search, navigate]);
}
