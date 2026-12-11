import { describe, expect, it } from "vitest";
import { claimPlace } from "./claim.ts";
import { withLeagueWallet } from "./claimLeagueWallet.ts";

const FARCASTER = "0x00000000000000000000000000000000000000fc" as const;
const LEAGUE = "0x00000000000000000000000000000000000000e1" as const;

describe("withLeagueWallet", () => {
  it("adds the League.fun wallet when the set lacks it", () => {
    expect(withLeagueWallet([FARCASTER], LEAGUE)).toEqual([FARCASTER, LEAGUE]);
  });

  it("does not add it twice, whatever the case", () => {
    const upper = `0x${LEAGUE.slice(2).toUpperCase()}`;
    expect(withLeagueWallet([LEAGUE], upper)).toEqual([LEAGUE]);
    expect(withLeagueWallet([upper as `0x${string}`], LEAGUE)).toEqual([upper]);
  });

  it("ignores a missing or malformed value", () => {
    expect(withLeagueWallet([FARCASTER], null)).toEqual([FARCASTER]);
    expect(withLeagueWallet([FARCASTER], undefined)).toEqual([FARCASTER]);
    expect(withLeagueWallet([FARCASTER], "0x123")).toEqual([FARCASTER]);
  });

  it("is claimed on the website when the host signer holds another wallet", () => {
    expect(
      claimPlace({
        onWeb: false,
        wallet: LEAGUE,
        signable: [FARCASTER],
        miniAppRecorded: null,
      }),
    ).toBe("website");
  });

  it("is claimed in the mini app when the League.fun wallet signs there", () => {
    expect(
      claimPlace({
        onWeb: false,
        wallet: LEAGUE,
        signable: [LEAGUE, FARCASTER],
        miniAppRecorded: null,
      }),
    ).toBe("here");
  });
});
