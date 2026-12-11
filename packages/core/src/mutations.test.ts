import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { ApiError, createApiClient, type FetchLike } from "./api/client.ts";
import type {
  League,
  Notification,
  PushStatus,
  StreakStatus,
} from "./api/types.ts";
import {
  claimBadgeMutation,
  claimQuestMutation,
  completeOnboardingMutation,
  initProPurchaseMutation,
  joinLeagueMutation,
  markNotificationReadMutation,
  recheckXFollowMutation,
  registerMutation,
  revealLeagueMutation,
  setNotificationPreferenceMutation,
  setReferrerMutation,
  swapTeamMutation,
  updateSelfMutation,
} from "./mutations.ts";
import { queryKeys } from "./queries.ts";

function clientReturning(status: number, body: unknown) {
  const fetchFn = vi.fn<FetchLike>().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(""),
  });
  return {
    client: createApiClient({ baseUrl: "http://api.test", fetchFn }),
    fetchFn,
  };
}

function notification(overrides: Partial<Notification> = {}): Notification {
  return {
    id: "n1",
    type: "league_completed",
    payload: {},
    created_at: "2026-06-15T10:00:00Z",
    read_at: null,
    ...overrides,
  };
}

describe("markNotificationReadMutation", () => {
  it("optimistically drops the row from the unread list and stamps the full list", async () => {
    const queryClient = new QueryClient();
    const unreadKey = queryKeys.notifications.list(false);
    const allKey = queryKeys.notifications.list(true);
    queryClient.setQueryData(unreadKey, [
      notification({ id: "n1" }),
      notification({ id: "n2" }),
    ]);
    queryClient.setQueryData(allKey, [notification({ id: "n1" })]);

    const { client } = clientReturning(200, {});
    const mutation = markNotificationReadMutation(client, queryClient);

    await mutation.onMutate("n1");

    expect(
      queryClient.getQueryData<Notification[]>(unreadKey)?.map((n) => n.id),
    ).toEqual(["n2"]);
    expect(
      queryClient.getQueryData<Notification[]>(allKey)?.[0]?.read_at,
    ).not.toBeNull();
  });

  it("rolls both lists back when the server rejects", async () => {
    const queryClient = new QueryClient();
    const unreadKey = queryKeys.notifications.list(false);
    const before = [notification({ id: "n1" }), notification({ id: "n2" })];
    queryClient.setQueryData(unreadKey, before);

    const { client } = clientReturning(500, { error: "boom" });
    const mutation = markNotificationReadMutation(client, queryClient);

    const context = await mutation.onMutate("n1");
    expect(queryClient.getQueryData<Notification[]>(unreadKey)).toHaveLength(1);

    mutation.onError(new Error("boom"), "n1", context);

    expect(queryClient.getQueryData<Notification[]>(unreadKey)).toEqual(before);
  });

  it("leaves an already-read row's timestamp alone", async () => {
    const queryClient = new QueryClient();
    const allKey = queryKeys.notifications.list(true);
    const readAt = "2026-01-01T00:00:00Z";
    queryClient.setQueryData(allKey, [
      notification({ id: "n1", read_at: readAt }),
    ]);

    const { client } = clientReturning(200, {});
    await markNotificationReadMutation(client, queryClient).onMutate("n1");

    expect(queryClient.getQueryData<Notification[]>(allKey)?.[0]?.read_at).toBe(
      readAt,
    );
  });

  it("is a no-op without a query client (mutation still usable)", async () => {
    const { client } = clientReturning(200, {});
    const mutation = markNotificationReadMutation(client);
    await expect(mutation.onMutate("n1")).resolves.toEqual({});
    await expect(mutation.mutationFn("n1")).resolves.toBeNull();
  });
});

describe("recheckXFollowMutation", () => {
  it("asks for a recheck and writes the answer where the draft page reads it", async () => {
    const answer = { status: "pass", handle: "Leaguedotfun" };
    const { client, fetchFn } = clientReturning(200, answer);
    const queryClient = new QueryClient();
    const mutation = recheckXFollowMutation(client, "l1", "alice", queryClient);

    const status = await mutation.mutationFn();
    mutation.onSuccess(status);

    expect(fetchFn.mock.calls[0]?.[0]).toBe(
      "http://api.test/leagues/l1/x-follow?recheck=1",
    );
    expect(
      queryClient.getQueryData(queryKeys.leagues.xFollow("l1", "alice")),
    ).toEqual(answer);
  });
});

