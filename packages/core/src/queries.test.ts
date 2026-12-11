import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { ApiError, createApiClient, type FetchLike } from "./api/client.ts";
import type { League } from "./api/types.ts";
import type { CardFlow, CardResult, CardSession } from "./card.ts";
import type { ChainInfo } from "./chain/chains.ts";
import type { ChainReader } from "./chain/reads.ts";
import {
  cardConfigQuery,
  cardSessionQuery,
  chainBalancesQuery,
  chainProPriceQuery,
  chainsQuery,
  claimableQuery,
  claimCardsQuery,
  globalLeaderboardInfiniteQuery,
  healthzQuery,
  leagueByCodeQuery,
  leagueEligibilityQuery,
  leagueLeaderboardQuery,
  leagueQuery,
  leagueRewardQuery,
  leaguesQuery,
  nextMatchQuery,
  notificationsQuery,
  proPriceQuery,
  publicLeaguesQuery,
  queryKeys,
  refereesQuery,
  referralClaimableQuery,
  referralCodeCheckQuery,
  referralStatusQuery,
  rewardHubQuery,
  selfQuery,
  selfRewardsQuery,
  streakQuery,
  teamQuery,
  usdcBalanceQuery,
  usdcBalancesQuery,
  userQuery,
  walletClaimablesQuery,
  walletReferralClaimablesQuery,
  xpHistoryInfiniteQuery,
} from "./queries.ts";

const stubClient = createApiClient({
  baseUrl: "http://api.test",
  fetchFn: vi.fn<FetchLike>(),
});

describe("query keys", () => {
  it("refetches league eligibility when the window regains focus", () => {
    expect(leagueEligibilityQuery(stubClient, "42").refetchOnWindowFocus).toBe(
      "always",
    );
  });

  it("refetches a stale Reward Hub and XP history when the window regains focus", () => {
    expect(rewardHubQuery(stubClient).refetchOnWindowFocus).toBe(true);
    expect(xpHistoryInfiniteQuery(stubClient).refetchOnWindowFocus).toBe(true);
  });

  it("are stable across calls (same inputs → deep-equal keys)", () => {
    expect(healthzQuery(stubClient).queryKey).toEqual(
      healthzQuery(stubClient).queryKey,
    );
    expect(leaguesQuery(stubClient).queryKey).toEqual(
      leaguesQuery(stubClient).queryKey,
    );
    expect(leagueQuery(stubClient, "42").queryKey).toEqual(
      leagueQuery(stubClient, "42").queryKey,
    );
    expect(userQuery(stubClient, "did:privy:a").queryKey).toEqual(
      userQuery(stubClient, "did:privy:a").queryKey,
    );
    expect(
      globalLeaderboardInfiniteQuery(stubClient, { pageSize: 10 }).queryKey,
    ).toEqual(
      globalLeaderboardInfiniteQuery(stubClient, { pageSize: 10 }).queryKey,
    );
  });

  it("distinguish different params", () => {
    expect(leagueQuery(stubClient, "1").queryKey).not.toEqual(
      leagueQuery(stubClient, "2").queryKey,
    );
    expect(
      globalLeaderboardInfiniteQuery(stubClient, { pageSize: 10 }).queryKey,
    ).not.toEqual(
      globalLeaderboardInfiniteQuery(stubClient, { pageSize: 20 }).queryKey,
    );
    expect(notificationsQuery(stubClient).queryKey).not.toEqual(
      notificationsQuery(stubClient, { includeRead: true }).queryKey,
    );
  });

  it("keep the anonymous leagues list out from under the viewer's", () => {
    const viewer = leaguesQuery(stubClient).queryKey;
    const anonymous = publicLeaguesQuery(stubClient, true).queryKey;
    expect(anonymous.slice(0, 1)).toEqual([...queryKeys.leagues.all()]);
    expect(anonymous.slice(0, viewer.length)).not.toEqual([...viewer]);
    expect(publicLeaguesQuery(stubClient, false).enabled).toBe(false);
  });

  it("share the documented domain prefixes for invalidation", () => {
    for (const key of [
      leagueQuery(stubClient, "42").queryKey,
      leaguesQuery(stubClient).queryKey,
      leagueByCodeQuery(stubClient, "ABC").queryKey,
      leagueLeaderboardQuery(stubClient, "42").queryKey,
      leagueEligibilityQuery(stubClient, "42").queryKey,
      teamQuery(stubClient, "42", "u").queryKey,
      nextMatchQuery(stubClient, "42").queryKey,
      leagueRewardQuery(stubClient, "42").queryKey,
    ]) {
      expect(key.slice(0, 1)).toEqual([...queryKeys.leagues.all()]);
    }
    expect(healthzQuery(stubClient).queryKey).toEqual(["healthz"]);
    expect(userQuery(stubClient, "u").queryKey).toEqual([
      "users",
      "detail",
      "u",
    ]);
  });

  it("nest a league's sub-resources under its detail key", () => {
    // Invalidating one league must drop its leaderboard, team, next match and
    // reward too — otherwise a join leaves stale children on screen.
    const detail = queryKeys.leagues.detail("42");
    for (const key of [
      queryKeys.leagues.leaderboard("42"),
      queryKeys.leagues.team("42", "u"),
      queryKeys.leagues.nextMatch("42"),
      queryKeys.leagues.reward("42"),
      queryKeys.leagues.eligibility("42"),
    ]) {
      expect(key.slice(0, detail.length)).toEqual([...detail]);
    }
  });

  it("keep every self-scoped user query under the users prefix", () => {
    for (const key of [
      queryKeys.users.self(),
      queryKeys.users.streak(),
      queryKeys.users.rewards(),
    ]) {
      expect(key.slice(0, 1)).toEqual([...queryKeys.users.all()]);
    }
  });

  it("carry a staleTime so pages don't hammer the API", () => {
    for (const options of [
      healthzQuery(stubClient),
      leaguesQuery(stubClient),
      globalLeaderboardInfiniteQuery(stubClient),
      selfQuery(stubClient),
      proPriceQuery(stubClient),
    ]) {
      expect(options.staleTime).toBeGreaterThan(0);
    }
  });
});

