import { keepPreviousData, queryOptions } from "@tanstack/react-query";
import {
  adminApi,
  type BotGameMode,
  type InviteStatus,
  type LeagueChainFilter,
  type ProCodeListOptions,
  type ReferralRangeFilter,
  type ScheduleBody,
  unwrap,
  unwrapMutation,
} from "./api";
import { recomputeState } from "./reports";

/**
 * Query options for every admin data view — the ONLY way server state enters
 * components (invariant 4: no useEffect data fetching; TanStack Query owns
 * server state). Key convention mirrors @leaguefun/core/queries.ts: domain
 * segment, then shape segment.
 */
export const adminQueryKeys = {
  session: () => ["admin", "session"] as const,
  referrals: {
    // The filter rides in the key (not just a queryFn closure) so distinct
    // ranges get distinct cache entries — switching presets doesn't stomp the
    // previous range's cached rows. The no-filter key OMITS the 4th segment
    // entirely rather than appending `null`: invalidateQueries's default
    // partial match is a true PREFIX match (TanStack's partialDeepEqual walks
    // only the filter key's own indices), and a `null` in that slot does NOT
    // partially match an object there. With `null` appended, `list()`/
    // `summary()` called with no filter (as the mutation onSuccess handlers
    // below do) would invalidate ONLY the all-time entry, leaving an active
    // preset/custom range stale after a mutation (Copilot review, PR #42;
    // regression test in queries.test.ts). Omitting the segment when no
    // filter is given keeps it a genuine prefix of every filtered key.
    list: (filter?: ReferralRangeFilter) =>
      filter === undefined
        ? (["admin", "referrals", "list"] as const)
        : (["admin", "referrals", "list", filter] as const),
    summary: (filter?: ReferralRangeFilter) =>
      filter === undefined
        ? (["admin", "referrals", "summary"] as const)
        : (["admin", "referrals", "summary", filter] as const),
  },
  reports: {
    daily: (month: string) => ["admin", "reports", "daily", month] as const,
  },
  wallets: {
    // Same prefix-safety reasoning as referrals above.
    unresolved: (opts?: { limit?: number; offset?: number }) =>
      opts === undefined
        ? (["admin", "wallets", "unresolved"] as const)
        : (["admin", "wallets", "unresolved", opts] as const),
  },
  audit: {
    list: () => ["admin", "audit", "list"] as const,
  },
  quests: {
    list: () => ["admin", "quests", "list"] as const,
    repostPost: () => ["admin", "quests", "repost-post"] as const,
  },
  proCodes: {
    // The prefix of every PRO code key: a create or a revoke changes the
    // pages and the batch counts.
    all: () => ["admin", "pro-codes"] as const,
    list: (opts: ProCodeListOptions) =>
      ["admin", "pro-codes", "list", opts] as const,
    batches: () => ["admin", "pro-codes", "batches"] as const,
  },
  bots: {
    one: (mode: BotGameMode, competitionId: string) =>
      ["admin", "bots", mode, competitionId] as const,
  },
  invites: {
    all: () => ["admin", "invites"] as const,
    list: (status: InviteStatus) =>
      ["admin", "invites", "list", status] as const,
  },
  schedules: {
    list: () => ["admin", "schedules", "list"] as const,
    preview: (body: ScheduleBody) =>
      ["admin", "schedules", "preview", body] as const,
    cronPresets: () => ["admin", "schedules", "cron-presets"] as const,
    payout: (share: number, alpha: number, fixed: number[]) =>
      ["admin", "schedules", "payout", share, alpha, fixed] as const,
  },
  leagues: {
    // Same prefix-safety reasoning as referrals above (PR #42 regression):
    // the no-filter key OMITS the opts segment so it stays a genuine prefix
    // of every paginated key.
    list: (
      opts?: {
        limit?: number;
        offset?: number;
        q?: string;
        league_type?: string;
      } & LeagueChainFilter,
    ) =>
      opts === undefined
        ? (["admin", "leagues", "list"] as const)
        : (["admin", "leagues", "list", opts] as const),
    detail: (id: string) => ["admin", "leagues", "detail", id] as const,
  },
  deployments: () => ["admin", "deployments"] as const,
  chains: {
    list: () => ["admin", "chains", "list"] as const,
    detail: (key: string) => ["admin", "chains", "detail", key] as const,
  },
  discord: {
    invite: () => ["admin", "discord", "invite"] as const,
    guilds: () => ["admin", "discord", "guilds"] as const,
    roles: (guildId: string) =>
      ["admin", "discord", "guilds", guildId, "roles"] as const,
    channels: (guildId: string) =>
      ["admin", "discord", "guilds", guildId, "channels"] as const,
  },
};

