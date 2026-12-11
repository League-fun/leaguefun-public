import { describe, expect, it, vi } from "vitest";
import { ApiError, createApiClient, type FetchLike } from "./api/client.ts";
import { coinMarketQuery, fetchCoinMarkets } from "./coinMarket.ts";
import { queryKeys } from "./queries.ts";

/**
 * The draft screen's prices, read from our own API. The failure paths carry the
 * weight: prices are decoration, and a malformed answer must degrade to
 * tickers-only rather than throw inside a component.
 *
 * The entry shapes below are `GET /coins/simple/price`'s: `usd` always,
 * `usd_24h_change` and `usd_24h_series` only when the snapshots to derive them
 * exist (apps/api/api/handlers/coins.go).
 */

function stubClient(
  handler: (url: string) => { ok?: boolean; status?: number; body?: unknown },
): { client: ReturnType<typeof createApiClient>; calls: string[] } {
  const calls: string[] = [];
  const fetchFn: FetchLike = (url) => {
    calls.push(url);
    const result = handler(url);
    return Promise.resolve({
      ok: result.ok ?? true,
      status: result.status ?? 200,
      json: () => Promise.resolve(result.body ?? {}),
      text: () => Promise.resolve(""),
    });
  };
  return {
    client: createApiClient({ baseUrl: "http://api.test", fetchFn }),
    calls,
  };
}

describe("fetchCoinMarkets", () => {
  it("maps an entry into {usd, change24h, sparkline24h}", async () => {
    const { client, calls } = stubClient(() => ({
      body: {
        bitcoin: {
          usd: 64000.5,
          usd_24h_change: -1.25,
          usd_24h_series: [1, 2, 3],
        },
        ethereum: { usd: 3000, usd_24h_change: 4 },
      },
    }));

    expect(await fetchCoinMarkets(client, ["bitcoin", "ethereum"])).toEqual({
      bitcoin: { usd: 64000.5, change24h: -1.25, sparkline24h: [1, 2, 3] },
      ethereum: { usd: 3000, change24h: 4, sparkline24h: [] },
    });
    expect(calls[0]).toContain("/coins/simple/price?");
    expect(calls[0]).toContain("ids=bitcoin%2Cethereum");
  });

  it("asks ONCE for a 200-coin league, so no batch can answer alone", async () => {
    // The handler accepts 250 ids and a league lists at most ~200. A second
    // request is what used to let one rate-limited half discard the other.
    const { client, calls } = stubClient(() => ({ body: {} }));
    const ids = Array.from({ length: 200 }, (_, index) => `coin-${index}`);
    await fetchCoinMarkets(client, ids);
    expect(calls).toHaveLength(1);
  });

  it("drops non-finite series points rather than drawing them as zero", async () => {
    // A null mid-series drawn as 0 spikes the line to the floor of the box,
    // which reads as a crash that did not happen.
    const { client } = stubClient(() => ({
      body: {
        bitcoin: {
          usd: 100,
          usd_24h_change: 1,
          usd_24h_series: [1, null, "2", Number.NaN, 3],
        },
      },
    }));
    const result = await fetchCoinMarkets(client, ["bitcoin"]);
    expect(result.bitcoin?.sparkline24h).toEqual([1, 3]);
  });

  it("renders no trend line at all when the field is absent or malformed", async () => {
    const { client } = stubClient(() => ({
      body: {
        a: { usd: 1, usd_24h_change: 0 },
        b: { usd: 1, usd_24h_change: 0, usd_24h_series: null },
        c: { usd: 1, usd_24h_change: 0, usd_24h_series: "nope" },
      },
    }));
    const result = await fetchCoinMarkets(client, ["a", "b", "c"]);
    expect(result.a?.sparkline24h).toEqual([]);
    expect(result.b?.sparkline24h).toEqual([]);
    expect(result.c?.sparkline24h).toEqual([]);
  });

  it("keeps the price but OMITS a missing 24h change — never defaults it to 0", async () => {
    // A coin the pipeline met hours ago has a price and no 24h baseline.
    // Defaulting to 0 would enter it into the 24h table as a flat mover, which
    // `autoDraft`'s "unanswered coins are not ranked" rule forbids.
    const { client } = stubClient(() => ({
      body: {
        bitcoin: { usd: 100 },
        ethereum: { usd: 50, usd_24h_change: null },
      },
    }));
    const result = await fetchCoinMarkets(client, ["bitcoin", "ethereum"]);
    expect(result).toEqual({
      bitcoin: { usd: 100, sparkline24h: [] },
      ethereum: { usd: 50, sparkline24h: [] },
    });
    expect("change24h" in (result.bitcoin ?? {})).toBe(false);
  });

  it("drops entries with no usable price instead of rendering NaN", async () => {
    const { client } = stubClient(() => ({
      body: {
        bitcoin: { usd: "lots" },
        solana: { usd: Number.NaN },
        tron: null,
        cardano: { usd: 0.5, usd_24h_change: Number.POSITIVE_INFINITY },
      },
    }));
    expect(
      await fetchCoinMarkets(client, ["bitcoin", "solana", "tron", "cardano"]),
    ).toEqual({
      // Infinity is not a number the API can mean: the price survives and the
      // change is absent, as if the field had been null.
      cardano: { usd: 0.5, sparkline24h: [] },
    });
  });

  it("short-circuits an empty or blank id list without a request", async () => {
    const { client, calls } = stubClient(() => ({ body: {} }));
    expect(await fetchCoinMarkets(client, [])).toEqual({});
    expect(await fetchCoinMarkets(client, ["", ""])).toEqual({});
    expect(calls).toEqual([]);
  });

  it("de-duplicates ids", async () => {
    const { client, calls } = stubClient(() => ({ body: {} }));
    await fetchCoinMarkets(client, ["bitcoin", "bitcoin", "ethereum"]);
    expect(calls[0]).toContain("ids=bitcoin%2Cethereum");
  });

  it("throws on a rate limit, so the query can retry rather than blank", async () => {
    const { client } = stubClient(() => ({ ok: false, status: 429 }));
    await expect(fetchCoinMarkets(client, ["bitcoin"])).rejects.toThrow();
  });

  it("splits a pool above the handler's cap instead of failing the draft", async () => {
    // The handler refuses more than 250 ids with a 400. A league lists ~200
    // today, so this path is the one a bigger pool would otherwise fall off.
    const ids = Array.from({ length: 260 }, (_, i) => `coin-${i}`);
    const { client, calls } = stubClient((url) => {
      const asked = new URL(url, "http://x").searchParams.get("ids") ?? "";
      const body: Record<string, { usd: number }> = {};
      for (const id of asked.split(",")) body[id] = { usd: 1 };
      return { ok: true, status: 200, body };
    });

    const out = await fetchCoinMarkets(client, ids);

    expect(calls).toHaveLength(2);
    expect(Object.keys(out)).toHaveLength(260);
  });
});