describe("globalLeaderboardInfiniteQuery pagination", () => {
  // The exhaustion rules themselves live in nextLeaderboardOffset and are
  // tested in leaderboard.test.ts; this pins the WIRING — the walk starts at
  // offset 0 and the factory actually delegates to that function.
  it("starts at offset 0 and pages by what was received", () => {
    const options = globalLeaderboardInfiniteQuery(stubClient, {
      pageSize: 2,
    });
    expect(options.initialPageParam).toBe(0);

    const fullPage = {
      total: 5,
      entries: [{ privy_user_id: "a" }, { privy_user_id: "b" }],
    } as never;
    expect(options.getNextPageParam(fullPage, [fullPage], 0, [0])).toBe(2);

    const shortPage = { total: 5, entries: [{ privy_user_id: "c" }] } as never;
    expect(
      options.getNextPageParam(shortPage, [fullPage, shortPage], 2, [0, 2]),
    ).toBeNull();
  });
});

describe("enabled gating", () => {
  it("switches off self-scoped queries when signed out", () => {
    expect(selfQuery(stubClient, false).enabled).toBe(false);
    expect(streakQuery(stubClient, false).enabled).toBe(false);
    expect(selfRewardsQuery(stubClient, false).enabled).toBe(false);
    expect(referralStatusQuery(stubClient, false).enabled).toBe(false);
    expect(refereesQuery(stubClient, false).enabled).toBe(false);
  });

  it("switches off lookups with no key to look up", () => {
    expect(leagueByCodeQuery(stubClient, "").enabled).toBe(false);
    expect(userQuery(stubClient, "").enabled).toBe(false);
    expect(teamQuery(stubClient, "l1", "").enabled).toBe(false);
  });
});

