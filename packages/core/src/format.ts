/**
 * Formatting for the UI edge. Money stays atomic USDC (6 decimals) everywhere
 * else, so these are the only conversions to display strings.
 */

const USDC_DECIMALS = 6;

/**
 * "1,234" — the whole dollars with a comma every three digits, the en-US
 * grouping every other number in the app uses (`formatXp`). String work on
 * the bigint's digits, so a balance past 2^53 groups correctly too.
 */
function groupThousands(whole: bigint): string {
  return whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * Format an atomic USDC amount (6dp) as a decimal string with exactly two
 * fraction digits. Whole dollars are grouped by thousands. BigInt math, so
 * no float drift.
 *
 *   formatUsdc(1_500_000)      → "1.50"
 *   formatUsdc(30_679_600)     → "30.67"
 *   formatUsdc(1_234_500_000)  → "1,234.50"
 *   formatUsdc(-2_000_000)     → "-2.00"
 *
 * Sub-cent digits are cut, not rounded, so the printed magnitude never
 * exceeds the atomic magnitude. A balance the player reads is a balance they
 * can withdraw (docs/DECISIONS.md, 2026-09-09). `parseUsdc` reads it back: it
 * accepts a comma only in a grouping position followed by a fraction, which
 * is what this always emits, so a player can paste the withdraw hint.
 */
export function formatUsdc(atomic: bigint | number): string {
  const value =
    typeof atomic === "number" ? BigInt(Math.trunc(atomic)) : atomic;
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const cents = abs / 10_000n;
  const whole = groupThousands(cents / 100n);
  const fraction = (cents % 100n).toString().padStart(2, "0");
  return `${negative ? "-" : ""}${whole}.${fraction}`;
}

/** "1.50 USDC" — the standard money label. */
export function formatUsdcAmount(atomic: bigint | number): string {
  return `${formatUsdc(atomic)} USDC`;
}

const WEI_PER_MICRO_ETH = 1_000_000_000_000n;

/**
 * "0.0012 ETH" — wei with at most six decimals and no trailing zeros. Round a
 * balance `down`, so it never reads as more than the wallet holds. Round a
 * shortfall `up`, so a top-up of the printed figure is never short.
 */
export function formatEth(wei: bigint, round: "down" | "up" = "down"): string {
  return formatMicroUnits(wei, WEI_PER_MICRO_ETH, "ETH", round);
}

const LAMPORTS_PER_MICRO_SOL = 1_000n;

/** Lamports with at most six decimals and no trailing zeros. */
export function formatSol(
  lamports: bigint,
  round: "down" | "up" = "down",
): string {
  return formatMicroUnits(lamports, LAMPORTS_PER_MICRO_SOL, "SOL", round);
}

function formatMicroUnits(
  atomic: bigint,
  perMicro: bigint,
  symbol: string,
  round: "down" | "up",
): string {
  const micro =
    round === "up" ? (atomic + perMicro - 1n) / perMicro : atomic / perMicro;
  const fraction = (micro % 1_000_000n)
    .toString()
    .padStart(6, "0")
    .replace(/0+$/, "");
  return `${micro / 1_000_000n}${fraction ? `.${fraction}` : ""} ${symbol}`;
}

/** Native-token display for chain dashboard values. */
export function formatNativeAmount(
  atomic: bigint,
  asset: string | undefined,
  round: "down" | "up" = "down",
): string {
  if (asset === "ETH") return formatEth(atomic, round);
  if (asset === "SOL") return formatSol(atomic, round);
  return atomic.toString();
}

/** Ungrouped decimal text for an operator amount input. */
export function formatAtomicInput(atomic: bigint, decimals: number): string {
  const negative = atomic < 0n;
  const absolute = negative ? -atomic : atomic;
  const scale = 10n ** BigInt(decimals);
  const fraction = (absolute % scale)
    .toString()
    .padStart(decimals, "0")
    .replace(/0+$/, "");
  return `${negative ? "-" : ""}${absolute / scale}${fraction ? `.${fraction}` : ""}`;
}

/**
 * Parse a human decimal string ("1.5", or "1,234.50" as `formatUsdc` prints
 * it) into atomic USDC. Throws on malformed input.
 *
 * A comma is a thousands separator only in a grouping position AND only when a
 * fraction follows it: "1,234.50" parses, "1,5" and "1,500" throw. Most
 * non-US decimal keypads send "," as the decimal key, where "1,500" means 1.5,
 * and this is the withdraw path: a transfer of 1000x the intended amount
 * cannot be reversed. `formatUsdc` always prints exactly two fraction digits,
 * so every figure it emits still reads back.
 */
export function parseUsdc(text: string): bigint {
  return parseTokenAmount(text, USDC_DECIMALS);
}

/** `parseUsdc` for a token with `decimals` fraction digits. */
export function parseTokenAmount(text: string, decimals: number): bigint {
  const match = new RegExp(
    `^(-?)(\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.(\\d{0,${decimals}}))?$`,
  ).exec(text.trim());
  if (!match) throw new Error(`not a USDC amount: ${JSON.stringify(text)}`);
  const [, sign, grouped = "0", fraction = ""] = match;
  if (grouped.includes(",") && fraction === "") {
    throw new Error(`ambiguous decimal comma: ${JSON.stringify(text)}`);
  }
  const whole = grouped.replace(/,/g, "");
  const atomic =
    BigInt(whole) * 10n ** BigInt(decimals) +
    BigInt(fraction.padEnd(decimals, "0") || "0");
  return sign === "-" ? -atomic : atomic;
}

/**
 * The locale a date printed beside the app's own copy takes. That copy is
 * English, so the date is too. Left to the runtime, a container whose ICU
 * default is French prints "août 2026" inside an English sentence, and the
 * spelling changes with the machine rather than with the reader.
 *
 * `pageMeta.ts` keeps its own `CARD_LOCALE` for a different reason: it formats
 * for a scraper, which has no reader and no locale at all.
 */
export const DISPLAY_LOCALE = "en-US";

/**
 * A timestamp the API sent that does not parse comes back verbatim, the way
 * `formatMatchDay` does: `Intl.DateTimeFormat.format` throws on an invalid
 * date, and one bad column must not unmount the page that prints it.
 */
function formatValidDate(
  iso: string,
  locale: string | undefined,
  options: Intl.DateTimeFormatOptions,
): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(locale, options).format(date);
}