const SECOND = 1_000;

export function sessionQuery() {
  return queryOptions({
    queryKey: adminQueryKeys.session(),
    queryFn: () => unwrap(adminApi.session()),
    staleTime: 30 * SECOND,
    // A 401 is a definitive "not signed in" — retrying can't change it and
    // only delays the redirect to /login.
    retry: false,
  });
}

export function referralsQuery(filter?: ReferralRangeFilter) {
  return queryOptions({
    queryKey: adminQueryKeys.referrals.list(filter),
    queryFn: () => unwrap(adminApi.referrals(filter)),
    staleTime: 30 * SECOND,
  });
}

export function referralSummaryQuery(filter?: ReferralRangeFilter) {
  return queryOptions({
    queryKey: adminQueryKeys.referrals.summary(filter),
    queryFn: () => unwrap(adminApi.referralSummary(filter)),
    staleTime: 30 * SECOND,
  });
}

export function dailyReportQuery(month: string) {
  return queryOptions({
    queryKey: adminQueryKeys.reports.daily(month),
    queryFn: () => unwrap(adminApi.getDailyReport(month)),
    staleTime: 30 * SECOND,
    refetchInterval: (query) =>
      recomputeState(query.state.data?.recompute).active ? 15 * SECOND : false,
  });
}

export function unresolvedWalletsQuery(
  opts: { limit?: number; offset?: number } = {},
) {
  return queryOptions({
    queryKey: adminQueryKeys.wallets.unresolved(opts),
    queryFn: () => unwrap(adminApi.unresolvedWallets(opts)),
    staleTime: 30 * SECOND,
  });
}

export function leaguesQuery(
  opts: {
    limit?: number;
    offset?: number;
    q?: string;
    league_type?: string;
  } & LeagueChainFilter = {},
) {
  return queryOptions({
    queryKey: adminQueryKeys.leagues.list(opts),
    queryFn: () => unwrap(adminApi.leagues(opts)),
    staleTime: 30 * SECOND,
    // Each keystroke in the search is a new key. Without the last page as a
    // placeholder, the page renders its skeleton in place of the search box,
    // and the box loses focus.
    placeholderData: keepPreviousData,
  });
}

export function deploymentsQuery() {
  return queryOptions({
    queryKey: adminQueryKeys.deployments(),
    queryFn: () => unwrap(adminApi.deployments()),
    // Set by the API's config at boot.
    staleTime: 5 * 60 * SECOND,
  });
}

export function chainsQuery() {
  return queryOptions({
    queryKey: adminQueryKeys.chains.list(),
    queryFn: () => unwrap(adminApi.chains()),
    staleTime: 30 * SECOND,
    refetchInterval: 60 * SECOND,
  });
}

export function chainDetailQuery(key: string) {
  return queryOptions({
    queryKey: adminQueryKeys.chains.detail(key),
    queryFn: () => unwrap(adminApi.chain(key)),
    staleTime: 30 * SECOND,
    refetchInterval: 60 * SECOND,
  });
}

export function discordInviteQuery() {
  return queryOptions({
    queryKey: adminQueryKeys.discord.invite(),
    queryFn: () => unwrap(adminApi.discordInviteUrl()),
    staleTime: 5 * 60 * SECOND,
    retry: false,
  });
}

export function discordGuildsQuery() {
  return queryOptions({
    queryKey: adminQueryKeys.discord.guilds(),
    queryFn: () => unwrap(adminApi.discordGuilds()),
    staleTime: 30 * SECOND,
    retry: false,
    // The bot is installed in another tab, so the list changes while this one
    // has no focus.
    refetchOnWindowFocus: "always",
  });
}

export function discordRolesQuery(guildId: string) {
  return queryOptions({
    queryKey: adminQueryKeys.discord.roles(guildId),
    queryFn: () => unwrap(adminApi.discordRoles(guildId)),
    staleTime: 30 * SECOND,
    enabled: guildId !== "",
    retry: false,
  });
}

