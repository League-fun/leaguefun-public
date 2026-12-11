import { ApiError, type ApiResult } from "@leaguefun/core";

/**
 * Admin API client. Mirrors @leaguefun/core's createApiClient conventions
 * (never-throwing ApiResult, one client instance) but is deliberately LOCAL to
 * apps/admin: these endpoints are cookie-authenticated and admin-only, and
 * admin code is never imported by apps/web (or vice versa).
 *
 * All paths are relative to "/api" — in production the admin-host edge
 * (VITE_ADMIN_DOMAIN, default admin.perps.fun)
 * reverse-proxies /api/* to the Go API on the same origin (first-party
 * SameSite=Strict cookie); in dev, vite.config.ts's proxy does the same.
 * fetch's default credentials mode ("same-origin") sends the cookie.
 */

export interface SessionState {
  email: string;
  totp_enrolled: boolean;
  totp_verified: boolean;
}

export interface LoginResponse {
  totp_enrolled: boolean;
}

export interface EnrollResponse {
  otpauth_url: string;
}

export interface ReferralRow {
  /** The privy id. Row actions target it, because a username is not unique. */
  user_id: string;
  username: string;
  referral_code: string;
  is_influencer: boolean;
  note: string;
  referees_count: number;
  fees_generated: string;
  fees_generated_decimal: string;
  fees_assigned: string;
  fees_assigned_decimal: string;
  fees_pending: string;
  fees_pending_decimal: string;
  fees_claimed: string;
  fees_claimed_decimal: string;
  current_split_bps: number;
  referrals_to_next_split: number;
}

export interface ReferralSummary {
  missing_fee_count?: number;
  total_fees_generated: string;
  total_fees_generated_decimal: string;
  total_paid_out_in_splits: string;
  total_paid_out_in_splits_decimal: string;
}

export interface DailyReportSplit {
  base: number | null;
  solana: number | null;
  total: number | null;
}

export interface DailyReportMoneySplit {
  base: string | null;
  solana: string | null;
  total: string | null;
}

export interface DailyReportRow {
  day: string;
  computed_at: string;
  active_dau: number | null;
  active_mau: number | null;
  transacting_dau: DailyReportSplit;
  transacting_mau: DailyReportSplit;
  new_signups: number | null;
  deposit_count: DailyReportSplit;
  deposit_volume: DailyReportMoneySplit;
  withdrawal_count: DailyReportSplit;
  withdrawal_volume: DailyReportMoneySplit;
  net_deposits: DailyReportMoneySplit;
  protocol_fee_revenue: DailyReportMoneySplit;
  pro_revenue: DailyReportMoneySplit;
  total_revenue: DailyReportMoneySplit;
  free_entries: DailyReportSplit;
  paid_entries: DailyReportSplit;
  free_to_paid_conversion_bps: DailyReportSplit;
  revenue_per_transacting_user: DailyReportMoneySplit;
  page_views: number | null;
  visits: number | null;
  visits_source: string;
}

export interface DailyReportResponse {
  month: string;
  /** The reporter's launch month, YYYY-MM: the first month with rows. */
  launch_month: string;
  rows: DailyReportRow[];
  missing: Record<string, Record<string, string>>;
  recompute: KPIRecomputeRequest | null;
}

export interface KPIRecomputeRequest {
  id: string;
  from: string;
  to: string;
  requested_by: string;
  requested_at: string;
  started_at: string | null;
  finished_at: string | null;
  error: string;
}

export interface DailyReportCsvRow extends DailyReportRow {
  missing: string;
  notes: string;
}

/**
 * Reason a user's wallet is still unresolved. A CLOSED set, mirroring the Go
 * `walletresolve.Bucket` constants (apps/api/pkg/walletresolve/bucket.go,
 * `AllOperatorBuckets`) 1:1 — minus `resolved`, which is internal-only and
 * never reaches this endpoint (a resolved user is not unresolved).
 * Deliberately a union of literals, not `string`: the DB column
 * (users.wallet_resolution_last_error) is plain text, so this closed set is
 * enforced by the type system on this side or not at all. A NEW bucket added
 * on the Go side is a COMPILE-TIME BREAK here on purpose (the WALL-04
 * fidelity guarantee) — silent client/server drift is exactly what made the
 * 2026-07-31 incident hard to diagnose from this surface.
 */
export type WalletResolutionBucket =
  | "never_attempted"
  | "no_embedded_wallet"
  | "privy_http_error"
  | "privy_rate_limited"
  | "privy_unreachable"
  | "privy_decode_error"
  | "privy_unconfigured";

interface UnresolvedWalletEntry {
  privy_user_id: string;
  attempts: number;
  last_attempt_at: string | null;
  bucket: WalletResolutionBucket;
}

