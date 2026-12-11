import { describe, expect, it, vi } from "vitest";
import { createApiClient, type FetchLike } from "./client.ts";

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  };
}

/** A 202/204 has no body at all; asking for JSON throws. */
function emptyResponse(status: number) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.reject(new SyntaxError("Unexpected end of JSON input")),
    text: () => Promise.resolve(""),
  };
}

describe("createApiClient — transport", () => {
  it("returns ok:true with parsed data on 200", async () => {
    const fetchFn = vi
      .fn<FetchLike>()
      .mockResolvedValue(jsonResponse(200, { status: "ok" }));
    const client = createApiClient({ baseUrl: "http://api.test", fetchFn });

    const result = await client.healthz();

    expect(result).toEqual({ ok: true, data: { status: "ok" } });
    expect(fetchFn).toHaveBeenCalledWith("http://api.test/healthz", {
      method: "GET",
      headers: { Accept: "application/json" },
    });
  });

  it("returns ok:false with status on HTTP errors instead of throwing", async () => {
    const fetchFn = vi
      .fn<FetchLike>()
      .mockResolvedValue(jsonResponse(404, { error: "league not found" }));
    const client = createApiClient({ baseUrl: "http://api.test", fetchFn });

    expect(await client.getLeague("nope")).toEqual({
      ok: false,
      error: "league not found",
      code: null,
      status: 404,
    });
  });

  it("narrows a coded 403 body to a typed code alongside the raw string", async () => {
    // The wallet-ownership gate answers 403 {"error":"wallet_not_owned"} on
    // join, create and pro-init. The code is what the money flows branch on.
    const fetchFn = vi
      .fn<FetchLike>()
      .mockResolvedValue(jsonResponse(403, { error: "wallet_not_owned" }));
    const client = createApiClient({ baseUrl: "http://api.test", fetchFn });

    expect(
      await client.joinLeague("l1", {
        captain: "bitcoin",
        players: ["a", "b", "c", "d"],
        wallet_address: "0xabc",
      }),
    ).toEqual({
      ok: false,
      error: "wallet_not_owned",
      code: "wallet_not_owned",
      status: 403,
    });
  });

  it("reads a code field when the error field is display copy", async () => {
    const fetchFn = vi.fn<FetchLike>().mockResolvedValue(
      jsonResponse(503, {
        error: "We could not check Discord. Try again.",
        code: "discord_unavailable",
      }),
    );
    const client = createApiClient({ baseUrl: "http://api.test", fetchFn });

    expect(
      await client.joinLeague("l1", {
        captain: "bitcoin",
        players: ["a", "b", "c", "d"],
        wallet_address: "0xabc",
      }),
    ).toEqual({
      ok: false,
      error: "We could not check Discord. Try again.",
      code: "discord_unavailable",
      status: 503,
    });
  });

  it("narrows an unknown snake_case code to null — the union never lies", async () => {
    // A future server may coin new codes before this build knows them. The
    // string still surfaces for display; the typed field refuses to guess.
    const fetchFn = vi
      .fn<FetchLike>()
      .mockResolvedValue(jsonResponse(403, { error: "brand_new_code" }));
    const client = createApiClient({ baseUrl: "http://api.test", fetchFn });

    expect(await client.getLeague("l1")).toEqual({
      ok: false,
      error: "brand_new_code",
      code: null,
      status: 403,
    });
  });

  it("returns ok:false with status 0 on network failure instead of throwing", async () => {
    const fetchFn = vi
      .fn<FetchLike>()
      .mockRejectedValue(new Error("ECONNREFUSED"));
    const client = createApiClient({ baseUrl: "http://api.test", fetchFn });

    expect(await client.getLeagues()).toEqual({
      ok: false,
      error: "ECONNREFUSED",
      code: null,
      status: 0,
    });
  });

  it("attaches the bearer token and encodes path params", async () => {
    const fetchFn = vi.fn<FetchLike>().mockResolvedValue(jsonResponse(200, {}));
    const client = createApiClient({
      baseUrl: "http://api.test/",
      getAuthToken: () => Promise.resolve("jwt-123"),
      fetchFn,
    });

    await client.getUser("did:privy:abc/def");

    expect(fetchFn).toHaveBeenCalledWith(
      "http://api.test/users/did%3Aprivy%3Aabc%2Fdef",
      {
        method: "GET",
        headers: {
          Accept: "application/json",
          Authorization: "Bearer jwt-123",
        },
      },
    );
  });

  it("does not wait for the token on an anonymous read", async () => {
    const fetchFn = vi
      .fn<FetchLike>()
      .mockResolvedValue(jsonResponse(200, { leagues: [], coins: {} }));
    const getAuthToken = vi.fn(() => new Promise<string>(() => {}));
    const client = createApiClient({
      baseUrl: "http://api.test",
      getAuthToken,
      fetchFn,
    });

    await client.getChains();
    await client.getPublicLeagues();

    expect(getAuthToken).not.toHaveBeenCalled();
    for (const [, init] of fetchFn.mock.calls) {
      expect(init?.headers).toEqual({ Accept: "application/json" });
    }
    // Not the viewer's URL: the service worker cache is keyed on it.
    expect(fetchFn.mock.calls[1]?.[0]).toBe(
      "http://api.test/leagues?anonymous=1&coins=map&ended=joined",
    );
  });

  it("does not let a broken token source break public endpoints", async () => {
    const fetchFn = vi
      .fn<FetchLike>()
      .mockResolvedValue(jsonResponse(200, { status: "ok" }));
    const client = createApiClient({
      baseUrl: "http://api.test",
      getAuthToken: () => Promise.reject(new Error("privy is down")),
      fetchFn,
    });

    expect(await client.healthz()).toEqual({
      ok: true,
      data: { status: "ok" },
    });
  });

  it("builds sorted, encoded query strings", async () => {
    const fetchFn = vi
      .fn<FetchLike>()
      .mockResolvedValue(jsonResponse(200, { total: 0, entries: [] }));
    const client = createApiClient({ baseUrl: "http://api.test", fetchFn });

    await client.getGlobalLeaderboard({ limit: 25, offset: 50 });
    await client.getGlobalLeaderboard();

    expect(fetchFn).toHaveBeenNthCalledWith(
      1,
      "http://api.test/leaderboard?limit=25&offset=50",
      expect.anything(),
    );
    expect(fetchFn).toHaveBeenNthCalledWith(
      2,
      "http://api.test/leaderboard",
      expect.anything(),
    );
  });

  it("keeps a status-based message when the error body is not JSON", async () => {
    const fetchFn = vi.fn<FetchLike>().mockResolvedValue({
      ok: false,
      status: 502,
      json: () => Promise.reject(new Error("not json")),
      text: () => Promise.resolve("Bad Gateway"),
    });
    const client = createApiClient({ baseUrl: "http://api.test", fetchFn });

    expect(await client.healthz()).toEqual({
      ok: false,
      error: "HTTP 502",
      code: null,
      status: 502,
    });
  });

  it("sends JSON bodies with a content type on POSTs", async () => {
    const fetchFn = vi
      .fn<FetchLike>()
      .mockResolvedValue(jsonResponse(200, { voucher: {} }));
    const client = createApiClient({ baseUrl: "http://api.test", fetchFn });

    await client.joinLeague("l1", {
      captain: "bitcoin",
      players: ["a", "b", "c", "d"],
      wallet_address: "0xabc",
    });

    expect(fetchFn).toHaveBeenCalledWith("http://api.test/leagues/l1/join", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        captain: "bitcoin",
        players: ["a", "b", "c", "d"],
        wallet_address: "0xabc",
      }),
    });
  });
});

