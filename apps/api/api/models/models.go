package models

import (
	"encoding/json"
	"time"

	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// SupportedCoin carries the CoinGecko id, which is the canonical coin key
// everywhere in the system, the display ticker symbol (btc, usdt), and
// CoinGecko's logo URL for the coin.
//
// Symbol and Image are the empty string on lookup failure, never null and never
// absent, so a caller checks one thing and falls back to the id and to a
// generated ticker circle. Image exists because the frontend's curated local
// icon set cannot cover new listings, which would otherwise render as a tinted
// circle forever.
type SupportedCoin struct {
	Id     models.CoinID `json:"id"`
	Symbol string        `json:"symbol"`
	Image  string        `json:"image"`
}

// LeagueListResponse is GET /leagues?coins=map. Each coin's metadata is sent
// once in Coins, and each league lists only coin ids. The array shape repeats
// about 200 coin objects in every league.
type LeagueListResponse struct {
	Leagues []LeagueListItem                `json:"leagues"`
	Coins   map[models.CoinID]CoinMetaEntry `json:"coins"`
}

// LeagueListItem is a LeagueResponse whose supported_coins are ids. The outer
// field shadows the embedded one in JSON.
type LeagueListItem struct {
	LeagueResponse
	SupportedCoins []models.CoinID `json:"supported_coins"`
}

type CoinMetaEntry struct {
	Symbol string `json:"symbol"`
	Image  string `json:"image"`
}

type LeagueResponse struct {
	Id              models.LeagueID `json:"id"`
	Name            string          `json:"name"`
	EntryCode       *string         `json:"entry_code"`
	EnrollmentStart time.Time       `json:"enrollment_start"`
	EnrollmentEnd   time.Time       `json:"enrollment_end"`
	StartTime       time.Time       `json:"start_time"`
	EndTime         time.Time       `json:"end_time"`
	EntryFee        uint            `json:"entry_fee"`
	SupportedCoins  []SupportedCoin `json:"supported_coins"`
	LeagueType      string          `json:"league_type"`
	// SponsorAmountUSDT is the sponsor-funded prizepool seed in payment-token
	// minor units (2-decimal cents scale, same as EntryFee). 0 means
	// unsponsored, and only scheduled leagues carry a non-zero value. It adds on
	// top of entry-fee contributions: on-chain prizepool = seed + contributions.
	SponsorAmountUSDT  uint  `json:"sponsor_amount_usdt"`
	SuperSubs          *bool `json:"super_subs"` // null for scheduled leagues, where the flag does not apply; true or false for custom leagues.
	WinnerShareBps     int   `json:"winner_share_bps"`
	FixedPrizeSplitBps []int `json:"fixed_prize_split_bps"`
	Joined             bool  `json:"joined"`
	// Revealed is true once the caller has opened this league's winners
	// reveal. The dashboard hides a revealed league on every device.
	Revealed         bool `json:"revealed"`
	ParticipantCount int  `json:"participant_count"`
	// PrizePool is the authoritative net on-chain prize pool in the payment
	// token's atomic units (decimal string), already net of the 5% owner fee:
	// the running sum of PlayerApplied.prizePoolContribution plus the sponsor
	// seed credited at league confirmation, reconciled from chain at startup.
	// "0"/"" means empty OR not-yet-backfilled: the client falls back to the
	// entry-fee estimate in that case, exactly as the leaderboard payout
	// preview does.
	PrizePool string `json:"prize_pool"`
	// Chain is the CAIP-2 key of the league's chain and ChainName its display
	// name.
	Chain        string `json:"chain"`
	ChainName    string `json:"chain_name"`
	DeploymentID string `json:"deployment_id"`
	// Settlement is "legacy" (Gateway.claim) or "merkle" (a published list);
	// null for a Base league whose mode no row records yet.
	Settlement *string `json:"settlement"`
	// CancelledAt is when the league's cancellation was read from its chain;
	// null for a league that was not cancelled.
	CancelledAt *time.Time           `json:"cancelled_at"`
	DiscordGate *DiscordGateResponse `json:"discord_gate"`
	Unlisted    bool                 `json:"unlisted"`
	// MinXP is the lifetime XP a player needs to enter; 0 is no XP gate. A free
	// public league serves at least FreeLeagueMinXP (handlers.leagueMinXP).
	MinXP int `json:"min_xp"`
}

type DiscordGateResponse struct {
	GuildName string   `json:"guild_name"`
	RoleNames []string `json:"role_names"`
	InviteURL *string  `json:"invite_url"`
}

type UserResponse struct {
	PrivyUserID  models.UserID     `json:"privy_user_id"`
	Username     string            `json:"username"`
	CreatedAt    time.Time         `json:"created_at"`
	UpdatedAt    time.Time         `json:"updated_at"`
	ClaimedBadge *models.BadgeTier `json:"claimed_badge"`
	ClaimedAt    *time.Time        `json:"claimed_at"`
	PfpIndex     int               `json:"pfp_index"`
	Status       *string           `json:"status"`
	// XHandle is the linked X handle, stored and emitted without the leading "@"
	// (docs/DECISIONS.md #61 A3). Null when the player has linked no X account.
	// Never identity — see models.User.XHandle. Null on another player's
	// profile when that player chose PrefersUsername.
	XHandle *string `json:"x_handle"`
	// PrefersUsername is true when the player chose to be named by Username
	// with an X account linked. The server withholds the handle from other
	// players in that case.
	PrefersUsername bool `json:"prefers_username"`
	// RankChange mirrors LeaderboardEntry.RankChange for the caller's own row, so
	// the profile draws the same arrow as the leaderboard (docs/DECISIONS.md #61
	// C1) without fetching the whole board. Null means unknown; render nothing.
	RankChange *int `json:"rank_change"`
	// OnboardedAt is when the first-run carousel was finished or skipped. Null means
	// it has never been shown (docs/DECISIONS.md #61 A1); the client reads it to
	// decide whether to open the carousel (core's `shouldShowOnboarding`).
	OnboardedAt *time.Time `json:"onboarded_at"`
	// TotalVolume is the sum of leagues.entry_fee (payment-token cents) across
	// every league the user has confirmed-joined. Computed per request.
	// entryFeeToTokenAmount converts at 1:1 with no exchange rate, so a
	// currency other than the payment token would break invariant 2.
	TotalVolume uint64 `json:"total_volume"`
	// GlobalRank is always present: zero-XP users sort to the bottom of the
	// leaderboard, with a privy_user_id ASC tiebreak. XP is the global
	// leaderboard currency — the lifetime, never-negative accumulator, distinct
	// from per-league LP, and mirrors LeaderboardEntry.xp. WinRate is null when
	// leagues_won + leagues_lost == 0. No `omitempty`: emit null, never omit.
	XP          float64  `json:"xp"`
	GlobalRank  int      `json:"global_rank"`
	LeaguesWon  int      `json:"leagues_won"`
	LeaguesLost int      `json:"leagues_lost"`
	WinRate     *float64 `json:"win_rate"`
	// WalletAddress is the caller's recorded wallet. It is set on the caller's
	// own profile only, and omitted from GET /users/:id, which is public.
	WalletAddress *string `json:"wallet_address,omitempty"`
	// LeagueWalletAddress is the caller's League.fun embedded wallet, where new
	// referral credit goes. Self only, like WalletAddress.
	LeagueWalletAddress *string `json:"league_wallet_address,omitempty"`
	// HasReferrer tells the profile whether to offer the referral code field.
	// Self only, like WalletAddress.
	HasReferrer *bool `json:"has_referrer,omitempty"`
	// Invited is true when the caller signed up with an invite code, and then
	// cannot add a referral code. Self only, like WalletAddress.
	Invited *bool `json:"invited,omitempty"`
}

// SetNoteResponse is returned by POST /admin/users/note. Note is "" when the
// write cleared it.
type SetNoteResponse struct {
	UserID   models.UserID `json:"user_id"`
	Username string        `json:"username"`
	Note     string        `json:"note"`
}

// RefereeResponse is one entry in GET /referrals/me/referees: a user who signed
// up with the caller's referral code. It carries public profile fields plus the
// activity summary the "Your friends" table shows — XP, a leagues-played count
// and total volume. Referral earnings and other sensitive columns stay out.
// No `omitempty`: emit fields, never omit.
type RefereeResponse struct {
	PrivyUserID models.UserID `json:"privy_user_id"`
	Username    string        `json:"username"`
	PfpIndex    int           `json:"pfp_index"`
	// CreatedAt is when the referee registered, which is when they used the
	// caller's code. The frontend renders it as "referred since".
	CreatedAt time.Time `json:"created_at"`
	// XP is the referee's own experience points (users.xp), the same source as
	// the global leaderboard.
	XP float64 `json:"xp"`
	// LeaguesPlayed is LeaguesWon + LeaguesLost. The users table tracks no
	// leagues_played column, so a league still in progress is not counted:
	// LeaguesWon and LeaguesLost increment only at resolution.
	LeaguesPlayed int `json:"leagues_played"`
	// TotalVolumeCents is the sum of leagues.entry_fee (payment-token cents)
	// across the referee's confirmed participations. See store.TotalVolume.
	TotalVolumeCents uint64 `json:"total_volume"`
}

// ReferralAdminRow is one user's row in the internal admin analytics view,
// served by GET /admin/referrals. The list returns every user, not only
// referrers, so operators can promote anyone; a user with no code has
// referral_code "" and zeroed referral stats. Every monetary field is emitted
// both as a payment-token atomic-units string and as a human-readable
// *_decimal string.
//
// FeesGenerated is the reconstructed gross owner-fee slice the referrer's
// referrals produced; it is approximate, an integer-floor artifact (see
// store.ReferrerStats). FeesAssigned = FeesPending + FeesClaimed.
// CurrentSplitBps and ReferralsToNextSplit derive live from pkg/referral, the
// single source of the tier ladder.
type ReferralAdminRow struct {
	// UserID is the target of the row actions; Username is display only.
	UserID       models.UserID `json:"user_id"`
	Username     string        `json:"username"`
	ReferralCode string        `json:"referral_code"`
	IsInfluencer bool          `json:"is_influencer"`
	// Note is the internal admin annotation on this referrer, "" when unset.
	// POST /admin/users/note writes it, and this is its only read path.
	Note                 string `json:"note"`
	RefereesCount        int    `json:"referees_count"`
	FeesGenerated        string `json:"fees_generated"`
	FeesGeneratedDecimal string `json:"fees_generated_decimal"`
	FeesAssigned         string `json:"fees_assigned"`
	FeesAssignedDecimal  string `json:"fees_assigned_decimal"`
	FeesPending          string `json:"fees_pending"`
	FeesPendingDecimal   string `json:"fees_pending_decimal"`
	FeesClaimed          string `json:"fees_claimed"`
	FeesClaimedDecimal   string `json:"fees_claimed_decimal"`
	CurrentSplitBps      int    `json:"current_split_bps"`
	ReferralsToNextSplit int    `json:"referrals_to_next_split"`
}

// ReferralAdminSummary is the platform-wide referral aggregate served by
// GET /admin/referrals/summary. Both fields are payment-token atomic strings
// with a *_decimal companion. TotalFeesGenerated is the reconstructed gross
// owner-fee slice; TotalPaidOutInSplits is the exact sum of referrer cuts.
type ReferralAdminSummary struct {
	MissingFeeCount             int64  `json:"missing_fee_count"`
	TotalFeesGenerated          string `json:"total_fees_generated"`
	TotalFeesGeneratedDecimal   string `json:"total_fees_generated_decimal"`
	TotalPaidOutInSplits        string `json:"total_paid_out_in_splits"`
	TotalPaidOutInSplitsDecimal string `json:"total_paid_out_in_splits_decimal"`
}

// VerifyReferralCodeResponse is returned by GET /auth/referral/verify. The
// frontend gates on Valid before it submits registration. When Valid is false,
// ReferrerUsername is null and Reason is one of invalid_referrer_code,
// unknown_referrer_code, self_referral or referrer_code_frozen — the same
// strings POST /auth/register returns. When Valid is true, Reason is null and
// ReferrerUsername carries the code owner's handle. No `omitempty`: emit null,
// never omit.
type VerifyReferralCodeResponse struct {
	Valid            bool    `json:"valid"`
	Reason           *string `json:"reason"`
	ReferrerUsername *string `json:"referrer_username"`
	// Kind is "premium" or "invite" when Valid, null otherwise. Only a
	// premium code earns a fee share.
	Kind *string `json:"kind"`
}

// SetInfluencerResponse is returned by POST /admin/users/influencer after a
// successful flag flip. ReferralCode is nullable because the flip itself can
// mint it: SetInfluencerFlag lazily creates a code when promoting.
type SetInfluencerResponse struct {
	UserID       models.UserID `json:"user_id"`
	Username     string        `json:"username"`
	IsInfluencer bool          `json:"is_influencer"`
	ReferralCode *string       `json:"referral_code"`
}

type JoinLeagueRequest struct {
	Captain  models.CoinID   `json:"captain" binding:"required"`
	Players  []models.CoinID `json:"players" binding:"required,len=4,dive,required"`
	Reserves []models.CoinID `json:"reserves"`
	// ShortCoins names the coins on this team the player bets DOWN on; the
	// rest are Up. Every entry must be on the team. A swap request has no such
	// field because a direction is fixed for the whole league (docs/DECISIONS.md (2026-09-06, a coin can go Up or Down)).
	ShortCoins    []models.CoinID `json:"short_coins"`
	WalletAddress string          `json:"wallet_address" binding:"required"`
	EntryCode     string          `json:"entry_code"`
}

type AuthResponse struct {
	Username string `json:"username"`
}

type CreateLeagueRequest struct {
	Name            string    `json:"name" binding:"required,max=25"`
	EntryCode       string    `json:"entry_code" binding:"required"`
	EnrollmentStart time.Time `json:"enrollment_start" binding:"required"`
	EnrollmentEnd   time.Time `json:"enrollment_end" binding:"required"`
	// StartTime is not a request field: the server derives start_time =
	// enrollment_end so a league begins the instant enrollment ends, with no
	// dead gap. The league response still carries start_time.
	EndTime time.Time `json:"end_time" binding:"required"`
	// EntryFee is *uint so a missing field is distinguishable from a present 0.
	// With binding:"required" on a plain uint, gin's validator reads 0 as the
	// zero value and therefore missing, which would reject a free league.
	EntryFee *uint           `json:"entry_fee" binding:"required"`
	Mode     string          `json:"mode" binding:"required,oneof=auto manual"`
	Coins    []models.CoinID `json:"coins"`
	// SuperSubs is optional. The pointer makes absent, null and false all read
	// as off. True requires exactly 3 reserves from every joiner; false or
	// omitted means no joiner may submit reserves, PRO players included.
	// Scheduled leagues are not created through this endpoint, so they are
	// unaffected.
	SuperSubs          *bool  `json:"super_subs"`
	FixedPrizeSplitBps []int  `json:"fixed_prize_split_bps"`
	WalletAddress      string `json:"wallet_address" binding:"required"`
	// DeploymentID names the deployment, and so the chain, the league is created
	// on. Absent is this server's Base deployment.
	DeploymentID *string `json:"deployment_id"`
	// DevLegacySettlement creates a Base league with the legacy createLeague, so
	// the local suites keep covering the legacy settle and claim paths that live
	// leagues still use. Honored only when dev.dev_api is on.
	DevLegacySettlement bool `json:"dev_legacy_settlement"`
}

type VoucherResponse struct {
	Voucher  interface{}      `json:"voucher"`
	LeagueID *models.LeagueID `json:"league_id,omitempty"`
	// Encoding names the voucher's wire format: "evm" for a VoucherV2, "solana"
	// for an Ed25519 voucher. It, Chain and DeploymentID are omitted only on a
	// legacy Gateway voucher.
	Encoding     string  `json:"encoding,omitempty"`
	Chain        string  `json:"chain,omitempty"`
	DeploymentID *string `json:"deployment_id,omitempty"`
	// Transaction is the Solana create or join transaction that carries the
	// voucher, for the wallet to sign.
	Transaction *SolanaTransactionRequest `json:"transaction,omitempty"`
}

// SolanaVoucher is a signed Ed25519 create or join authorization. Keys are
// base58; Message and Verification.Data are base64. The client sends
// Verification immediately before the create or join instruction.
type SolanaVoucher struct {
	League       string            `json:"league"`
	Signer       string            `json:"signer"`
	Message      string            `json:"message"`
	Signature    string            `json:"signature"`
	Verification SolanaInstruction `json:"verification"`
	Amount       string            `json:"amount"`
	ExpiresAt    int64             `json:"expires_at"`
	Referrer     string            `json:"referrer,omitempty"`
	ReferralBps  uint16            `json:"referral_bps"`
	UUID         string            `json:"uuid,omitempty"`
}

// SolanaInstruction is an instruction with no accounts.
type SolanaInstruction struct {
	Program string `json:"program"`
	Data    string `json:"data"`
}

// ChainActionState is where a chain action stands. Provisional: a voucher may
// still land. Final: a finalized transaction recorded it. Failed: the voucher
// expired with no chain record.
type ChainActionState string

const (
	ChainActionProvisional ChainActionState = "provisional"
	ChainActionFinal       ChainActionState = "final"
	ChainActionFailed      ChainActionState = "failed"
)

// LeagueApplicationResponse is GET /leagues/:league_id/application.
type LeagueApplicationResponse struct {
	State            ChainActionState `json:"state"`
	Chain            string           `json:"chain"`
	ChainName        string           `json:"chain_name"`
	DeploymentID     string           `json:"deployment_id"`
	WalletAddress    string           `json:"wallet_address"`
	ApplicationID    string           `json:"application_id"`
	VoucherExpiresAt time.Time        `json:"voucher_expires_at"`
}

type ApiMatchEnemy struct {
	Id       models.UserID   `json:"id"`
	Username string          `json:"username"`
	Captain  models.CoinID   `json:"captain"`
	Players  []models.CoinID `json:"players"`
	// PfpIndex is the opponent's chosen profile icon, so a match card shows who
	// you played rather than an initial. Both build paths already load the
	// opponent's users row for Username, so this adds no query. It mirrors
	// NextMatchOpponent.PfpIndex, so one opponent looks the same on the next
	// match card and in the history.
	PfpIndex int `json:"pfp_index"`
	// Score and Points are nil for an unresolved match: an unplayed 1v1 has no
	// score, not a zero score. The frontend renders "Result Pending" on null,
	// never "0.0%".
	Score  *float64 `json:"score"`
	Points *float32 `json:"points"`
	// ShortCoins is the opponent's Down set from the match row, filtered to the
	// starters and always the set for the lineup beside it. Never null — `[]`
	// when empty.
	ShortCoins []models.CoinID `json:"short_coins"`
}

type ApiMatch struct {
	Captain models.CoinID   `json:"captain"`
	Players []models.CoinID `json:"players"`
	// ShortCoins is this side's Down set, from the same match row as Captain
	// and Players, so it always describes them. Never null — `[]` when empty.
	ShortCoins []models.CoinID `json:"short_coins"`
	// Score and Points are nil for an unresolved match — see ApiMatchEnemy.Score.
	Score  *float64  `json:"score"`
	Points *float32  `json:"points"`
	Time   time.Time `json:"time"`

	// null if this is an automatic win
	Enemy *ApiMatchEnemy `json:"enemy"`
}

type TeamParticipationResponse struct {
	LeagueId models.LeagueID `json:"league_id" db:"league_id"`
	JoinedAt time.Time       `json:"joined_at" db:"joined_at"`
	Captain  models.CoinID   `json:"captain" db:"captain"`
	Players  []models.CoinID `json:"players" db:"players"`
	// Reserves is owner-only: HandleGetTeam fills it through visibleReserves
	// when the authenticated viewer is the team owner, and leaves it nil
	// otherwise so omitempty drops the key. The tag is load-bearing — emitting
	// `[]` for non-owners would leak the bench's existence through key-presence
	// asymmetry. packages/core mirrors this shape with reserves optional.
	Reserves []models.CoinID `json:"reserves,omitempty" db:"reserves"`
	// ShortCoins is the team's Down set. A non-owner viewer gets it filtered
	// to captain ∪ players, the same gate Reserves has, or it would name a
	// bench coin. Unlike Reserves it is never omitted: the starters' set is
	// public either way, so key presence leaks nothing.
	ShortCoins []models.CoinID `json:"short_coins"`
	Matches    []ApiMatch      `json:"matches"`
}

type SwapTeamRequest struct {
	Captain  models.CoinID   `json:"captain"`
	Players  []models.CoinID `json:"players" binding:"required,len=4,dive,required"`
	Reserves []models.CoinID `json:"reserves"`
}

type LeaderboardElem struct {
	Id       models.UserID `json:"id"`
	Username string        `json:"username"`
	// XHandle is the linked X handle without its "@", or null (docs/DECISIONS.md
	// #61 B3). Both branches of this endpoint already hydrate the full users row
	// for Username, so it costs no extra query, and without it one player shows an
	// X handle on the global board and a username inside a league. Core's
	// `displayIdentity` picks which to show, never a call site. See
	// docs/DECISIONS.md #61 B3.
	XHandle *string         `json:"x_handle"`
	Captain models.CoinID   `json:"captain"`
	Players []models.CoinID `json:"players"`
	// ShortCoins is the row's Down set, filtered to captain ∪ players before it
	// reaches buildLeaderboardElem. Never null — `[]` when empty.
	ShortCoins []models.CoinID `json:"short_coins"`
	// PfpIndex is the row's chosen profile icon. Both branches of this endpoint
	// already hydrate the full users row for Username, so this costs no extra
	// query and saves the client one GET /users/:id per row. Zero is a valid
	// index, so no omitempty.
	PfpIndex int `json:"pfp_index"`
	// Lp is the per-league LP. For an in-progress league it is what a
	// participant would earn if the league ended at request time
	// (LPEarnedFromLeague over current snapshots). For an ended league it is
	// the frozen lp_earned persisted at finalization. It is the pure signed
	// scalar: the badge LP-to-XP multiplier is not applied. Pre-start and
	// custom-league values collapse to 0 — see HandleLeaderboard.
	Lp   float64 `json:"lp"`
	Rank int     `json:"rank"`
	// *_usdt fields are denominated in the configured payment token. "USDT" is
	// historical; see models.LeagueReward.AmountUSDT.
	ExpectedPayoutUSDT        string `json:"expected_payout_usdt"`         // atomic-units decimal string
	ExpectedPayoutUSDTDecimal string `json:"expected_payout_usdt_decimal"` // human-readable decimal string
	// ClaimedBadge is the row's current badge tier (users.claimed_badge), nil
	// when none is claimed. Both branches of this endpoint already hydrate the
	// full users row through GetByPrivyIDs, so this costs no extra query.
	// Unlike Lp it is not gated on time before league end: it states whether
	// the player holds the badge now, the same fact the profile page shows.
	ClaimedBadge *models.BadgeTier `json:"claimed_badge"`
	// XP is what this league paid the player, read from the XP ledger. For an
	// ended league that is not finalized yet, it is the XP the finalization
	// will pay at the current LP. It is null for a live or custom league, and
	// for a league finalized before the ledger shipped: the client then
	// computes it from Lp and the badge.
	XP *float64 `json:"xp"`
	// XPMultiplier is the badge multiplier the league paid that XP at
	// (league_leaderboards.multiplier). It is set only when XP is set: older
	// rows store 1.0 whatever badge applied.
	XPMultiplier *float64 `json:"xp_multiplier"`
}

type LeaderboardResponse []LeaderboardElem

type RewardResponse struct {
	LeagueID          models.LeagueID `json:"league_id"`
	UserID            models.UserID   `json:"user_id"`
	WalletAddress     string          `json:"wallet_address"`
	AmountBps         int             `json:"amount_bps"`
	AmountUSDT        string          `json:"amount_usdt"`
	AmountUSDTDecimal string          `json:"amount_usdt_decimal"`
	Claimed           bool            `json:"claimed"`
	ClaimedAt         *time.Time      `json:"claimed_at"`
	ClaimedTxHash     *string         `json:"claimed_tx_hash"`
	// Chain is the CAIP-2 key of the chain that pays the row.
	Chain string `json:"chain,omitempty"`
	// Kind is "prize" or "refund".
	Kind string `json:"kind,omitempty"`
	// LeafIndex is the row's leaf in its settlement list; absent on a legacy row.
	LeafIndex *uint64 `json:"leaf_index,omitempty"`
}

// NextMatchOpponent is the opponent half of NextMatchResponse: the user the
// caller is matched against in their next pending round.
type NextMatchOpponent struct {
	UserID        models.UserID   `json:"user_id"`
	WalletAddress string          `json:"wallet_address"`
	PfpIndex      int             `json:"pfp_index"`
	Captain       models.CoinID   `json:"captain"`
	Players       []models.CoinID `json:"players"`
	// ShortCoins is the opponent's Down set from their match row, filtered to
	// the starters. Never null — `[]` when empty.
	ShortCoins []models.CoinID `json:"short_coins"`
}

// NextMatchResponse is the 200 body of GET /leagues/:league_id/next-match when
// the league has a pending round. No pending round answers 204 with an empty
// body.
type NextMatchResponse struct {
	RoundNumber int       `json:"round_number"`
	MatchTime   time.Time `json:"match_time"`
	// Bye is true when the round did not pair the caller. Opponent is then null.
	Bye      bool               `json:"bye"`
	Opponent *NextMatchOpponent `json:"opponent"`
}

// LeaderboardEntry is a single row of the global leaderboard.
//
// The row carries profile data rather than making the client fan out to
// GET /users/{id}: username, pfp_index and x_handle live on the same users row
// the ranking already scans, so they are three more columns in one SELECT
// instead of N extra requests. A row shows the X handle when the player links
// an X account, and the chosen username otherwise (docs/DECISIONS.md #61 B3).
type LeaderboardEntry struct {
	Rank        int           `json:"rank"`
	PrivyUserID models.UserID `json:"privy_user_id"`
	// Username is the player's chosen display name, the fallback identity that
	// most rows show. PfpIndex is their profile icon, so the row draws the same
	// face as the profile instead of a generated initial.
	Username string `json:"username"`
	PfpIndex int    `json:"pfp_index"`
	// XHandle is the linked X handle without its "@", or null. When present it
	// replaces the username on the row. The client owns that choice (core's
	// `displayIdentity`) so web and Expo cannot disagree.
	XHandle *string `json:"x_handle"`
	// RankChange is how many places this player moved up since the last daily
	// snapshot: previous_global_rank - rank. Positive is up, negative is down,
	// 0 is unchanged.
	//
	// Null means unknown: no snapshot exists for this account yet. The client
	// must render nothing for null (docs/DECISIONS.md #61 C1), never a flat
	// arrow, which would tell every
	// new player the same false thing.
	RankChange *int    `json:"rank_change"`
	XP         float64 `json:"xp"`
	// There is no `global_rank` field here. The frontend reads `rank` on a
	// leaderboard entry, which holds the same value that `global_rank` holds on
	// /users/{id}. WinRate is null when leagues_won + leagues_lost == 0.
	// No `omitempty`: emit null, never omit.
	LeaguesWon  int      `json:"leagues_won"`
	LeaguesLost int      `json:"leagues_lost"`
	WinRate     *float64 `json:"win_rate"`
	// BadgeBonus is the LP-to-XP multiplier for the user's claimed badge tier,
	// from pkg/badges.MultiplierFor: 1.0 no badge, 1.2 rookie, 1.4 expert,
	// 1.6 master, 2.0 pro. XPEarned = max(lp_earned, 0) * badge_bonus, so
	// negative LP clamps to 0 before the multiplier applies.
	BadgeBonus float64 `json:"badge_bonus"`
	XPEarned   float64 `json:"xp_earned"`
}

// GlobalLeaderboardResponse envelopes the paginated leaderboard slice with the
// total user count, zero-XP users included, so the client renders pagination
// controls without a second request.
type GlobalLeaderboardResponse struct {
	Total   int64              `json:"total"`
	Entries []LeaderboardEntry `json:"entries"`
}

// StreakResponse is the wire shape for GET /users/self/streak and for the
// success body of POST /users/self/badge/claim.
type StreakResponse struct {
	CurrentStreak int                `json:"current_streak"`
	EarnedBadges  []models.BadgeTier `json:"earned_badges"`
	ClaimedBadge  *models.BadgeTier  `json:"claimed_badge"`
	ClaimedAt     *time.Time         `json:"claimed_at"`
}

// ClaimBadgeRequest is POST /users/self/badge/claim's request body. The oneof
// binding tag rejects an unknown tier string as a 400 with a gin validation
// message.
type ClaimBadgeRequest struct {
	Tier models.BadgeTier `json:"tier" binding:"required,oneof=rookie expert master pro"`
}

// NotificationResponse is the wire shape for GET /notifications elements.
// Payload is emitted as a raw JSON object that the client's discriminated union
// narrows by `type`. json.RawMessage avoids an encode and decode hop through a
// string.
type NotificationResponse struct {
	ID        uuid.UUID               `json:"id"`
	Type      models.NotificationType `json:"type"`
	Payload   json.RawMessage         `json:"payload"`
	CreatedAt time.Time               `json:"created_at"`
	ReadAt    *time.Time              `json:"read_at"`
}

// PushSubscribeRequest mirrors the browser's PushSubscription.toJSON(), nesting
// as the Push API spells it, so the client posts the object it already holds
// rather than reshaping it.
//
// Endpoint is capped at 2048 characters: it is an attacker-suppliable string
// stored verbatim, and no real push service issues one longer.
type PushSubscribeRequest struct {
	Endpoint string           `json:"endpoint" binding:"required,url,max=2048"`
	Keys     PushSubscribeKey `json:"keys" binding:"required"`
}

// PushSubscribeKey is RFC 8291 keying material in unpadded base64url. These
// tags bound length only; the handler validates the material, because a p256dh
// of the right length can still not be a curve point. Rejecting at the door
// keeps a subscription row from being one nothing can send to.
type PushSubscribeKey struct {
	P256dh string `json:"p256dh" binding:"required,max=200"`
	Auth   string `json:"auth" binding:"required,max=48"`
}

// PushUnsubscribeRequest retires one browser. The endpoint alone identifies it:
// keys are irrelevant to a delete, and the row is scoped to the caller.
type PushUnsubscribeRequest struct {
	Endpoint string `json:"endpoint" binding:"required,url,max=2048"`
}

// NotificationPreferenceResponse is one row of GET /notifications/preferences:
// every known type, with the user's setting resolved against the default.
//
// The server sends the full list rather than only stored overrides so the
// settings screen carries no copy of the type vocabulary. Adding a notification
// type on the server makes its switch appear with no frontend change.
type NotificationPreferenceResponse struct {
	Type models.NotificationType `json:"type"`
	// PushEnabled is the resolved value: the stored override, or the default
	// (true) when the user has never touched this switch.
	PushEnabled bool `json:"push_enabled"`
}

// PushStatusResponse is GET /notifications/push, the settings screen's single
// read: whether the server can send push, the key a browser needs to subscribe,
// how many of this user's browsers are registered, and every per-type switch.
type PushStatusResponse struct {
	// Supported is false when the deployment has no VAPID key. The client hides
	// the whole push section rather than offering a switch that cannot work.
	Supported bool `json:"supported"`
	// VAPIDPublicKey is the browser's applicationServerKey. Empty when
	// unsupported.
	VAPIDPublicKey string `json:"vapid_public_key"`
	// Devices counts this user's registered browsers.
	Devices     int                              `json:"devices"`
	Preferences []NotificationPreferenceResponse `json:"preferences"`
}

// UpdateNotificationPreferenceRequest is one switch flip.
//
// PushEnabled is a pointer so a missing field is a 400 rather than a silent
// "off": gin's `required` reads a present-but-false bool as absent, which would
// make turning a switch off unexpressible.
type UpdateNotificationPreferenceRequest struct {
	Type        models.NotificationType `json:"type" binding:"required"`
	PushEnabled *bool                   `json:"push_enabled" binding:"required"`
}
