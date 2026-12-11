import type { QueryClient } from "@tanstack/react-query";
import { type ApiClient, ApiError } from "./api/client.ts";
import type {
  AuthProfile,
  JoinLeagueRequest,
  League,
  LeagueVoucherResponse,
  Notification,
  NotificationPreference,
  NotificationType,
  ProCodeRedeemed,
  ProPurchaseInit,
  PushStatus,
  PushSubscriptionPayload,
  QuestClaimResponse,
  RegisterRequest,
  SetReferrerResponse,
  StreakStatus,
  SwapTeamRequest,
  UpdateSelfRequest,
  User,
  XFollowStatus,
} from "./api/types.ts";
import { unwrap } from "./api/unwrap.ts";
import { queryKeys } from "./queries.ts";

/**
 * Mutation helpers. Each factory returns a plain object shaped for
 * `useMutation(...)`.
 *
 * Factories, not hooks: this package is DOM-free and must run under Expo, so
 * it hands React nothing but data.
 *
 * Optimism policy: mutate the cache ahead of the server only for changes that
 * are idempotent, cheap to roll back, and visibly laggy otherwise. Joining a
 * league does not qualify: money moves on-chain and the truth arrives on the
 * confirm long-poll.
 */

/**
 * Seed both cache entries a user row lives in.
 *
 * `/users/self` and `/users/:id` return the same row under two keys, so a
 * response that updates one has updated the other. Writing only `users.self()`
 * leaves a stale copy under `users.detail()` for anything rendering the player
 * by id, such as their own row on a leaderboard.
 */
function seedUser(queryClient: QueryClient | undefined, user: User): void {
  queryClient?.setQueryData(queryKeys.users.self(), user);
  queryClient?.setQueryData(queryKeys.users.detail(user.privy_user_id), user);
}

export const mutationKeys = {
  join: (leagueId: string) => ["leagues", "join", leagueId] as const,
  swapTeam: (leagueId: string) => ["leagues", "swap-team", leagueId] as const,
  revealLeague: (leagueId: string) => ["leagues", "reveal", leagueId] as const,
  recheckXFollow: (leagueId: string) =>
    ["leagues", "x-follow-recheck", leagueId] as const,
  register: () => ["auth", "register"] as const,
  updateSelf: () => ["users", "self", "update"] as const,
  completeOnboarding: () => ["users", "self", "onboarding"] as const,
  claimBadge: () => ["users", "self", "claim-badge"] as const,
  claimQuest: () => ["users", "self", "claim-quest"] as const,
  setReferrer: () => ["users", "self", "referrer"] as const,
  markNotificationRead: () => ["notifications", "mark-read"] as const,
  setNotificationPreference: () => ["notifications", "set-preference"] as const,
  subscribePush: () => ["notifications", "subscribe-push"] as const,
  unsubscribePush: () => ["notifications", "unsubscribe-push"] as const,
  initProPurchase: () => ["pro", "purchase-init"] as const,
  redeemProCode: () => ["pro", "redeem"] as const,
} as const;

/**
 * Request the join voucher. This is step 1 only: the on-chain approve and
 * applyLeague and the confirm long-poll live in `join/machine.ts`.
 */
export function joinLeagueMutation(client: ApiClient, leagueId: string) {
  return {
    mutationKey: mutationKeys.join(leagueId),
    mutationFn: (body: JoinLeagueRequest): Promise<LeagueVoucherResponse> =>
      unwrap(client.joinLeague(leagueId, body)),
  };
}

export function swapTeamMutation(
  client: ApiClient,
  leagueId: string,
  queryClient?: QueryClient,
) {
  return {
    mutationKey: mutationKeys.swapTeam(leagueId),
    mutationFn: (body: SwapTeamRequest): Promise<null> =>
      unwrap(client.swapTeam(leagueId, body)),
    onSuccess: () => {
      // The team, the league leaderboard and the next match all derive from
      // the roster, so drop the whole league subtree.
      void queryClient?.invalidateQueries({
        queryKey: queryKeys.leagues.detail(leagueId),
      });
    },
  };
}

/**
 * Record that the player opened a finished league's winners reveal. See
 * docs/DECISIONS.md (2026-09-14).
 *
 * The response has no body, so the cached list and detail are marked instead
 * of refetched. The dashboard hides the card from the list it already holds.
 */
