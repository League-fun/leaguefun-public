import { describe, expect, it } from "vitest";
import { leagueBackFrom, PROFILE_ORIGIN_STATE } from "./leagueOrigin";

describe("leagueBackFrom", () => {
  it("leads to the profile's past leagues from the profile", () => {
    expect(leagueBackFrom(PROFILE_ORIGIN_STATE)).toEqual({
      to: "/profile#past-leagues",
      label: "Back to my profile",
    });
  });

  it.each([
    ["no state", null],
    ["a shared link", undefined],
    ["a string", "profile"],
    ["another origin", { leagueOrigin: "elsewhere" }],
    ["another key", { joinedLeagueId: "l1" }],
  ])("leads to the dashboard for %s", (_name, state) => {
    expect(leagueBackFrom(state)).toEqual({
      to: "/leagues",
      label: "Back to your Leagues",
    });
  });
});