export interface UnresolvedWallets {
  total: number;
  /** Always carries all seven WalletResolutionBucket keys, zero-filled. */
  buckets: Record<WalletResolutionBucket, number>;
  /** Users with at least `stuck_attempts` attempts. The sweep's warning counts a `no_embedded_wallet` user only when seen in the last 7 days. */
  stuck: number;
  stuck_attempts: number;
  entries: UnresolvedWalletEntry[];
}

/**
 * Optional time-range filter for GET /admin/referrals and
 * GET /admin/referrals/summary (backend: resolveReferralWindow in
 * apps/api/api/handlers/admin_window.go). Both params are pass-through
 * strings — this client does no date math, matching the backend's
 * preset-agnostic design.
 *
 *   - `since` — an RFC3339 timestamp, inclusive lower bound.
 *   - `last`  — `<N><unit>` relative window, unit one of h|d|w|mo|y (months
 *     are "mo", never "m" — "m" collides with Go's own minutes shorthand and
 *     is rejected server-side).
 *   - Both supplied → since wins (server-side). Neither → all-time.
 */
export interface ReferralRangeFilter {
  since?: string;
  last?: string;
}

function rangeQueryString(filter?: ReferralRangeFilter): string {
  if (!filter) return "";
  const params = new URLSearchParams();
  if (filter.since) params.set("since", filter.since);
  if (filter.last) params.set("last", filter.last);
  const query = params.toString();
  return query ? `?${query}` : "";
}

export interface AuditEntry {
  id: string;
  admin_name: string;
  action: string;
  target_user_id: string | null;
  target_username: string | null;
  detail: string | null;
  created_at: string;
}

/** One Reward Hub quest row (GET /admin/quests). */
export interface QuestRow {
  id: string;
  kind: string;
  title: string;
  description: string;
  url: string;
  /** What a one-time quest pays. A ladder quest pays from `levels`. */
  xp: number;
  /** The ladder (`{steps, every, every_xp}`), or `{}` for a one-time quest. */
  levels: unknown;
  enabled: boolean;
  sort_order: number;
  updated_at: string;
}

/** PATCH /admin/quests/:id. An omitted field keeps its value. */
export interface QuestPatch {
  title?: string;
  description?: string;
  url?: string;
  xp?: number;
  levels?: unknown;
  enabled?: boolean;
}

/** POST /admin/xp/grants. Set exactly one of user_id and all_users. */
export interface XPGrantBody {
  grant_id: string;
  user_id?: string;
  all_users?: boolean;
  xp: number;
  note: string;
}

/** The ledger CSV, for every player or one. A plain link sends the cookie. */
export function ledgerCsvUrl(userId?: string): string {
  const query = userId ? `?user_id=${encodeURIComponent(userId)}` : "";
  return `${BASE}/admin/xp/ledger.csv${query}`;
}

/**
 * The repost quest's post (GET and PUT /admin/repost-post). The tweet ID is
 * a string because it exceeds 2^53.
 */
export interface RepostPost {
  tweet_id: string;
  url: string;
  source: "auto" | "admin";
  activated_at: string;
  set_by: string;
}

/** A PRO code's state (GET /admin/pro-codes). */
export type ProCodeStatus = "free" | "redeemed" | "revoked";

/** One single-use PRO code (docs/DECISIONS.md, 2026-11-26). */
export interface ProCode {
  code: string;
  batch_id: string;
  batch_label: string;
  status: ProCodeStatus;
  created_by: string;
  created_at: string;
  redeemed_by: string | null;
  redeemed_username: string | null;
  redeemed_at: string | null;
  revoked_by: string | null;
  revoked_at: string | null;
}

/** GET /admin/pro-codes: one page, and how many codes match the filter. */
export interface ProCodePage {
  total: number;
  codes: ProCode[];
}

/** GET /admin/pro-codes filters. An empty field matches every code. */
export interface ProCodeListOptions {
  limit: number;
  offset: number;
  batch?: string;
  status?: ProCodeStatus | "";
  /** Part of a code or of the redeemer's username. */
  q?: string;
}

/** GET /admin/pro-codes/batches: one batch with its codes counted by state. */
export interface ProCodeBatchSummary {
  batch_id: string;
  batch_label: string;
  created_at: string;
  total: number;
  free: number;
  redeemed: number;
  revoked: number;
}

/** POST /admin/pro-codes. */
export interface ProCodeBatch {
  batch_id: string;
  label: string;
  codes: ProCode[];
}

/** A kind of competition that can hold bots (docs/DECISIONS.md, 2026-12-03).
 * Only "league" has a bot runner today. */
export type BotGameMode = "league" | "fly_high" | "arcade";

