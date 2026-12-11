import {
  infiniteQueryOptions,
  type QueryClient,
  queryOptions,
} from "@tanstack/react-query";
import { type ApiClient, ApiError } from "./api/client.ts";
import type { League } from "./api/types.ts";
import { unwrap } from "./api/unwrap.ts";
import {
  type CardContext,
  type CardFlow,
  cardPollInterval,
  cardWalletKey,
} from "./card.ts";
import type { ChainBalance, ChainInfo } from "./chain/chains.ts";
import {
  type ChainReader,
  readClaimable,
  readReferralClaimable,
  readUsdcBalance,
} from "./chain/reads.ts";
import { readSolanaTokenBalance, type SolanaRpc } from "./chain/solana.ts";
import { nextLeaderboardOffset } from "./leaderboard.ts";

/**
 * Query key conventions. Every key is `[domain, shape, ...params]`, plain
 * serializable data, so prefix invalidation works:
 *
 *   ["leagues"]                              → everything league-shaped
 *   ["leagues", "list"]                      → the dashboard list
 *   ["leagues", "detail", id]                → one league
 *   ["leagues", "detail", id, "leaderboard"] → nested resources hang off the
 *                                              detail key, so invalidating a
 *                                              league drops its children too
 *   ["leaderboard", "global", {limit,offset}]
 *   ["users", "detail", id] / ["users", "self"]
 *
 * A new endpoint adds a factory here. A key spelled inline in a component
 * forks the cache and breaks invalidation.
 */
