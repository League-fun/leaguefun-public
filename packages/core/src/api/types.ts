/**
 * Wire types for the League.fun API, hand-typed from the Go DTOs in
 * `apps/api/api/models/models.go` (plus the inline anonymous structs in
 * `apps/api/api/handlers/*.go` for endpoints with no named DTO). Field names
 * mirror the JSON tags exactly. Timestamps are ISO-8601 strings.
 *
 * Money on the wire carries three encodings, which must not be mixed:
 *
 *  1. `entry_fee` / `sponsor_amount_usdt` are cents (2-decimal minor units), a
 *     `uint` in Go. The backend converts them to atomic token units with
 *     `cents * 10^decimals / 100` (`entryFeeToTokenAmount` in
 *     apps/api/api/handlers/leagues.go). Normalize at the client edge with
 *     `atomicFromCents()` from `../money`; never format them directly.
 *  2. `*_usdt` / `pending_amount` / `price` / `amount` are atomic units (6dp
 *     for USDC), serialized as decimal strings to survive uint256. Parse with
 *     `BigInt(...)`.
 *  3. `*_decimal` companions are pre-formatted display strings. Ignore them;
 *     formatting happens once, at the UI edge, from the atomic value.
 *
 * `total_volume` is the odd one out: a JSON number in cents, the same scale as
 * `entry_fee`, because it is the sum of entry fees.
 */

import type { SolanaTransactionWire } from "../chain/solana.ts";
import type { SolanaInstruction } from "../host/HostAdapter.ts";

/** Badge / rank tier as the API spells it (`pkg/models.BadgeTier`). */
export type BadgeTier = "rookie" | "expert" | "master" | "pro";

/** All badge tiers, weakest first — the claim ladder order. */
export const BADGE_TIERS: readonly BadgeTier[] = [
  "rookie",
  "expert",
  "master",
  "pro",
];

/**
 * The Down coins on a team row; every other coin is Up. The server always
 * sends the key, `[]` when empty. The field is typed optional on every shape
 * and this helper is the one way to read it: a cached response or a
 * deployment mid-rollout sends no key, and "no key" means "every coin is Up".
 */
export function shortCoinsOf(
  row: { short_coins?: string[] } | null | undefined,
): string[] {
  return row?.short_coins ?? [];
}

export interface SupportedCoin {
  /** CoinGecko id — the canonical coin key everywhere in the system. */
  id: string;
  /** Ticker (btc, eth). Empty string on lookup failure — fall back to `id`. */
  symbol: string;
  /**
   * CoinGecko's logo URL, from the same `/coins/markets` row the symbol comes
   * from. Empty string on lookup failure, like `symbol`, never null, so a
   * caller only checks for emptiness.
   *
   * It is the second choice for a coin avatar: `apps/web` tries the curated
   * local set first, so the common case stays same-origin and offline-capable.
   * This covers the long tail that set has never heard of.
   */
  image: string;
}

/** `apimodels.LeagueResponse`. */
export type LeagueSettlement = "legacy" | "merkle";

export type JoinRefusal =
  | "entry_code_invalid"
  | "discord_not_linked"
  | "discord_not_member"
  | "discord_missing_role"
  | "discord_account_too_new"
  | "discord_already_entered"
  | "discord_unavailable"
  | "xp_too_low";

export interface DiscordGate {
  guildName: string;
  roleNames: string[];
  inviteUrl: string | null;
}

export interface LeagueEligibility {
  eligible: boolean;
  refusal: JoinRefusal | null;
  /** The caller's lifetime XP as a two-decimal float. Absent from an older API. */
  xp?: number;
}