describe("createApiClient — status-collapsing endpoints", () => {
  // These endpoints encode meaning in the status code with an empty body, so
  // the client translates rather than handing components a status number to
  // branch on.

  it("collapses the reward endpoint's 200/202/204 into a RewardState", async () => {
    const reward = { league_id: "l1", amount_usdt: "1000000" };
    const client = (response: ReturnType<typeof jsonResponse>) =>
      createApiClient({
        baseUrl: "http://api.test",
        fetchFn: vi.fn<FetchLike>().mockResolvedValue(response),
      });

    expect(
      await client(jsonResponse(200, reward)).getLeagueReward("l1"),
    ).toEqual({ ok: true, data: { kind: "reward", reward } });
    expect(await client(emptyResponse(202)).getLeagueReward("l1")).toEqual({
      ok: true,
      data: { kind: "pending" },
    });
    expect(await client(emptyResponse(204)).getLeagueReward("l1")).toEqual({
      ok: true,
      data: { kind: "none" },
    });
  });

  it("keeps 403/404 on the reward endpoint as errors", async () => {
    const client = createApiClient({
      baseUrl: "http://api.test",
      fetchFn: vi
        .fn<FetchLike>()
        .mockResolvedValue(
          jsonResponse(403, { error: "Not a participant of this league" }),
        ),
    });

    expect(await client.getLeagueReward("l1")).toEqual({
      ok: false,
      error: "Not a participant of this league",
      code: null,
      status: 403,
    });
  });

  it("treats a confirm long-poll timeout as a normal not-yet answer", async () => {
    // 408 means "30s elapsed, still pending" and the join flow loops on it.
    // Surfaced as an error, it would abort a join that is fine.
    const timedOut = createApiClient({
      baseUrl: "http://api.test",
      fetchFn: vi
        .fn<FetchLike>()
        .mockResolvedValue(jsonResponse(408, { error: "timed out" })),
    });
    const confirmed = createApiClient({
      baseUrl: "http://api.test",
      fetchFn: vi.fn<FetchLike>().mockResolvedValue(jsonResponse(200, {})),
    });

    expect(await timedOut.confirmParticipation("l1")).toEqual({
      ok: true,
      data: { confirmed: false },
    });
    expect(await confirmed.confirmParticipation("l1")).toEqual({
      ok: true,
      data: { confirmed: true },
    });
  });

  it("returns null from confirmLeague on a timeout", async () => {
    const client = createApiClient({
      baseUrl: "http://api.test",
      fetchFn: vi
        .fn<FetchLike>()
        .mockResolvedValue(jsonResponse(408, { error: "timed out" })),
    });

    expect(await client.confirmLeague("l1")).toEqual({ ok: true, data: null });
  });

  it("returns null from next-match on a 204", async () => {
    const client = createApiClient({
      baseUrl: "http://api.test",
      fetchFn: vi.fn<FetchLike>().mockResolvedValue(emptyResponse(204)),
    });

    expect(await client.getNextMatch("l1")).toEqual({ ok: true, data: null });
  });

  it("tolerates the empty 200 body from mark-notification-read", async () => {
    const client = createApiClient({
      baseUrl: "http://api.test",
      fetchFn: vi.fn<FetchLike>().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.reject(new SyntaxError("no body")),
        text: () => Promise.resolve(""),
      }),
    });

    expect(await client.markNotificationRead("n1")).toEqual({
      ok: true,
      data: null,
    });
  });

  // Sentry LEAGUE-E: a truncated 200 on GET /leagues resolved as `null` and
  // crashed the league list render.
  it("fails a 200 whose promised body does not parse", async () => {
    const client = createApiClient({
      baseUrl: "http://api.test",
      fetchFn: vi.fn<FetchLike>().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.reject(new SyntaxError("Unexpected end of JSON")),
        text: () => Promise.resolve('[{"id":'),
      }),
    });

    expect(await client.getLeagues()).toEqual({
      ok: false,
      error: "invalid JSON in response body",
      code: null,
      status: 200,
    });
  });
});