export const queryKeys = {
  card: {
    config: () => ["card", "config"] as const,
    session: (context: CardContext, revision: number) =>
      [
        "card",
        "session",
        context.did,
        cardWalletKey(context.wallet),
        context.isTestnet,
        revision,
      ] as const,
  },
  healthz: () => ["healthz"] as const,
  chains: {
    all: () => ["chains"] as const,
    list: () => ["chains", "list"] as const,
  },
  leagues: {
    all: () => ["leagues"] as const,
    list: () => ["leagues", "list"] as const,
    /** Not under `list()`: an exact-key write there must never land here. */
    publicList: () => ["leagues", "public-list"] as const,
    detail: (id: string) => ["leagues", "detail", id] as const,
    byCode: (code: string) => ["leagues", "by-code", code] as const,
    leaderboard: (id: string) =>
      ["leagues", "detail", id, "leaderboard"] as const,
    team: (id: string, userId: string) =>
      ["leagues", "detail", id, "team", userId] as const,
    nextMatch: (id: string) => ["leagues", "detail", id, "next-match"] as const,
    reward: (id: string) => ["leagues", "detail", id, "reward"] as const,
    application: (id: string) =>
      ["leagues", "detail", id, "application"] as const,
    xFollow: (id: string, xHandle: string | null) =>
      ["leagues", "detail", id, "x-follow", xHandle] as const,
    eligibility: (id: string) =>
      ["leagues", "detail", id, "eligibility"] as const,
  },
  leaderboard: {
    all: () => ["leaderboard"] as const,
    /**
     * One infinite query per page size. The offset is the page param, not part
     * of the key, so every fetched page accumulates under a single cache entry
     * that invalidation drops whole.
     */
    global: (params: { pageSize: number }) =>
      ["leaderboard", "global", { pageSize: params.pageSize }] as const,
  },
  users: {
    all: () => ["users"] as const,
    detail: (id: string) => ["users", "detail", id] as const,
    self: () => ["users", "self"] as const,
    streak: () => ["users", "self", "streak"] as const,
    rewardHub: () => ["users", "self", "reward-hub"] as const,
    xpHistory: () => ["users", "self", "xp-history"] as const,
    rewards: () => ["users", "self", "rewards"] as const,
    /** Unclaimed Merkle prizes and refunds, one card per wallet per chain. */
    claims: () => ["users", "self", "claims"] as const,
    farcasterWallets: () => ["users", "self", "farcaster-wallets"] as const,
  },
  referrals: {
    all: () => ["referrals"] as const,
    status: () => ["referrals", "status"] as const,
    referees: () => ["referrals", "referees"] as const,
    codeCheck: (code: string) => ["referrals", "code-check", code] as const,
  },
  notifications: {
    all: () => ["notifications"] as const,
    list: (includeRead: boolean) =>
      ["notifications", "list", { includeRead }] as const,
    /** Push support, this user's device count, and every per-type switch. */
    push: () => ["notifications", "push"] as const,
  },
  pro: {
    all: () => ["pro"] as const,
    price: () => ["pro", "price"] as const,
    /** A Solana deployment's price; Base's is `price()`. */
    chainPrice: (deploymentId: string) =>
      ["pro", "price", deploymentId] as const,
  },
  chain: {
    all: () => ["chain"] as const,
    /** ERC-20 balance for one owner. Keyed by address, since wallets change. */
    usdcBalance: (owner: string) => ["chain", "usdc-balance", owner] as const,
    /** USDC on the League.fun Solana wallet, read on one mint. */
    solanaUsdcBalance: (owner: string, mint: string) =>
      ["chain", "solana-usdc-balance", owner, mint] as const,
    /**
     * ERC-20 balances for a set of owners, the orphan-wallet scan. Sorted and
     * lowercased here so two spellings of the same set share one cache entry.
     */
    usdcBalanceSet: (owners: readonly string[]) =>
      [
        "chain",
        "usdc-balance-set",
        [...owners].map((owner) => owner.toLowerCase()).sort(),
      ] as const,
    /** Gateway.getClaimable(player): unclaimed prize money. */
    claimable: (player: string) => ["chain", "claimable", player] as const,
    /**
     * Gateway.getClaimable fanned out over every embedded wallet on the DID.
     * Sorted and lowercased for the same reason as `usdcBalanceSet`.
     */
    claimableSet: (players: readonly string[]) =>
      [
        "chain",
        "claimable-set",
        [...players].map((player) => player.toLowerCase()).sort(),
      ] as const,
    /** Gateway.referralClaimable(referrer): the accrued referral cut. */
    referralClaimable: (referrer: string) =>
      ["chain", "referral-claimable", referrer] as const,
    referralClaimableSet: (referrers: readonly string[]) =>
      [
        "chain",
        "referral-claimable-set",
        [...referrers].map((referrer) => referrer.toLowerCase()).sort(),
      ] as const,
    /**
     * The player's USDC on every chain, keyed by the wallets and the tokens it
     * reads. Sorted so the chain list's order cannot fork the entry.
     */
    balances: (
      wallets: { evm: string | null; solana: string | null },
      chains: readonly { key: string; payment_token: string }[],
    ) =>
      [
        "chain",
        "balances",
        wallets.evm?.toLowerCase() ?? null,
        wallets.solana ?? null,
        chains.map((chain) => `${chain.key}:${chain.payment_token}`).sort(),
      ] as const,
  },
  coins: {
    all: () => ["coins"] as const,
    /**
     * Live market data for a coin set. The ids are part of the key, so two
     * leagues with different pools do not share a cache entry, and
     * `coinMarketQuery` sorts them first so ordering cannot fork it either.
     */
    market: (ids: readonly string[]) => ["coins", "market", ids] as const,
  },
  maintenance: {
    probe: () => ["maintenance", "probe"] as const,
  },
} as const;

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

/**
 * Stale times, chosen from how fast the data moves: league lists shift on
 * enrollment and participant changes (30s), the scheduler recomputes
 * leaderboards on a slow cadence (1m), a profile changes only when its owner
 * changes it (1m), and the PRO price is a contract constant (1h).
 */
const staleTimes = {
  realtime: 10 * SECOND,
  list: 30 * SECOND,
  slow: MINUTE,
  static: 60 * MINUTE,
} as const;

export function healthzQuery(client: ApiClient) {
  return queryOptions({
    queryKey: queryKeys.healthz(),
    queryFn: () => unwrap(client.healthz()),
    staleTime: staleTimes.realtime,
  });
}

/** The chains this box runs; they change only with a deploy. */
export function chainsQuery(client: ApiClient) {
  return queryOptions({
    queryKey: queryKeys.chains.list(),
    queryFn: () => unwrap(client.getChains()),
    staleTime: staleTimes.static,
  });
}

export function leaguesQuery(client: ApiClient) {
  return queryOptions({
    queryKey: queryKeys.leagues.list(),
    queryFn: () => unwrap(client.getLeagues()),
    staleTime: staleTimes.list,
  });
}

