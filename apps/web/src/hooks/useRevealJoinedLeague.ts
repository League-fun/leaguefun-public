import { useEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router";

/**
 * The leagues list, arrived at from a finished join, brings the joined league
 * into view (docs/DECISIONS.md, 2026-09-17). The list has four sections and a
 * horizontal carousel, so the card is otherwise wherever it happens to be.
 */

const KEY = "joinedLeagueId";

export interface JoinedLeagueState {
  [KEY]: string;
}

/** The `state` the join sheet's exit carries to `/leagues`. */
export function joinedLeagueState(leagueId: string): JoinedLeagueState {
  return { [KEY]: leagueId };
}

/** The league a navigation came from joining, or null. */
export function joinedLeagueFrom(state: unknown): string | null {
  if (!state || typeof state !== "object") return null;
  const id = (state as Partial<JoinedLeagueState>)[KEY];
  return typeof id === "string" && id !== "" ? id : null;
}

/** The card's own selector. `CSS.escape` because an id is API data. */
function leagueCardSelector(leagueId: string): string {
  return `[data-league-id="${CSS.escape(leagueId)}"]`;
}

/**
 * Scrolls the joined league's card into view once the list has rendered.
 *
 * The state is then removed from the history entry. Otherwise Back from that
 * league's page lands on this entry again and scrolls to the card a second
 * time, over the position the player left.
 */
export function useRevealJoinedLeague(listReady: boolean): void {
  const location = useLocation();
  const navigate = useNavigate();
  const leagueId = joinedLeagueFrom(location.state);
  // Keyed by league, not a bare flag. Clearing the state below is the real
  // latch; this only stops a second run in the window before that commits. A
  // flag would also swallow a later arrival carrying a DIFFERENT league on the
  // same mount, which is "the joined league", not "the first one".
  const revealed = useRef<string | null>(null);

  useEffect(() => {
    if (!listReady || leagueId === null || revealed.current === leagueId)
      return;
    revealed.current = leagueId;
    // `center` keeps the card clear of the fixed app header; `nearest` moves
    // the Active carousel only as far as the card needs.
    document
      .querySelector(leagueCardSelector(leagueId))
      ?.scrollIntoView({ block: "center", inline: "nearest" });
    navigate(`${location.pathname}${location.search}`, {
      replace: true,
      state: null,
    });
  }, [listReady, leagueId, location.pathname, location.search, navigate]);
}