describe("getGatewayConfig", () => {
  it("returns the descriptor verbatim, in order", async () => {
    const body = {
      gateway_address: "0x5FbDB2315678afecb367f032d93F642f64180aa3",
      chain_id: 8453,
      voucher_version: "v3",
      voucher_fields: [
        { name: "caller", type: "address" },
        { name: "signature", type: "bytes" },
      ],
    };
    const client = createApiClient({
      baseUrl: "http://api.test",
      fetchFn: vi.fn<FetchLike>().mockResolvedValue(jsonResponse(200, body)),
    });

    const res = await client.getGatewayConfig();

    expect(res).toEqual({ ok: true, data: body });
    // Order is the payload's point: pin it as a sequence, not a set.
    expect(res.ok && res.data.voucher_fields.map((f) => f.name)).toEqual([
      "caller",
      "signature",
    ]);
  });

  it("surfaces 503 gateway_not_configured as an error arm", async () => {
    const client = createApiClient({
      baseUrl: "http://api.test",
      fetchFn: vi
        .fn<FetchLike>()
        .mockResolvedValue(
          jsonResponse(503, { error: "gateway_not_configured" }),
        ),
    });

    const res = await client.getGatewayConfig();

    expect(res.ok).toBe(false);
    expect(res.ok === false && res.status).toBe(503);
  });
});

