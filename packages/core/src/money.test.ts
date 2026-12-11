import { describe, expect, it } from "vitest";
import { formatUsdc, formatUsdcCompact, formatUsdcRounded } from "./format.ts";
import {
  applyBps,
  atomicFromCents,
  centsFromAtomic,
  clampCents,
  clampCount,
  entryFeeSplitPercents,
  estimatePrizePool,
  fractionFromBps,
  isFreeEntry,
  parseAtomic,
  parseAtomicOr0,
  parseDecimalAtomic,
  parseUsdcDecimal,
  U64_MAX,
} from "./money.ts";

describe("atomicFromCents", () => {
  // These are the numbers the backend produces. entryFeeToTokenAmount is
  // `cents * 10^decimals / 100`, so a config `entry_fee: 5` (5 whole USDC)
  // becomes 500 cents on the wire and 5_000_000 atomic on-chain. Getting this
  // wrong means approving the wrong allowance and a reverted join.
  it("matches the backend's cents -> atomic conversion", () => {
    expect(atomicFromCents(500)).toBe(5_000_000n);
    expect(atomicFromCents(2_000)).toBe(20_000_000n);
    expect(atomicFromCents(10_000)).toBe(100_000_000n);
    expect(atomicFromCents(1)).toBe(10_000n);
    expect(atomicFromCents(0)).toBe(0n);
  });

  it("round-trips through the display formatter", () => {
    expect(formatUsdc(atomicFromCents(500))).toBe("5.00");
    expect(formatUsdc(atomicFromCents(1_999))).toBe("19.99");
  });

  it("survives amounts past Number.MAX_SAFE_INTEGER in atomic units", () => {
    // 10 billion USDC in cents — atomic value exceeds 2^53.
    const cents = 1_000_000_000_000;
    expect(atomicFromCents(cents)).toBe(10_000_000_000_000_000n);
    expect(centsFromAtomic(atomicFromCents(cents))).toBe(BigInt(cents));
  });

  it("is exactly inverted by centsFromAtomic", () => {
    for (const cents of [0, 1, 99, 500, 123_456]) {
      expect(centsFromAtomic(atomicFromCents(cents))).toBe(BigInt(cents));
    }
  });

  it("truncates sub-cent dust rather than rounding up", () => {
    expect(centsFromAtomic(19_999n)).toBe(1n);
  });
});

describe("parseUsdcDecimal", () => {
  it("keeps the scale of decimal USDC text", () => {
    expect(parseUsdcDecimal("12.123456")).toBe(12_123_456n);
    expect(parseUsdcDecimal("12.5")).toBe(12_500_000n);
    expect(parseUsdcDecimal("49")).toBe(49_000_000n);
    expect(parseUsdcDecimal("0.000001")).toBe(1n);
    expect(parseUsdcDecimal("0")).toBe(0n);
  });

  it.each(["1.0000001", "1e6", "-1", "01", "1.", ".5", " 1", "Infinity", ""])(
    "rejects %j",
    (value) => {
      expect(parseUsdcDecimal(value)).toBeNull();
    },
  );

  it("accepts at most 18 whole digits", () => {
    expect(parseUsdcDecimal("999999999999999999.999999")).toBe(10n ** 24n - 1n);
    expect(parseUsdcDecimal("1000000000000000000")).toBeNull();
  });
});

describe("parseDecimalAtomic", () => {
  it("returns null above the bound, so an encoder never throws", () => {
    expect(parseDecimalAtomic("18446744073709.551615", 6, U64_MAX)).toBe(
      U64_MAX,
    );
    expect(parseDecimalAtomic("18446744073709.551616", 6, U64_MAX)).toBeNull();
    expect(parseDecimalAtomic("20000000000", 9, U64_MAX)).toBeNull();
  });

  it("bounds a whole number at uint256 by default", () => {
    expect(parseDecimalAtomic((2n ** 256n - 1n).toString(), 0)).toBe(
      2n ** 256n - 1n,
    );
    expect(parseDecimalAtomic((2n ** 256n).toString(), 0)).toBeNull();
    expect(parseDecimalAtomic("-1", 0)).toBeNull();
  });
});

describe("parseAtomic", () => {
  it("parses the API's uint256-as-string money fields", () => {
    expect(parseAtomic("5000000")).toBe(5_000_000n);
    expect(parseAtomic("0")).toBe(0n);
    expect(parseAtomic("-42")).toBe(-42n);
    expect(parseAtomic(" 100 ")).toBe(100n);
  });

  it("returns null rather than throwing on malformed input", () => {
    // These strings come off the network — a bad one should degrade a card,
    // not blow up a render.
    expect(parseAtomic("1.5")).toBeNull();
    expect(parseAtomic("abc")).toBeNull();
    expect(parseAtomic("")).toBeNull();
    expect(parseAtomic(null)).toBeNull();
    expect(parseAtomic(undefined)).toBeNull();
  });

  it("falls back to zero through parseAtomicOr0", () => {
    expect(parseAtomicOr0("nope")).toBe(0n);
    expect(parseAtomicOr0("7")).toBe(7n);
  });
});

