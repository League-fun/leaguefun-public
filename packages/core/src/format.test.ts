import { describe, expect, it, vi } from "vitest";
import {
  formatAtomicInput,
  formatBps,
  formatCountdown,
  formatCountdownClock,
  formatDate,
  formatDateTime,
  formatDateTimeUTC,
  formatEth,
  formatLp,
  formatMatchDay,
  formatMinXp,
  formatMonthYear,
  formatPercentChange,
  formatRank,
  formatRoiPercent,
  formatSol,
  formatUsdc,
  formatUsdcAmount,
  formatUsdcRounded,
  formatWinRate,
  formatXp,
  leaguesPlayed,
  parseUsdc,
  shortenHex,
} from "./format.ts";

describe("native and operator amount formatting", () => {
  it("formats SOL beside ETH without float math", () => {
    expect(formatEth(1_234_567_890_123_456n)).toBe("0.001234 ETH");
    expect(formatSol(1_234_567_890n)).toBe("1.234567 SOL");
    expect(formatSol(1n, "up")).toBe("0.000001 SOL");
  });

  it("writes ungrouped decimal input values", () => {
    expect(formatAtomicInput(330_500_000n, 6)).toBe("330.5");
  });
});

describe("formatUsdc", () => {
  it("prints exactly two decimals and cuts sub-cent digits", () => {
    expect(formatUsdc(0)).toBe("0.00");
    expect(formatUsdc(1_500_000)).toBe("1.50");
    expect(formatUsdc(5_000_000)).toBe("5.00");
    expect(formatUsdc(10_000)).toBe("0.01");
    // The owner's balance card read "$30.6796" (docs/DECISIONS.md,
    // 2026-09-09). Cut, not rounded: "30.68" would exceed the balance.
    expect(formatUsdc(30_679_600)).toBe("30.67");
    expect(formatUsdc(1_234_567)).toBe("1.23");
    expect(formatUsdc(1_999_999)).toBe("1.99");
  });

  it("handles bigint and negative values without float drift", () => {
    expect(formatUsdc(123_456_789_123_456_789n)).toBe("123,456,789,123.45");
    expect(formatUsdc(-2_000_000)).toBe("-2.00");
    expect(formatUsdc(-1_999_999)).toBe("-1.99");
  });

  it("groups whole dollars by thousands, and only from four digits", () => {
    expect(formatUsdc(999_000_000)).toBe("999.00");
    expect(formatUsdc(1_000_000_000)).toBe("1,000.00");
    expect(formatUsdc(1_234_500_000)).toBe("1,234.50");
    expect(formatUsdc(1_000_000_000_000n)).toBe("1,000,000.00");
    expect(formatUsdc(-1_000_000_000)).toBe("-1,000.00");
    expect(formatUsdcAmount(1_000_000_000)).toBe("1,000.00 USDC");
  });

  it("labels amounts with the USDC suffix", () => {
    expect(formatUsdcAmount(1_500_000)).toBe("1.50 USDC");
  });
});

describe("formatUsdcRounded", () => {
  it("rounds integer-division dust to whole cents", () => {
    // 4749525 atomic is the shape an on-chain expected payout arrives in.
    expect(formatUsdcRounded(4_749_525)).toBe("$4.75");
    expect(formatUsdcRounded(4_744_999n)).toBe("$4.74");
  });

  it("rounds half up and keeps exact amounts exact", () => {
    expect(formatUsdcRounded(1_005_000)).toBe("$1.01");
    expect(formatUsdcRounded(1_500_000)).toBe("$1.50");
    expect(formatUsdcRounded(0)).toBe("$0.00");
  });

  it("groups whole dollars by thousands", () => {
    expect(formatUsdcRounded(1_234_567_000)).toBe("$1,234.57");
  });

  it("keeps the sign outside the dollar mark", () => {
    expect(formatUsdcRounded(-4_749_525)).toBe("-$4.75");
  });
});

