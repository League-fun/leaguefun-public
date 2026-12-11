import type { ChainInfo } from "../chain/chains.ts";
import type { SolanaTransactionWire } from "../chain/solana.ts";
import { minXpOf } from "../eligibility.ts";
import type {
  AuthProfile,
  CardConfig,
  CardPurchaseResponse,
  ClaimCards,
  CoinPriceResponse,
  CreateLeagueRequest,
  GatewayConfigResponse,
  GlobalLeaderboard,
  Healthz,
  JoinLeagueRequest,
  League,
  LeagueApplication,
  LeagueEligibility,
  LeagueLeaderboardEntry,
  LeagueListWire,
  LeagueVoucherResponse,
  NextMatch,
  Notification,
  NotificationPreference,
  NotificationType,
  ProCodeRedeemed,
  ProPrice,
  ProPurchaseInit,
  PushStatus,
  PushSubscriptionPayload,
  QuestClaimResponse,
  Referee,
  ReferralCodeCheck,
  ReferralStatus,
  RegisterRequest,
  Reward,
  RewardHub,
  RewardState,
  SetReferrerResponse,
  SolanaDepositRequest,
  SolanaProPurchaseInit,
  SolanaWithdrawRequest,
  StreakStatus,
  SwapTeamRequest,
  TeamParticipation,
  UpdateSelfRequest,
  User,
  XFollowStatus,
  XPHistoryPage,
} from "./types.ts";

/**
 * Machine-readable rejection codes the API emits as snake_case `error` body
 * strings; the same field carries human prose for uncoded failures. Only the
 * codes reachable through this client's routes are listed, mirroring the Go
 * handlers:
 *
 *   - wallet_not_owned            403  join / create / pro-init: the caller's
 *                                      DID does not own the requested wallet
 *   - entry_code_taken            409  create: an open league holds the code
 *   - solana_create_limit         429  create: the user created today's
 *                                      maximum of Solana leagues
 *   - pending_league_expired      409  create: the cleanup deleted the
 *                                      pending league a replay re-signs
 *   - pending_purchase_exists     409  pro-init
 *   - pro_purchase_not_configured 503  pro-init, pro-price
 *   - invalid_wallet_address      400  pro-init
 *   - rate_limited                429  any route
 *   - invalid_referrer_code,
 *     unknown_referrer_code,
 *     self_referral,
 *     referrer_code_frozen        400  register, set referrer
 *   - referrer_already_set        409  set referrer
 *   - invited_player              409  set referrer: the player signed up
 *                                      with an invite code
 *   - code_required               400  referral verify
 *   - solana_token_account_closed 409  Solana join: the sponsor paid for the
 *                                    wallet's USDC token account, and it is gone
 *   - solana_token_account_unusable
 *                               409  Solana join, 400 Solana deposit: the account at
 *                                    the address is frozen, another wallet's,
 *                                    or not USDC
 *   - solana_token_account_pending
 *                               409  Solana join: another league's live entry
 *                                    pass offers the account's create
 *   - privy_unavailable           502, 503  Solana deposit: the server
 *                                      cannot ask Privy which wallets
 *                                      the player brought
 *   - recipient_token_account_missing
 *                               400  Solana withdraw: the recipient has no
 *                                    USDC token account
 *   - x_not_linked,
 *     x_not_following,
 *     x_account_not_eligible,
 *     x_check_unavailable         403  join: a free public league needs a
 *                                      follow of League.fun on X from an
 *                                      eligible account; also a follow
 *                                      quest claim
 *   - xp_banned                   403  quest claim: the player is banned
 *                                      from new XP
 *   - quest_not_found             404  quest claim: unknown or paused
 *   - quest_claimed,
 *     quest_locked,
 *     quest_account_used          409  quest claim
 *   - quest_unavailable           503  quest claim: the server cannot verify
 *                                      the quest
 *   - post_id_required            400  repost claim: no post ID
 *   - quest_post_replaced         409  repost claim: a newer post replaced
 *                                      the one the player saw
 *   - invalid_code                400  PRO code redeem: not a code's shape
 *   - code_not_found              404  PRO code redeem
 *   - code_redeemed,
 *     code_revoked                409  PRO code redeem
 *   - already_pro                 409  PRO code redeem: PRO is already
 *                                      permanent, and the code stays free
 */