describe("retry policy", () => {
  function retryOf(
    options: { retry?: unknown },
    failures: number,
    error: Error,
  ): boolean {
    const retry = options.retry as (n: number, e: Error) => boolean;
    return retry(failures, error);
  }

  it("does not retry a 404 on the self profile", () => {
    // 404 means "Privy account exists, ours doesn't yet" — a real state the
    // onboarding flow handles, not a transient fault worth three round-trips.
    const options = selfQuery(stubClient);
    expect(retryOf(options, 0, new ApiError("not found", 404))).toBe(false);
    expect(retryOf(options, 0, new ApiError("boom", 500))).toBe(true);
  });

  it("does not retry a 503 PRO price", () => {
    const options = proPriceQuery(stubClient);
    expect(
      retryOf(options, 0, new ApiError("pro_purchase_not_configured", 503)),
    ).toBe(false);
  });
});

describe("queryFn unwrapping", () => {
  it("resolves with data when the client returns ok:true", async () => {
    const fetchFn = vi.fn<FetchLike>().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ status: "ok" }),
      text: () => Promise.resolve(""),
    });
    const client = createApiClient({ baseUrl: "http://api.test", fetchFn });

    await expect(healthzQuery(client).queryFn?.({} as never)).resolves.toEqual({
      status: "ok",
    });
  });

  it("throws ApiError (for TanStack Query) when the client returns ok:false", async () => {
    const fetchFn = vi.fn<FetchLike>().mockResolvedValue({
      ok: false,
      status: 500,
      json: () => Promise.resolve({ error: "boom" }),
      text: () => Promise.resolve(""),
    });
    const client = createApiClient({ baseUrl: "http://api.test", fetchFn });

    const promise = healthzQuery(client).queryFn?.({} as never);
    await expect(promise).rejects.toBeInstanceOf(ApiError);
    await expect(promise).rejects.toMatchObject({
      message: "boom",
      status: 500,
      code: null,
    });
  });
});