/**
 * The dashboard to draw while a session restores. Every `joined` is false, so
 * a caller shows it as `placeholderData` and holds back what depends on the
 * viewer until `leaguesQuery` lands.
 */
export function publicLeaguesQuery(client: ApiClient, enabled: boolean) {
  return queryOptions({
    queryKey: queryKeys.leagues.publicList(),
    queryFn: () => unwrap(client.getPublicLeagues()),
    staleTime: staleTimes.list,
    enabled,
  });
}

/**
 * With `queryClient`, the league renders from the cached dashboard list while
 * its own fetch runs. The API builds both from one function, and the queries
 * that wait on `joined` and `supported_coins` then start at once instead of
 * after a round trip.
 */
export function leagueQuery(
  client: ApiClient,
  id: string,
  queryClient?: QueryClient,
) {
  return queryOptions({
    queryKey: queryKeys.leagues.detail(id),
    queryFn: () => unwrap(client.getLeague(id)),
    staleTime: staleTimes.list,
    placeholderData: queryClient
      ? (): League | undefined =>
          queryClient
            .getQueryData(leaguesQuery(client).queryKey)
            ?.find((league) => league.id === id)
      : undefined,
  });
}

export function leagueEligibilityQuery(client: ApiClient, id: string) {
  return queryOptions({
    queryKey: queryKeys.leagues.eligibility(id),
    queryFn: () => unwrap(client.getLeagueEligibility(id)),
    staleTime: staleTimes.realtime,
    refetchOnWindowFocus: "always",
    // The read shares POST /join's rate bucket; a retry of a 429 spends it.
    retry: (failureCount, error) =>
      !(error instanceof ApiError && error.status === 429) && failureCount < 2,
  });
}

export function leagueByCodeQuery(client: ApiClient, code: string) {
  return queryOptions({
    queryKey: queryKeys.leagues.byCode(code),
    queryFn: () => unwrap(client.getLeagueByCode(code)),
    staleTime: staleTimes.list,
    enabled: code.length > 0,
  });
}

export function leagueLeaderboardQuery(client: ApiClient, id: string) {
  return queryOptions({
    queryKey: queryKeys.leagues.leaderboard(id),
    queryFn: () => unwrap(client.getLeagueLeaderboard(id)),
    staleTime: staleTimes.slow,
  });
}

export function teamQuery(client: ApiClient, leagueId: string, userId: string) {
  return queryOptions({
    queryKey: queryKeys.leagues.team(leagueId, userId),
    queryFn: () => unwrap(client.getTeam(leagueId, userId)),
    staleTime: staleTimes.slow,
    enabled: leagueId.length > 0 && userId.length > 0,
  });
}

export function nextMatchQuery(client: ApiClient, id: string) {
  return queryOptions({
    queryKey: queryKeys.leagues.nextMatch(id),
    queryFn: () => unwrap(client.getNextMatch(id)),
    staleTime: staleTimes.slow,
  });
}

export function leagueRewardQuery(client: ApiClient, id: string) {
  return queryOptions({
    queryKey: queryKeys.leagues.reward(id),
    queryFn: () => unwrap(client.getLeagueReward(id)),
    staleTime: staleTimes.slow,
  });
}

/** The caller's application state in a Base Merkle or Solana league. */
export function leagueApplicationQuery(client: ApiClient, id: string) {
  return queryOptions({
    queryKey: queryKeys.leagues.application(id),
    queryFn: () => unwrap(client.getLeagueApplication(id)),
    staleTime: staleTimes.slow,
  });
}

/**
 * The X follow gate for one league. The key carries the linked X handle, so
 * linking X asks again. Each ask can cost a paid vendor call and shares the
 * join's rate limit, so it is not repeated on its own for 30 s; "I followed"
 * asks at once.
 */
export function xFollowQuery(
  client: ApiClient,
  id: string,
  xHandle: string | null,
  enabled = true,
) {
  return queryOptions({
    queryKey: queryKeys.leagues.xFollow(id, xHandle),
    queryFn: () => unwrap(client.getXFollow(id)),
    staleTime: 30_000,
    retry: false,
    enabled,
  });
}