export function revealLeagueMutation(
  client: ApiClient,
  leagueId: string,
  queryClient?: QueryClient,
) {
  const markRevealed = (league: League): League =>
    league.id === leagueId ? { ...league, revealed: true } : league;
  return {
    mutationKey: mutationKeys.revealLeague(leagueId),
    mutationFn: (): Promise<null> => unwrap(client.revealLeague(leagueId)),
    onSuccess: () => {
      queryClient?.setQueryData<League[]>(queryKeys.leagues.list(), (leagues) =>
        leagues?.map(markRevealed),
      );
      queryClient?.setQueryData<League>(
        queryKeys.leagues.detail(leagueId),
        (league) => league && markRevealed(league),
      );
    },
  };
}

/**
 * "I followed": asks the server to check X again over a cached refusal, and
 * writes the answer where the draft page reads the gate.
 */
export function recheckXFollowMutation(
  client: ApiClient,
  leagueId: string,
  xHandle: string | null,
  queryClient?: QueryClient,
) {
  return {
    mutationKey: mutationKeys.recheckXFollow(leagueId),
    mutationFn: (): Promise<XFollowStatus> =>
      unwrap(client.getXFollow(leagueId, true)),
    onSuccess: (status: XFollowStatus) => {
      queryClient?.setQueryData(
        queryKeys.leagues.xFollow(leagueId, xHandle),
        status,
      );
    },
  };
}

export function registerMutation(client: ApiClient, queryClient?: QueryClient) {
  return {
    mutationKey: mutationKeys.register(),
    mutationFn: (body: RegisterRequest): Promise<AuthProfile> =>
      unwrap(client.register(body)),
    onSuccess: () => {
      void queryClient?.invalidateQueries({ queryKey: queryKeys.users.self() });
    },
  };
}

export function updateSelfMutation(
  client: ApiClient,
  queryClient?: QueryClient,
) {
  return {
    mutationKey: mutationKeys.updateSelf(),
    mutationFn: (body: UpdateSelfRequest): Promise<User> =>
      unwrap(client.updateSelf(body)),
    // The response is the new row, so seed it instead of refetching. A new
    // icon completes the profile quest on the server, so the hub refetches.
    onSuccess: (user: User) => {
      seedUser(queryClient, user);
      void queryClient?.invalidateQueries({
        queryKey: queryKeys.users.rewardHub(),
      });
    },
  };
}

/**
 * Add a referral code after sign-up. The profile drops the field once
 * `has_referrer` turns true, and the referrer's referee list changes.
 */
export function setReferrerMutation(
  client: ApiClient,
  queryClient?: QueryClient,
) {
  return {
    mutationKey: mutationKeys.setReferrer(),
    mutationFn: (code: string): Promise<SetReferrerResponse> =>
      unwrap(client.setReferrer(code)),
    onSuccess: () => {
      void queryClient?.invalidateQueries({ queryKey: queryKeys.users.self() });
    },
    // A 409 here means another tab set the referrer. Refetch so this tab drops
    // the field too.
    onError: (error: Error) => {
      if (!(error instanceof ApiError) || error.status !== 409) return;
      void queryClient?.invalidateQueries({ queryKey: queryKeys.users.self() });
    },
  };
}

/**
 * Mark the first-run onboarding carousel as seen. See docs/DECISIONS.md
 * (#61 A1).
 *
 * Both the last slide's button and Skip fire it: they mean the same thing to
 * the server. The endpoint is write-once, so the account menu's replay control
 * can call the carousel's close path without rewinding the stamp.
 *
 * The response is the updated row and is seeded rather than refetched: the
 * carousel closes on this cache write, and a refetch round trip leaves it on
 * screen after the player dismissed it.
 */
export function completeOnboardingMutation(
  client: ApiClient,
  queryClient?: QueryClient,
) {
  return {
    mutationKey: mutationKeys.completeOnboarding(),
    mutationFn: (): Promise<User> => unwrap(client.completeOnboarding()),
    onSuccess: (user: User) => seedUser(queryClient, user),
  };
}