export interface League {
  id: string;
  name: string;
  /** null for scheduled (public) leagues; a 6-char code for custom ones. */
  entry_code: string | null;
  enrollment_start: string;
  enrollment_end: string;
  start_time: string;
  end_time: string;
  /** CENTS (2dp), not atomic. See the money note at the top of this file. */
  entry_fee: number;
  supported_coins: SupportedCoin[];
  /** "scheduled" | "custom" in practice; kept open — the DB column is text. */
  league_type: string;
  /** CENTS (2dp). Boss-funded prizepool seed; 0 = unsponsored. */
  sponsor_amount_usdt: number;
  /** Empty uses the power-law ladder. Otherwise, one to 100 place shares. */
  fixed_prize_split_bps?: number[];
  /** Share of the leaderboard paid by the ladder, before tie expansion. */
  winner_share_bps?: number;
  /**
   * The authoritative net on-chain prize pool, in atomic USDC as a decimal
   * string — the running sum of `PlayerApplied.prizePoolContribution`,
   * already net of the 5% owner fee. `"0"`/garbage means empty or
   * not-yet-backfilled: the client falls back to the entry-fee estimate.
   */
  prize_pool: string;
  /** null for scheduled leagues (flag doesn't apply); boolean for custom. */
  super_subs: boolean | null;
  joined: boolean;
  /** The viewer opened this league's winners reveal, on any device. */
  revealed: boolean;
  participant_count: number;
  /** The league's chain as a CAIP-2 key (`eip155:8453`, `solana:<genesis>`). */
  chain: string;
  /** The chain's display name, from server config. */
  chain_name: string;
  deployment_id: string;
  /**
   * How the league pays out: `legacy` through `Gateway.claim()`, `merkle` from
   * a published list. Null for a Base league the API has not classified yet;
   * absent from an API that predates the field.
   */
  settlement?: LeagueSettlement | null;
  /**
   * When the chain cancelled the league; null or absent for a league that was
   * not cancelled.
   */
  cancelled_at?: string | null;
  /** Absent from an API that predates Discord community leagues. */
  discordGate?: DiscordGate | null;
  /** Absent from an API that predates unlisted leagues. */
  unlisted?: boolean;
  /** Lifetime XP a player needs to enter; 0 is no XP gate. Absent from an API that predates the XP gate. */
  min_xp?: number;
}

/**
 * `apimodels.LeagueListResponse`, from `GET /leagues?coins=map`. Each coin's
 * metadata arrives once in `coins`; each league lists only coin ids.
 */
export interface LeagueListWire {
  leagues: (Omit<League, "supported_coins" | "discordGate"> & {
    supported_coins: string[];
    discord_gate: {
      guild_name: string;
      role_names: string[];
      invite_url: string | null;
    } | null;
  })[];
  coins: Record<string, Omit<SupportedCoin, "id">>;
}

/** `apimodels.UserResponse`. */
export interface User {
  /** Privy DID — THE identity. A wallet address is never an identity. */
  privy_user_id: string;
  username: string;
  created_at: string;
  updated_at: string;
  claimed_badge: BadgeTier | null;
  claimed_at: string | null;
  pfp_index: number;
  status: string | null;
  /**
   * Linked X (Twitter) handle WITHOUT the leading "@", or null. Never
   * identity — that is `privy_user_id`. Use `displayIdentity` to choose
   * between this and `username`; do not branch on it at a call site.
   */
  x_handle: string | null;
  /**
   * The player chose to be named by `username` with an X account linked.
   * The server then sends `x_handle` as null to other players.
   */
  prefers_username?: boolean;
  /** Places moved up since the last daily snapshot (docs/DECISIONS.md #61 C1);
   * null = unknown. See
   * `LeaderboardEntry.rank_change`. */
  rank_change: number | null;
  /**
   * When the first-run onboarding carousel was finished or skipped; null means it
   * has never been shown (docs/DECISIONS.md #61 A1). Read it through
   * `shouldShowOnboarding`, never directly: `undefined` (profile still loading) and
   * `null` (never onboarded) must not be conflated.
   */
  onboarded_at: string | null;
  /** CENTS (2dp) — sum of entry fees across confirmed joins. */
  total_volume: number;
  xp: number;
  global_rank: number;
  leagues_won: number;
  leagues_lost: number;
  /** null when leagues_won + leagues_lost == 0. */
  win_rate: number | null;
  /**
   * The recorded wallet (`users.wallet_address`). Present only on the caller's
   * own profile. A session attribute, never identity.
   */
  wallet_address?: string | null;
  /**
   * The League.fun wallet (`users.league_wallet_address`), where new referral
   * credit goes. Present only on the caller's own profile, and only once the
   * account has been resolved as a referrer.
   */
  league_wallet_address?: string | null;
  /** Whether the caller has a referrer. Present only on the caller's own profile. */
  has_referrer?: boolean;
  /**
   * Whether the caller signed up with a free invite code. Such a player
   * cannot add a referral code. Present only on the caller's own profile.
   */
  invited?: boolean;
}