const API_ERROR_CODES = [
  "wallet_not_owned",
  "entry_code_taken",
  "solana_create_limit",
  "pending_league_expired",
  "pending_purchase_exists",
  "pro_purchase_not_configured",
  "invalid_wallet_address",
  "rate_limited",
  "invalid_referrer_code",
  "unknown_referrer_code",
  "self_referral",
  "referrer_code_frozen",
  "referrer_already_set",
  "invited_player",
  "invite_code_signup_only",
  "code_required",
  "recipient_token_account_missing",
  "solana_token_account_closed",
  "solana_token_account_unusable",
  "solana_token_account_pending",
  "privy_unavailable",
  "x_not_linked",
  "x_not_following",
  "x_account_not_eligible",
  "x_check_unavailable",
  "entry_code_invalid",
  "discord_not_linked",
  "discord_not_member",
  "discord_missing_role",
  "discord_account_too_new",
  "discord_already_entered",
  "discord_unavailable",
  "xp_too_low",
  "xp_banned",
  "quest_not_found",
  "quest_claimed",
  "quest_locked",
  "quest_account_used",
  "quest_unavailable",
  "post_id_required",
  "quest_post_replaced",
  "invalid_code",
  "code_not_found",
  "code_redeemed",
  "code_revoked",
  "already_pro",
] as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

/**
 * Narrow an error body's string to a known code. A code this build does not
 * know (a future server, prose, an empty body) narrows to null rather than
 * being asserted into the union: the type must never claim more than was
 * checked.
 */
function toApiErrorCode(value: unknown): ApiErrorCode | null {
  return typeof value === "string" &&
    (API_ERROR_CODES as readonly string[]).includes(value)
    ? (value as ApiErrorCode)
    : null;
}

/**
 * Discriminated result for every API call. The client never throws on HTTP
 * errors; callers branch on `ok`. `queries.ts` unwraps this into a thrown
 * `ApiError` at the TanStack Query boundary.
 *
 * `error` is the human string for display fallbacks; `code` is the stable
 * machine code, null when the failure carries none. Branch on `code`, never on
 * the words, which are allowed to change.
 */
export type ApiResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string; code: ApiErrorCode | null; status: number };

/** `status` is 0 when the request never reached the server (network error). */
export class ApiError extends Error {
  readonly status: number;
  /** The stable machine code, as on `ApiResult`. Branch on it, not on the words. */
  readonly code: ApiErrorCode | null;

  constructor(
    message: string,
    status: number,
    code: ApiErrorCode | null = null,
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

export type FetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
}>;

export interface ApiClientOptions {
  /** e.g. "http://127.0.0.1:8080" — injected, never read from globals. */
  baseUrl: string;
  /** Returns the bearer token for authenticated calls, or null when logged out. */
  getAuthToken?: () => Promise<string | null> | string | null;
  /** Test seam; defaults to the platform `fetch`. */
  fetchFn?: FetchLike;
}

/** Query-string values we know how to serialize. Never `any`. */
type QueryValue = string | number | boolean | undefined;

interface RequestOptions {
  // PUT is here for PUT /notifications/preferences: replacing one switch is
  // idempotent, and a POST would misdescribe an operation that changes nothing
  // when repeated.
  method?: "GET" | "POST" | "PUT";
  query?: Record<string, QueryValue>;
  body?: unknown;
  /**
   * Statuses that are a legitimate outcome rather than a failure. `map`
   * receives the raw status, so a caller can collapse 200/202/204/408 into one
   * domain value (rewards, long-poll confirms, next-match).
   */
  acceptStatuses?: readonly number[];
  /** The endpoint's success response carries no body the caller reads. */
  ignoreBody?: boolean;
  /**
   * Send no token, and do not wait for one. A restoring session holds the
   * token for over a second, and a public read must not wait for it.
   */
  anonymous?: boolean;
}

export interface ApiClient {
  healthz(): Promise<ApiResult<Healthz>>;

  /** The chains this box runs leagues on, Base first. */
  getChains(): Promise<ApiResult<ChainInfo[]>>;

