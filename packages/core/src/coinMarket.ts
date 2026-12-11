import { queryOptions } from "@tanstack/react-query";
import { type ApiClient, ApiError } from "./api/client.ts";
import { unwrap } from "./api/unwrap.ts";
import { queryKeys } from "./queries.ts";

/**
 * Live coin prices and the 24h trend line for the draft screen, from our own
 * API — `GET /coins/simple/price`, which reads `coin_snapshots`.
 *
 * ONE PRICE SOURCE. Those are the rows scoring reads, so the price a player
 * drafts against and the price that settles their money cannot differ.
 *
 * `CoinMarket.usd` is a plain `number` (float64 on the wire), not an atomic
 * USDC amount — invariant 2 governs entry fees and payouts, and a quote is
 * neither. Displaying a rounded price the API itself computed as a float is
 * not the money-precision hazard invariant 2 exists to prevent.
 *
 * The browser used to call CoinGecko's `/coins/markets` directly, because
 * `/simple/price` carried no 24h percentage and no hourly history. It carries
 * both now. The direct call inherited CoinGecko's keyless tier, which answers
 * 429 after ~2 requests a minute per IP and sends no CORS header with the 429 —
 * so the draft screen lost every price, intermittently, and the browser could
 * not even read the status to say why (issue #176).
 *
 * Prices are decoration here: a failed request still leaves the draft usable.
 */

/** USD price, 24h change and the trend line, as the draft screen renders it. */
export interface CoinMarket {
  usd: number;
  /**
   * Percent, signed: -3.2 means down 3.2%. Absent when the API sent no usable
   * number, never defaulted to 0: `autoDraft` and `sortCoins` rank only the
   * coins that answered, and a 0 would enter an unanswered coin into the 24h
   * table as a flat mover.
   */
  change24h?: number;
  /**
   * The last 24 hourly closes, oldest first. Empty when the API sent no series
   * (a coin the pipeline met less than two hours ago has no line to draw),
   * which renders as no chart rather than a flat line.
   */
  sparkline24h: number[];
}

export type CoinMarketMap = Record<string, CoinMarket>;

/** A finite number, or undefined. Guards against JSON's nulls and strings. */
function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

/**
 * The finite points of one `usd_24h_series`. Non-finite entries are dropped
 * rather than zeroed: a `null` mid-series drawn as 0 spikes to the bottom of
 * the box and reads as a crash that did not happen.
 */
function readSeries(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  const points: number[] = [];
  for (const entry of value) {
    const price = finite(entry);
    if (price !== undefined) points.push(price);
  }
  return points;
}

/** Narrow one response entry without an `any` cast. */
function readEntry(value: unknown): CoinMarket | null {
  if (typeof value !== "object" || value === null) return null;
  const row = value as {
    usd?: unknown;
    usd_24h_change?: unknown;
    usd_24h_series?: unknown;
  };
  const usd = finite(row.usd);
  if (usd === undefined) return null;
  const change = finite(row.usd_24h_change);
  return {
    usd,
    // Omitted, not zeroed, when the field carried no number — see the
    // `CoinMarket` docblock.
    ...(change !== undefined ? { change24h: change } : {}),
    sparkline24h: readSeries(row.usd_24h_series),
  };
}

/**
 * The handler's own `maxPriceIDs`. A request carrying more is refused with 400,
 * so this is the size a chunk must not exceed.
 */
const MAX_IDS_PER_REQUEST = 250;

/**
 * One request covers a whole league: a league lists at most ~200 coins, so the
 * loop below runs once and there is no partial answer to lose. The old
 * two-batch `Promise.all` threw away the 100 coins that had replied whenever
 * the other batch was rate-limited.
 *
 * A pool above the handler's cap splits into as few chunks as fit rather than
 * failing the whole draft on a 400. The chunks run in sequence, not in
 * parallel: the endpoint is rate-limited per IP, and firing every chunk at once
 * is how the old code spent the budget it then needed. One chunk failing still
 * fails the call, so a caller never renders a league with coins silently
 * missing.
 */
export async function fetchCoinMarkets(
  client: ApiClient,
  ids: readonly string[],
): Promise<CoinMarketMap> {
  const unique = [...new Set(ids.filter((id) => id.length > 0))];
  if (unique.length === 0) return {};

  const out: CoinMarketMap = {};
  for (let from = 0; from < unique.length; from += MAX_IDS_PER_REQUEST) {
    const body = await unwrap(
      client.getCoinPrices(unique.slice(from, from + MAX_IDS_PER_REQUEST)),
    );
    for (const [id, entry] of Object.entries(body)) {
      const market = readEntry(entry);
      if (market) out[id] = market;
    }
  }
  return out;
}

/**
 * How long a fetched price answers a new render before it is stale.
 *
 * It matches the writer. The scheduler snapshots every 10 minutes, so a shorter
 * window asks again for the answer the cache already holds: at 5 minutes every
 * viewer fetched twice per tick, and one of those two was waste by
 * construction.
 */
const COIN_MARKET_STALE_MS = 10 * 60_000;

/**
 * Query options for a league's coin prices. The key is sorted so two components
 * asking for the same set in a different order share one cache entry.
 *
 * `refetchInterval` matches `staleTime`, so a draft session left open on one
 * screen still refreshes without a remount — `staleTime` alone only reruns the
 * query on the next mount or refocus.
 *
 * No freshness check on the answer itself: if the API's own snapshot tick
 * stalls, this still renders whatever price it last tracked, with no age
 * shown. Deliberate — docs/DECISIONS.md, 2026-09-19 (CerveFi).
 */
export function coinMarketQuery(client: ApiClient, ids: readonly string[]) {
  const sorted = [...new Set(ids)].sort();
  return queryOptions({
    queryKey: queryKeys.coins.market(sorted),
    queryFn: () => fetchCoinMarkets(client, sorted),
    staleTime: COIN_MARKET_STALE_MS,
    refetchInterval: COIN_MARKET_STALE_MS,
    enabled: sorted.length > 0,
    // Never retry a 429. The endpoint is rate-limited per IP, so a retry inside
    // that window is the shape of the bug this PR removed: it spends the budget
    // that would have answered the next real request. Other failures get one
    // retry, because a network blip would otherwise show dashes until the next
    // refetch, ten minutes later.
    retry: (failureCount, error) =>
      !(error instanceof ApiError && error.status === 429) && failureCount < 1,
  });
}