describe("isFreeEntry", () => {
  it("treats zero (and defensive negatives) as free", () => {
    expect(isFreeEntry(0)).toBe(true);
    expect(isFreeEntry(-1)).toBe(true);
    expect(isFreeEntry(1)).toBe(false);
  });
});

describe("estimatePrizePool", () => {
  it("nets the 5% owner fee off entries and adds the sponsor seed whole", () => {
    const rows: [string, Parameters<typeof estimatePrizePool>[0], bigint][] = [
      // 4 x 500c gross = 2000c; the contract escrows prizeAmount (95%).
      [
        "entry fees only",
        { entry_fee: 500, sponsor_amount_usdt: 0, participant_count: 4 },
        19_000_000n,
      ],
      // received 5_000_000, ownerFee 250_000, prizeAmount 4_750_000, as in
      // applyLeague.
      [
        "a single entry",
        { entry_fee: 500, sponsor_amount_usdt: 0, participant_count: 1 },
        4_750_000n,
      ],
      [
        "a sponsored free league is the seed alone",
        { entry_fee: 0, sponsor_amount_usdt: 5_000, participant_count: 12 },
        50_000_000n,
      ],
      // 3 x 1000c -> 2850c net, plus the 5000c seed `sponsorLeague` takes no
      // fee on.
      [
        "entries plus a seed",
        { entry_fee: 1_000, sponsor_amount_usdt: 5_000, participant_count: 3 },
        78_500_000n,
      ],
    ];
    for (const [name, league, pool] of rows) {
      expect(estimatePrizePool(league), name).toBe(pool);
    }
  });

  it("clamps a nonsensical negative participant count to zero", () => {
    expect(
      estimatePrizePool({
        entry_fee: 500,
        sponsor_amount_usdt: 0,
        participant_count: -3,
      }),
    ).toBe(0n);
  });

  it("keeps sub-cent dust atomic and leaves rounding to the display edge", () => {
    // 250c is not a multiple of 20c, so the 5% fee splits a cent: received
    // 2_500_000, ownerFee 125_000, prizeAmount 2_375_000 ($2.375) per entry.
    expect(
      estimatePrizePool({
        entry_fee: 250,
        sponsor_amount_usdt: 0,
        participant_count: 3,
      }),
    ).toBe(7_125_000n);
    expect(formatUsdcRounded(7_125_000n)).toBe("$7.13");
    expect(formatUsdcCompact(7_125_000n)).toBe("$7.13");
  });

  it("clamps a malformed entry fee instead of crashing the render", () => {
    // Negative fees degrade to the seed alone; NaN degrades the same way
    // rather than throwing out of BigInt() mid-render.
    expect(
      estimatePrizePool({
        entry_fee: -500,
        sponsor_amount_usdt: 0,
        participant_count: 8,
      }),
    ).toBe(0n);
    expect(
      estimatePrizePool({
        entry_fee: NaN,
        sponsor_amount_usdt: 0,
        participant_count: 8,
      }),
    ).toBe(0n);
    expect(
      estimatePrizePool({
        entry_fee: 500,
        sponsor_amount_usdt: 0,
        participant_count: NaN,
      }),
    ).toBe(0n);
    expect(clampCents(NaN)).toBe(0);
    expect(clampCents(-500)).toBe(0);
    expect(clampCount(NaN)).toBe(0);
  });
});

describe("entryFeeSplitPercents", () => {
  it("derives the player-facing split from the contract fee", () => {
    // The onboarding copy interpolates this, so prose follows the constant.
    expect(entryFeeSplitPercents()).toEqual({ pooled: 95, kept: 5 });
  });
});

describe("basis points", () => {
  it("converts to a fraction", () => {
    expect(fractionFromBps(3_000)).toBe(0.3);
    expect(fractionFromBps(5_000)).toBe(0.5);
  });

  it("applies a share with Solidity's truncation, not rounding", () => {
    expect(applyBps(1_000_000n, 3_000)).toBe(300_000n);
    // 999 * 3000 / 10000 = 299.7 → 299 on-chain.
    expect(applyBps(999n, 3_000)).toBe(299n);
  });
});

describe("formatUsdcCompact", () => {
  it("keeps small amounts exact and abbreviates large ones", () => {
    expect(formatUsdcCompact(atomicFromCents(500))).toBe("$5.00");
    expect(formatUsdcCompact(atomicFromCents(99_999))).toBe("$999.99");
    expect(formatUsdcCompact(atomicFromCents(120_000))).toBe("$1.2k");
    expect(formatUsdcCompact(atomicFromCents(500_000))).toBe("$5k");
    expect(formatUsdcCompact(atomicFromCents(250_000_000))).toBe("$2.5m");
  });

  it("rounds netted-pool dust to whole cents below $1000", () => {
    expect(formatUsdcCompact(7_125_000n)).toBe("$7.13");
  });

  it("abbreviates a pool that rounds up past $1000", () => {
    expect(formatUsdcCompact(999_995_000n)).toBe("$1k");
  });
});