  /* leagues */
  getLeagues(): Promise<ApiResult<League[]>>;
  /** The list an anonymous visitor sees: no `joined`, no ended leagues. */
  getPublicLeagues(): Promise<ApiResult<League[]>>;
  getLeague(id: string): Promise<ApiResult<League>>;
  getLeagueByCode(code: string): Promise<ApiResult<League>>;
  getLeagueEligibility(id: string): Promise<ApiResult<LeagueEligibility>>;
  /** Issues (or replays) the EIP-712 voucher that authorizes the on-chain join. */
  joinLeague(
    id: string,
    body: JoinLeagueRequest,
  ): Promise<ApiResult<LeagueVoucherResponse>>;
  /**
   * Issues (or replays) the EIP-712 voucher that authorizes the on-chain
   * `Gateway.createLeague` call. The server creates a pending league row and
   * returns its UUID as `league_id`. Calling again with the same name replays
   * the voucher, or re-issues one bound to the same pending row, so a lost
   * response never mints a second league.
   */
  createLeague(
    body: CreateLeagueRequest,
  ): Promise<ApiResult<LeagueVoucherResponse>>;
  /** The caller's application state in a Base Merkle or Solana league. */
  getLeagueApplication(id: string): Promise<ApiResult<LeagueApplication>>;
  /**
   * Whether the caller may join this league under the X follow gate.
   * `recheck` is "I followed": the server asks X again over a cached refusal.
   */
  getXFollow(id: string, recheck?: boolean): Promise<ApiResult<XFollowStatus>>;
  /**
   * Long-poll (server caps at 30s). Resolves `{confirmed:false}` on a 408 —
   * a timeout is a normal outcome of a poll, not an error. Callers loop.
   */
  confirmParticipation(id: string): Promise<ApiResult<{ confirmed: boolean }>>;
  /** Long-poll for a freshly created league's on-chain confirmation. */
  confirmLeague(id: string): Promise<ApiResult<League | null>>;
  getLeagueLeaderboard(
    id: string,
  ): Promise<ApiResult<LeagueLeaderboardEntry[]>>;
  getTeam(
    leagueId: string,
    userId: string,
  ): Promise<ApiResult<TeamParticipation>>;
  swapTeam(id: string, body: SwapTeamRequest): Promise<ApiResult<null>>;
  /** Records the winners reveal. 204; a repeat is also 204. */
  revealLeague(id: string): Promise<ApiResult<null>>;
  /** 204 (no pending match) collapses to `null`. */
  getNextMatch(id: string): Promise<ApiResult<NextMatch | null>>;
  /** 200/202/204 collapse into a RewardState; 403/404 stay errors. */
  getLeagueReward(id: string): Promise<ApiResult<RewardState>>;

  /* leaderboard */
  getGlobalLeaderboard(params?: {
    limit?: number;
    offset?: number;
  }): Promise<ApiResult<GlobalLeaderboard>>;

  /* users */
  getUser(id: string): Promise<ApiResult<User>>;
  /** `GET /users/self` — resolves the caller from the bearer token. */
  getSelf(): Promise<ApiResult<User>>;
  updateSelf(body: UpdateSelfRequest): Promise<ApiResult<User>>;
  /**
   * Reconciles `users.x_handle` with the X account Privy reports for the
   * caller. Sends no body: the handle names players on a public leaderboard,
   * so it may only come from Privy. Accepting it on `updateSelf` would let any
   * authenticated caller be `@satoshi`.
   */
  syncXHandle(): Promise<ApiResult<User>>;
  register(body: RegisterRequest): Promise<ApiResult<AuthProfile>>;
  getStreak(): Promise<ApiResult<StreakStatus>>;
  claimBadge(tier: string): Promise<ApiResult<StreakStatus>>;
  getRewardHub(): Promise<ApiResult<RewardHub>>;
  /** One page of the XP history, newest first. */
  getXPHistory(cursor?: string): Promise<ApiResult<XPHistoryPage>>;
  /**
   * Claim a quest. `postId` is the repost quest's post, sent as a string
   * because it exceeds 2^53. Every other quest sends no body.
   */
  claimQuest(
    id: string,
    postId?: string | null,
  ): Promise<ApiResult<QuestClaimResponse>>;
  /**
   * Marks the first-run onboarding carousel as seen. Finished and skipped mean the
   * same thing to the server (docs/DECISIONS.md #61 A1). Idempotent and write-once:
   * replaying the carousel cannot move the original stamp.
   */
  completeOnboarding(): Promise<ApiResult<User>>;
  listRewards(): Promise<ApiResult<Reward[]>>;
  /** Unclaimed Merkle prizes and refunds, one card per wallet per chain. */
  listClaims(): Promise<ApiResult<ClaimCards>>;
  /** The caller's Farcaster client wallet, lowercase. Empty without one. */
  listFarcasterWallets(): Promise<ApiResult<{ addresses: string[] }>>;