/** GET and PUT /admin/bots/:game_mode/:competition_id. */
export interface BotAllocation {
  game_mode: BotGameMode;
  competition_id: string;
  target_count: number;
  /** Bots that hold a participant row. */
  bots_joined: number;
  /** Bots that wait for their join time. */
  bots_planned: number;
  real_players: number;
  /** Why the count cannot go up, or "" when it can. */
  refusal: string;
  /** False once the league starts: joined bots then stay. */
  can_remove_joined: boolean;
  max_bots: number;
  updated_by: string | null;
  updated_at: string | null;
}

/** Which invites GET /admin/invites lists: in review, or approved. */
export type InviteStatus = "void" | "approved";

/** One invite that the funding check withheld (GET /admin/invites). */
export interface InviteVoid {
  friend_user_id: string;
  friend_username: string;
  inviter_user_id: string;
  inviter_username: string;
  reason:
    | "shared_wallet"
    | "direct_transfer"
    | "same_funder"
    | "untraced_wallet"
    | "banned";
  /** The address that voided it, by kind: address, counterparty, funder or wallet. */
  evidence: Record<string, string>;
  voided_at: string;
  overridden_at: string | null;
  overridden_by: string;
}

export interface DiscordGateBody {
  guild_id: string;
  role_ids: string[];
  channel_id: string | null;
}

export interface AdminDiscordGate extends DiscordGateBody {
  guild_name: string;
  role_names: string[];
  invite_url: string | null;
}

export interface DiscordGuild {
  id: string;
  name: string;
  icon: string;
}

export interface DiscordRole {
  id: string;
  name: string;
  managed: boolean;
}

export interface DiscordChannel {
  id: string;
  name: string;
  type: number;
}

/**
 * One confirmed league on GET /admin/leagues (backend:
 * apps/api/api/handlers/admin_leagues.go). Money fields follow invariant 2:
 * the raw unit value plus a server-computed `*_decimal` companion — format
 * NOTHING client-side beyond choosing which of the pair to show.
 *
 *   - entry_fee / sponsor_amount_usdt are payment-token minor units (2-decimal
 *     cents scale); their decimal companions divide by 100.
 *   - prize_pool is atomic token units; its companion applies the token's
 *     decimals server-side.
 */
export interface AdminLeagueRow {
  id: string;
  name: string;
  league_type: string;
  entry_code: string | null;
  entry_fee: number;
  entry_fee_decimal: string;
  prize_pool: string;
  prize_pool_decimal: string;
  sponsor_amount_usdt: number;
  sponsor_amount_usdt_decimal: string;
  enrollment_start: string;
  enrollment_end: string;
  start_time: string;
  end_time: string;
  /** Null = not confirmed on-chain (legacy rows only; new leagues confirm). */
  contract_league_id: number | null;
  wave_id: string | null;
  participant_count: number;
  /** What the schedule asked the treasury for, and what it actually got. */
  sponsor_requested_usdt: number;
  sponsor_requested_usdt_decimal: string;
  sponsor_settled_at: string | null;
  /** Requested minus applied. Above zero means the league opened advertising a
   * prize pool the chain never received. */
  sponsor_shortfall: number;
  sponsor_shortfall_decimal: string;
  /** Taken off the players' screens without deleting the row. Display only. */
  hidden: boolean;
  /** CAIP-2 chain key. */
  chain: string;
  chain_name: string;
  deployment_id: string;
  discord_gate?: AdminDiscordGate | null;
  unlisted?: boolean;
  /** Lifetime XP a player needs to enter; 0 is no XP gate. */
  min_xp?: number;
}

/** A deployment an operator can create leagues on (GET /admin/deployments). */
export interface AdminDeployment {
  id: string;
  /** CAIP-2 key of the chain the deployment runs on. */
  chain: string;
  chain_name: string;
  /** The deployment's registry key, which tells two deployments on one chain apart. */
  name: string;
  /** The deployment a create with no deployment_id lands on. */
  default: boolean;
  /** False when this server lacks the keys to create scheduled leagues on it. */
  schedulable: boolean;
}

/** A configured chain. Explorer templates put the hash or address at `{}`; "" is no explorer. */
export interface AdminChain {
  key: string;
  name: string;
  explorer_tx: string;
  explorer_address: string;
}

export interface AdminDeployments {
  deployments: AdminDeployment[];
  chains: AdminChain[];
}

/** The admin league list's chain filter; both narrow in SQL. */
export interface LeagueChainFilter {
  chain?: string;
  deployment_id?: string;
}

/**
 * A pending_leagues row: created (voucher issued) but not yet confirmed
 * on-chain. A stuck league sits exactly here — the list endpoint always
 * carries the full set so the page can show them without a second call.
 */