/**
 * `apimodels.LeaderboardEntry` — the global leaderboard row. It carries
 * `username`/`pfp_index`/`x_handle`, so rendering a name needs no fan-out to
 * `GET /users/:id`.
 */
export interface LeaderboardEntry {
  rank: number;
  privy_user_id: string;
  /** Chosen display name — the fallback identity. See `displayIdentity`. */
  username: string;
  pfp_index: number;
  /** Linked X handle without its "@", or null (docs/DECISIONS.md #61 B3).
   * Wins over `username`. */
  x_handle: string | null;
  /**
   * Places moved up since the last daily rank snapshot (docs/DECISIONS.md
   * #61 C1):
   * `previous_global_rank - rank`. Positive is up, negative is down, 0 is
   * unchanged.
   *
   * null means unknown, not zero — no snapshot has been taken for this account
   * yet. Read it through `rankMovement`, which keeps the cases apart; a null
   * must never render as a flat arrow.
   */
  rank_change: number | null;
  xp: number;
  leagues_won: number;
  leagues_lost: number;
  win_rate: number | null;
  badge_bonus: number;
  xp_earned: number;
}

/** `apimodels.GlobalLeaderboardResponse`. */
export interface GlobalLeaderboard {
  total: number;
  entries: LeaderboardEntry[];
}

/** `apimodels.LeaderboardElem` — one row of a PER-LEAGUE leaderboard. */
export interface LeagueLeaderboardEntry {
  id: string;
  username: string;
  /**
   * Linked X handle without its "@", or null. Choose between this and
   * `username` with `displayIdentity`, never at a call site, or the same
   * player is "@satoshi" on `/leaderboard` and "boring_name" inside a league.
   */
  x_handle: string | null;
  /** Profile-icon index, hydrated from the same users row as `username`. */
  pfp_index: number;
  captain: string;
  players: string[];
  /** Down coins, filtered to captain ∪ players by the server. Read with `shortCoinsOf`. */
  short_coins?: string[];
  /** Signed per-league LP. Not XP — no badge multiplier applied. */
  lp: number;
  rank: number;
  /** Atomic units as a decimal string. */
  expected_payout_usdt: string;
  expected_payout_usdt_decimal: string;
  /**
   * The row's badge tier now (`users.claimed_badge`), null if none. Not gated
   * on `league.end_time` the way `reveal.ts`'s XP multiplier is: that rule
   * governs the LP-to-XP bonus a finished league pays out, not whether the
   * player currently holds the badge.
   */
  claimed_badge: BadgeTier | null;
  /**
   * The XP this league paid the player, from the server's XP ledger. For an
   * ended league not finalized yet, the XP the finalization will pay. null or
   * absent for a live or custom league, and for one finalized before the
   * ledger shipped.
   */
  xp?: number | null;
  /** The badge multiplier the league paid `xp` at. Present only with `xp`. */
  xp_multiplier?: number | null;
}

/** `apimodels.ApiMatchEnemy`. */
export interface MatchEnemy {
  id: string;
  username: string;
  /**
   * The opponent's profile-icon index, so a past round shows the same face
   * `NextMatch.opponent` shows for the upcoming one.
   */
  pfp_index: number;
  captain: string;
  players: string[];
  /** The Down coins on the opponent's match row, starters only. Read with `shortCoinsOf`. */
  short_coins?: string[];
  /** null when the match has not been resolved — render "Result Pending". */
  score: number | null;
  points: number | null;
}

/** `apimodels.ApiMatch`. */
export interface Match {
  captain: string;
  players: string[];
  /**
   * Down coins on the viewer's match row, starters only, and always the set
   * for the lineup beside it: a swap and the resolution both rewrite the two
   * together. Read with `shortCoinsOf`.
   */
  short_coins?: string[];
  score: number | null;
  points: number | null;
  time: string;
  /** null when this round was an automatic win (a bye). */
  enemy: MatchEnemy | null;
}