  /* referrals */
  getReferralStatus(): Promise<ApiResult<ReferralStatus>>;
  listReferees(): Promise<ApiResult<Referee[]>>;
  verifyReferralCode(code: string): Promise<ApiResult<ReferralCodeCheck>>;
  /** Adds a referrer after sign-up. Set once; see docs/DECISIONS.md, 2026-10-06. */
  setReferrer(code: string): Promise<ApiResult<SetReferrerResponse>>;

  /* notifications */
  listNotifications(params?: {
    includeRead?: boolean;
  }): Promise<ApiResult<Notification[]>>;
  markNotificationRead(id: string): Promise<ApiResult<null>>;
  /** Everything the notification settings screen needs, in one request. */
  getPushStatus(): Promise<ApiResult<PushStatus>>;
  /**
   * Register this browser. Idempotent by endpoint — the client calls it on
   * every load, because a push service may rotate its URL and the browser may
   * drop the subscription on its own.
   */
  subscribePush(
    subscription: PushSubscriptionPayload,
  ): Promise<ApiResult<null>>;
  /** Retire this browser. Succeeds even if the server never knew it. */
  unsubscribePush(endpoint: string): Promise<ApiResult<null>>;
  /** Flip one per-type push switch. */
  setNotificationPreference(
    type: NotificationType,
    pushEnabled: boolean,
  ): Promise<ApiResult<NotificationPreference>>;

  /* coins */
  /**
   * Live prices for a coin set, read from `coin_snapshots` — the same rows
   * scoring reads, so the draft screen and the settlement cannot disagree
   * about what a coin was worth. Public, and rate-limited per IP.
   */
  getCoinPrices(ids: readonly string[]): Promise<ApiResult<CoinPriceResponse>>;

  /* Gateway */
  getGatewayConfig(): Promise<ApiResult<GatewayConfigResponse>>;

  /* Card purchases */
  getCardConfig(): Promise<ApiResult<CardConfig>>;
  openCardPurchase(body: {
    address: string;
    idempotencyKey: string;
  }): Promise<ApiResult<CardPurchaseResponse>>;
  getCardPurchase(id: string): Promise<ApiResult<CardPurchaseResponse>>;