export interface AdminPendingLeagueRow {
  id: string;
  name: string;
  league_type: string;
  entry_code: string | null;
  entry_fee: number;
  entry_fee_decimal: string;
  enrollment_start: string;
  enrollment_end: string;
  start_time: string;
  end_time: string;
  created_at: string;
  wave_id: string | null;
  chain: string | null;
  chain_name: string | null;
  deployment_id: string | null;
  discord_gate?: AdminDiscordGate | null;
  unlisted?: boolean;
  /** Lifetime XP a player needs to enter; 0 is no XP gate. */
  min_xp?: number;
}

export interface AdminLeagues {
  /** Every confirmed league matching the filter — not the page length. */
  total: number;
  leagues: AdminLeagueRow[];
  pending_leagues: AdminPendingLeagueRow[];
}

export interface AdminLeagueParticipant {
  user_id: string;
  /** "" when the users row is missing — render the DID instead. */
  username: string;
  wallet_address: string;
  captain: string;
  players: string[];
  /** The coin ids that run Down; the rest run Up. Absent means empty. */
  short_coins?: string[];
  joined_at: string;
  /** A bot player (docs/DECISIONS.md, 2026-12-03). Only the panel names bots. */
  is_bot?: boolean;
}

export interface AdminLeagueLeaderboardRow {
  rank: number;
  user_id: string;
  username: string;
  wallet_address: string;
  total_points: number;
  lp_earned: number;
}

export interface AdminLeagueReward {
  /** From the winner's leaderboard row; null if that row is missing. */
  rank: number | null;
  user_id: string;
  username: string;
  wallet_address: string;
  amount_bps: number;
  /** Atomic token units; amount_decimal is the display form. */
  amount: string;
  amount_decimal: string;
  claimed: boolean;
  claimed_at: string | null;
  claimed_tx_hash: string | null;
  /** "prize" or "refund" on a settlement list row; absent on a legacy row. */
  kind?: "prize" | "refund";
}

export interface AdminLeagueMatch {
  id: string;
  round_number: number;
  match_time: string;
  is_automatic_win: boolean | null;
  participants: {
    user_id: string;
    username: string;
    score: number | null;
    points: number | null;
  }[];
}

export interface AdminLeagueDetail {
  matches: AdminLeagueMatch[];
  league: AdminLeagueRow;
  participants: AdminLeagueParticipant[];
  leaderboard: AdminLeagueLeaderboardRow[];
  rewards: AdminLeagueReward[];
}

type SignerLevel = "unknown" | "ok" | "warn" | "critical";

interface AdminChainAlert {
  kind: "treasury_short" | "signer_low";
  level: SignerLevel;
  at?: string;
  seed?: string;
  allocable?: string;
  seven_day_total?: string;
  minimum_top_up?: string;
  empty_at?: string;
  fund_30_days_atomic?: string;
}

interface AdminChainAddress {
  role: string;
  address: string | null;
  value?: string;
  note: string;
  expected?: string;
  check: "match" | "mismatch" | "unverified" | "read_failed";
}

interface AdminChainSigner {
  configured: boolean;
  address?: string;
  asset?: string;
  decimals?: number;
  balance_atomic?: string;
  operations_left: string | null;
  operations_per_day: number;
  days_left: number | null;
  empty_at: string | null;
  level: SignerLevel;
  top_up_30_days_atomic: string;
  cost_basis: string;
  operations: { name: string; cost_atomic: string; left: string }[];
  projection: { day: number; balance_atomic: string }[];
  error?: string;
}

export interface AdminChainReport {
  key: string;
  name: string;
  deployment_id: string;
  family: "evm" | "solana";
  status: "live" | "paused" | "read_error";
  paused: boolean | null;
  version: string | null;
  version_matches_deployment: boolean | null;
  explorer_tx: string;
  explorer_address: string;
  multisig_label: string;
  multisig_url: string;
  multisig_address: string | null;
  allocable: string | null;
  held_open: string | null;
  forecast_known: boolean;
  seeds_seven_days: string;
  minimum_top_up: string;
  first_short_at: string | null;
  sponsored_open: number;
  sponsored_underfunded: number;
  sponsorship_gap: string;
  pending_upgrade: {
    implementation: string;
    data: string | null;
    data_hash: string;
  } | null;
  signer: AdminChainSigner;
  alerts: AdminChainAlert[];
  forecast: {
    at: string;
    name: string;
    amount: string;
    allocable_after: string | null;
    uncovered: boolean;
  }[];
  sponsored_leagues: {
    id: string;
    name: string;
    native_reference: string;
    state: string;
    requested: string;
    applied: string;
    missing: string;
    players: number;
    enrollment_end: string;
  }[];
  schedules: {
    id: string;
    name: string;
    seed: string;
    runs: string[];
    total: string;
  }[];
  addresses: AdminChainAddress[];
  read_errors: string[];
}

