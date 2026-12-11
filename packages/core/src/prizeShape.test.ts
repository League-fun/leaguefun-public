import { describe, expect, it } from "vitest";
import {
  FIXED_PRIZE_SPLIT_PRESETS,
  fixedPrizeSplitIssue,
  MAX_FIXED_PRIZE_PLACES,
  ordinal,
  prizeShapeDescription,
  wholePercentFieldValue,
  wholePercentToBps,
} from "./prizeShape.ts";

describe("fixedPrizeSplitIssue", () => {
  it("accepts the quick fills and the default ladder", () => {
    expect(fixedPrizeSplitIssue(undefined)).toBeNull();
    expect(
      fixedPrizeSplitIssue(FIXED_PRIZE_SPLIT_PRESETS.winnerTakesAll),
    ).toBeNull();
    expect(fixedPrizeSplitIssue(FIXED_PRIZE_SPLIT_PRESETS.topThree)).toBeNull();
    expect(fixedPrizeSplitIssue([7_000, 1_000, 1_000, 1_000])).toBeNull();
    expect(
      fixedPrizeSplitIssue(Array(MAX_FIXED_PRIZE_PLACES).fill(100)),
    ).toBeNull();
  });

  it.each([
    [[10_100], "add up"],
    [[5_000, 2_000, 3_000], "same as or less"],
    [Array(MAX_FIXED_PRIZE_PLACES + 1).fill(100), "at most 100"],
    [[10_000, 0], "at least 1%"],
    [[9_850, 150], "whole percentages"],
  ] as const)("rejects %j", (split, message) => {
    expect(fixedPrizeSplitIssue(split)).toContain(message);
  });
});

it("formats English ordinals beyond the podium", () => {
  expect([4, 11, 12, 13, 21, 22, 23, 100].map(ordinal)).toEqual([
    "4th",
    "11th",
    "12th",
    "13th",
    "21st",
    "22nd",
    "23rd",
    "100th",
  ]);
});

describe("prizeShapeDescription", () => {
  it("describes the stored ladder share and fixed place weights", () => {
    expect(
      prizeShapeDescription({
        winner_share_bps: 5_000,
        fixed_prize_split_bps: [],
      }),
    ).toBe("About 50% of participants share the prize pool.");
    expect(
      prizeShapeDescription({
        fixed_prize_split_bps: FIXED_PRIZE_SPLIT_PRESETS.winnerTakesAll,
      }),
    ).toBe(
      "Fixed place weights: 1st 100%. There is no entry-fee minimum. Tied players share their places, and filled places receive any unused share.",
    );
    expect(
      prizeShapeDescription({
        fixed_prize_split_bps: FIXED_PRIZE_SPLIT_PRESETS.topThree,
      }),
    ).toBe(
      "Fixed place weights: 1st 50%, 2nd 30%, 3rd 20%. There is no entry-fee minimum. Tied players share their places, and filled places receive any unused share.",
    );
  });

  it("drops the entry-fee clause on a free league", () => {
    expect(
      prizeShapeDescription({
        fixed_prize_split_bps: FIXED_PRIZE_SPLIT_PRESETS.winnerTakesAll,
        entry_fee: 0,
      }),
    ).toBe(
      "Fixed place weights: 1st 100%. Tied players share their places, and filled places receive any unused share.",
    );
    expect(
      prizeShapeDescription({
        fixed_prize_split_bps: FIXED_PRIZE_SPLIT_PRESETS.winnerTakesAll,
        entry_fee: 500,
      }),
    ).toContain("There is no entry-fee minimum.");
  });

  it("summarizes a long fixed split with its first and last places", () => {
    expect(
      prizeShapeDescription({
        fixed_prize_split_bps: [3_000, 2_000, 1_500, 1_000, 1_000, 1_000, 500],
      }),
    ).toBe(
      "Fixed place weights, 7 places: 1st 30%, 2nd 20%, down to 5% for 7th. There is no entry-fee minimum. Tied players share their places, and filled places receive any unused share.",
    );
  });
});

it("converts whole percentages to basis points", () => {
  expect(wholePercentToBps(50)).toBe(5_000);
});

describe("wholePercentFieldValue", () => {
  it("reads one to three digits as basis points", () => {
    expect(wholePercentFieldValue("5", 3_000)).toBe(500);
    expect(wholePercentFieldValue("50", 3_000)).toBe(5_000);
    expect(wholePercentFieldValue("100", 3_000)).toBe(10_000);
  });

  it("clears the place on an empty box", () => {
    expect(wholePercentFieldValue("", 5_000)).toBe(0);
  });

  it("keeps the value the box had for anything else", () => {
    // A half-typed decimal, a paste with a sign, and four digits: each one
    // would otherwise empty the box the digits are still showing.
    expect(wholePercentFieldValue("50.", 5_000)).toBe(5_000);
    expect(wholePercentFieldValue("50.5", 5_000)).toBe(5_000);
    expect(wholePercentFieldValue("50%", 5_000)).toBe(5_000);
    expect(wholePercentFieldValue("-5", 5_000)).toBe(5_000);
    expect(wholePercentFieldValue("1000", 5_000)).toBe(5_000);
  });
});