  /* PRO */
  /** Base's price, or a Solana deployment's when `deploymentId` names one. */
  getProPrice(deploymentId?: string): Promise<ApiResult<ProPrice>>;
  initProPurchase(walletAddress: string): Promise<ApiResult<ProPurchaseInit>>;
  redeemProCode(code: string): Promise<ApiResult<ProCodeRedeemed>>;
  /** PRO purchase on a Solana deployment: returns the buy_pro instruction. */
  initSolanaProPurchase(
    deploymentId: string,
    walletAddress: string,
  ): Promise<ApiResult<SolanaProPurchaseInit>>;
  /** The unsigned USDC transfer out of one of the caller's Solana wallets. */
  withdrawSolana(
    request: SolanaWithdrawRequest,
  ): Promise<ApiResult<SolanaTransactionWire>>;
  /**
   * The unsigned USDC transfer from a Solana wallet the caller brought into
   * the caller's League.fun Solana wallet. The brought wallet signs and pays.
   */
  depositSolana(
    request: SolanaDepositRequest,
  ): Promise<ApiResult<SolanaTransactionWire>>;
}

/** No URLSearchParams: that global is DOM-only, and this package has no DOM. */
function buildQuery(query: Record<string, QueryValue> | undefined): string {
  if (!query) return "";
  const pairs: string[] = [];
  for (const key of Object.keys(query).sort()) {
    const value = query[key];
    if (value === undefined) continue;
    pairs.push(
      `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`,
    );
  }
  return pairs.length > 0 ? `?${pairs.join("&")}` : "";
}

/**
 * Rebuilds each league's `supported_coins` from the coin map. Returns null for
 * any other body, so the caller can answer {ok:false} rather than throw.
 */
function leaguesFromWire(body: unknown): League[] | null {
  const wire = body as Partial<LeagueListWire> | null;
  if (!Array.isArray(wire?.leagues) || typeof wire.coins !== "object") {
    return null;
  }
  const coins = wire.coins ?? {};
  return wire.leagues.map((league) => {
    const { discord_gate: discordGateWire, ...fields } = league;
    return {
      ...fields,
      discordGate: discordGateFromWire(discordGateWire),
      min_xp: minXpOf(fields.min_xp),
      supported_coins: league.supported_coins.map((id) => ({
        id,
        symbol: coins[id]?.symbol ?? "",
        image: coins[id]?.image ?? "",
      })),
    };
  });
}

function discordGateFromWire(value: unknown): League["discordGate"] {
  const gate = value as
    | {
        guild_name?: unknown;
        role_names?: unknown;
        invite_url?: unknown;
      }
    | null
    | undefined;
  if (!gate || typeof gate.guild_name !== "string") return null;
  return {
    guildName: gate.guild_name,
    roleNames: Array.isArray(gate.role_names)
      ? gate.role_names.filter(
          (role): role is string => typeof role === "string",
        )
      : [],
    inviteUrl: typeof gate.invite_url === "string" ? gate.invite_url : null,
  };
}

function leagueFromWire(body: unknown): League {
  const wire = body as League & { discord_gate?: unknown };
  return {
    ...wire,
    discordGate: discordGateFromWire(wire.discord_gate),
    unlisted: wire.unlisted === true,
    min_xp: minXpOf(wire.min_xp),
  };
}

export function createApiClient(options: ApiClientOptions): ApiClient {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const fetchFn: FetchLike =
    options.fetchFn ?? ((input, init) => fetch(input, init));

  /**
   * The one request primitive. `map` turns (status, parsed body) into the
   * domain value, which lets 202/204/408 be successes on the endpoints where
   * they carry meaning.
   */
  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: EARNED. Every branch is one HTTP reality this client refuses to leak to callers — auth header or not, JSON body or not, a `map` that makes 202/204/408 meaningful per endpoint, and the never-throw contract that turns each failure into {ok:false}. Splitting it would put half the response handling somewhere a reader of the other half cannot see it. Covered at 90%+ lines/branches, which is the right answer to complexity that cannot be removed.
  async function request<T>(
    path: string,
    opts: RequestOptions,
    map: (status: number, body: unknown) => T,
  ): Promise<ApiResult<T>> {
    const headers: Record<string, string> = { Accept: "application/json" };
    try {
      const token = opts.anonymous ? null : await options.getAuthToken?.();
      if (token) headers.Authorization = `Bearer ${token}`;
    } catch {
      // A broken token source must not turn public endpoints into failures.
    }

    let body: string | undefined;
    if (opts.body !== undefined) {
      body = JSON.stringify(opts.body);
      headers["Content-Type"] = "application/json";
    }

    let response: Awaited<ReturnType<FetchLike>>;
    try {
      response = await fetchFn(`${baseUrl}${path}${buildQuery(opts.query)}`, {
        method: opts.method ?? "GET",
        headers,
        ...(body !== undefined ? { body } : {}),
      });
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "network error";
      return { ok: false, error: message, code: null, status: 0 };
    }

    const accepted =
      response.ok || (opts.acceptStatuses?.includes(response.status) ?? false);

    if (!accepted) {
      let error = `HTTP ${response.status}`;
      let code: ApiErrorCode | null = null;
      try {
        const parsed = (await response.json()) as {
          error?: unknown;
          message?: unknown;
          code?: unknown;
        };
        const detail = parsed?.error ?? parsed?.message;
        if (typeof detail === "string" && detail.length > 0) {
          error = detail;
          code = toApiErrorCode(parsed.code) ?? toApiErrorCode(detail);
        }
      } catch {
        // Non-JSON error body — keep the status-based message.
      }
      return { ok: false, error, code, status: response.status };
    }

    // 204 and 202 carry no body by contract; asking for JSON would throw.
    if (opts.ignoreBody || response.status === 204 || response.status === 202) {
      return { ok: true, data: map(response.status, null) };
    }

    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      // A 408 long-poll timeout has no body. A 2xx that promised data and
      // arrived truncated is a failure: as `null` it crashed the league list.
      if (opts.acceptStatuses?.includes(response.status)) {
        return { ok: true, data: map(response.status, null) };
      }
      return {
        ok: false,
        error: "invalid JSON in response body",
        code: null,
        status: response.status,
      };
    }

    return { ok: true, data: map(response.status, parsed) };
  }

  /** The common case: 2xx with a JSON body of type T. */
  function json<T>(path: string, opts: RequestOptions = {}) {
    return request<T>(path, opts, (_status, body) => body as T);
  }