describe("every query factory reaches its endpoint", () => {
  // queryFn bodies are closures that nothing else in the suite invokes, so a
  // typo'd path would ship untested. This walks all of them.
  it("issues the documented request for each query", async () => {
    const fetchFn = vi.fn<FetchLike>().mockImplementation((url) => {
      const body = String(url).includes("/leagues?")
        ? { leagues: [], coins: {} }
        : {};
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(body),
        text: () => Promise.resolve(""),
      });
    });
    const client = createApiClient({ baseUrl: "http://api.test", fetchFn });
    // pageParam feeds the one infinite query in the list; every plain
    // queryFn ignores it.
    const context = { pageParam: 0 } as never;

    const factories = [
      healthzQuery(client),
      leaguesQuery(client),
      leagueQuery(client, "l1"),
      leagueByCodeQuery(client, "AB12CD"),
      leagueLeaderboardQuery(client, "l1"),
      teamQuery(client, "l1", "u1"),
      nextMatchQuery(client, "l1"),
      leagueRewardQuery(client, "l1"),
      globalLeaderboardInfiniteQuery(client, { pageSize: 5 }),
      userQuery(client, "u1"),
      selfQuery(client),
      streakQuery(client),
      selfRewardsQuery(client),
      referralStatusQuery(client),
      refereesQuery(client),
      notificationsQuery(client),
      proPriceQuery(client),
      chainsQuery(client),
      claimCardsQuery(client),
      chainProPriceQuery(client, "lfd1_solana"),
    ];

    for (const factory of factories) {
      await factory.queryFn?.(context);
    }

    expect(fetchFn.mock.calls.map(([url]) => url)).toEqual([
      "http://api.test/healthz",
      "http://api.test/leagues?coins=map&ended=joined",
      "http://api.test/leagues/l1",
      "http://api.test/leagues/by-code/AB12CD",
      "http://api.test/leagues/l1/leaderboard",
      "http://api.test/leagues/l1/teams/u1",
      "http://api.test/leagues/l1/next-match",
      "http://api.test/leagues/l1/rewards",
      "http://api.test/leaderboard?limit=5&offset=0",
      "http://api.test/users/u1",
      "http://api.test/users/self",
      "http://api.test/users/self/streak",
      "http://api.test/users/self/rewards",
      "http://api.test/referrals/me",
      "http://api.test/referrals/me/referees",
      "http://api.test/notifications",
      "http://api.test/pro/price",
      "http://api.test/chains",
      "http://api.test/users/self/claims",
      "http://api.test/pro/price?deployment_id=lfd1_solana",
    ]);
  });

  it("reads chain state through the injected reader, keyed by address", async () => {
    const readContract = vi.fn().mockResolvedValue(42n);
    const reader: ChainReader = {
      readContract,
      getChainId: () => Promise.resolve(31337),
      getCode: () => Promise.resolve("0x"),
      getBalance: () => Promise.resolve(0n),
      getGasPrice: () => Promise.resolve(0n),
      getTransactionReceipt: () =>
        Promise.reject(new Error("unexpected receipt read")),
      getBlock: () => Promise.resolve({ number: 0n, timestamp: 0n }),
    };
    const gateway = "0x1111111111111111111111111111111111111111" as const;
    const usdc = "0x2222222222222222222222222222222222222222" as const;
    const owner = "0x3333333333333333333333333333333333333333" as const;

    const balance = usdcBalanceQuery(reader, { usdcAddress: usdc, owner });
    const claimable = claimableQuery(reader, {
      gatewayAddress: gateway,
      player: owner,
    });
    const referral = referralClaimableQuery(reader, {
      gatewayAddress: gateway,
      referrer: owner,
    });

    // Keys live in the registry, are address-scoped, and share the chain
    // prefix so an identity change can drop them all at once.
    expect(balance.queryKey).toEqual(queryKeys.chain.usdcBalance(owner));
    expect(claimable.queryKey).toEqual(queryKeys.chain.claimable(owner));
    expect(referral.queryKey).toEqual(queryKeys.chain.referralClaimable(owner));
    for (const key of [
      balance.queryKey,
      claimable.queryKey,
      referral.queryKey,
    ]) {
      expect(key.slice(0, 1)).toEqual([...queryKeys.chain.all()]);
    }

    await expect(balance.queryFn?.({} as never)).resolves.toBe(42n);
    await expect(claimable.queryFn?.({} as never)).resolves.toBe(42n);
    await expect(referral.queryFn?.({} as never)).resolves.toBe(42n);
    expect(readContract.mock.calls.map(([args]) => args.functionName)).toEqual([
      "balanceOf",
      "getClaimable",
      "referralClaimable",
    ]);

    // enabled is caller-controlled: a missing wallet switches the read off.
    expect(
      usdcBalanceQuery(reader, { usdcAddress: usdc, owner }, false).enabled,
    ).toBe(false);
  });

  it("fans claimable out over a wallet SET, with per-wallet detail and a total", async () => {
    // The multi-wallet read: a duplicate-wallet account can hold a real prize
    // on the embedded wallet the session is NOT using, and the total is what
    // "unclaimed rewards" must mean for the ACCOUNT.
    const gateway = "0x1111111111111111111111111111111111111111" as const;
    const a = "0x00000000000000000000000000000000000000Aa" as const;
    const b = "0x00000000000000000000000000000000000000bB" as const;
    const amounts = new Map<string, bigint>([
      [a.toLowerCase(), 0n],
      [b.toLowerCase(), 7_000_000n],
    ]);
    const readContract = vi.fn(
      (call: { functionName: string; args?: readonly unknown[] }) =>
        Promise.resolve(amounts.get(String(call.args?.[0]).toLowerCase())),
    );
    const reader: ChainReader = {
      readContract: readContract as unknown as ChainReader["readContract"],
      getChainId: () => Promise.resolve(31337),
      getCode: () => Promise.resolve("0x"),
      getBalance: () => Promise.resolve(0n),
      getGasPrice: () => Promise.resolve(0n),
      getTransactionReceipt: () =>
        Promise.reject(new Error("unexpected receipt read")),
      getBlock: () => Promise.resolve({ number: 0n, timestamp: 0n }),
    };

    const query = walletClaimablesQuery(reader, {
      gatewayAddress: gateway,
      players: [a, b],
    });
    await expect(query.queryFn?.({} as never)).resolves.toEqual({
      perWallet: [
        { player: a, amount: 0n },
        { player: b, amount: 7_000_000n },
      ],
      total: 7_000_000n,
    });

    // The key is order- and case-insensitive: two spellings of the same set
    // must share one cache entry, or the cache forks.
    expect(query.queryKey).toEqual(
      walletClaimablesQuery(reader, {
        gatewayAddress: gateway,
        players: [b.toLowerCase() as `0x${string}`, a],
      }).queryKey,
    );
    expect(query.queryKey).toEqual(queryKeys.chain.claimableSet([a, b]));
    expect(query.queryKey.slice(0, 1)).toEqual([...queryKeys.chain.all()]);

    /*
      THE ROWS ARE CANONICAL TOO, and this is the half that was missing. The
      key already collapsed orderings into one cache entry while the query fn
      mapped over the caller's array as given — so two callers passing the
      same wallets in different orders shared an entry and each read the
      other's positions. `perWallet` documented "active first"; whichever
      caller happened to populate the entry decided whether that was true.
    */
    const reversed = walletClaimablesQuery(reader, {
      gatewayAddress: gateway,
      players: [b, a],
    });
    await expect(reversed.queryFn?.({} as never)).resolves.toEqual(
      await query.queryFn?.({} as never),
    );

    // Original casing survives: these addresses become the `from` of a real
    // transaction, so only the SORT is case-insensitive.
    const mixedCase = walletClaimablesQuery(reader, {
      gatewayAddress: gateway,
      players: [b, a],
    });
    const rows = (await mixedCase.queryFn?.({} as never))?.perWallet ?? [];
    expect(rows.map((row) => row.player)).toEqual([a, b]);

    // A repeated wallet is read once, not twice — and never double-counted
    // into the total.
    const duplicated = walletClaimablesQuery(reader, {
      gatewayAddress: gateway,
      players: [b, b.toLowerCase() as `0x${string}`],
    });
    await expect(duplicated.queryFn?.({} as never)).resolves.toEqual({
      perWallet: [{ player: b, amount: 7_000_000n }],
      total: 7_000_000n,
    });

    // An empty set never fires — there is nothing to read.
    expect(
      walletClaimablesQuery(reader, { gatewayAddress: gateway, players: [] })
        .enabled,
    ).toBe(false);
  });

  it("reads referral balances as one canonical wallet-set query", async () => {
    const gateway = "0x1111111111111111111111111111111111111111" as const;
    const a = "0x00000000000000000000000000000000000000Aa" as const;
    const b = "0x00000000000000000000000000000000000000bB" as const;
    const readContract = vi.fn((call: { args?: readonly unknown[] }) =>
      Promise.resolve(
        String(call.args?.[0]).toLowerCase() === a.toLowerCase() ? 0n : 5n,
      ),
    );
    const reader: ChainReader = {
      readContract: readContract as unknown as ChainReader["readContract"],
      getChainId: () => Promise.resolve(31337),
      getCode: () => Promise.resolve("0x"),
      getBalance: () => Promise.resolve(0n),
      getGasPrice: () => Promise.resolve(0n),
      getTransactionReceipt: () =>
        Promise.reject(new Error("unexpected receipt read")),
      getBlock: () => Promise.resolve({ number: 0n, timestamp: 0n }),
    };
    const query = walletReferralClaimablesQuery(reader, {
      gatewayAddress: gateway,
      referrers: [b, a, b.toLowerCase() as `0x${string}`],
    });
    expect(query.queryKey).toEqual(
      queryKeys.chain.referralClaimableSet([a, b]),
    );
    await expect(query.queryFn?.({} as never)).resolves.toEqual({
      perWallet: [
        { player: a, amount: 0n },
        { player: b, amount: 5n },
      ],
      total: 5n,
    });
    expect(readContract).toHaveBeenCalledTimes(2);
    expect(
      walletReferralClaimablesQuery(reader, {
        gatewayAddress: gateway,
        referrers: [],
      }).enabled,
    ).toBe(false);
  });

  it("fans balanceOf out over a wallet SET (the orphan scan)", async () => {
    const usdc = "0x2222222222222222222222222222222222222222" as const;
    const a = "0x00000000000000000000000000000000000000Aa" as const;
    const b = "0x00000000000000000000000000000000000000bB" as const;
    const readContract = vi
      .fn()
      .mockResolvedValueOnce(1n)
      .mockResolvedValueOnce(2n);
    const reader: ChainReader = {
      readContract: readContract as unknown as ChainReader["readContract"],
      getChainId: () => Promise.resolve(31337),
      getCode: () => Promise.resolve("0x"),
      getBalance: () => Promise.resolve(0n),
      getGasPrice: () => Promise.resolve(0n),
      getTransactionReceipt: () =>
        Promise.reject(new Error("unexpected receipt read")),
      getBlock: () => Promise.resolve({ number: 0n, timestamp: 0n }),
    };

    const query = usdcBalancesQuery(reader, {
      usdcAddress: usdc,
      owners: [a, b],
    });
    await expect(query.queryFn?.({} as never)).resolves.toEqual([
      { owner: a, amount: 1n },
      { owner: b, amount: 2n },
    ]);
    expect(query.queryKey).toEqual(queryKeys.chain.usdcBalanceSet([a, b]));
    expect(
      usdcBalancesQuery(reader, { usdcAddress: usdc, owners: [] }).enabled,
    ).toBe(false);
  });

  it("checks a referral code through its own query", async () => {
    const fetchFn = vi.fn<FetchLike>().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ valid: true }),
      text: () => Promise.resolve(""),
    });
    const client = createApiClient({ baseUrl: "http://api.test", fetchFn });

    await referralCodeCheckQuery(client, "FRIEND").queryFn?.({} as never);

    expect(fetchFn).toHaveBeenCalledWith(
      "http://api.test/auth/referral/verify?code=FRIEND",
      expect.anything(),
    );
  });
});