describe("createApiClient — endpoint URLs", () => {
  it("asks for the caller's Farcaster client wallet", async () => {
    const fetchFn = vi
      .fn<FetchLike>()
      .mockResolvedValue(jsonResponse(200, { addresses: ["0xab"] }));
    const client = createApiClient({ baseUrl: "http://api.test", fetchFn });

    const res = await client.listFarcasterWallets();

    expect(fetchFn.mock.calls[0]?.[0]).toBe(
      "http://api.test/users/self/farcaster-wallets",
    );
    expect(res.ok && res.data.addresses).toEqual(["0xab"]);
  });

  it("targets the routes the Go router registers", async () => {
    const fetchFn = vi.fn<FetchLike>().mockResolvedValue(jsonResponse(200, {}));
    const client = createApiClient({ baseUrl: "http://api.test", fetchFn });

    await client.getLeagues();
    await client.getLeagueByCode("AB12CD");
    await client.getLeagueLeaderboard("l1");
    await client.getTeam("l1", "did:privy:u");
    await client.getNextMatch("l1");
    await client.getSelf();
    await client.getStreak();
    await client.listRewards();
    await client.getReferralStatus();
    await client.listReferees();
    await client.verifyReferralCode("CODE1");
    await client.listNotifications();
    await client.listNotifications({ includeRead: true });
    await client.getProPrice();
    await client.getGatewayConfig();

    expect(fetchFn.mock.calls.map(([url]) => url)).toEqual([
      "http://api.test/leagues?coins=map&ended=joined",
      "http://api.test/leagues/by-code/AB12CD",
      "http://api.test/leagues/l1/leaderboard",
      "http://api.test/leagues/l1/teams/did%3Aprivy%3Au",
      "http://api.test/leagues/l1/next-match",
      "http://api.test/users/self",
      "http://api.test/users/self/streak",
      "http://api.test/users/self/rewards",
      "http://api.test/referrals/me",
      "http://api.test/referrals/me/referees",
      "http://api.test/auth/referral/verify?code=CODE1",
      "http://api.test/notifications",
      "http://api.test/notifications?include_read=true",
      "http://api.test/pro/price",
      "http://api.test/gateway/config",
    ]);
  });

  it("posts the create-league request to /leagues/create verbatim", async () => {
    const fetchFn = vi.fn<FetchLike>().mockResolvedValue(jsonResponse(201, {}));
    const client = createApiClient({ baseUrl: "http://api.test", fetchFn });

    const body = {
      name: "Degen Cup",
      entry_code: "ABCD12",
      enrollment_start: "2026-06-15T12:00:00.000Z",
      enrollment_end: "2026-06-17T12:00:00.000Z",
      end_time: "2026-06-18T12:00:00.000Z",
      entry_fee: 2_000,
      mode: "auto" as const,
      super_subs: true,
      wallet_address: "0xabc",
    };
    await client.createLeague(body);

    expect(fetchFn).toHaveBeenCalledWith(
      "http://api.test/leagues/create",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify(body),
      }),
    );
  });

  it("posts the wallet address the PRO purchase binds to", async () => {
    const fetchFn = vi.fn<FetchLike>().mockResolvedValue(jsonResponse(200, {}));
    const client = createApiClient({ baseUrl: "http://api.test", fetchFn });

    await client.initProPurchase("0xabc");

    expect(fetchFn).toHaveBeenCalledWith(
      "http://api.test/pro/purchase/init",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ wallet_address: "0xabc" }),
      }),
    );
  });

  it("names the Solana deployment a PRO purchase binds to", async () => {
    const fetchFn = vi.fn<FetchLike>().mockResolvedValue(jsonResponse(200, {}));
    const client = createApiClient({ baseUrl: "http://api.test", fetchFn });

    await client.initSolanaProPurchase("lfd1", "Wallet111");

    expect(fetchFn).toHaveBeenCalledWith(
      "http://api.test/pro/purchase/init",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          wallet_address: "Wallet111",
          deployment_id: "lfd1",
        }),
      }),
    );
  });

  it("reads the X follow gate", async () => {
    const fetchFn = vi.fn<FetchLike>().mockResolvedValue(
      jsonResponse(200, {
        status: "x_not_following",
        handle: "Leaguedotfun",
      }),
    );
    const client = createApiClient({ baseUrl: "http://api.test", fetchFn });

    const result = await client.getXFollow("l1");

    expect(fetchFn).toHaveBeenCalledWith(
      "http://api.test/leagues/l1/x-follow",
      expect.anything(),
    );
    expect(result).toMatchObject({
      ok: true,
      data: { status: "x_not_following" },
    });
  });

  it("reads an application state", async () => {
    const fetchFn = vi.fn<FetchLike>().mockResolvedValue(jsonResponse(200, {}));
    const client = createApiClient({ baseUrl: "http://api.test", fetchFn });

    await client.getLeagueApplication("l1");

    expect(fetchFn).toHaveBeenCalledWith(
      "http://api.test/leagues/l1/application",
      expect.anything(),
    );
  });
});