export function discordChannelsQuery(guildId: string) {
  return queryOptions({
    queryKey: adminQueryKeys.discord.channels(guildId),
    queryFn: () => unwrap(adminApi.discordChannels(guildId)),
    staleTime: 30 * SECOND,
    enabled: guildId !== "",
    retry: false,
  });
}

export function leagueDetailQuery(id: string) {
  return queryOptions({
    queryKey: adminQueryKeys.leagues.detail(id),
    queryFn: () => unwrap(adminApi.league(id)),
    staleTime: 30 * SECOND,
  });
}

export function auditLogQuery() {
  return queryOptions({
    queryKey: adminQueryKeys.audit.list(),
    queryFn: () => unwrap(adminApi.auditLog()),
    staleTime: 30 * SECOND,
  });
}

export function questsQuery() {
  return queryOptions({
    queryKey: adminQueryKeys.quests.list(),
    queryFn: () => unwrap(adminApi.quests()),
    staleTime: 30 * SECOND,
  });
}

export function repostPostQuery() {
  return queryOptions({
    queryKey: adminQueryKeys.quests.repostPost(),
    queryFn: () => unwrap(adminApi.repostPost()),
    staleTime: 30 * SECOND,
  });
}

export function proCodesQuery(opts: ProCodeListOptions) {
  return queryOptions({
    queryKey: adminQueryKeys.proCodes.list(opts),
    queryFn: () => unwrap(adminApi.proCodes(opts)),
    staleTime: 30 * SECOND,
    // The list keeps the last page while a new search or page loads, so it
    // does not flash to a skeleton on each keystroke.
    placeholderData: keepPreviousData,
  });
}

export function proCodeBatchesQuery() {
  return queryOptions({
    queryKey: adminQueryKeys.proCodes.batches(),
    queryFn: () => unwrap(adminApi.proCodeBatches()),
    staleTime: 30 * SECOND,
  });
}

export function botsQuery(mode: BotGameMode, competitionId: string) {
  return queryOptions({
    queryKey: adminQueryKeys.bots.one(mode, competitionId),
    queryFn: () => unwrap(adminApi.bots(mode, competitionId)),
    staleTime: 30 * SECOND,
  });
}

export function invitesQuery(status: InviteStatus) {
  return queryOptions({
    queryKey: adminQueryKeys.invites.list(status),
    queryFn: () => unwrap(adminApi.invites(status)),
    staleTime: 30 * SECOND,
  });
}

export function schedulesQuery() {
  return queryOptions({
    queryKey: adminQueryKeys.schedules.list(),
    queryFn: async () => (await unwrap(adminApi.schedules())).schedules,
    // A schedule changes when an operator changes it, and the derived
    // next-fire moves with the clock. Short, so the wave column stays honest.
    staleTime: 10 * SECOND,
  });
}

/**
 * What a schedule would do if it were saved.
 *
 * The whole draft is the key, so editing any field re-plans. The endpoint is a
 * POST because the body is a schedule, and it writes nothing.
 */
export function schedulePreviewQuery(body: ScheduleBody) {
  return queryOptions({
    queryKey: adminQueryKeys.schedules.preview(body),
    queryFn: () => unwrapMutation(adminApi.previewSchedule(body)),
    // The runs move with the clock, but not within one edit.
    staleTime: 30 * SECOND,
    retry: false,
  });
}

export function cronPresetsQuery() {
  return queryOptions({
    queryKey: adminQueryKeys.schedules.cronPresets(),
    queryFn: () => unwrap(adminApi.cronPresets()),
    // The list is a constant in the API binary.
    staleTime: Number.POSITIVE_INFINITY,
  });
}

export type { ScheduleBody } from "./api";

/** The complete shape keys the preview so edits cannot reuse a stale result. */
export function payoutPreviewQuery(
  share: number,
  alpha: number,
  fixed: number[],
) {
  return queryOptions({
    queryKey: adminQueryKeys.schedules.payout(share, alpha, fixed),
    queryFn: () => unwrapMutation(adminApi.payoutPreview(share, alpha, fixed)),
    // A pure function of the prize shape.
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  });
}