/**
 * The global leaderboard as an infinite query: page 1 on mount, further pages
 * on demand, merged for display with `mergeLeaderboardPages`. It is the one
 * way to read the board (invariant 6).
 *
 * The page param is the offset. `nextLeaderboardOffset` owns the exhaustion
 * rules, including why a short page ends the walk whatever `total` says. The
 * default page size matches the API's own; its hard cap is 200 per request.
 */
export function globalLeaderboardInfiniteQuery(
  client: ApiClient,
  params?: { pageSize?: number },
) {
  const pageSize = params?.pageSize ?? 50;
  return infiniteQueryOptions({
    queryKey: queryKeys.leaderboard.global({ pageSize }),
    queryFn: ({ pageParam }) =>
      unwrap(
        client.getGlobalLeaderboard({ limit: pageSize, offset: pageParam }),
      ),
    initialPageParam: 0,
    getNextPageParam: (lastPage, _allPages, lastOffset) =>
      nextLeaderboardOffset(lastPage, lastOffset, pageSize),
    staleTime: staleTimes.slow,
  });
}

export function userQuery(client: ApiClient, id: string) {
  return queryOptions({
    queryKey: queryKeys.users.detail(id),
    queryFn: () => unwrap(client.getUser(id)),
    staleTime: staleTimes.slow,
    enabled: id.length > 0,
  });
}

/**
 * The signed-in user's own profile. `enabled` is caller-controlled because
 * this 401s when signed out; the auth layer passes `false` until a DID exists.
 */
export function selfQuery(client: ApiClient, enabled = true) {
  return queryOptions({
    queryKey: queryKeys.users.self(),
    queryFn: () => unwrap(client.getSelf()),
    staleTime: staleTimes.slow,
    enabled,
    // A 404 means registered with Privy but not with us yet, which is a state
    // the onboarding flow handles, not a transient fault.
    retry: (failureCount, error) =>
      error instanceof ApiError && error.status === 404
        ? false
        : failureCount < 2,
  });
}

export function streakQuery(client: ApiClient, enabled = true) {
  return queryOptions({
    queryKey: queryKeys.users.streak(),
    queryFn: () => unwrap(client.getStreak()),
    staleTime: staleTimes.slow,
    enabled,
  });
}

export function rewardHubQuery(client: ApiClient, enabled = true) {
  return queryOptions({
    queryKey: queryKeys.users.rewardHub(),
    queryFn: () => unwrap(client.getRewardHub()),
    staleTime: staleTimes.slow,
    // A league result or a friend's first paid league completes a quest on
    // the server, and no signal reaches an open tab. The app turns focus
    // refetch off, so the hub and its XP history turn it back on.
    refetchOnWindowFocus: true,
    enabled,
  });
}

/** The page param is the server's cursor; null ends the walk. */
export function xpHistoryInfiniteQuery(client: ApiClient, enabled = true) {
  return infiniteQueryOptions({
    queryKey: queryKeys.users.xpHistory(),
    queryFn: ({ pageParam }) =>
      unwrap(client.getXPHistory(pageParam ?? undefined)),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.next_cursor,
    staleTime: staleTimes.slow,
    // It sits on the hub page, so it refetches with the hub's XP total.
    refetchOnWindowFocus: true,
    enabled,
  });
}

export function selfRewardsQuery(client: ApiClient, enabled = true) {
  return queryOptions({
    queryKey: queryKeys.users.rewards(),
    queryFn: () => unwrap(client.listRewards()),
    staleTime: staleTimes.slow,
    enabled,
  });
}

/**
 * The Merkle prizes and refunds the caller's wallets are owed. Realtime,
 * because a claim screen must not offer a leaf a claim just paid.
 */
export function claimCardsQuery(client: ApiClient, enabled = true) {
  return queryOptions({
    queryKey: queryKeys.users.claims(),
    queryFn: () => unwrap(client.listClaims()),
    staleTime: staleTimes.realtime,
    enabled,
  });
}

/** The Farcaster client wallet changes rarely, and only the web reads it. */
export function selfFarcasterWalletsQuery(client: ApiClient, enabled = true) {
  return queryOptions({
    queryKey: queryKeys.users.farcasterWallets(),
    queryFn: async () =>
      (await unwrap(client.listFarcasterWallets())).addresses,
    staleTime: staleTimes.slow,
    enabled,
  });
}