describe("revealLeagueMutation", () => {
  const cached = (id: string) => ({ id, revealed: false }) as League;

  it("posts the reveal for the league", async () => {
    const { client, fetchFn } = clientReturning(204, undefined);

    await expect(revealLeagueMutation(client, "l1").mutationFn()).resolves.toBe(
      null,
    );

    const [url, init] = fetchFn.mock.calls[0] ?? [];
    expect(url).toBe("http://api.test/leagues/l1/reveal");
    expect(init?.method).toBe("POST");
  });

  it("marks only that league revealed in the cached list and detail", () => {
    // The dashboard reads the list it already holds, so this write is what
    // retires the card without a refetch.
    const queryClient = new QueryClient();
    queryClient.setQueryData(queryKeys.leagues.list(), [
      cached("l1"),
      cached("l2"),
    ]);
    queryClient.setQueryData(queryKeys.leagues.detail("l1"), cached("l1"));
    const { client } = clientReturning(204, undefined);

    revealLeagueMutation(client, "l1", queryClient).onSuccess();

    expect(
      queryClient
        .getQueryData<League[]>(queryKeys.leagues.list())
        ?.map((l) => l.revealed),
    ).toEqual([true, false]);
    expect(
      queryClient.getQueryData<League>(queryKeys.leagues.detail("l1"))
        ?.revealed,
    ).toBe(true);
  });

  it("creates no cache entry for a list it never loaded", () => {
    const queryClient = new QueryClient();
    const { client } = clientReturning(204, undefined);

    revealLeagueMutation(client, "l1", queryClient).onSuccess();

    expect(queryClient.getQueryData(queryKeys.leagues.list())).toBeUndefined();
  });
});

describe("updateSelfMutation", () => {
  it("seeds the response into both self and detail caches", () => {
    const queryClient = new QueryClient();
    const { client } = clientReturning(200, {});
    const user = {
      privy_user_id: "did:privy:abc",
      username: "newname",
    } as never;

    updateSelfMutation(client, queryClient).onSuccess(user);

    expect(queryClient.getQueryData(queryKeys.users.self())).toBe(user);
    expect(
      queryClient.getQueryData(queryKeys.users.detail("did:privy:abc")),
    ).toBe(user);
  });

  it("refetches the Reward Hub, so the profile quest turns claimable", () => {
    const queryClient = new QueryClient();
    const { client } = clientReturning(200, {});
    queryClient.setQueryData(queryKeys.users.rewardHub(), { quests: [] });

    updateSelfMutation(client, queryClient).onSuccess({
      privy_user_id: "did:privy:abc",
    } as never);

    expect(
      queryClient.getQueryState(queryKeys.users.rewardHub())?.isInvalidated,
    ).toBe(true);
  });
});

describe("setReferrerMutation", () => {
  it("posts the code and returns the referrer's name", async () => {
    const { client, fetchFn } = clientReturning(200, {
      referrer_username: "friend",
    });

    await expect(
      setReferrerMutation(client).mutationFn("AB12CD34"),
    ).resolves.toEqual({ referrer_username: "friend" });
    const [url, init] = fetchFn.mock.calls[0] ?? [];
    expect(url).toBe("http://api.test/users/self/referrer");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ code: "AB12CD34" });
  });

  it("throws the backend's code as the error message", async () => {
    const { client } = clientReturning(409, { error: "referrer_already_set" });

    await expect(
      setReferrerMutation(client).mutationFn("AB12CD34"),
    ).rejects.toThrow("referrer_already_set");
  });

  it("refetches self, so the profile drops the field", () => {
    const queryClient = new QueryClient();
    const spy = vi.spyOn(queryClient, "invalidateQueries");
    const { client } = clientReturning(200, {});

    setReferrerMutation(client, queryClient).onSuccess();

    expect(spy).toHaveBeenCalledWith({ queryKey: queryKeys.users.self() });
  });

  it("refetches self on a 409, so a second tab drops the field", () => {
    const queryClient = new QueryClient();
    const spy = vi.spyOn(queryClient, "invalidateQueries");
    const { client } = clientReturning(409, {});
    const mutation = setReferrerMutation(client, queryClient);

    mutation.onError(new ApiError("unknown_referrer_code", 400));
    expect(spy).not.toHaveBeenCalled();

    mutation.onError(new ApiError("referrer_already_set", 409));
    expect(spy).toHaveBeenCalledWith({ queryKey: queryKeys.users.self() });
  });
});

