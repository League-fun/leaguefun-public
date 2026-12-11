import { describe, expect, it } from "vitest";
import { USDC_ONE } from "./money.ts";
import { buildSharePnLCard, pnlTier, sharePnlFilename } from "./pnl.ts";

describe("pnlTier", () => {
  // roiPercent is GROSS — payout as a percent of the stake, so 100 is
  // break-even (see SharePnLCard.roiPercent's own doc). The tiers below are
  // NET gain/loss on that stake, i.e. gross minus the 100-point break-even
  // offset — every threshold here is written in gross terms for that reason.

  it("is 'none' at break-even or a net loss, never at a gross payout below 100", () => {
    expect(pnlTier(100, 1n)).toBe("none"); // exact break-even: net 0%
    // A tied league under a non-floored split (distribution.go's
    // `useFloor=false`): every player gets back 95% of their stake. Gross
    // 95% is a 5% NET LOSS, not a win — this case must not draw glowing
    // "+95%" win art.
    expect(pnlTier(95, 1n)).toBe("none");
    expect(pnlTier(0, 1n)).toBe("none");
  });

  it("draws each net-gain tier from just above its lower edge up to and including its upper edge", () => {
    // FloorBps guarantees a paid winner's gross payout is at least their fee
    // back, so the smallest reachable "win" is just over 100 gross.
    const rows: [number, string][] = [
      [100.01, "win"],
      [150, "win"], // net +50%
      [150.01, "good"],
      [300, "good"], // net +200%
      [300.01, "high"],
      [10_000, "high"],
    ];
    for (const [roi, tier] of rows) {
      expect(pnlTier(roi, 1n), `gross ${roi}`).toBe(tier);
    }
  });

  it("treats a non-finite ROI as no win rather than falling through to 'high'", () => {
    // Every `<=` comparison is false for NaN, so without an explicit guard
    // this falls through every branch to the last one.
    expect(pnlTier(Number.NaN, 1n)).toBe("none");
    expect(pnlTier(Number.POSITIVE_INFINITY, 1n)).toBe("none");
  });

  it("falls back to dollar breakpoints for a free entry (no ROI to divide by)", () => {
    expect(pnlTier(null, 0n)).toBe("none");
    expect(pnlTier(null, 49n * USDC_ONE + 999_999n)).toBe("none");
    expect(pnlTier(null, 50n * USDC_ONE)).toBe("win");
    expect(pnlTier(null, 99n * USDC_ONE + 999_999n)).toBe("win");
    expect(pnlTier(null, 100n * USDC_ONE)).toBe("good");
    expect(pnlTier(null, 249n * USDC_ONE + 999_999n)).toBe("good");
    expect(pnlTier(null, 250n * USDC_ONE)).toBe("high");
    expect(pnlTier(null, -1n * USDC_ONE)).toBe("none");
  });
});

describe("buildSharePnLCard", () => {
  const league = {
    name: "Degen Summer '26 - #7",
    end_time: "2026-08-09T00:00:00Z",
    participant_count: 8,
    entry_fee: 500, // $5.00
  };

  it("returns null with no standings row — nothing of the viewer's to share", () => {
    expect(buildSharePnLCard({ league, entry: null })).toBeNull();
    expect(buildSharePnLCard({ league, entry: undefined })).toBeNull();
  });

  it("parses the atomic payout and picks the art tier from the ROI it produces", () => {
    const card = buildSharePnLCard({
      league,
      entry: {
        rank: 2,
        lp: 7.5,
        expected_payout_usdt: "120000000", // 120.00 USDC
        captain: "bitcoin",
        players: ["ethereum", "solana", "", ""],
      },
    });

    expect(card).toEqual({
      leagueName: "Degen Summer '26 - #7",
      endedIso: "2026-08-09T00:00:00Z",
      players: 8,
      rank: 2,
      // Captain first, then starters — empty reserve slots dropped, not padded.
      teamCoinIds: ["bitcoin", "ethereum", "solana"],
      // No `short_coins` on the row — an older API, or a team that ran every
      // coin Up. Both mean the same thing and both draw no arrows.
      teamShortCoinIds: [],
      pointsEarned: 7.5,
      totalPrizeAtomic: 120_000_000n,
      roiPercent: 2400, // $120 back on a $5 stake — well past the +200% breakpoint
      tier: "high",
    });
  });

  it("marks the Down coins on the roster it actually draws", () => {
    const card = buildSharePnLCard({
      league,
      entry: {
        rank: 2,
        lp: 7.5,
        expected_payout_usdt: "12200000",
        captain: "bitcoin",
        players: ["ethereum", "solana"],
        // "tron" is not on this card's roster — a wider or stale set must not
        // mark a coin the card never shows.
        short_coins: ["bitcoin", "solana", "tron"],
      },
    });

    expect(card?.teamCoinIds).toEqual(["bitcoin", "ethereum", "solana"]);
    expect(card?.teamShortCoinIds).toEqual(["bitcoin", "solana"]);
  });

  it("computes ROI as the payout's percent of the stake, not net profit", () => {
    // The card's own worked example: a $5 entry returning $12.20 is +244%
    // of the stake back, not the net-profit +144%.
    const card = buildSharePnLCard({
      league,
      entry: {
        rank: 2,
        lp: 4.04,
        expected_payout_usdt: "12200000", // 12.20 USDC
        captain: "bitcoin",
        players: [],
      },
    });

    expect(card?.roiPercent).toBeCloseTo(244, 5);
  });

  it("has no ROI on a free entry — nothing to divide the payout by", () => {
    const card = buildSharePnLCard({
      league: { ...league, entry_fee: 0 },
      entry: {
        rank: 1,
        lp: 10,
        expected_payout_usdt: "50000000",
        captain: "bitcoin",
        players: [],
      },
    });

    expect(card?.roiPercent).toBeNull();
  });

  it("survives an unparseable payout as zero — a no-win card, not a crash", () => {
    const card = buildSharePnLCard({
      league,
      entry: {
        rank: 5,
        lp: -2,
        expected_payout_usdt: "not-a-number",
        captain: "bitcoin",
        players: [],
      },
    });

    expect(card?.totalPrizeAtomic).toBe(0n);
    expect(card?.tier).toBe("none");
    expect(card?.teamCoinIds).toEqual(["bitcoin"]);
  });

  it("clamps a negative payout to zero — a payout is never actually negative", () => {
    // parseAtomicOr0 accepts a leading "-" (it's the general atomic-string
    // parser), so a malformed wire value must not paint the card with
    // negative "earnings".
    const card = buildSharePnLCard({
      league,
      entry: {
        rank: 3,
        lp: 1,
        expected_payout_usdt: "-5000000",
        captain: "bitcoin",
        players: [],
      },
    });

    expect(card?.totalPrizeAtomic).toBe(0n);
    expect(card?.tier).toBe("none");
  });
});

describe("sharePnlFilename", () => {
  it("slugifies the league name", () => {
    expect(sharePnlFilename("Degen Summer '26 - #7")).toBe(
      "leaguefun-pnl-degen-summer-26-7.png",
    );
  });

  it("falls back to 'league' when nothing alphanumeric survives", () => {
    expect(sharePnlFilename("!!!")).toBe("leaguefun-pnl-league.png");
  });

  it("collapses runs of separators to a single hyphen", () => {
    expect(sharePnlFilename("  Wild   &&  Wooly!!  ")).toBe(
      "leaguefun-pnl-wild-wooly.png",
    );
  });
});