/** `apimodels.TeamParticipationResponse`. */
export interface TeamParticipation {
  league_id: string;
  joined_at: string;
  captain: string;
  players: string[];
  /** Omitted by the server when empty (`omitempty`), hence optional. */
  reserves?: string[];
  /** Down coins; a non-owner gets captain ∪ players only, because the bench is owner-only. Read with `shortCoinsOf`. */
  short_coins?: string[];
  matches: Match[];
}

/** `apimodels.RewardResponse`. */
export interface Reward {
  league_id: string;
  user_id: string;
  wallet_address: string;
  amount_bps: number;
  /** Atomic units as a decimal string. */
  amount_usdt: string;
  amount_usdt_decimal: string;
  claimed: boolean;
  claimed_at: string | null;
  claimed_tx_hash: string | null;
  /** The CAIP-2 key of the chain that pays the row. */
  chain?: string;
  kind?: "prize" | "refund";
  /** The row's leaf in its settlement list; absent on a legacy row. */
  leaf_index?: number;
}

/**
 * GET /leagues/:id/rewards collapses four HTTP outcomes into one value:
 * 200 → a reward row, 202 → distribution still pending, 204 → distributed but
 * this user won nothing. 403/404 stay errors.
 */
export type RewardState =
  | { kind: "reward"; reward: Reward }
  | { kind: "pending" }
  | { kind: "none" };

/** `apimodels.NextMatchOpponent`. */
export interface NextMatchOpponent {
  user_id: string;
  wallet_address: string;
  pfp_index: number;
  captain: string;
  players: string[];
  /** The Down coins on the opponent's match row. Read with `shortCoinsOf`. */
  short_coins?: string[];
}

/** `apimodels.NextMatchResponse`. The endpoint 204s when no round is pending. */
export interface NextMatch {
  round_number: number;
  match_time: string;
  /** The round did not pair the viewer: an automatic win. */
  bye: boolean;
  /** null on a bye. */
  opponent: NextMatchOpponent | null;
}

/** What the player can do with a quest now (`pkg/quests.State`). */
export type QuestState =
  | "available"
  | "claimable"
  | "completed"
  | "locked"
  | "unavailable";

/**
 * One Reward Hub quest (`handlers.QuestResponse`). `xp` is what a claim pays
 * now, or what the next level pays. `level` is the number of paid levels.
 */
export interface Quest {
  id: string;
  kind: string;
  title: string;
  description: string;
  url: string;
  xp: number;
  state: QuestState;
  level: number;
  progress: number;
  target: number;
  /**
   * The repost quest's current post ID, a string because it exceeds 2^53.
   * The claim sends it back. null for every other quest.
   */
  post_id: string | null;
}

/** What an inviter sees for one friend (`store.InviteStatus`). */
export type InviteStatus = "joined" | "played" | "rewarded" | "in_review";

/** One friend who signed up with the player's invite code. */
export interface InvitedFriend {
  username: string;
  joined_at: string;
  status: InviteStatus;
}

/**
 * The free invite code and its friends (`handlers.RewardHubInvite`). It never
 * earns a fee share; the premium code stays on /referral.
 */
export interface RewardHubInvite {
  code: string;
  /** What the inviter gets at the friend's first paid league. */
  inviter_xp: number;
  /** What the friend gets. */
  friend_xp: number;
  /** At most 200 rows, newest first. */
  friends: InvitedFriend[];
  /** Every friend, including the ones past the list's 200 rows. */
  friends_count: number;
}

/** GET /users/self/reward-hub (`handlers.RewardHubResponse`). */
export interface RewardHub {
  xp: number;
  /** The XP a free public league needs. */
  gate_xp: number;
  banned: boolean;
  bar: { completed: number; per: number; xp_per: number; next_at: number };
  quests: Quest[];
  invite: RewardHubInvite;
}

/** One XP ledger row (`handlers.XPHistoryRow`). */
export interface XPHistoryRow {
  id: string;
  source: "league" | "bar" | "quest" | "grant" | "invite";
  ref_id: string;
  xp: number;
  created_at: string;
  league_name: string | null;
  lp: number | null;
  multiplier: number | null;
  quest_title: string | null;
  /**
   * The ledger key of a quest level: the win count of a ladder level, 1 for
   * a one-time quest. Not an ordinal.
   */
  level: number | null;
}