export function referralStatusQuery(client: ApiClient, enabled = true) {
  return queryOptions({
    queryKey: queryKeys.referrals.status(),
    queryFn: () => unwrap(client.getReferralStatus()),
    staleTime: staleTimes.slow,
    enabled,
  });
}

export function refereesQuery(client: ApiClient, enabled = true) {
  return queryOptions({
    queryKey: queryKeys.referrals.referees(),
    queryFn: () => unwrap(client.listReferees()),
    staleTime: staleTimes.slow,
    enabled,
  });
}

export function referralCodeCheckQuery(client: ApiClient, code: string) {
  return queryOptions({
    queryKey: queryKeys.referrals.codeCheck(code),
    queryFn: () => unwrap(client.verifyReferralCode(code)),
    staleTime: staleTimes.slow,
    enabled: code.length > 0,
  });
}

export function notificationsQuery(
  client: ApiClient,
  params?: { includeRead?: boolean; enabled?: boolean },
) {
  const includeRead = params?.includeRead ?? false;
  return queryOptions({
    queryKey: queryKeys.notifications.list(includeRead),
    queryFn: () => unwrap(client.listNotifications({ includeRead })),
    staleTime: staleTimes.realtime,
    enabled: params?.enabled ?? true,
  });
}

/**
 * The notification settings screen's single read: whether the deployment can
 * send push, the key a browser needs to subscribe, how many of this user's
 * browsers are registered, and every per-type switch.
 *
 * `staleTime: 0`, unlike most reads here, because the device count changes
 * from outside the app: revoking notification permission in browser settings,
 * or clearing site data, retires a subscription silently.
 */
export function pushStatusQuery(
  client: ApiClient,
  params?: { enabled?: boolean },
) {
  return queryOptions({
    queryKey: queryKeys.notifications.push(),
    queryFn: () => unwrap(client.getPushStatus()),
    staleTime: 0,
    enabled: params?.enabled ?? true,
  });
}

/**
 * On-chain reads as queries. Each takes an injected `ChainReader`, the app's
 * one viem publicClient, rather than constructing a transport, because core
 * reads no globals. `enabled` is caller-controlled because the owner address
 * is a session attribute that may not exist yet.
 *
 * They use `realtime` staleness because balances move under the player's feet
 * on a claim, a join or a top-up, and a stale balance on a money screen
 * invites a failed transaction.
 */

export function usdcBalanceQuery(
  reader: ChainReader,
  params: { usdcAddress: `0x${string}`; owner: `0x${string}` },
  enabled = true,
) {
  return queryOptions({
    queryKey: queryKeys.chain.usdcBalance(params.owner),
    queryFn: () => readUsdcBalance(reader, params),
    staleTime: staleTimes.realtime,
    enabled,
  });
}

/**
 * USDC on the League.fun Solana wallet. `mint` is the Solana chain's
 * `payment_token` from `GET /chains`, the token every Solana money path moves.
 */
export function solanaUsdcBalanceQuery(
  rpc: SolanaRpc,
  params: { owner: string; mint: string },
  enabled = true,
) {
  return queryOptions({
    queryKey: queryKeys.chain.solanaUsdcBalance(params.owner, params.mint),
    queryFn: () => readSolanaTokenBalance(rpc, params),
    staleTime: staleTimes.realtime,
    // A failed read shows "unavailable" beside the Base balance, so one
    // retry is enough.
    retry: 1,
    enabled,
  });
}

export function claimableQuery(
  reader: ChainReader,
  params: { gatewayAddress: `0x${string}`; player: `0x${string}` },
  enabled = true,
) {
  return queryOptions({
    queryKey: queryKeys.chain.claimable(params.player),
    queryFn: () => readClaimable(reader, params),
    staleTime: staleTimes.realtime,
    enabled,
  });
}

/**
 * The one order a fanned-out chain read is performed and returned in: by
 * lowercased address, ascending, duplicates dropped.
 *
 * The cache key and the rows must derive from this same list. The key is
 * canonicalized, so a query function that mapped over the caller's array as
 * given would let two callers share one entry and read each other's positions.
 *
 * Original casing is preserved on each address, because these values are the
 * `from` of a real transaction; only the sort is case-insensitive. Consumers
 * pair rows by address, never by index.
 */