export interface AdminChainsResponse {
  chains: AdminChainReport[];
  has_alerts: boolean;
}

export interface SetInfluencerResponse {
  user_id: string;
  username: string;
  is_influencer: boolean;
  referral_code: string | null;
}

export interface SetNoteResponse {
  user_id: string;
  username: string;
  note: string;
}

const BASE = "/api";

async function request<T>(
  path: string,
  init?: { method?: string; body?: unknown },
): Promise<ApiResult<T>> {
  let response: Response;
  try {
    response = await fetch(`${BASE}${path}`, {
      method: init?.method ?? "GET",
      headers:
        init?.body !== undefined
          ? { "Content-Type": "application/json", Accept: "application/json" }
          : { Accept: "application/json" },
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "network error";
    return { ok: false, error: message, code: null, status: 0 };
  }

  if (!response.ok) {
    let error = `HTTP ${response.status}`;
    try {
      const body = (await response.json()) as {
        error?: unknown;
        message?: unknown;
      };
      const detail = body?.error ?? body?.message;
      if (typeof detail === "string" && detail.length > 0) error = detail;
    } catch {
      // Non-JSON error body — keep the status-based message.
    }
    return { ok: false, error, code: null, status: response.status };
  }

  if (response.status === 204) {
    return { ok: true, data: undefined as T };
  }
  try {
    return { ok: true, data: (await response.json()) as T };
  } catch {
    return {
      ok: false,
      error: "invalid JSON in response body",
      code: null,
      status: response.status,
    };
  }
}

/**
 * A mutation result that keeps the error BODY, not only its message.
 *
 * `request` reduces a failure to one string, which is right for every endpoint
 * that fails for one reason. The schedule guard is different: its 409 carries
 * the names of the jobs an edit would split a wave away from, and the operator
 * cannot answer the question without them.
 */
export type MutationResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; error: string; body: unknown };

async function mutate<T>(
  path: string,
  method: string,
  body?: unknown,
): Promise<MutationResult<T>> {
  let response: Response;
  try {
    response = await fetch(`${BASE}${path}`, {
      method,
      headers:
        body !== undefined
          ? { "Content-Type": "application/json", Accept: "application/json" }
          : { Accept: "application/json" },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "network error";
    return { ok: false, status: 0, error: message, body: null };
  }

  let parsed: unknown = null;
  try {
    parsed = await response.json();
  } catch {
    // A 204, or a non-JSON body. Both are covered by the status below.
  }
  if (!response.ok) {
    const detail = (parsed as { error?: unknown })?.error;
    return {
      ok: false,
      status: response.status,
      error:
        typeof detail === "string" && detail.length > 0
          ? detail
          : `HTTP ${response.status}`,
      body: parsed,
    };
  }
  return { ok: true, data: parsed as T };
}

/** Bridge from the never-throwing client to TanStack Query's throw-on-error. */
export async function unwrap<T>(result: Promise<ApiResult<T>>): Promise<T> {
  const value = await result;
  if (!value.ok) throw new ApiError(value.error, value.status);
  return value.data;
}

/** The same bridge for the mutate() arm, which carries no error `code`. */
export async function unwrapMutation<T>(
  result: Promise<MutationResult<T>>,
): Promise<T> {
  const value = await result;
  if (!value.ok) throw new ApiError(value.error, value.status);
  return value.data;
}

/** One schedule as the panel reads it, with the two derived values that make
 * an edit judgeable before it is saved: when it fires next, and which wave
 * that fire lands in. */
export interface ScheduleRow {
  id: string;
  display_name: string;
  /** The operator's own note on what this schedule is for. */
  comment: string;
  enabled: boolean;
  kind: "interval" | "cron";
  cron_expr: string | null;
  timezone: string | null;
  anchor_at: string | null;
  interval_seconds: number;
  wave_key: string;
  wave_window_seconds: number;
  next_index: number;
  enrollment_seconds: number;
  league_seconds: number;
  round_seconds: number;
  announce_lead_seconds: number;
  coin_pool_size: number;
  one_shot: boolean;
  winner_share_bps: number;
  payout_alpha_bps: number;
  fixed_prize_split_bps: number[];
  /** The ladder as a phrase: how much of the table is paid and what rank 1
   * takes. Two basis-point numbers say nothing a list can use. */
  payout_summary: string;
  entry_fee_cents: number;
  sponsor_amount_cents: number;
  /** How many bots each minted league should hold. 0 means none. XP-only
   * schedules only. */
  bot_count: number;
  /** Fixed at create; an edit that moves it gets 409. */
  deployment_id: string;
  chain: string;
  chain_name: string;
  last_fire_at: string | null;
  next_fire_at: string | null;
  next_wave_id: string | null;
  next_league_name: string;
  fire_count: number;
  deletable: boolean;
  discord_gate?: AdminDiscordGate | null;
  unlisted?: boolean;
  /** Lifetime XP a player needs to enter; 0 is no XP gate. */
  min_xp?: number;
  /** True when minted leagues do not belong to a streak wave. */
  exclude_from_waves: boolean;
}

export interface ScheduleBody {
  display_name: string;
  comment?: string;
  enabled?: boolean;
  kind: "interval" | "cron";
  cron_expr?: string | null;
  timezone?: string | null;
  anchor_at?: string | null;
  interval_seconds?: number;
  wave_key?: string;
  wave_window_seconds?: number;
  enrollment_seconds: number;
  league_seconds: number;
  round_seconds: number;
  announce_lead_seconds?: number;
  coin_pool_size?: number;
  one_shot?: boolean;
  /** Set only by the preview, when an EXISTING schedule is being edited, so it
   * plans from the cursor the engine plans from. A save ignores it. */
  id?: string;
  /** The form always sends the complete prize shape. */
  winner_share_bps?: number;
  payout_alpha_bps?: number;
  fixed_prize_split_bps: number[];
  entry_fee_cents: number;
  sponsor_amount_cents?: number;
  /** How many bots each minted league should hold. 0 means none. XP-only
   * schedules only. */
  bot_count?: number;
  /** Absent is the default deployment. Sent on create only. */
  deployment_id?: string;
  /** Save an edit that takes this job out of its siblings' wave. The API
   * refuses without it and names what it would split from. */
  acknowledge_wave_split?: boolean;
  discord_gate: DiscordGateBody | null;
  unlisted: boolean;
  /** Lifetime XP a player needs to enter; 0 is no XP gate. */
  min_xp: number;
  /** True when minted leagues do not belong to a streak wave. */
  exclude_from_waves: boolean;
}

/**
 * One future run of a schedule, as the preview endpoint reports it.
 *
 * Not exported: SchedulePreview is the shape callers hold, and knip fails the
 * build on an export nobody imports.
 */
interface ScheduleRun {
  league_name: string;
  fire_at: string;
  enrollment_end: string;
  start_time: string;
  end_time: string;
  wave_id: string | null;
  hours_until_first: number;
}

export interface SchedulePreview {
  runs: ScheduleRun[];
  /** Set when a schedule produces no further run. */
  note?: string;
}

export interface CronPreset {
  label: string;
  expr: string;
}

/**
 * One league, opened now or at `opens_at`.
 *
 * There is no calendar here on purpose: an operator asking for a single league
 * is not writing a schedule. The API fills in the scheduling the engine needs.
 */
export interface OneOffLeagueBody {
  name: string;
  comment: string;
  enrollment_seconds: number;
  league_seconds: number;
  round_seconds: number;
  entry_fee_cents: number;
  sponsor_amount_cents: number;
  coin_pool_size: number;
  winner_share_bps: number;
  payout_alpha_bps: number;
  fixed_prize_split_bps: number[];
  /** Absent is the default deployment. The sponsor seed comes from its treasury. */
  deployment_id?: string;
  discord_gate: DiscordGateBody | null;
  unlisted: boolean;
  /** Lifetime XP a player needs to enter; 0 is no XP gate. */
  min_xp: number;
  /** True when this league does not belong to a streak wave. */
  exclude_from_waves: boolean;
  /** The instant enrollment opens, as an ISO 8601 string. Absent opens it now. */
  opens_at?: string;
}

/** One rank's share of the prize pool, as the API renders it. */
interface PayoutRank {
  rank: number;
  bps: number;
  percent: string;
}

export interface PayoutShapeResult {
  players: number;
  winners: number;
  top: PayoutRank[];
  last_winner: PayoutRank;
  summary: string;
}

/** The 409 body the wave guard answers with. */
export interface WaveSplitRefusal {
  error: string;
  splits_from: string[];
  why: string;
  to_proceed: string;
  wave_key: string;
  acknowledgeable: true;
}

export const adminApi = {
  createAdmin: (email: string) =>
    request<{ email: string; initial_password: string }>("/admin/admins", {
      method: "POST",
      body: { email },
    }),
  // --- auth (docs/ADMIN_AUTH.md state machine) ---
  session: () => request<SessionState>("/admin/auth/session"),
  login: (email: string, password: string) =>
    request<LoginResponse>("/admin/auth/login", {
      method: "POST",
      body: { email, password },
    }),
  totpEnroll: () =>
    request<EnrollResponse>("/admin/auth/totp/enroll", { method: "POST" }),
  totpActivate: (code: string) =>
    request<{ ok: boolean }>("/admin/auth/totp/activate", {
      method: "POST",
      body: { code },
    }),
  totpVerify: (code: string) =>
    request<{ ok: boolean }>("/admin/auth/totp/verify", {
      method: "POST",
      body: { code },
    }),
  logout: () => request<undefined>("/admin/auth/logout", { method: "POST" }),

  // --- admin data ---
  referrals: (filter?: ReferralRangeFilter) =>
    request<ReferralRow[]>(`/admin/referrals${rangeQueryString(filter)}`),
  referralSummary: (filter?: ReferralRangeFilter) =>
    request<ReferralSummary>(
      `/admin/referrals/summary${rangeQueryString(filter)}`,
    ),
  getDailyReport: (month: string) =>
    request<DailyReportResponse>(
      `/admin/reports/daily?month=${encodeURIComponent(month)}`,
    ),
  recomputeDailyReport: (range: { from: string; to: string }) =>
    request<KPIRecomputeRequest>("/admin/reports/recompute", {
      method: "POST",
      body: range,
    }),
  unresolvedWallets: (opts: { limit?: number; offset?: number } = {}) => {
    const params = new URLSearchParams();
    if (opts.limit !== undefined) params.set("limit", String(opts.limit));
    if (opts.offset !== undefined) params.set("offset", String(opts.offset));
    const query = params.toString();
    return request<UnresolvedWallets>(
      `/admin/wallets/unresolved${query ? `?${query}` : ""}`,
    );
  },
  auditLog: () => request<AuditEntry[]>("/admin/audit"),
  leagues: (
    opts: {
      limit?: number;
      offset?: number;
      q?: string;
      league_type?: string;
    } & LeagueChainFilter = {},
  ) => {
    const params = new URLSearchParams();
    if (opts.limit !== undefined) params.set("limit", String(opts.limit));
    if (opts.offset !== undefined) params.set("offset", String(opts.offset));
    // Searched server-side: the list is paginated, so filtering the loaded page
    // would miss every league that is not on it.
    if (opts.q) params.set("q", opts.q);
    if (opts.league_type) params.set("league_type", opts.league_type);
    if (opts.chain) params.set("chain", opts.chain);
    if (opts.deployment_id) params.set("deployment_id", opts.deployment_id);
    const query = params.toString();
    return request<AdminLeagues>(`/admin/leagues${query ? `?${query}` : ""}`);
  },
  deployments: () => request<AdminDeployments>("/admin/deployments"),
  chains: () => request<AdminChainsResponse>("/admin/chains"),
  chain: (key: string) =>
    request<AdminChainReport>(`/admin/chains/${encodeURIComponent(key)}`),
  discordInviteUrl: () => request<{ url: string }>("/admin/discord/invite-url"),
  discordGuilds: () => request<DiscordGuild[]>("/admin/discord/guilds"),
  discordRoles: (guildId: string) =>
    request<DiscordRole[]>(
      `/admin/discord/guilds/${encodeURIComponent(guildId)}/roles`,
    ),
  discordChannels: (guildId: string) =>
    request<DiscordChannel[]>(
      `/admin/discord/guilds/${encodeURIComponent(guildId)}/channels`,
    ),
  league: (id: string) =>
    request<AdminLeagueDetail>(`/admin/leagues/${encodeURIComponent(id)}`),
  setInfluencer: (userId: string, isInfluencer: boolean) =>
    request<SetInfluencerResponse>("/admin/users/influencer", {
      method: "POST",
      body: { user_id: userId, is_influencer: isInfluencer },
    }),
  setNote: (userId: string, note: string) =>
    request<SetNoteResponse>("/admin/users/note", {
      method: "POST",
      body: { user_id: userId, note },
    }),

  // --- schedules: the first admin mutations with a domain rule behind them ---
  schedules: () => request<{ schedules: ScheduleRow[] }>("/admin/schedules"),
  createSchedule: (body: ScheduleBody) =>
    mutate<ScheduleRow>("/admin/schedules", "POST", body),
  updateSchedule: (id: string, body: ScheduleBody) =>
    mutate<ScheduleRow>(
      `/admin/schedules/${encodeURIComponent(id)}`,
      "PATCH",
      body,
    ),
  setScheduleEnabled: (id: string, enabled: boolean) =>
    mutate<ScheduleRow>(
      `/admin/schedules/${encodeURIComponent(id)}/enabled`,
      "POST",
      { enabled },
    ),
  deleteSchedule: (id: string) =>
    mutate<{ deleted: string }>(
      `/admin/schedules/${encodeURIComponent(id)}`,
      "DELETE",
    ),
  /** A READ that takes a write's body: what this schedule would do if saved. */
  previewSchedule: (body: ScheduleBody) =>
    mutate<SchedulePreview>("/admin/schedules/preview", "POST", body),
  cronPresets: () =>
    request<{ presets: CronPreset[]; timezone: string }>(
      "/admin/schedules/cron-presets",
    ),
  payoutPreview: (
    winner_share_bps: number,
    payout_alpha_bps: number,
    fixed_prize_split_bps: number[],
  ) =>
    mutate<PayoutShapeResult>("/admin/payout-preview", "POST", {
      winner_share_bps,
      payout_alpha_bps,
      fixed_prize_split_bps,
    }),
  createOneOffLeague: (body: OneOffLeagueBody) =>
    mutate<{
      league_name: string;
      opens_in: string;
      /** Null when the league opens now. */
      opens_at: string | null;
      schedule_id: string;
      deployment_id: string;
    }>("/admin/leagues", "POST", body),
  setLeagueHidden: (leagueId: string, hidden: boolean) =>
    mutate<{ league_id: string; hidden: boolean }>(
      `/admin/leagues/${encodeURIComponent(leagueId)}/hidden`,
      "POST",
      { hidden },
    ),
  /**
   * Top up a live league's prizepool on chain. Cents, like every other league
   * amount on the wire.
   *
   * 501 means this Gateway has no `sponsorLeague` (mainnet has it since the
   * 2026-10-22 upgrade), and 409 means the league has ended. Both are states an
   * operator can read, so the caller shows the message rather than retrying.
   */
  sponsorLeague: (leagueId: string, amountCents: number) =>
    mutate<{ league_id: string; amount_cents: number }>(
      `/admin/leagues/${encodeURIComponent(leagueId)}/sponsor`,
      "POST",
      { amount_cents: amountCents },
    ),

  // --- Reward Hub (docs/DECISIONS.md, 2026-11-20, row 18) ---
  quests: () => request<QuestRow[]>("/admin/quests"),
  updateQuest: (id: string, patch: QuestPatch) =>
    mutate<QuestRow>(`/admin/quests/${encodeURIComponent(id)}`, "PATCH", patch),
  grantXP: (body: XPGrantBody) =>
    mutate<{ grant_id: string; paid: number }>(
      "/admin/xp/grants",
      "POST",
      body,
    ),
  // --- Repost quest and invite review (docs/DECISIONS.md, 2026-11-21) ---
  repostPost: () => request<{ post: RepostPost | null }>("/admin/repost-post"),
  setRepostPost: (url: string) =>
    mutate<{ post: RepostPost }>("/admin/repost-post", "PUT", { url }),
  invites: (status: InviteStatus) =>
    request<InviteVoid[]>(`/admin/invites?status=${status}`),
  approveInvite: (friendUserId: string) =>
    mutate<{ inviter_user_id: string; xp: number }>(
      `/admin/invites/${encodeURIComponent(friendUserId)}/approve`,
      "POST",
    ),
  // --- PRO codes (docs/DECISIONS.md, 2026-11-26) ---
  // Filtered on the server: the list is paged, so filtering the loaded page
  // would miss every code that is not on it.
  proCodes: (opts: ProCodeListOptions) => {
    const params = new URLSearchParams({
      limit: String(opts.limit),
      offset: String(opts.offset),
    });
    if (opts.batch) params.set("batch", opts.batch);
    if (opts.status) params.set("status", opts.status);
    if (opts.q) params.set("q", opts.q);
    return request<ProCodePage>(`/admin/pro-codes?${params.toString()}`);
  },
  proCodeBatches: () =>
    request<ProCodeBatchSummary[]>("/admin/pro-codes/batches"),
  createProCodes: (count: number, label: string) =>
    mutate<ProCodeBatch>("/admin/pro-codes", "POST", { count, label }),
  revokeProCode: (code: string) =>
    mutate<ProCode>(
      `/admin/pro-codes/${encodeURIComponent(code)}/revoke`,
      "POST",
    ),
  // --- Bot players (docs/DECISIONS.md, 2026-12-03) ---
  bots: (mode: BotGameMode, competitionId: string) =>
    request<BotAllocation>(
      `/admin/bots/${mode}/${encodeURIComponent(competitionId)}`,
    ),
  /** `expectedCount` is the bot count the operator saw. */
  setBots: (
    mode: BotGameMode,
    competitionId: string,
    targetCount: number,
    expectedCount: number,
  ) =>
    mutate<BotAllocation>(
      `/admin/bots/${mode}/${encodeURIComponent(competitionId)}`,
      "PUT",
      { target_count: targetCount, expected_count: expectedCount },
    ),
  setXPBan: (userId: string, banned: boolean) =>
    mutate<{ user_id: string; username: string; xp_banned_at: string | null }>(
      "/admin/users/xp-ban",
      "POST",
      { user_id: userId, banned },
    ),
};