/**
 * GET /users/self/xp-history. `earlier_xp` is the XP from before the ledger,
 * which has no rows (docs/DECISIONS.md, 2026-11-20, row 22).
 */
export interface XPHistoryPage {
  rows: XPHistoryRow[];
  earlier_xp: number;
  next_cursor: string | null;
}

/** POST /users/self/quests/:id/claim. `xp` is what the claim paid. */
export interface QuestClaimResponse {
  quest_id: string;
  xp: number;
}

/** `apimodels.StreakResponse` — also the body of a successful badge claim. */
export interface StreakStatus {
  current_streak: number;
  earned_badges: BadgeTier[];
  claimed_badge: BadgeTier | null;
  claimed_at: string | null;
}

/**
 * `apimodels.RefereeResponse` — the activity summary the "Your referred friends" table
 * shows.
 */
export interface Referee {
  privy_user_id: string;
  username: string;
  pfp_index: number;
  created_at: string;
  xp: number;
  leagues_played: number;
  /** Cents — same encoding as `User.total_volume`. */
  total_volume: number;
}

/** GET /referrals/me (inline gin.H in api/handlers/referral.go). */
export interface ReferralStatus {
  referral_code: string | null;
  is_influencer: boolean;
  referees_count: number;
  /** Atomic units as a decimal string. */
  pending_amount: string;
  pending_amount_decimal: string;
  /** Atomic units as a decimal string. */
  claimed_amount: string;
  claimed_amount_decimal: string;
  current_split_bps: number;
  last_claim_tx_hash: string | null;
  last_claim_at: string | null;
  /**
   * Referral balances the program holds on each Solana chain. Base balances
   * are read from the Gateway, so they are not listed here.
   */
  chains?: ReferralChainBalance[];
}

/** One Solana chain's referral balance for the caller's wallet. */
export interface ReferralChainBalance {
  chain: string;
  chain_name: string;
  deployment_id: string;
  encoding: "solana";
  wallet: string;
  /** Atomic units, decimal string. */
  claimable: string;
  /** The `claim_referral` instruction; present when `claimable` is above 0. */
  instruction?: SolanaInstruction;
}

/** `pkg/models.NotificationType`. */
export type NotificationType =
  | "league_completed"
  | "referral_signup"
  | "badge_promotion"
  | "badges_lost"
  | "league_published"
  | "streak_at_risk"
  | "match_won"
  | "match_lost"
  | "xp_awarded";

/**
 * `apimodels.NotificationResponse`. `payload` is `json.RawMessage` on the wire,
 * an opaque object discriminated by `type`. It is `unknown` rather than `any`
 * so consumers narrow it instead of trusting an unvalidated cast.
 */
export interface Notification {
  id: string;
  type: NotificationType;
  payload: unknown;
  created_at: string;
  read_at: string | null;
}

/**
 * One row of GET /notifications/push's `preferences` — `type` with the user's
 * setting already resolved against the default.
 *
 * The server sends every known type, so this list is the vocabulary: the
 * settings screen renders what it receives, and a type added on the server
 * grows a switch with no frontend change. `notificationTypeLabel` in
 * notifications.ts supplies the words and falls back for an unknown type.
 */
export interface NotificationPreference {
  type: NotificationType;
  push_enabled: boolean;
}

/**
 * GET /notifications/push (`apimodels.PushStatusResponse`) — the notification
 * settings screen's single read.
 *
 * `supported` is the deployment's answer, not the browser's: false means no
 * VAPID key is configured server-side, so there is nothing to subscribe to.
 * Whether this browser can receive push is a separate question the client
 * answers locally, and both must be true before a switch is worth showing.
 */
export interface PushStatus {
  supported: boolean;
  /** The browser's `applicationServerKey`. Empty when unsupported. */
  vapid_public_key: string;
  /** How many of this user's browsers are registered. */
  devices: number;
  preferences: NotificationPreference[];
}

/**
 * The body of POST /notifications/push/subscribe — the exact shape of the
 * browser's `PushSubscription.toJSON()`, so the client posts the object it
 * already holds instead of reshaping it.
 */