describe("completeOnboardingMutation", () => {
  // Shares `seedUser` with updateSelfMutation. Asserted separately because
  // "both mutations seed both keys" is the property, and a shared helper is
  // only trustworthy while every caller is known to go through it.
  it("seeds the response into both self and detail caches", () => {
    const queryClient = new QueryClient();
    const { client } = clientReturning(200, {});
    const user = {
      privy_user_id: "did:privy:abc",
      onboarding_completed_at: "2026-08-27T00:00:00Z",
    } as never;

    completeOnboardingMutation(client, queryClient).onSuccess(user);

    expect(queryClient.getQueryData(queryKeys.users.self())).toBe(user);
    expect(
      queryClient.getQueryData(queryKeys.users.detail("did:privy:abc")),
    ).toBe(user);
  });

  it("is a no-op without a query client rather than a crash", () => {
    const { client } = clientReturning(200, {});
    expect(() =>
      completeOnboardingMutation(client).onSuccess({
        privy_user_id: "did:privy:abc",
      } as never),
    ).not.toThrow();
  });
});

describe("claimBadgeMutation", () => {
  it("writes the new streak straight into the cache", () => {
    const queryClient = new QueryClient();
    const { client } = clientReturning(200, {});
    const streak: StreakStatus = {
      current_streak: 4,
      earned_badges: ["rookie", "expert"],
      claimed_badge: "expert",
      claimed_at: "2026-06-15T12:00:00Z",
    };

    claimBadgeMutation(client, queryClient).onSuccess(streak);

    expect(queryClient.getQueryData(queryKeys.users.streak())).toBe(streak);
  });
});

describe("claimQuestMutation", () => {
  it("carries the refusal code on the thrown ApiError", async () => {
    const { client } = clientReturning(403, { error: "x_not_following" });

    await expect(
      claimQuestMutation(client).mutationFn({ id: "x_follow" }),
    ).rejects.toMatchObject({ status: 403, code: "x_not_following" });
  });

  it("sends no body for a quest without a post", async () => {
    const { client, fetchFn } = clientReturning(200, {
      quest_id: "x_follow",
      xp: 100,
    });
    await claimQuestMutation(client).mutationFn({ id: "x_follow" });
    const [, init] = fetchFn.mock.calls[0] ?? [];
    expect(init?.body).toBeUndefined();
  });

  // A tweet ID exceeds 2^53, so a JSON number would arrive rounded.
  it("sends the repost post ID as a string", async () => {
    const { client, fetchFn } = clientReturning(200, {
      quest_id: "repost",
      xp: 25,
    });
    await claimQuestMutation(client).mutationFn({
      id: "repost",
      postId: "1891234567890123456",
    });
    const [url, init] = fetchFn.mock.calls[0] ?? [];
    expect(String(url)).toContain("/users/self/quests/repost/claim");
    expect(String(init?.body)).toBe('{"post_id":"1891234567890123456"}');
  });

  it("carries the replaced-post refusal", async () => {
    const { client } = clientReturning(409, { error: "quest_post_replaced" });
    await expect(
      claimQuestMutation(client).mutationFn({ id: "repost", postId: "1" }),
    ).rejects.toMatchObject({ status: 409, code: "quest_post_replaced" });
  });

  it("refetches the hub, the history, the XP, the leaderboard and every league's eligibility", async () => {
    const queryClient = new QueryClient();
    const spy = vi.spyOn(queryClient, "invalidateQueries");
    const { client } = clientReturning(200, {});
    const eligibility = queryKeys.leagues.eligibility("league-1");
    const detail = queryKeys.leagues.detail("league-1");
    queryClient.setQueryData(eligibility, { eligible: false });
    queryClient.setQueryData(detail, { id: "league-1" });
    // The hub and the history sit under users.self(), so its prefix covers them.
    queryClient.setQueryData(queryKeys.users.rewardHub(), {});
    queryClient.setQueryData(queryKeys.users.xpHistory(), {});

    // The mutation settles only when the refetches do, so the card cannot be
    // claimed again while it still shows the old state.
    const settled = claimQuestMutation(client, queryClient).onSettled();
    expect(settled).toBeInstanceOf(Promise);
    await settled;

    const keys = spy.mock.calls.map(([filters]) => filters?.queryKey);
    expect(keys).toContainEqual(queryKeys.users.self());
    expect(keys).toContainEqual(queryKeys.leaderboard.all());
    expect(
      queryClient.getQueryState(queryKeys.users.rewardHub())?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(queryKeys.users.xpHistory())?.isInvalidated,
    ).toBe(true);
    expect(queryClient.getQueryState(eligibility)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(detail)?.isInvalidated).toBe(false);
  });
});

describe("swapTeamMutation", () => {
  it("invalidates the whole league subtree, not just the team", async () => {
    // A roster change moves the leaderboard and the next match too.
    const queryClient = new QueryClient();
    const spy = vi.spyOn(queryClient, "invalidateQueries");
    const { client } = clientReturning(200, {});

    swapTeamMutation(client, "l1", queryClient).onSuccess();

    expect(spy).toHaveBeenCalledWith({
      queryKey: queryKeys.leagues.detail("l1"),
    });
  });
});