describe("card API boundary", () => {
  it("opens and reads purchases on League.fun's API only", async () => {
    const fetchFn = vi.fn<FetchLike>().mockResolvedValue(jsonResponse(200, {}));
    const api = createApiClient({
      baseUrl: "https://api.league.fun",
      getAuthToken: () => "privy",
      fetchFn,
    });
    await api.getCardConfig();
    await api.openCardPurchase({ address: "0xabc", idempotencyKey: "k-1" });
    await api.getCardPurchase("a/b");
    expect(
      fetchFn.mock.calls.map(([url, init]) => [url, init?.method, init?.body]),
    ).toEqual([
      ["https://api.league.fun/card/config", "GET", undefined],
      [
        "https://api.league.fun/card/purchases",
        "POST",
        JSON.stringify({ address: "0xabc", idempotencyKey: "k-1" }),
      ],
      ["https://api.league.fun/card/purchases/a%2Fb", "GET", undefined],
    ]);
    expect(fetchFn.mock.calls[1]?.[1]?.headers?.Authorization).toBe(
      "Bearer privy",
    );
  });
});

describe("getLeagues", () => {
  const league = {
    id: "l1",
    name: "Daily",
    entry_code: null,
    enrollment_start: "2026-10-05T00:00:00Z",
    enrollment_end: "2026-10-05T01:00:00Z",
    start_time: "2026-10-05T01:00:00Z",
    end_time: "2026-10-06T01:00:00Z",
    entry_fee: 100,
    league_type: "scheduled",
    sponsor_amount_usdt: 0,
    prize_pool: "0",
    super_subs: null,
    joined: false,
    revealed: false,
    participant_count: 0,
    discordGate: null,
    unlisted: false,
    min_xp: 0,
  };
  const coins = [
    { id: "bitcoin", symbol: "btc", image: "https://x/btc.png" },
    { id: "mantra-dao", symbol: "", image: "" },
  ];

  it("normalizes the Discord gate on league detail", async () => {
    const { discordGate: _discordGate, ...wire } = league;
    const fetchFn = vi.fn<FetchLike>().mockResolvedValue(
      jsonResponse(200, {
        ...wire,
        supported_coins: coins,
        discord_gate: {
          guild_name: "Degen DAO",
          role_names: ["Trader"],
          invite_url: "https://discord.gg/degen",
        },
        unlisted: true,
      }),
    );
    const client = createApiClient({ baseUrl: "http://api.test", fetchFn });

    const result = await client.getLeague("l1");

    expect(result.ok && result.data.discordGate).toEqual({
      guildName: "Degen DAO",
      roleNames: ["Trader"],
      inviteUrl: "https://discord.gg/degen",
    });
    expect(result.ok && result.data.unlisted).toBe(true);
  });

  it("reads the XP minimum on detail and list, and absent as no gate", async () => {
    const { discordGate: _discordGate, min_xp: _minXp, ...wire } = league;
    const fetchFn = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(
        jsonResponse(200, { ...wire, supported_coins: coins, min_xp: 100 }),
      )
      .mockResolvedValueOnce(
        jsonResponse(200, { ...wire, supported_coins: coins }),
      )
      .mockResolvedValueOnce(
        jsonResponse(200, {
          leagues: [
            { ...wire, supported_coins: ["bitcoin"], min_xp: 250 },
            { ...wire, supported_coins: ["bitcoin"] },
          ],
          coins: { bitcoin: { symbol: "btc", image: "https://x/btc.png" } },
        }),
      );
    const client = createApiClient({ baseUrl: "http://api.test", fetchFn });

    const gated = await client.getLeague("l1");
    const open = await client.getLeague("l1");
    const list = await client.getLeagues();

    expect(gated.ok && gated.data.min_xp).toBe(100);
    expect(open.ok && open.data.min_xp).toBe(0);
    expect(list.ok && list.data.map((l) => l.min_xp)).toEqual([250, 0]);
  });

  it("rebuilds supported_coins from the coin map", async () => {
    const fetchFn = vi.fn<FetchLike>().mockResolvedValue(
      jsonResponse(200, {
        leagues: [{ ...league, supported_coins: ["bitcoin", "mantra-dao"] }],
        coins: {
          bitcoin: { symbol: "btc", image: "https://x/btc.png" },
          "mantra-dao": { symbol: "", image: "" },
        },
      }),
    );
    const client = createApiClient({ baseUrl: "http://api.test", fetchFn });

    expect(await client.getLeagues()).toEqual({
      ok: true,
      data: [{ ...league, supported_coins: coins }],
    });
  });

  // The client never throws (see request). A body that is not the coin-map
  // shape is a failed result.
  it.each([
    [
      "the bare array",
      jsonResponse(200, [{ ...league, supported_coins: coins }]),
    ],
    ["an empty object", jsonResponse(200, {})],
    ["an error object", jsonResponse(200, { error: "nope" })],
    ["no body", emptyResponse(204)],
  ])("answers ok:false for %s", async (_label, response) => {
    const fetchFn = vi.fn<FetchLike>().mockResolvedValue(response);
    const client = createApiClient({ baseUrl: "http://api.test", fetchFn });

    expect(await client.getLeagues()).toEqual({
      ok: false,
      error: "unexpected leagues body",
      code: null,
      status: response.status,
    });
  });
});