export interface PushSubscriptionPayload {
  endpoint: string;
  keys: {
    /** The browser's public key: an uncompressed P-256 point, base64url. */
    p256dh: string;
    /** A 16-byte shared secret, base64url. */
    auth: string;
  };
}

/** GET /pro/price (`proPriceResponse`). */
export interface ProPrice {
  /** Atomic units as a decimal string. */
  price: string;
  price_decimal: string;
  token_decimals: number;
}

/** POST /pro/purchase/init (`initProPurchaseResponse`). */
export interface ProPurchaseInit {
  /** Atomic units as a decimal string — must equal proPrice() exactly. */
  amount: string;
  gateway_address: string;
  token_address: string;
}

/** POST /pro/redeem (`redeemProCodeResponse`). */
export interface ProCodeRedeemed {
  /** The code in its stored form, `PRO-XXXXX-XXXXX`. */
  code: string;
  claimed_badge: BadgeTier | null;
  referral_code: string | null;
}

/**
 * POST /pro/purchase/init with a Solana `deployment_id`: the `buy_pro`
 * instruction the buyer signs. The event reader confirms the purchase, and
 * PRO is granted to the account on every chain.
 */
export interface SolanaProPurchaseInit {
  encoding: "solana";
  chain: string;
  deployment_id: string;
  /** Atomic units, decimal string: the program's current PRO price. */
  amount: string;
  instruction: SolanaInstruction;
}

/** POST /users/self/solana/withdraw (`apimodels.SolanaWithdrawRequest`). */
export interface SolanaWithdrawRequest {
  deployment_id: string;
  /** The base58 wallet the USDC leaves; one of the caller's wallets. */
  from: string;
  /** The base58 wallet the USDC goes to. */
  to: string;
  /** Atomic units, decimal string. */
  amount: string;
}

/**
 * POST /users/self/solana/deposit. `from` is a wallet the caller brought;
 * `to` is the caller's League.fun Solana wallet.
 */
export type SolanaDepositRequest = SolanaWithdrawRequest;

/** GET /auth/referral/verify (`apimodels.VerifyReferralCodeResponse`). */
export interface ReferralCodeCheck {
  valid: boolean;
  reason:
    | "invalid_referrer_code"
    | "unknown_referrer_code"
    | "self_referral"
    | "referrer_code_frozen"
    | null;
  referrer_username: string | null;
  /** The code's kind when valid. Only a premium code earns a fee share. */
  kind?: "premium" | "invite" | null;
}

/** POST /users/self/referrer response. */
export interface SetReferrerResponse {
  referrer_username: string;
}

/** POST /auth/register response (`apimodels.AuthResponse`). */
export interface AuthProfile {
  username: string;
}

/**
 * `pkg/gateway.SignedVoucher` — the EIP-712 voucher the backend signs so the
 * Gateway will accept an `applyLeague` call. Every field is signed over, so
 * every field must be forwarded to the contract VERBATIM or the digest check
 * reverts. uint256s arrive as base-10 strings.
 */
export interface SignedVoucher {
  caller: string;
  leagueId: string;
  functionSelector: string;
  nonce: string;
  deadline: number;
  /** Atomic units — the entry fee the contract will pull. "0" for free. */
  expectedValue: string;
  /** createLeague-only seed; always "0" on an applyLeague voucher. */
  initialPrizepool: string;
  referrer: string;
  referralBps: string;
  digest: string;
  signature: string;
}

/**
 * `apimodels.VoucherResponse` — the body of POST /leagues/:id/join and
 * POST /leagues/create. `league_id` is set only on the create path: the
 * pending league's UUID, which the voucher's `leagueId` field also encodes as
 * a base-10 big-int. The contract echoes it back as `voucherLeagueId` on the
 * `LeagueCreated` event and the indexer promotes the pending row with it, so
 * it is the correlation id of the whole flow.
 */
export interface VoucherResponse {
  voucher: SignedVoucher;
  league_id?: string;
  encoding?: undefined;
}

/**
 * `pkg/gateway.SignedVoucherV2` — the voucher of a Base Merkle league.
 * Every field is signed over and forwarded verbatim.
 */
export interface SignedVoucherV2 extends SignedVoucher {
  /** Unix seconds; "0" on a join voucher. */
  settlementEligibleAt: string;
}

