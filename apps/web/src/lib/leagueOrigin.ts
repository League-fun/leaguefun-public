/**
 * Where a league page was opened from, so its back link returns there.
 *
 * `/leagues/:id` is one page with two entrances: the dashboard and the past
 * leagues on the profile. The URL is the same for both, so the entrance
 * rides in the navigation's location state. A shared link or a fresh tab
 * carries no state and gets the dashboard.
 */

/** The profile's past-leagues section, as a URL fragment and as an element id. */
export const PAST_LEAGUES_HASH = "#past-leagues";
export const PAST_LEAGUES_ID = PAST_LEAGUES_HASH.slice(1);

const KEY = "leagueOrigin";

/** The state a link to a league carries when it sits on the profile. */
export const PROFILE_ORIGIN_STATE = { [KEY]: "profile" } as const;

export interface LeagueBack {
  to: string;
  label: string;
}

const DASHBOARD_BACK: LeagueBack = {
  to: "/leagues",
  label: "Back to your Leagues",
};

const PROFILE_BACK: LeagueBack = {
  to: `/profile${PAST_LEAGUES_HASH}`,
  label: "Back to my profile",
};

export function leagueBackFrom(state: unknown): LeagueBack {
  if (!state || typeof state !== "object") return DASHBOARD_BACK;
  return (state as Record<string, unknown>)[KEY] === "profile"
    ? PROFILE_BACK
    : DASHBOARD_BACK;
}