/** "Jan 5, 2026" in the given (or runtime) locale. */
export function formatDate(iso: string, locale?: string): string {
  return formatValidDate(iso, locale, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

/** "July 2026" — a "Member since" or a league's month, in the given (or runtime) locale. */
export function formatMonthYear(iso: string, locale?: string): string {
  return formatValidDate(iso, locale, { month: "long", year: "numeric" });
}

/** "Jan 5, 18:30" — short timestamp for match times. */
export function formatDateTime(iso: string, locale?: string): string {
  return formatValidDate(iso, locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

/**
 * "Jan 5, 18:30" read in UTC, for a value an operator typed in UTC. The
 * runtime zone would shift it by the reader's offset beside a UTC label.
 */
export function formatDateTimeUTC(iso: string, locale?: string): string {
  return formatValidDate(iso, locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "UTC",
  });
}

/** Local midnight — the boundary "today" is measured against. */
function startOfLocalDay(date: Date): number {
  return new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
  ).getTime();
}

/**
 * A match's date as the timeline heading reads it: "Today, 18:30",
 * "Tomorrow, 09:00", "Yesterday, 21:00", else "Monday, Mar 3, 12:00".
 *
 * The day comparison runs in local time: comparing UTC dates labels the round
 * a player is watching as tomorrow's whenever their local day differs.
 * An unparseable timestamp returns the input verbatim, not "Invalid Date", so
 * a bug report carries what the API sent.
 */
export function formatMatchDay(
  iso: string,
  nowMs: number = Date.now(),
  locale?: string,
): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;

  const dayDiff = Math.round(
    (startOfLocalDay(date) - startOfLocalDay(new Date(nowMs))) / 86_400_000,
  );
  const time = new Intl.DateTimeFormat(locale, {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);

  const day =
    dayDiff === 0
      ? "Today"
      : dayDiff === 1
        ? "Tomorrow"
        : dayDiff === -1
          ? "Yesterday"
          : new Intl.DateTimeFormat(locale, {
              weekday: "long",
              month: "short",
              day: "numeric",
            }).format(date);

  return `${day}, ${time}`;
}

/** A signed percent, one decimal: "+4.2%", "-1.0%", "0.0%". */
export function formatPercentChange(percent: number): string {
  if (!Number.isFinite(percent)) return "—";
  return `${percent > 0 ? "+" : ""}${percent.toFixed(1)}%`;
}

/**
 * ROI: payout as a whole-number percent of the stake — "+244%" for a $5 entry
 * returning $12.20. `null` (a free entry, no stake) renders as "—".
 */
export function formatRoiPercent(percent: number | null): string {
  if (percent === null || !Number.isFinite(percent)) return "—";
  const rounded = Math.round(percent);
  return `${rounded > 0 ? "+" : ""}${rounded}%`;
}

/**
 * Compact countdown between two instants: "3d 4h", "4h 12m", "12m", "<1m".
 * Returns "now" when the target is in the past.
 *
 * `units` is a space budget, not a precision preference: 2 fits a league
 * card's tight row, 3 gives league detail the minutes a player needs to judge
 * whether there is still time to swap. One formatter with a knob rather than
 * two functions (invariant 6), so the rollover rules cannot disagree between
 * surfaces.
 */
export function formatCountdown(
  toIso: string,
  fromMs: number = Date.now(),
  { units = 2 }: { units?: 2 | 3 } = {},
): string {
  const remaining = new Date(toIso).getTime() - fromMs;
  if (remaining <= 0) return "now";
  const minutes = Math.floor(remaining / 60_000);
  const days = Math.floor(minutes / (60 * 24));
  const hours = Math.floor((minutes % (60 * 24)) / 60);
  const mins = minutes % 60;
  if (days > 0) {
    return units === 3 ? `${days}d ${hours}h ${mins}m` : `${days}d ${hours}h`;
  }
  if (hours > 0) return `${hours}h ${mins}m`;
  if (mins > 0) return `${mins}m`;
  return "<1m";
}

/**
 * Compact money for tight card space: "$1.2k", "$45", "$1.05". Dollar-prefixed
 * always — prize pools read as money, not tokens.
 *
 * Below $1000 the amount rounds to whole cents: netted pools carry sub-cent
 * dust out of on-chain integer division (a $2.50 fee nets $2.375), and six
 * decimals in a card reads as a rendering glitch. Whole-cent inputs are
 * unaffected — rounding an exact cent is a no-op.
 */
export function formatUsdcCompact(atomic: bigint | number): string {
  const value =
    typeof atomic === "number" ? BigInt(Math.trunc(atomic)) : atomic;
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const sign = negative ? "-" : "";
  // Round half-up to whole cents first, then abbreviate: dust must never
  // print as six decimals, and $999.995 must read "$1.0k", not "$1,000.00".
  const cents = (abs + 5_000n) / 10_000n;
  const whole = cents / 100n;

  if (whole >= 1_000_000n) {
    return `${sign}$${trimZeros((Number(whole) / 1_000_000).toFixed(1))}m`;
  }
  if (whole >= 1_000n) {
    return `${sign}$${trimZeros((Number(whole) / 1_000).toFixed(1))}k`;
  }
  // Below $1000 the cents matter to a player deciding whether to enter.
  const dollars = groupThousands(whole);
  const remainder = (cents % 100n).toString().padStart(2, "0");
  return `${sign}$${dollars}.${remainder}`;
}

function trimZeros(text: string): string {
  return text.replace(/\.0$/, "");
}

/**
 * A ticking clock countdown: "04:54:05" (HH:MM:SS). Unlike `formatCountdown`
 * it never rolls into days — a multi-day wait reads as an hour count past 24 —
 * because the join-confirm modal's "Enroll ends in" row wants a clock. Holds
 * at "00:00:00" past the target rather than going negative.
 */
export function formatCountdownClock(
  toIso: string,
  fromMs: number = Date.now(),
): string {
  const remaining = new Date(toIso).getTime() - fromMs;
  const pad = (value: number) => String(value).padStart(2, "0");
  if (!Number.isFinite(remaining) || remaining <= 0) return "00:00:00";

  const totalSeconds = Math.floor(remaining / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
}

/**
 * A prize pool, rounded to the nearest cent: "$4.75". The pool carries dust
 * from the 5% fee cut ($2.50 nets $2.375), and nobody withdraws a pool. A
 * payout uses `formatUsdc`, which cuts, so it matches the claim
 * (docs/DECISIONS.md, 2026-10-20).
 */
export function formatUsdcRounded(atomic: bigint | number): string {
  const value =
    typeof atomic === "number" ? BigInt(Math.trunc(atomic)) : atomic;
  const negative = value < 0n;
  const abs = negative ? -value : value;
  // 6dp → 2dp: divide by 10^4, rounding half-up.
  const cents = (abs + 5_000n) / 10_000n;
  const whole = groupThousands(cents / 100n);
  const fraction = (cents % 100n).toString().padStart(2, "0");
  return `${negative ? "-" : ""}$${whole}.${fraction}`;
}

/**
 * XP, to two decimals: "1,234.60", "143.78". XP is a float from the API and
 * stays one (see docs/DECISIONS.md): rounded to integers, two players 0.4 XP
 * apart print the same number on different rows, which reads as a ranking bug.
 * Two decimals even on whole values ("500.00"), so the decimal point does not
 * wander down a column. The single formatter behind every XP surface.
 */
export function formatXp(xp: number): string {
  if (!Number.isFinite(xp)) return "0.00";
  return xp.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/**
 * An XP gate's minimum: "100", "1,500". The admin sets it as a whole number,
 * so it is the one XP value without decimals.
 */
export function formatMinXp(minXp: number): string {
  if (!Number.isFinite(minXp)) return "0";
  return Math.trunc(minXp).toLocaleString("en-US");
}

/**
 * Signed LP, two decimals: "+12.34", "-3.00", "0.00". LP is a league's XP
 * while the league runs, so it takes two decimals for `formatXp`'s reason.
 * The sign stays because LP is a delta — a round can cost points — and zero
 * takes no sign. The " LP" unit is the caller's; this returns the number
 * alone, since the matches list heads its column with the unit.
 */
export function formatLp(lp: number): string {
  if (!Number.isFinite(lp)) return "0.00";
  return `${lp > 0 ? "+" : ""}${lp.toFixed(2)}`;
}

/** A 0..1 rate as a whole percent. null (no games played) → "—". */
export function formatWinRate(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return "—";
  return `${Math.round(rate * 100)}%`;
}

/**
 * Leagues played — won + lost. The DB stores the two outcomes and no "played"
 * count, so this is the one TS copy of the formula. Go computes the same sum
 * for `RefereeResponse.LeaguesPlayed` (apps/api/api/models/models.go).
 */
export function leaguesPlayed(won: number, lost: number): number {
  return won + lost;
}

/** Basis points as a percent: 3000 → "30%", 3050 → "30.5%". */
export function formatBps(bps: number): string {
  const percent = bps / 100;
  return `${trimZeros(percent.toFixed(1))}%`;
}

/** "0x1234…cdef" — addresses and tx hashes, never shown in full inline. */
export function shortenHex(value: string, lead = 6, tail = 4): string {
  return value.length > lead + tail + 1
    ? `${value.slice(0, lead)}…${value.slice(-tail)}`
    : value;
}

/** Ordinal rank: "1st", "22nd", "113th". */
export function formatRank(rank: number): string {
  const mod100 = rank % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${rank}th`;
  switch (rank % 10) {
    case 1:
      return `${rank}st`;
    case 2:
      return `${rank}nd`;
    case 3:
      return `${rank}rd`;
    default:
      return `${rank}th`;
  }
}