describe("setNotificationPreferenceMutation", () => {
  function seed(queryClient: QueryClient): PushStatus {
    const status: PushStatus = {
      supported: true,
      vapid_public_key: "BKey",
      devices: 1,
      preferences: [
        { type: "league_published", push_enabled: true },
        { type: "match_won", push_enabled: true },
        { type: "match_lost", push_enabled: true },
      ],
    };
    queryClient.setQueryData(queryKeys.notifications.push(), status);
    return status;
  }

  const enabledFor = (queryClient: QueryClient, type: string) =>
    queryClient
      .getQueryData<PushStatus>(queryKeys.notifications.push())
      ?.preferences.find((p) => p.type === type)?.push_enabled;

  it("flips only the switch it was given", async () => {
    const queryClient = new QueryClient();
    seed(queryClient);
    const { client } = clientReturning(200, {
      type: "match_lost",
      push_enabled: false,
    });

    const mutation = setNotificationPreferenceMutation(client, queryClient);
    await mutation.onMutate?.({ type: "match_lost", pushEnabled: false });

    expect(enabledFor(queryClient, "match_lost")).toBe(false);
    expect(enabledFor(queryClient, "match_won")).toBe(true);
    expect(enabledFor(queryClient, "league_published")).toBe(true);
  });

  /**
   * The race the per-key rollback exists for. Flip A, flip B, then let A fail:
   * a whole-object snapshot taken before A predates B's change, so restoring it
   * would silently undo a switch the user watched move and never touched again.
   */
  it("rolling back one failed toggle leaves a concurrent one alone", async () => {
    const queryClient = new QueryClient();
    seed(queryClient);
    const { client } = clientReturning(500, {});
    const mutation = setNotificationPreferenceMutation(client, queryClient);

    // A starts and applies optimistically...
    const contextA = await mutation.onMutate?.({
      type: "match_won",
      pushEnabled: false,
    });
    // ...then B starts and applies, before A has resolved.
    await mutation.onMutate?.({ type: "match_lost", pushEnabled: false });

    // A fails.
    mutation.onError?.(
      new Error("boom"),
      { type: "match_won", pushEnabled: false },
      contextA,
    );

    expect(enabledFor(queryClient, "match_won")).toBe(true); // reverted
    expect(enabledFor(queryClient, "match_lost")).toBe(false); // untouched
  });

  it("survives a rollback with nothing cached", async () => {
    const queryClient = new QueryClient();
    const { client } = clientReturning(500, {});
    const mutation = setNotificationPreferenceMutation(client, queryClient);

    const context = await mutation.onMutate?.({
      type: "match_won",
      pushEnabled: false,
    });
    expect(() =>
      mutation.onError?.(
        new Error("boom"),
        { type: "match_won", pushEnabled: false },
        context,
      ),
    ).not.toThrow();
  });
});

describe("every mutation factory reaches its endpoint", () => {
  it("issues the documented request for each mutation", async () => {
    const { client, fetchFn } = clientReturning(200, {});

    await joinLeagueMutation(client, "l1").mutationFn({
      captain: "bitcoin",
      players: ["a", "b", "c", "d"],
      wallet_address: "0xabc",
    });
    await swapTeamMutation(client, "l1").mutationFn({
      captain: "bitcoin",
      players: ["a", "b", "c", "d"],
    });
    await registerMutation(client).mutationFn({
      username: "player",
      pfp_index: 0,
    });
    await updateSelfMutation(client).mutationFn({ username: "renamed" });
    await claimBadgeMutation(client).mutationFn("expert");
    await markNotificationReadMutation(client).mutationFn("n1");
    await initProPurchaseMutation(client).mutationFn("0xabc");

    expect(fetchFn.mock.calls.map(([url]) => url)).toEqual([
      "http://api.test/leagues/l1/join",
      "http://api.test/leagues/l1/teams/me/swap",
      "http://api.test/auth/register",
      "http://api.test/users/self",
      "http://api.test/users/self/badge/claim",
      "http://api.test/notifications/n1/read",
      "http://api.test/pro/purchase/init",
    ]);
    for (const [, init] of fetchFn.mock.calls) {
      expect(init?.method).toBe("POST");
    }
  });

  it("throws ApiError so TanStack Query sees a failure", async () => {
    const { client } = clientReturning(409, {
      error: "You have already joined this league",
    });

    await expect(
      claimBadgeMutation(client).mutationFn("pro"),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("invalidates the self profile after registering", () => {
    const queryClient = new QueryClient();
    const spy = vi.spyOn(queryClient, "invalidateQueries");
    const { client } = clientReturning(200, {});

    registerMutation(client, queryClient).onSuccess();

    expect(spy).toHaveBeenCalledWith({ queryKey: queryKeys.users.self() });
  });
});