export function claimBadgeMutation(
  client: ApiClient,
  queryClient?: QueryClient,
) {
  return {
    mutationKey: mutationKeys.claimBadge(),
    mutationFn: (tier: string): Promise<StreakStatus> =>
      unwrap(client.claimBadge(tier)),
    onSuccess: (streak: StreakStatus) => {
      queryClient?.setQueryData(queryKeys.users.streak(), streak);
      // claimed_badge lives on the profile too, and the badge multiplier
      // changes future XP, so refetch both rather than patch by hand.
      void queryClient?.invalidateQueries({ queryKey: queryKeys.users.self() });
      void queryClient?.invalidateQueries({
        queryKey: queryKeys.referrals.status(),
      });
    },
  };
}

/** The variables of a quest claim. `postId` is set for the repost quest. */
export interface QuestClaim {
  id: string;
  postId?: string | null;
}

/**
 * Claim a quest. XP, the history, the global rank and the inbox all change,
 * so each is refetched rather than patched by hand. The XP gate of a league
 * can open, so every eligibility answer is refetched too.
 */
export function claimQuestMutation(
  client: ApiClient,
  queryClient?: QueryClient,
) {
  return {
    mutationKey: mutationKeys.claimQuest(),
    mutationFn: (claim: QuestClaim): Promise<QuestClaimResponse> =>
      unwrap(client.claimQuest(claim.id, claim.postId)),
    // Returning the refetches keeps the mutation pending until the hub shows
    // the paid state, so the card cannot be claimed a second time meanwhile.
    onSettled: async () => {
      if (!queryClient) return;
      const [root, , , leaf] = queryKeys.leagues.eligibility("");
      await Promise.all([
        // users.self() is the prefix of the hub and history keys.
        queryClient.invalidateQueries({ queryKey: queryKeys.users.self() }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.notifications.all(),
        }),
        // The XP moves the player's row on the global leaderboard.
        queryClient.invalidateQueries({
          queryKey: queryKeys.leaderboard.all(),
        }),
        queryClient.invalidateQueries({
          predicate: ({ queryKey }) =>
            queryKey[0] === root && queryKey[3] === leaf,
        }),
      ]);
    },
  };
}

/**
 * Mark one notification read, optimistically. The server is idempotent and
 * scoped to (id, user), so the worst case is a rollback of one row's badge.
 * Both list variants (unread-only and include-read) are patched: the unread
 * list drops the row, the full list stamps `read_at`.
 */
export function markNotificationReadMutation(
  client: ApiClient,
  queryClient?: QueryClient,
) {
  type Context = {
    unread?: Notification[];
    all?: Notification[];
  };

  return {
    mutationKey: mutationKeys.markNotificationRead(),
    mutationFn: (id: string): Promise<null> =>
      unwrap(client.markNotificationRead(id)),
    onMutate: async (id: string): Promise<Context> => {
      if (!queryClient) return {};
      const unreadKey = queryKeys.notifications.list(false);
      const allKey = queryKeys.notifications.list(true);

      await queryClient.cancelQueries({
        queryKey: queryKeys.notifications.all(),
      });

      const unread = queryClient.getQueryData<Notification[]>(unreadKey);
      const all = queryClient.getQueryData<Notification[]>(allKey);
      const readAt = new Date().toISOString();

      if (unread) {
        queryClient.setQueryData(
          unreadKey,
          unread.filter((n) => n.id !== id),
        );
      }
      if (all) {
        queryClient.setQueryData(
          allKey,
          all.map((n) =>
            n.id === id && n.read_at === null ? { ...n, read_at: readAt } : n,
          ),
        );
      }
      return { unread, all };
    },
    onError: (_error: Error, _id: string, context: Context | undefined) => {
      if (!queryClient || !context) return;
      if (context.unread) {
        queryClient.setQueryData(
          queryKeys.notifications.list(false),
          context.unread,
        );
      }
      if (context.all) {
        queryClient.setQueryData(
          queryKeys.notifications.list(true),
          context.all,
        );
      }
    },
    onSettled: () => {
      void queryClient?.invalidateQueries({
        queryKey: queryKeys.notifications.all(),
      });
    },
  };
}

/**
 * Patch one preference in the cached PushStatus, leaving every other switch and
 * field as it is. Shared by the optimistic apply and its rollback so the two
 * cannot disagree about what one switch means.
 */
function setPreferenceInCache(
  queryClient: QueryClient,
  type: NotificationType,
  pushEnabled: boolean,
) {
  queryClient.setQueryData<PushStatus>(
    queryKeys.notifications.push(),
    (current) =>
      current && {
        ...current,
        preferences: current.preferences.map((p) =>
          p.type === type ? { ...p, push_enabled: pushEnabled } : p,
        ),
      },
  );
}