/** The instruction a Solana voucher's Ed25519 verification runs. */
export interface SolanaVerification {
  program: string;
  /** base64. */
  data: string;
}

/**
 * `apimodels.SolanaVoucher` — a signed Ed25519 create or join authorization.
 * Keys are base58; `message` is base64. `verification` must be the
 * instruction immediately before the create or join.
 */
export interface SolanaVoucher {
  league: string;
  signer: string;
  message: string;
  signature: string;
  verification: SolanaVerification;
  /** Atomic units, decimal string. */
  amount: string;
  expires_at: number;
  /** Absent when the voucher carries no referrer. */
  referrer?: string;
  referral_bps: number;
  /** Create only. */
  uuid?: string;
}

/** A Base Merkle league voucher. */
export interface MerkleVoucherResponse {
  encoding: "evm";
  chain: string;
  deployment_id: string;
  voucher: SignedVoucherV2;
  league_id?: string;
}

/** A Solana league voucher, and the transaction that spends it. */
export interface SolanaVoucherResponse {
  encoding: "solana";
  chain: string;
  deployment_id: string;
  voucher: SolanaVoucher;
  league_id?: string;
  /** The verification and the create or join, built by the API. */
  transaction?: SolanaTransactionWire;
}

/**
 * The body of POST /leagues/:id/join and POST /leagues/create. A legacy Base
 * league returns `VoucherResponse`, with no `encoding`.
 */
export type LeagueVoucherResponse =
  | VoucherResponse
  | MerkleVoucherResponse
  | SolanaVoucherResponse;

/**
 * Where a chain action stands: `provisional` while a voucher may still land,
 * `final` once a finalized transaction records it, `failed` when the voucher
 * expired with no chain record.
 */
export type ChainActionState = "provisional" | "final" | "failed";

/**
 * GET /leagues/:id/x-follow. A free public league needs a follow of
 * League.fun on X. `status` is `pass` wherever the gate does not apply.
 */
export interface XFollowStatus {
  status:
    | "pass"
    | "x_not_linked"
    | "x_not_following"
    | "x_account_not_eligible"
    | "x_check_unavailable";
  /** The X account to follow, with no "@". */
  handle: string;
}

/** GET /leagues/:id/application. */
export interface LeagueApplication {
  state: ChainActionState;
  chain: string;
  chain_name: string;
  deployment_id: string;
  wallet_address: string;
  application_id: string;
  voucher_expires_at: string;
}

/**
 * One unclaimed leaf of a published prize or refund list. `proof` is 0x hex,
 * leaf to root.
 */
export interface ClaimItem {
  league_id: string;
  league_name: string;
  kind: "prize" | "refund";
  index: number;
  /** Atomic units, decimal string. */
  amount: string;
  proof: string[];
  /** EVM: the Gateway's league id, base-10. */
  contract_league_id?: string;
  /** Solana: the `claim_settlement` instruction. */
  instruction?: SolanaInstruction;
  /** Solana: the base58 claim page that records whether this leaf is paid. */
  claim_page?: string;
  /** The public list file the proof comes from; absent without a public store. */
  file_url?: string;
}

/** Everything one wallet is owed on one chain. */
export interface ClaimCard {
  chain: string;
  chain_name: string;
  deployment_id: string;
  encoding: "evm" | "solana";
  wallet: string;
  /** Atomic units, decimal string: the sum of `items`. */
  total: string;
  items: ClaimItem[];
}

/** GET /users/self/claims. */
export interface ClaimCards {
  cards: ClaimCard[];
}

/** POST /auth/register. */
export interface RegisterRequest {
  username: string;
  pfp_index: number;
  /** Optional unless the backend runs invite-gated. */
  referrer_code?: string;
}

/** POST /users/self — partial update; omitted keys stay unchanged. */
export interface UpdateSelfRequest {
  username?: string;
  pfp_index?: number;
  /** Explicit null clears the column; omitting leaves it alone. */
  status?: string | null;
  /** Name the player by `username` instead of the linked X handle. */
  prefers_username?: boolean;
}