describe("coinMarketQuery", () => {
  const client = createApiClient({
    baseUrl: "http://api.test",
    fetchFn: vi.fn<FetchLike>(),
  });

  it("keys off a SORTED, de-duplicated id list", () => {
    // Two components asking for the same pool in different orders must share
    // one cache entry, or the screen fetches the same prices twice.
    const a = coinMarketQuery(client, ["ethereum", "bitcoin", "bitcoin"]);
    const b = coinMarketQuery(client, ["bitcoin", "ethereum"]);
    expect(a.queryKey).toEqual(b.queryKey);
    expect(a.queryKey).toEqual(queryKeys.coins.market(["bitcoin", "ethereum"]));
  });

  it("stays disabled with no ids, so a league still loading fires nothing", () => {
    expect(coinMarketQuery(client, []).enabled).toBe(false);
    expect(coinMarketQuery(client, ["bitcoin"]).enabled).toBe(true);
  });

  it("nests under the coins domain so it can be invalidated as a group", () => {
    expect(coinMarketQuery(client, ["bitcoin"]).queryKey[0]).toBe("coins");
  });

  it("goes stale exactly at the writer's cadence", () => {
    // The scheduler snapshots every 10 minutes. Shorter and every viewer
    // fetches more than once per tick for an answer that cannot have changed;
    // longer and a displayed price could outlive two whole ticks.
    expect(coinMarketQuery(client, ["bitcoin"]).staleTime).toBe(10 * 60_000);
  });

  it("refetches on its own while mounted, at the same cadence it goes stale", () => {
    // staleTime alone only reruns the query on the next mount or refocus. A
    // draft session left open on one screen needs refetchInterval to see a
    // price move at all.
    const query = coinMarketQuery(client, ["bitcoin"]);
    expect(query.refetchInterval).toBe(query.staleTime);
  });

  it("never retries a 429, and retries once for anything else", () => {
    // Retrying inside the rate-limit window is the shape of the bug this PR
    // removed: it spends the budget that would have answered the next request.
    const retry = coinMarketQuery(client, ["bitcoin"]).retry;
    if (typeof retry !== "function")
      throw new Error("retry must decide per error");

    expect(retry(0, new ApiError("rate limited", 429))).toBe(false);
    expect(retry(0, new ApiError("boom", 500))).toBe(true);
    expect(retry(0, new ApiError("offline", 0))).toBe(true);
    // One retry, not a storm.
    expect(retry(1, new ApiError("boom", 500))).toBe(false);
  });
});