function canonicalOwnerOrder<T extends string>(addresses: readonly T[]): T[] {
  const seen = new Map<string, T>();
  for (const address of addresses) {
    const key = address.toLowerCase();
    if (!seen.has(key)) seen.set(key, address);
  }
  return [...seen.values()].sort((a, b) =>
    a.toLowerCase() < b.toLowerCase()
      ? -1
      : a.toLowerCase() > b.toLowerCase()
        ? 1
        : 0,
  );
}

/** One wallet's share of a fanned-out claimable read. */
export interface WalletClaimable {
  player: `0x${string}`;
  /** Atomic USDC, from `Gateway.getClaimable(player)`. */
  amount: bigint;
}

export interface WalletClaimables {
  /**
   * One row per wallet, in `canonicalOwnerOrder`, not the caller's order. Pair
   * rows by `player`, never by index: every caller naming the same wallet set
   * shares this entry, whatever order they pass them in.
   */
  perWallet: WalletClaimable[];
  /** Sum over the set: what "unclaimed rewards" means for the account. */
  total: bigint;
}

/**
 * `Gateway.getClaimable` across every embedded wallet on the DID, in one
 * query. One query rather than one per wallet, because the surfaces that need
 * this always need the total, and a total assembled from N queries has N
 * loading and error states to reconcile. Per-wallet figures ride along because
 * `claim()` pays msg.sender, so a claim must be sent from the wallet that
 * holds the prize.
 *
 * Callers build `players` with `claimableWalletSet`. The set is what matters,
 * not the order: the key and the rows are both canonicalized here.
 */
export function walletClaimablesQuery(
  reader: ChainReader,
  params: { gatewayAddress: `0x${string}`; players: readonly `0x${string}`[] },
  enabled = true,
) {
  const players = canonicalOwnerOrder(params.players);
  return queryOptions({
    queryKey: queryKeys.chain.claimableSet(players),
    queryFn: async (): Promise<WalletClaimables> => {
      const perWallet = await Promise.all(
        players.map(async (player) => ({
          player,
          amount: await readClaimable(reader, {
            gatewayAddress: params.gatewayAddress,
            player,
          }),
        })),
      );
      return {
        perWallet,
        total: perWallet.reduce((sum, wallet) => sum + wallet.amount, 0n),
      };
    },
    staleTime: staleTimes.realtime,
    enabled: enabled && players.length > 0,
  });
}

/**
 * `USDC.balanceOf` across a set of owners, the orphan-wallet scan. One row per
 * owner, each carrying its own `owner` address, so the sweep card pairs a
 * balance with the wallet it would sweep from by address, never by position.
 *
 * Rows come back in `canonicalOwnerOrder`, which is the order the cache key is
 * built in.
 */
export function usdcBalancesQuery(
  reader: ChainReader,
  params: { usdcAddress: `0x${string}`; owners: readonly `0x${string}`[] },
  enabled = true,
) {
  const owners = canonicalOwnerOrder(params.owners);
  return queryOptions({
    queryKey: queryKeys.chain.usdcBalanceSet(owners),
    queryFn: () =>
      Promise.all(
        owners.map(async (owner) => ({
          owner,
          amount: await readUsdcBalance(reader, {
            usdcAddress: params.usdcAddress,
            owner,
          }),
        })),
      ),
    staleTime: staleTimes.realtime,
    enabled: enabled && owners.length > 0,
  });
}

export function referralClaimableQuery(
  reader: ChainReader,
  params: { gatewayAddress: `0x${string}`; referrer: `0x${string}` },
  enabled = true,
) {
  return queryOptions({
    queryKey: queryKeys.chain.referralClaimable(params.referrer),
    queryFn: () => readReferralClaimable(reader, params),
    staleTime: staleTimes.realtime,
    enabled,
  });
}