/**
 * Flip one per-type push switch, optimistically: it is idempotent, it is one
 * boolean to roll back, and a toggle that waits for a round trip before moving
 * reads as broken.
 *
 * The notification list is not invalidated on settle. Preferences gate push
 * only, and the inbox receives everything regardless, so that refetch can
 * never return anything different.
 */
export function setNotificationPreferenceMutation(
  client: ApiClient,
  queryClient?: QueryClient,
) {
  type Variables = { type: NotificationType; pushEnabled: boolean };
  /**
   * Only the one switch's prior value, not a snapshot of the whole object.
   * Restoring a whole `PushStatus` reverts other switches: flip A then B
   * before either lands, and A's snapshot predates B's change, so A failing
   * would undo B.
   */
  type Context = { previousValue?: boolean };

  return {
    mutationKey: mutationKeys.setNotificationPreference(),
    mutationFn: ({
      type,
      pushEnabled,
    }: Variables): Promise<NotificationPreference> =>
      unwrap(client.setNotificationPreference(type, pushEnabled)),
    onMutate: async ({ type, pushEnabled }: Variables): Promise<Context> => {
      if (!queryClient) return {};
      const key = queryKeys.notifications.push();
      await queryClient.cancelQueries({ queryKey: key });

      const current = queryClient.getQueryData<PushStatus>(key);
      const previousValue = current?.preferences.find(
        (p) => p.type === type,
      )?.push_enabled;

      setPreferenceInCache(queryClient, type, pushEnabled);
      return { previousValue };
    },
    onError: (_error: Error, vars: Variables, context: Context | undefined) => {
      if (!queryClient || context?.previousValue === undefined) return;
      // This type only, back to its own prior value.
      setPreferenceInCache(queryClient, vars.type, context.previousValue);
    },
    onSettled: () => {
      void queryClient?.invalidateQueries({
        queryKey: queryKeys.notifications.push(),
      });
    },
  };
}

/**
 * Register this browser for push. Not optimistic: the device count it changes
 * says whether this browser is reachable, and claiming that before the server
 * stored the subscription leaves someone waiting for notifications that were
 * never wired up.
 */
export function subscribePushMutation(
  client: ApiClient,
  queryClient?: QueryClient,
) {
  return {
    mutationKey: mutationKeys.subscribePush(),
    mutationFn: (subscription: PushSubscriptionPayload): Promise<null> =>
      unwrap(client.subscribePush(subscription)),
    onSuccess: () => {
      void queryClient?.invalidateQueries({
        queryKey: queryKeys.notifications.push(),
      });
    },
  };
}

/** Retire this browser. Succeeds even when the server never knew about it. */
export function unsubscribePushMutation(
  client: ApiClient,
  queryClient?: QueryClient,
) {
  return {
    mutationKey: mutationKeys.unsubscribePush(),
    mutationFn: (endpoint: string): Promise<null> =>
      unwrap(client.unsubscribePush(endpoint)),
    onSuccess: () => {
      void queryClient?.invalidateQueries({
        queryKey: queryKeys.notifications.push(),
      });
    },
  };
}

/**
 * Redeem a PRO code. The badge, the bench, the referral code and the XP
 * multiplier all change, so each is refetched rather than patched.
 */
export function redeemProCodeMutation(
  client: ApiClient,
  queryClient?: QueryClient,
) {
  return {
    mutationKey: mutationKeys.redeemProCode(),
    mutationFn: (code: string): Promise<ProCodeRedeemed> =>
      unwrap(client.redeemProCode(code)),
    onSuccess: () => {
      void queryClient?.invalidateQueries({ queryKey: queryKeys.users.self() });
      void queryClient?.invalidateQueries({
        queryKey: queryKeys.users.streak(),
      });
      void queryClient?.invalidateQueries({
        queryKey: queryKeys.referrals.status(),
      });
    },
  };
}

export function initProPurchaseMutation(client: ApiClient) {
  return {
    mutationKey: mutationKeys.initProPurchase(),
    mutationFn: (walletAddress: string): Promise<ProPurchaseInit> =>
      unwrap(client.initProPurchase(walletAddress)),
  };
}