/** POST /leagues/:id/join. */
export interface JoinLeagueRequest {
  captain: string;
  /** Exactly 4. */
  players: string[];
  /** 0 or exactly 3, depending on PRO / super_subs. */
  reserves?: string[];
  /** The coins to run Down; every other coin is Up. Omitted when the whole team is Up. */
  short_coins?: string[];
  wallet_address: string;
  /** Required for custom leagues, ignored for scheduled ones. */
  entry_code?: string;
}

/** POST /leagues/:id/teams/me/swap. */
export interface SwapTeamRequest {
  captain: string;
  players: string[];
  reserves?: string[];
}

/**
 * POST /leagues/create (`apimodels.CreateLeagueRequest`).
 *
 * Timestamps are ISO-8601 strings (Go binds `time.Time` from RFC3339).
 * `start_time` is not a field: the server derives it as `enrollment_end`, so a
 * league starts the instant enrollment closes. `entry_fee` is cents, as
 * everywhere else on the wire. `mode: "auto"` means the server fills the coin
 * pool from the top-200 list, and `coins` must then be omitted or empty.
 */
export interface CreateLeagueRequest {
  /** Max 25 characters — the server rejects longer names. */
  name: string;
  /** Must match ^[A-Z]{4}[0-9]{2}$ — the shareable join code. */
  entry_code: string;
  enrollment_start: string;
  enrollment_end: string;
  end_time: string;
  /** CENTS (2dp). 0 is a legitimate free league on the wire. */
  entry_fee: number;
  mode: "auto" | "manual";
  /** Only for mode "manual" (at least 10 CoinGecko ids). */
  coins?: string[];
  /** When true, every joiner must bring exactly 3 reserves. */
  super_subs?: boolean;
  /** One to 100 paid-place shares in basis points. Empty or absent uses the ladder. */
  fixed_prize_split_bps?: number[];
  /** A Solana deployment ID; omitted for the Base Gateway. */
  deployment_id?: string;
  wallet_address: string;
}

export interface Healthz {
  status: string;
}

/**
 * One member of the on-chain Solidity `Voucher` struct, as declared by
 * GET /gateway/config. `name` is the literal Solidity identifier (hence
 * camelCase inside an otherwise snake_case payload) and `type` the literal
 * Solidity type. Both are consumed verbatim as viem ABI component names and
 * types.
 */
export interface VoucherField {
  name: string;
  type: string;
}

/**
 * One coin's entry of `GET /coins/simple/price`, derived from `coin_snapshots`.
 *
 * Both 24h fields are ABSENT rather than zero when the snapshots to derive them
 * do not exist — a new listing has no 24h-old baseline and no history. A 0
 * change reads as a flat mover and would enter that coin into the 24h ranking;
 * an empty series would draw a flat line through a price that has moved.
 */
export interface CoinPriceEntry {
  usd: number;
  usd_24h_change?: number;
  /** Hourly closes over the last 24 hours, oldest first. At least 2 points. */
  usd_24h_series?: number[];
}

/** `GET /coins/simple/price`, keyed by coin id. An unknown id is absent. */
export type CoinPriceResponse = Record<string, CoinPriceEntry>;

/**
 * GET /gateway/config — the build-time facts the backend signs against.
 * Mirrors `apps/api/api/handlers/gateway_config.go`.
 *
 * `voucher_fields` is ordered and is the ABI tuple layout of the voucher that
 * backend build signs; `signature` is the last member of the Solidity struct,
 * not a sibling of it. `chain_id` is a bare number, safe to hand to viem.
 *
 * Nothing here encodes from this descriptor: `chain/abis.ts` compiles in one
 * layout (invariant 6). It is read to verify that the backend signs the layout
 * this build encodes, before gas is spent on a transaction the contract would
 * reject. See `chain/gatewayConfig.ts`.
 */
export interface GatewayConfigResponse {
  gateway_address: string;
  chain_id: number;
  voucher_version: string;
  voucher_fields: VoucherField[];
}

/** Whether this deployment offers card purchases, and in which environment. */
export interface CardConfig {
  enabled: boolean;
  isTestnet: boolean;
  /** Purchases for Solana wallets are on too. */
  solana: boolean;
}

/** Unvalidated wire shape. `createCardFlow` checks every field it reads. */
export interface CardPurchaseResponse {
  session: unknown;
  hostedUrl?: unknown;
  widget?: unknown;
}