describe("chainBalancesQuery", () => {
  const chains: ChainInfo[] = [
    {
      key: "eip155:31337",
      name: "Local EVM",
      encoding: "evm",
      deployment_id: "b",
      explorer_tx: "",
      explorer_address: "",
      payment_token: "0x2222222222222222222222222222222222222222",
      token_decimals: 6,
    },
    {
      key: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
      name: "Local Solana",
      encoding: "solana",
      deployment_id: "s",
      explorer_tx: "",
      explorer_address: "",
      payment_token: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      token_decimals: 6,
    },
  ];
  const reader = (answer: Promise<unknown>): ChainReader => ({
    readContract: () => answer,
    getChainId: () => Promise.resolve(31337),
    getCode: () => Promise.resolve("0x"),
    getBalance: () => Promise.resolve(0n),
    getGasPrice: () => Promise.resolve(0n),
    getBlock: () => Promise.resolve({ number: 0n, timestamp: 0n }),
    getTransactionReceipt: () => Promise.resolve({ status: "success" }),
  });
  const rpc = {
    call: () =>
      Promise.resolve({
        value: [
          {
            data: { parsed: { info: { tokenAmount: { amount: "9" } } } },
          },
        ],
      }),
  };

  it("reads each chain with its own wallet", async () => {
    const query = chainBalancesQuery({
      chains,
      evm: {
        reader: reader(Promise.resolve(5n)),
        owner: "0x3333333333333333333333333333333333333333",
      },
      solana: {
        rpc,
        owner: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
      },
    });
    await expect(query.queryFn?.({} as never)).resolves.toEqual([
      { chain: "eip155:31337", amount: 5n },
      { chain: chains[1]?.key, amount: 9n },
    ]);
    expect(query.queryKey).toEqual([
      "chain",
      "balances",
      "0x3333333333333333333333333333333333333333",
      "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
      [
        "eip155:31337:0x2222222222222222222222222222222222222222",
        "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp:EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      ],
    ]);
  });

  it("keys by the chains it reads, so another token is another entry", () => {
    const wallets = {
      evm: { reader: reader(Promise.resolve(0n)), owner: null },
      solana: { rpc, owner: "Owner" },
    };
    const other = chains.map((chain) => ({ ...chain, payment_token: "Other" }));
    expect(chainBalancesQuery({ chains, ...wallets }).queryKey).not.toEqual(
      chainBalancesQuery({ chains: other, ...wallets }).queryKey,
    );
    expect(chainBalancesQuery({ chains, ...wallets }).queryKey).toEqual(
      chainBalancesQuery({ chains: [...chains].reverse(), ...wallets })
        .queryKey,
    );
  });

  it("leaves out a chain it cannot read", async () => {
    const query = chainBalancesQuery({
      chains,
      evm: {
        reader: reader(Promise.reject(new Error("down"))),
        owner: "0x3333333333333333333333333333333333333333",
      },
      solana: { rpc: null, owner: "Owner" },
    });
    await expect(query.queryFn?.({} as never)).resolves.toEqual([]);
    expect(
      chainBalancesQuery({
        chains: undefined,
        evm: { reader: reader(Promise.resolve(0n)), owner: null },
        solana: { rpc: null, owner: null },
      }).enabled,
    ).toBe(false);
  });
});

describe("card query boundaries", () => {
  it("keeps access tokens out of query factories and scopes sessions by account, wallet, and environment", async () => {
    const api = createApiClient({
      baseUrl: "https://api.example",
      fetchFn: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ enabled: true, isTestnet: false }),
        text: async () => "",
      }),
    });
    const config = cardConfigQuery(api);
    expect(config.queryKey).toEqual(queryKeys.card.config());
    expect(await (config.queryFn as () => Promise<unknown>)()).toEqual({
      enabled: true,
      isTestnet: false,
    });
    const refresh = vi.fn(async () => null);
    const flow: CardFlow = {
      refresh,
      readAttempt: () => null,
      start: async () => {
        throw new Error("unused");
      },
      reset: async () => {},
      dispose: () => {},
    };
    const context = {
      did: "did:privy:one",
      wallet: "0xABC" as const,
      isTestnet: false,
      revision: 1,
    };
    const options = cardSessionQuery(flow, context, false);
    expect(options.enabled).toBe(false);
    expect(options.gcTime).toBe(0);
    expect(options.retry).toBe(false);
    expect(options.queryKey).not.toEqual(
      cardSessionQuery(flow, { ...context, isTestnet: true }, true).queryKey,
    );
  });

  it("refreshes the balance after a live delivery and polls only while pending", async () => {
    const complete = { kind: "complete" as const, session: {} as CardSession };
    const refresh = vi.fn(async () => complete as CardResult | null);
    const flow: CardFlow = {
      refresh,
      readAttempt: () => null,
      start: async () => {
        throw new Error("unused");
      },
      reset: async () => {},
      dispose: () => {},
    };
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const context = {
      did: "did:privy:one",
      wallet: "0xABC" as const,
      isTestnet: false,
      revision: 0,
    };
    await client.fetchQuery(cardSessionQuery(flow, context, true));
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: queryKeys.chain.usdcBalance("0xABC"),
    });
    invalidate.mockClear();
    await client.fetchQuery(
      cardSessionQuery(flow, { ...context, isTestnet: true }, true),
    );
    expect(invalidate).not.toHaveBeenCalled();

    const interval = cardSessionQuery(flow, context, true).refetchInterval;
    const at = (data: CardResult | null, updates: number) =>
      typeof interval === "function"
        ? interval({
            state: { data, dataUpdateCount: updates },
          } as unknown as Parameters<typeof interval>[0])
        : interval;
    const pending = { kind: "pending" as const, session: {} as CardSession };
    expect(at(pending, 1)).toBe(5_000);
    expect(at(pending, 30)).toBe(15_000);
    expect(at(pending, 100)).toBe(60_000);
    expect(at(pending, 124)).toBe(false);
    expect(at(complete, 1)).toBe(false);
    expect(at(null, 1)).toBe(false);
  });
});

describe("leagueQuery placeholder", () => {
  const listed = { id: "l1", name: "From the list" } as League;

  it("renders the league from the cached list while its own fetch runs", () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(leaguesQuery(stubClient).queryKey, [listed]);
    const options = leagueQuery(stubClient, "l1", queryClient);
    const placeholder = options.placeholderData as () => League | undefined;
    expect(placeholder()).toBe(listed);
  });

  it("has nothing to show for a league the list does not hold", () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(leaguesQuery(stubClient).queryKey, [listed]);
    const options = leagueQuery(stubClient, "l2", queryClient);
    const placeholder = options.placeholderData as () => League | undefined;
    expect(placeholder()).toBeUndefined();
    expect(leagueQuery(stubClient, "l1").placeholderData).toBeUndefined();
  });
});
