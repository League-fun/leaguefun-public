import type { League } from "@leaguefun/core";

/**
 * The body of `GET /leagues?coins=map`, built from leagues as a test writes
 * them. The client refuses a bare array there.
 */
export function leagueListBody(leagues: readonly League[]) {
  const coins: Record<string, { symbol: string; image: string }> = {};
  for (const league of leagues) {
    for (const { id, symbol, image } of league.supported_coins ?? []) {
      coins[id] = { symbol, image };
    }
  }
  return {
    leagues: leagues.map((league) => ({
      ...league,
      supported_coins: (league.supported_coins ?? []).map((coin) => coin.id),
    })),
    coins,
  };
}

/** A fake's answer for `path`: the leagues list in its wire shape, anything else as given. */
export function wireBody(path: string, body: unknown): unknown {
  return path === "/leagues" && Array.isArray(body)
    ? leagueListBody(body as League[])
    : body;
}