describe("parseUsdc", () => {
  it("accepts the grouped figure formatUsdc prints, round trip", () => {
    expect(parseUsdc("1,234.50")).toBe(1_234_500_000n);
    expect(parseUsdc("1,234,567.891")).toBe(1_234_567_891_000n);
    expect(parseUsdc(formatUsdc(1_234_567_890_000n))).toBe(1_234_567_890_000n);
    // Above a million the printed figure carries two separators.
    expect(parseUsdc(formatUsdc(2_500_000_450_000n))).toBe(2_500_000_450_000n);
    // A whole-dollar balance prints as "1,500.00" — the grouped shape the
    // decimal-comma guard rejects without the fraction.
    expect(parseUsdc(formatUsdc(1_500_000_000n))).toBe(1_500_000_000n);
    expect(parseUsdc("1,500.00")).toBe(1_500_000_000n);
  });

  it("rejects a decimal comma instead of reading it as grouping", () => {
    // A non-US decimal keypad sends "," as the decimal key. "1,5" parsed as
    // 1500 would withdraw ten times the amount, and a transfer is final.
    expect(() => parseUsdc("1,5")).toThrow();
    expect(() => parseUsdc("1,23")).toThrow();
    expect(() => parseUsdc("12,34")).toThrow();
    expect(() => parseUsdc("1,2345")).toThrow();
    expect(() => parseUsdc(",123")).toThrow();
  });

  it("rejects a grouped whole number, where the comma reads either way", () => {
    // "1,500" is 1500 in en-US and 1.5 in de-DE / it-IT / fr-FR. A three-digit
    // tail sits in a valid grouping position, so only the missing fraction
    // separates the two readings — and guessing wrong overdraws by 1000x.
    expect(() => parseUsdc("1,500")).toThrow();
    expect(() => parseUsdc("0,500")).toThrow();
    expect(() => parseUsdc("2,250")).toThrow();
    expect(() => parseUsdc("1,234")).toThrow();
  });

  it("leaves the plain, ungrouped forms alone", () => {
    expect(parseUsdc("1500")).toBe(1_500_000_000n);
    expect(parseUsdc("1.5")).toBe(1_500_000n);
    expect(parseUsdc("0.5")).toBe(500_000n);
  });

  it("reads back what formatUsdc prints, to the cent", () => {
    expect(parseUsdc("1.50")).toBe(1_500_000n);
    expect(parseUsdc("1.234567")).toBe(1_234_567n);
    expect(parseUsdc("-2")).toBe(-2_000_000n);
    // The printed figure carries cents only, so the trip back is to the cent.
    expect(parseUsdc(formatUsdc(987_654n))).toBe(980_000n);
  });

  it("rejects malformed input", () => {
    expect(() => parseUsdc("1.2.3")).toThrow();
    expect(() => parseUsdc("1.1234567")).toThrow(); // 7dp — beyond USDC precision
    expect(() => parseUsdc("abc")).toThrow();
  });
});

describe("formatDate", () => {
  it("formats an ISO timestamp in a fixed locale", () => {
    expect(formatDate("2026-01-05T12:00:00Z", "en-US")).toBe("Jan 5, 2026");
  });
});

describe("formatCountdown", () => {
  const from = Date.parse("2026-01-01T00:00:00Z");

  it("steps through d/h/m granularity", () => {
    expect(formatCountdown("2026-01-04T04:00:00Z", from)).toBe("3d 4h");
    expect(formatCountdown("2026-01-01T04:12:00Z", from)).toBe("4h 12m");
    expect(formatCountdown("2026-01-01T00:12:30Z", from)).toBe("12m");
    expect(formatCountdown("2026-01-01T00:00:30Z", from)).toBe("<1m");
  });

  it("returns 'now' for past instants", () => {
    expect(formatCountdown("2025-12-31T23:59:59Z", from)).toBe("now");
  });

  it("adds the minutes at units:3, but only where a day is being shown", () => {
    // Below a day the default already prints minutes, so units:3 must not
    // invent a fourth magnitude.
    expect(formatCountdown("2026-01-04T04:37:00Z", from, { units: 3 })).toBe(
      "3d 4h 37m",
    );
    expect(formatCountdown("2026-01-01T04:12:00Z", from, { units: 3 })).toBe(
      "4h 12m",
    );
    expect(formatCountdown("2026-01-01T00:12:30Z", from, { units: 3 })).toBe(
      "12m",
    );
    expect(formatCountdown("2025-12-31T23:59:59Z", from, { units: 3 })).toBe(
      "now",
    );
  });

  it("leaves the default two-unit form alone", () => {
    expect(formatCountdown("2026-01-04T04:37:00Z", from)).toBe("3d 4h");
  });
});