/** Referral balances are per signer, so one query returns every wallet row. */
export function walletReferralClaimablesQuery(
  reader: ChainReader,
  params: {
    gatewayAddress: `0x${string}`;
    referrers: readonly `0x${string}`[];
  },
  enabled = true,
) {
  const referrers = canonicalOwnerOrder(params.referrers);
  return queryOptions({
    queryKey: queryKeys.chain.referralClaimableSet(referrers),
    queryFn: async (): Promise<WalletClaimables> => {
      const perWallet = await Promise.all(
        referrers.map(async (player) => ({
          player,
          amount: await readReferralClaimable(reader, {
            gatewayAddress: params.gatewayAddress,
            referrer: player,
          }),
        })),
      );
      return {
        perWallet,
        total: perWallet.reduce((sum, wallet) => sum + wallet.amount, 0n),
      };
    },
    staleTime: staleTimes.realtime,
    enabled: enabled && referrers.length > 0,
  });
}

/**
 * The player's USDC on each chain, for the balance cards and the chain
 * pickers. A chain whose wallet or reader is missing is left out rather than
 * shown as zero; a read that fails is left out too, so one chain's outage
 * does not blank the others.
 */
export function chainBalancesQuery(
  params: {
    chains: readonly ChainInfo[] | undefined;
    evm: { reader: ChainReader; owner: `0x${string}` | null };
    solana: { rpc: SolanaRpc | null; owner: string | null };
  },
  enabled = true,
) {
  return queryOptions({
    queryKey: queryKeys.chain.balances(
      { evm: params.evm.owner, solana: params.solana.owner },
      params.chains ?? [],
    ),
    queryFn: async (): Promise<ChainBalance[]> => {
      const reads = (params.chains ?? []).map(
        async (chain): Promise<ChainBalance | null> => {
          try {
            if (chain.encoding === "evm" && params.evm.owner) {
              const amount = await readUsdcBalance(params.evm.reader, {
                usdcAddress: chain.payment_token as `0x${string}`,
                owner: params.evm.owner,
              });
              return { chain: chain.key, amount };
            }
            if (
              chain.encoding === "solana" &&
              params.solana.owner &&
              params.solana.rpc
            ) {
              const amount = await readSolanaTokenBalance(params.solana.rpc, {
                owner: params.solana.owner,
                mint: chain.payment_token,
              });
              return { chain: chain.key, amount };
            }
          } catch {
            return null;
          }
          return null;
        },
      );
      return (await Promise.all(reads)).filter(
        (balance): balance is ChainBalance => balance !== null,
      );
    },
    staleTime: staleTimes.realtime,
    enabled: enabled && (params.chains?.length ?? 0) > 0,
  });
}

/** A Solana deployment's PRO price, read from its program. */
export function chainProPriceQuery(client: ApiClient, deploymentId: string) {
  return queryOptions({
    queryKey: queryKeys.pro.chainPrice(deploymentId),
    queryFn: () => unwrap(client.getProPrice(deploymentId)),
    staleTime: staleTimes.static,
    retry: (failureCount, error) =>
      error instanceof ApiError && error.status === 503
        ? false
        : failureCount < 2,
  });
}

export function proPriceQuery(client: ApiClient) {
  return queryOptions({
    queryKey: queryKeys.pro.price(),
    queryFn: () => unwrap(client.getProPrice()),
    staleTime: staleTimes.static,
    // 503 means the contract has no price configured, so a retry cannot help.
    retry: (failureCount, error) =>
      error instanceof ApiError && error.status === 503
        ? false
        : failureCount < 2,
  });
}

export function cardConfigQuery(client: ApiClient) {
  return queryOptions({
    queryKey: queryKeys.card.config(),
    queryFn: () => unwrap(client.getCardConfig()),
    staleTime: 60_000,
    retry: false,
  });
}

export function cardSessionQuery(
  flow: CardFlow,
  context: CardContext & { revision: number },
  enabled: boolean,
) {
  return queryOptions({
    queryKey: queryKeys.card.session(context, context.revision),
    queryFn: async ({ client }) => {
      const result = await flow.refresh();
      // A sandbox purchase moves no USDC.
      if (result?.kind === "complete" && !context.isTestnet)
        void client.invalidateQueries({
          queryKey: queryKeys.chain.usdcBalance(context.wallet),
        });
      return result;
    },
    enabled,
    gcTime: 0,
    staleTime: 0,
    retry: false,
    refetchInterval: (query) =>
      cardPollInterval(query.state.data, query.state.dataUpdateCount),
    refetchIntervalInBackground: false,
  });
}