  /** A 2xx with no body the caller reads. */
  function empty(path: string, opts: RequestOptions) {
    return request<null>(path, { ...opts, ignoreBody: true }, () => null);
  }

  // ended=joined: the dashboard drops ended leagues the viewer did not join.
  // `anonymous=1`, which the API ignores, gives the anonymous read its own
  // URL: the service worker keys its cache on the URL, and the API varies
  // only on Origin, so one URL would let the anonymous list stand in for the
  // viewer's offline.
  async function listLeagues(anonymous: boolean): Promise<ApiResult<League[]>> {
    const query: Record<string, string> = { coins: "map", ended: "joined" };
    if (anonymous) query.anonymous = "1";
    const result = await request(
      "/leagues",
      { query, anonymous },
      (status, body) => ({ status, leagues: leaguesFromWire(body) }),
    );
    if (!result.ok) return result;
    const { status, leagues } = result.data;
    return leagues
      ? { ok: true, data: leagues }
      : { ok: false, error: "unexpected leagues body", code: null, status };
  }

  const enc = encodeURIComponent;

  return {
    healthz: () => json<Healthz>("/healthz"),
    getChains: () => json<ChainInfo[]>("/chains", { anonymous: true }),

    /* leagues */
    getLeagues: () => listLeagues(false),
    getPublicLeagues: () => listLeagues(true),
    getLeague: (id) =>
      request<League>(`/leagues/${enc(id)}`, {}, (_status, body) =>
        leagueFromWire(body),
      ),
    getLeagueByCode: (code) =>
      request<League>(`/leagues/by-code/${enc(code)}`, {}, (_status, body) =>
        leagueFromWire(body),
      ),
    getLeagueEligibility: (id) =>
      json<LeagueEligibility>(`/leagues/${enc(id)}/eligibility`),
    joinLeague: (id, body) =>
      json<LeagueVoucherResponse>(`/leagues/${enc(id)}/join`, {
        method: "POST",
        body,
      }),
    createLeague: (body) =>
      json<LeagueVoucherResponse>("/leagues/create", { method: "POST", body }),
    getLeagueApplication: (id) =>
      json<LeagueApplication>(`/leagues/${enc(id)}/application`),
    getXFollow: (id, recheck = false) =>
      json<XFollowStatus>(
        `/leagues/${enc(id)}/x-follow${recheck ? "?recheck=1" : ""}`,
      ),
    confirmParticipation: (id) =>
      request<{ confirmed: boolean }>(
        `/leagues/${enc(id)}/teams/me/confirm`,
        { acceptStatuses: [408], ignoreBody: true },
        (status) => ({ confirmed: status !== 408 }),
      ),
    confirmLeague: (id) =>
      request<League | null>(
        `/leagues/${enc(id)}/confirm`,
        { acceptStatuses: [408] },
        (status, body) => (status === 408 ? null : leagueFromWire(body)),
      ),
    getLeagueLeaderboard: (id) =>
      json<LeagueLeaderboardEntry[]>(`/leagues/${enc(id)}/leaderboard`),
    getTeam: (leagueId, userId) =>
      json<TeamParticipation>(`/leagues/${enc(leagueId)}/teams/${enc(userId)}`),
    swapTeam: (id, body) =>
      empty(`/leagues/${enc(id)}/teams/me/swap`, { method: "POST", body }),
    revealLeague: (id) =>
      empty(`/leagues/${enc(id)}/reveal`, { method: "POST" }),
    getNextMatch: (id) =>
      request<NextMatch | null>(
        `/leagues/${enc(id)}/next-match`,
        {},
        (status, body) => (status === 204 ? null : (body as NextMatch)),
      ),
    getLeagueReward: (id) =>
      request<RewardState>(
        `/leagues/${enc(id)}/rewards`,
        {},
        (status, body) => {
          if (status === 202) return { kind: "pending" };
          if (status === 204) return { kind: "none" };
          return { kind: "reward", reward: body as Reward };
        },
      ),

    /* leaderboard */
    getGlobalLeaderboard: (params) =>
      json<GlobalLeaderboard>("/leaderboard", {
        query: { limit: params?.limit, offset: params?.offset },
      }),

    /* users */
    getUser: (id) => json<User>(`/users/${enc(id)}`),
    getSelf: () => json<User>("/users/self"),
    updateSelf: (body) => json<User>("/users/self", { method: "POST", body }),
    syncXHandle: () => json<User>("/users/self/x/sync", { method: "POST" }),
    register: (body) =>
      json<AuthProfile>("/auth/register", { method: "POST", body }),
    getStreak: () => json<StreakStatus>("/users/self/streak"),
    getRewardHub: () => json<RewardHub>("/users/self/reward-hub"),
    getXPHistory: (cursor) =>
      json<XPHistoryPage>("/users/self/xp-history", { query: { cursor } }),
    claimQuest: (id, postId) =>
      json<QuestClaimResponse>(`/users/self/quests/${enc(id)}/claim`, {
        method: "POST",
        ...(postId ? { body: { post_id: postId } } : {}),
      }),
    claimBadge: (tier) =>
      json<StreakStatus>("/users/self/badge/claim", {
        method: "POST",
        body: { tier },
      }),
    completeOnboarding: () =>
      json<User>("/users/self/onboarding/complete", { method: "POST" }),
    listRewards: () => json<Reward[]>("/users/self/rewards"),
    listClaims: () => json<ClaimCards>("/users/self/claims"),
    listFarcasterWallets: () =>
      json<{ addresses: string[] }>("/users/self/farcaster-wallets"),

    /* referrals */
    getReferralStatus: () => json<ReferralStatus>("/referrals/me"),
    listReferees: () => json<Referee[]>("/referrals/me/referees"),
    verifyReferralCode: (code) =>
      json<ReferralCodeCheck>("/auth/referral/verify", {
        query: { code },
      }),
    setReferrer: (code) =>
      json<SetReferrerResponse>("/users/self/referrer", {
        method: "POST",
        body: { code },
      }),

    /* notifications */
    listNotifications: (params) =>
      json<Notification[]>("/notifications", {
        query: {
          include_read: params?.includeRead === true ? "true" : undefined,
        },
      }),
    markNotificationRead: (id) =>
      empty(`/notifications/${enc(id)}/read`, { method: "POST" }),
    getPushStatus: () => json<PushStatus>("/notifications/push"),
    subscribePush: (subscription) =>
      // 201 with no body.
      empty("/notifications/push/subscribe", {
        method: "POST",
        body: subscription,
      }),
    unsubscribePush: (endpoint) =>
      // 204 by design: the caller wants a state, and a browser the server
      // never knew about is already in it.
      empty("/notifications/push/unsubscribe", {
        method: "POST",
        body: { endpoint },
      }),
    setNotificationPreference: (type, pushEnabled) =>
      json<NotificationPreference>("/notifications/preferences", {
        method: "PUT",
        body: { type, push_enabled: pushEnabled },
      }),

    /* coins */
    getCoinPrices: (ids) =>
      json<CoinPriceResponse>("/coins/simple/price", {
        query: { ids: ids.join(",") },
      }),

    /* Gateway */
    // Public and unauthenticated: build-time facts only. A 503
    // `gateway_not_configured` means the backend cannot state which Gateway it
    // signs for, and surfaces as an error arm rather than a silent default.
    getGatewayConfig: () => json<GatewayConfigResponse>("/gateway/config"),

    getCardConfig: () => json<CardConfig>("/card/config"),
    openCardPurchase: (body) =>
      json<CardPurchaseResponse>("/card/purchases", { method: "POST", body }),
    getCardPurchase: (id) =>
      json<CardPurchaseResponse>(`/card/purchases/${enc(id)}`),

    /* PRO */
    getProPrice: (deploymentId) =>
      json<ProPrice>("/pro/price", { query: { deployment_id: deploymentId } }),
    initProPurchase: (walletAddress) =>
      json<ProPurchaseInit>("/pro/purchase/init", {
        method: "POST",
        body: { wallet_address: walletAddress },
      }),
    redeemProCode: (code) =>
      json<ProCodeRedeemed>("/pro/redeem", { method: "POST", body: { code } }),
    initSolanaProPurchase: (deploymentId, walletAddress) =>
      json<SolanaProPurchaseInit>("/pro/purchase/init", {
        method: "POST",
        body: { wallet_address: walletAddress, deployment_id: deploymentId },
      }),
    withdrawSolana: (request) =>
      json<SolanaTransactionWire>("/users/self/solana/withdraw", {
        method: "POST",
        body: request,
      }),
    depositSolana: (request) =>
      json<SolanaTransactionWire>("/users/self/solana/deposit", {
        method: "POST",
        body: request,
      }),
  };
}