describe("formatCountdownClock", () => {
  const from = Date.parse("2026-01-01T00:00:00Z");

  it("renders zero-padded HH:MM:SS, uncapped past 24h", () => {
    expect(formatCountdownClock("2026-01-01T04:54:05Z", from)).toBe("04:54:05");
    expect(formatCountdownClock("2026-01-04T01:02:03Z", from)).toBe("73:02:03");
  });

  it("holds at 00:00:00 once the target has passed, never going negative", () => {
    expect(formatCountdownClock("2025-12-31T23:59:59Z", from)).toBe("00:00:00");
    expect(formatCountdownClock("2026-01-01T00:00:00Z", from)).toBe("00:00:00");
  });
});

describe("display helpers", () => {
  it("formats XP as a grouped number with two decimals, always", () => {
    expect(formatXp(143.78)).toBe("143.78");
    expect(formatXp(1234.6)).toBe("1,234.60");
    expect(formatXp(500)).toBe("500.00");
    expect(formatXp(0)).toBe("0.00");
    expect(formatXp(Number.NaN)).toBe("0.00");
  });

  it("formats an XP gate's minimum as a grouped whole number", () => {
    expect(formatMinXp(100)).toBe("100");
    expect(formatMinXp(1500)).toBe("1,500");
    expect(formatMinXp(Number.NaN)).toBe("0");
  });

  it("keeps XP distinct between players who used to round together", () => {
    expect(formatXp(143.4)).not.toBe(formatXp(143.6));
  });

  it("signs LP and keeps two decimals", () => {
    expect(formatLp(12.34)).toBe("+12.34");
    expect(formatLp(-3)).toBe("-3.00");
    // No sign on zero — the league sidebar's resting state reads "0.00 LP".
    expect(formatLp(0)).toBe("0.00");
  });

  it("keeps LP distinct between players one decimal used to collapse", () => {
    expect(formatLp(12.34)).not.toBe(formatLp(12.38));
  });

  it("renders a null win rate as an em dash, not 0%", () => {
    // null means no games played; 0% would misreport a new player.
    expect(formatWinRate(null)).toBe("—");
    expect(formatWinRate(0.5)).toBe("50%");
    expect(formatWinRate(0.666)).toBe("67%");
  });

  it("sums won + lost for leagues played", () => {
    expect(leaguesPlayed(2, 1)).toBe(3);
    expect(leaguesPlayed(0, 0)).toBe(0);
  });

  it("formats basis points as a percent", () => {
    expect(formatBps(3_000)).toBe("30%");
    expect(formatBps(3_050)).toBe("30.5%");
    expect(formatBps(500)).toBe("5%");
  });

  it("shortens hashes and addresses, leaving short strings alone", () => {
    expect(shortenHex("0x1234567890abcdef1234567890abcdef12345678")).toBe(
      "0x1234…5678",
    );
    expect(shortenHex("0xabc")).toBe("0xabc");
  });

  it("renders ordinal ranks, including the teens", () => {
    expect(formatRank(1)).toBe("1st");
    expect(formatRank(2)).toBe("2nd");
    expect(formatRank(3)).toBe("3rd");
    expect(formatRank(4)).toBe("4th");
    expect(formatRank(11)).toBe("11th");
    expect(formatRank(12)).toBe("12th");
    expect(formatRank(13)).toBe("13th");
    expect(formatRank(21)).toBe("21st");
    expect(formatRank(113)).toBe("113th");
  });

  it("formats a short timestamp for match times", () => {
    expect(formatDateTime("2026-01-05T18:30:00Z", "en-US")).toContain("Jan 5");
  });

  it("reads a UTC timestamp in UTC whatever the runtime zone", () => {
    vi.stubEnv("TZ", "Europe/Rome");
    try {
      expect(formatDateTime("2026-11-03T14:00:00Z", "en-US")).toBe(
        "Nov 3, 15:00",
      );
      expect(formatDateTimeUTC("2026-11-03T14:00:00Z", "en-US")).toBe(
        "Nov 3, 14:00",
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("formatMatchDay", () => {
  // Local time on purpose: the function compares local calendar days, so a UTC
  // literal would make this test pass or fail by the runner's zone.
  const at = (dayOffset: number, hour: number) => {
    const now = new Date(2026, 2, 6, 12, 0, 0);
    return new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() + dayOffset,
      hour,
      0,
      0,
    );
  };
  const now = at(0, 12).getTime();

  it("names the three days a player thinks in", () => {
    expect(formatMatchDay(at(0, 18).toISOString(), now, "en-US")).toBe(
      "Today, 18:00",
    );
    expect(formatMatchDay(at(1, 9).toISOString(), now, "en-US")).toBe(
      "Tomorrow, 09:00",
    );
    expect(formatMatchDay(at(-1, 21).toISOString(), now, "en-US")).toBe(
      "Yesterday, 21:00",
    );
  });

  it("falls back to a weekday for anything further out", () => {
    const label = formatMatchDay(at(4, 15).toISOString(), now, "en-US");
    expect(label).toContain("15:00");
    expect(label).not.toContain("Today");
    expect(label).not.toContain("Tomorrow");
  });

  it("crosses midnight by CALENDAR day, not by elapsed hours", () => {
    // Two hours apart, two different calendar days.
    expect(formatMatchDay(at(0, 23).toISOString(), now, "en-US")).toContain(
      "Today",
    );
    expect(formatMatchDay(at(1, 1).toISOString(), now, "en-US")).toContain(
      "Tomorrow",
    );
  });

  it("echoes an unparseable timestamp instead of printing 'Invalid Date'", () => {
    expect(formatMatchDay("not-a-date", now)).toBe("not-a-date");
  });
});

describe("formatPercentChange", () => {
  it("signs a gain, keeps the minus on a loss, and leaves zero unsigned", () => {
    expect(formatPercentChange(4.24)).toBe("+4.2%");
    expect(formatPercentChange(-1.05)).toBe("-1.1%");
    expect(formatPercentChange(0)).toBe("0.0%");
  });

  it("renders a dash rather than NaN%", () => {
    expect(formatPercentChange(Number.NaN)).toBe("—");
    expect(formatPercentChange(Number.POSITIVE_INFINITY)).toBe("—");
  });

  // 8.25 is exactly representable in binary64 (33/4), so this is a genuine
  // decimal tie, not float noise landing near one. JS's toFixed ties away
  // from zero (8.3); Go's fmt %.1f — apps/api/pkg/push's formatScore, the
  // lock-screen mirror of this function — ties to even (8.2) for the
  // identical input, pinned by TestFormatScore_TieBreakDiffersFromJS. Kept
  // as an accepted, documented skew rather than a bug: see that Go test's
  // comment and formatScore's own doc for why it isn't worth chasing.
  it("ties away from zero on an exact decimal tie", () => {
    expect(formatPercentChange(0.0825 * 100)).toBe("+8.3%");
  });
});

describe("formatRoiPercent", () => {
  it("rounds to a whole percent and signs a gain", () => {
    expect(formatRoiPercent(244)).toBe("+244%");
    expect(formatRoiPercent(243.6)).toBe("+244%");
  });

  it("leaves a total loss unsigned", () => {
    expect(formatRoiPercent(0)).toBe("0%");
  });

  it("renders a dash for no stake to divide by, or a non-finite input", () => {
    expect(formatRoiPercent(null)).toBe("—");
    expect(formatRoiPercent(Number.NaN)).toBe("—");
  });
});

describe("formatMonthYear", () => {
  it("prints the month name and the year, and nothing else", () => {
    expect(formatMonthYear("2026-07-15T12:00:00Z", "en-US")).toBe("July 2026");
    expect(formatMonthYear("2025-11-15T12:00:00Z", "en-US")).toBe(
      "November 2025",
    );
  });
});

describe("an unparseable timestamp", () => {
  it("comes back verbatim from every date formatter, never as a throw", () => {
    for (const bad of ["", "garbage", "2026-13-45"]) {
      expect(formatDate(bad, "en-US")).toBe(bad);
      expect(formatDateTime(bad, "en-US")).toBe(bad);
      expect(formatMonthYear(bad, "en-US")).toBe(bad);
    }
  });
});
