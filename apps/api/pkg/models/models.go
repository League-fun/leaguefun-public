package models

import (
	"encoding/binary"
	"strings"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
	"github.com/google/uuid"
)

type UserID = string
type LeagueID = uuid.UUID
type CoinID = string

// BadgeTier is the user-badge ladder. Maps 1:1 to the Postgres badge_tier enum
// (CREATE TYPE badge_tier AS ENUM ('rookie', 'expert', 'master', 'pro')).
// Defined as a named type (not an alias) so methods/validation tags can hang off it.
type BadgeTier string

const (
	BadgeTierRookie BadgeTier = "rookie"
	BadgeTierExpert BadgeTier = "expert"
	BadgeTierMaster BadgeTier = "master"
	BadgeTierPro    BadgeTier = "pro"
)

type User struct {
	// Map field to the specific DB column name
	PrivyUserID  UserID     `gorm:"column:privy_user_id;primaryKey"`
	Username     string     `gorm:"column:username;not null"`
	CreatedAt    time.Time  `gorm:"column:created_at;not null;default:CURRENT_TIMESTAMP"`
	UpdatedAt    time.Time  `gorm:"column:updated_at;not null;default:CURRENT_TIMESTAMP"`
	PfpIndex     int        `gorm:"column:pfp_index;type:integer;not null;default:0"`
	Status       *string    `gorm:"column:status"`
	ClaimedBadge *BadgeTier `gorm:"column:claimed_badge;type:badge_tier"`
	ClaimedAt    *time.Time `gorm:"column:claimed_at"`
	// BadgeSince is set only by a PRO grant over a held badge of a lower
	// tier. It holds the earlier badge's time, so the grant does not drop that
	// badge's XP multiplier, and ClaimedAt stays the time of the current tier
	// (docs/DECISIONS.md, 2026-11-27). Every other claim and every clear sets
	// it to NULL. Only the XP multiplier reads it, through
	// badges.MultiplierSince, which falls back to ClaimedAt.
	BadgeSince *time.Time `gorm:"column:badge_since"`
	// XHandle is the player's linked X (Twitter) handle, stored WITHOUT the
	// leading "@" — the display layer adds it, so the column holds one
	// canonical form and a search never has to strip a sigil.
	//
	// Nullable, and null is the norm: linking is optional and most players
	// never will. Written by HandleSyncXHandle from what Privy reports, never
	// from a client-supplied value.
	//
	// NOT identity. Identity is the DID (invariant 1). A handle can be
	// unlinked, re-linked to another account, or renamed on X — the same
	// reasons WalletAddress is a session attribute rather than a key.
	XHandle *string `gorm:"column:x_handle"`
	// PrefersUsername is the player's choice to be named by Username even with
	// an X account linked. True is the default: the handle is opt-in
	// (docs/DECISIONS.md, 2026-12-04). The store's create writes it
	// explicitly, because a Go zero value is false.
	PrefersUsername bool `gorm:"column:prefers_username;not null;default:true"`

	// PreviousGlobalRank is this user's global rank as of the last snapshot,
	// and RankSnapshotAt is when that snapshot was taken.
	//
	// TWO COLUMNS, NOT A HISTORY TABLE. The product needs one arrow — up,
	// down, or nothing — which is a single previous value, not a series. A
	// per-period rank table for every user would grow without bound to answer
	// a question nobody asked, and this repo has already rejected exactly that
	// shape once (see the wallet-resolution fields below: "an attempt-history
	// table was explicitly rejected as unbounded growth answering an unasked
	// question"). If a rank GRAPH is ever wanted, that is a different feature
	// with a different storage decision.
	//
	// Both are NULL for a user who has never been snapshotted — an account
	// created since the last run. That is not the same as "did not move", and
	// the UI must render no arrow rather than a flat one: a flat arrow for
	// "unknown" would tell every new player the same lie.
	PreviousGlobalRank *int       `gorm:"column:previous_global_rank"`
	RankSnapshotAt     *time.Time `gorm:"column:rank_snapshot_at"`
	// OnboardedAt is when this account finished (or skipped) the first-run
	// onboarding carousel (docs/DECISIONS.md #61 A1). NULL means it has never
	// been shown.
	//
	// A COLUMN rather than the localStorage latch every other one-shot prompt
	// in apps/web uses, because the scope is once per account, on the first
	// login, not per device (docs/DECISIONS.md) — a
	// player who signs in on their phone after seeing it on a laptop has been
	// onboarded, and clearing browser storage is not a reason to teach them
	// the game again.
	//
	// Write-once in practice: the completion endpoint stamps it only when it
	// is NULL, so a replay from the profile menu cannot rewind it and a
	// double-submit cannot move it.
	OnboardedAt *time.Time `gorm:"column:onboarded_at"`

	// XP is the global leaderboard currency: a monotonic lifetime
	// accumulator, never negative. Distinct from per-league LP
	// (LeagueLeaderboard.LpEarned), which can be negative.
	XP float64 `gorm:"column:xp;type:numeric(20,4);not null;default:0"`

	// XPBannedAt stops new XP while set. The player can still sign in, play
	// and claim prizes (docs/DECISIONS.md, 2026-11-20). XP missed during a ban
	// is not paid after the unban.
	XPBannedAt *time.Time `gorm:"column:xp_banned_at"`

	// WalletAddress is the user's canonical on-chain wallet.
	// Nullable: there is no wallet at registration (Privy JWT claims carry none);
	// it is populated on league join (HandleJoinLeague), where joinRequest.WalletAddress
	// is known, via UserRepo.SetWalletAddress. Stored normalized (lowercase, see
	// pkg/wallet.Normalize). Read at apply-voucher issuance to resolve the referrer's
	// on-chain address; when still NULL (older users), the
	// resolver falls back to the most-recent league_participants.wallet_address.
	WalletAddress *string `gorm:"column:wallet_address"`

	// LeagueWalletAddress is the user's League.fun embedded wallet (Privy, HD
	// index 0), lowercase. New referral credit goes here (docs/DECISIONS.md,
	// 2026-10-13); WalletAddress can be an external wallet. Fill-only, set the
	// first time the user is resolved as a referrer.
	LeagueWalletAddress *string `gorm:"column:league_wallet_address"`

	// Wallet-resolution attempt state. Current state only — one row per user, no history
	// table (an attempt-history table was explicitly rejected as unbounded growth
	// answering an unasked question). Persisted rather than in-memory so the count an
	// operator reads does not depend on how recently the API restarted, and so the
	// cooldown stays correct if the API is ever run with more than one replica.
	WalletResolutionAttempts int `gorm:"column:wallet_resolution_attempts;not null;default:0"`
	// WalletResolutionLastAttemptAt is NULL until the first attempt. Combined with
	// WalletResolutionAttempts it drives the backoff: the next attempt is due at
	// last_attempt_at + min(15m * 2^(attempts-1), 24h). There is no terminal state and
	// no give-up flag — every bucket is transient.
	WalletResolutionLastAttemptAt *time.Time `gorm:"column:wallet_resolution_last_attempt_at"`
	// WalletResolutionLastError stores a BUCKET CODE from the closed set in
	// pkg/walletresolve (never_attempted, no_embedded_wallet, privy_http_error,
	// privy_rate_limited, privy_unreachable, privy_decode_error, privy_unconfigured),
	// NEVER a raw error string or a Privy response body — a Privy error body can carry
	// the user's DID. NULL means never attempted.
	WalletResolutionLastError *string `gorm:"column:wallet_resolution_last_error"`

	// Referral program.
	ReferralCode   *string `gorm:"column:referral_code;uniqueIndex:idx_users_referral_code,where:referral_code IS NOT NULL"`
	ReferrerUserID *UserID `gorm:"column:referrer_user_id"`
	// InviteCode is the free Reward Hub invite code (pkg/referral
	// InviteCodeLength). It never earns a fee share. It is made on the first
	// Reward Hub read.
	InviteCode *string `gorm:"column:invite_code;uniqueIndex:idx_users_invite_code,where:invite_code IS NOT NULL"`
	// InvitedByUserID is the player whose invite code this player signed up
	// with. No fee path reads it, so an invite never pays a fee share, also
	// after the inviter gets PRO. users_one_signup_code refuses a row with
	// both this and ReferrerUserID (docs/DECISIONS.md, 2026-11-21).
	InvitedByUserID         *UserID    `gorm:"column:invited_by_user_id"`
	IsInfluencerReferrer    bool       `gorm:"column:is_influencer_referrer;not null;default:false"`
	ReferralEarningsPending int64      `gorm:"column:referral_earnings_pending;not null;default:0"`
	ReferralEarningsClaimed int64      `gorm:"column:referral_earnings_claimed;not null;default:0"`
	LastClaimTxHash         *string    `gorm:"column:last_claim_tx_hash"`
	LastClaimAt             *time.Time `gorm:"column:last_claim_at"`

	// Profile stats — denormalized counters maintained by FinalizeLeague (D-05, D-06).
	// Only scheduled leagues contribute; custom leagues are excluded (D-12).
	LeaguesWon  int `gorm:"column:leagues_won;type:integer;not null;default:0"`
	LeaguesLost int `gorm:"column:leagues_lost;type:integer;not null;default:0"`

	// Anchor for badge-transition emission.
	// MaybeEmitBadgeTransitions diffs EarnedTiers(this) vs EarnedTiers(current
	// streak); writes back current streak after emitting any deltas.
	LastNotifiedStreak int `gorm:"column:last_notified_streak;type:integer;not null;default:0"`

	// ProViaDev marks pro granted via the dev shortcut
	// (POST /dev/user/become_pro). Such users are EXEMPT from the scheduler's
	// eager wave-close demotion so frontend test fixtures stay pro and don't
	// pollute league data. A genuinely-EARNED pro has ProViaDev=false and IS
	// eligible for eager demotion. Set true in HandleDevBecomePro, false in
	// HandleDevRemovePro and on every real earned claim.
	ProViaDev bool `gorm:"column:pro_via_dev;not null;default:false"`

	// ProViaPurchase marks pro that was genuinely BOUGHT (scheduler/probought.go
	// awardPro, on a confirmed on-chain ProBought event). Like ProViaDev, such
	// users are EXEMPT from streak-based demotion — MaybeEmitBadgeTransitions
	// resets claimed_badge when a wave streak lapses, and that reset must not
	// touch a badge someone paid for. A genuinely-EARNED pro has
	// ProViaPurchase=false and IS subject to demotion. Set true only in
	// awardPro; false on every earned claim and in HandleDevBecomePro, so a
	// prior purchase can never leave an unrelated later claim wrongly exempt.
	ProViaPurchase bool `gorm:"column:pro_via_purchase;not null;default:false"`

	// Note is a free-form admin annotation attached to the user (internal, not
	// user-editable). Written/cleared only via the /admin surface
	// (POST /admin/users/note) and surfaced only on the admin referrers list
	// (GET /admin/referrals) — never on the public GET /users/:id. NOT NULL,
	// defaults to the empty string: "no note" is "" (never NULL).
	Note string `gorm:"column:note;not null;default:''"`
}

type League struct {
	ID              LeagueID  `gorm:"column:id;primaryKey;type:uuid;default:gen_random_uuid()"`
	Name            string    `gorm:"column:name;not null;uniqueIndex:leagues_name_key"`
	EntryCode       *string   `gorm:"column:entry_code"`
	CreatorUserID   *UserID   `gorm:"column:creator_user_id"`
	EnrollmentStart time.Time `gorm:"column:enrollment_start;not null"`
	EnrollmentEnd   time.Time `gorm:"column:enrollment_end;not null"`
	StartTime       time.Time `gorm:"column:start_time;not null"`
	EndTime         time.Time `gorm:"column:end_time;not null"`
	// EntryFee is the league entry fee in payment-token minor units (2-decimal
	// cents scale); the join voucher converts it 1:1 to the token's atomic units
	// (see HandleJoinLeague).
	EntryFee       uint                `gorm:"column:entry_fee;type:integer;not null"`
	SupportedCoins pgarray.StringArray `gorm:"column:supported_coins;type:text[];not null"`
	LeagueType     string              `gorm:"column:league_type;not null;default:'custom'"`
	// SponsorAmountUSDT is the boss-funded prizepool seed, in payment-token
	// minor units (2-decimal cents scale, same denomination as EntryFee). 0 =
	// unsponsored. > 0 only on scheduled leagues (a DB CHECK enforces
	// league_type='scheduled' OR sponsor_amount_usdt=0). It is independent of
	// EntryFee: a sponsored scheduled league keeps its entry fee AND gets this seed
	// on top, so on-chain prizepool = seed + Σ contributions. The scheduler binds
	// the atomic-unit conversion into voucher.initialPrizepool at createLeague; the
	// stored value is display/audit only ("USDT" suffix is historical — see
	// LeagueReward.AmountUSDT).
	SponsorAmountUSDT uint `gorm:"column:sponsor_amount_usdt;type:integer;not null;default:0"`
	// SponsorRequestedUSDT is what the schedule ASKED for, in the same scale.
	// SponsorAmountUSDT is what the treasury could actually cover, so a
	// shortfall is requested > applied — issue #160's whole subject. A league
	// that was never meant to carry a seed and one that was meant to and did
	// not were the same row before this column.
	SponsorRequestedUSDT uint `gorm:"column:sponsor_requested_usdt;type:integer;not null;default:0"`
	// SponsorSettledAt is when a non-zero seed actually landed. NULL with a
	// non-zero request is the alertable state.
	SponsorSettledAt *time.Time `gorm:"column:sponsor_settled_at"`
	// AnnounceAt is never set, and no announce reads it. Every league is
	// announced when enrollment opens (docs/DECISIONS.md, 2026-12-03). The
	// field keeps the column, so a new database matches production.
	AnnounceAt *time.Time `gorm:"column:announce_at"`
	// SuperSubs: custom-league flag chosen at creation. true →
	// all users must submit exactly 3 reserves on join. false → no user may
	// submit reserves (PRO included). Scheduled leagues ignore this flag;
	// they follow the badges.UserIsPro() gate.
	//
	// CUSTOM means entry-coded: the join path gates on `league.EntryCode != nil`
	// and nothing else reads this column. The admin panel therefore does not
	// offer it — a schedule and a one-off league are both `scheduled`, so a
	// toggle there set a column no join would ever consult (owner, 2026-09-12).
	// Restore the control only alongside the rule that makes it mean something.
	SuperSubs bool `gorm:"column:super_subs;not null;default:false"`

	// On-chain league ID assigned by the Gateway contract (nullable)
	ContractLeagueID *uint64 `gorm:"column:contract_league_id;uniqueIndex:leagues_contract_league_id_key,where:contract_league_id IS NOT NULL"`
	// DeploymentID names the deployment, and so the chain, that holds the
	// league, with NativeLeagueReference its ID there. The reference is NULL
	// only on a Base league the Gateway never assigned an ID.
	DeploymentID          string `gorm:"column:deployment_id;type:text;not null"`
	NativeLeagueReference []byte `gorm:"column:native_league_reference;type:bytea"`
	// SettlementMode is the Gateway mode a Base league was created in. NULL on
	// a Solana league and on a Base row nothing has classified.
	SettlementMode *uint8 `gorm:"column:settlement_mode;type:smallint"`
	// CancelledAt is when the scheduler read the chain's LeagueCancelled event.
	CancelledAt *time.Time `gorm:"column:cancelled_at"`

	// PrizePool is the net on-chain prize pool in the payment token's atomic
	// units (decimal string), already net of the 5% owner fee — the running sum
	// of PlayerApplied.prizePoolContribution, equal to getLeague().prizepool.
	// The scheduler maintains it (credited per confirmed application, reconciled
	// from chain at startup); the leaderboard payout preview reads it instead of
	// an eth_call. "0" means empty OR not-yet-backfilled — the preview falls back
	// to the entry-fee estimate in that case.
	PrizePool string `gorm:"column:prize_pool;not null;default:'0'"`

	// WaveID groups leagues created in the same scheduler batch (D-01).
	// NULL for non-scheduled leagues (user-created, etc.).
	WaveID *uuid.UUID `gorm:"column:wave_id;type:uuid"`

	// AnnouncedAt is when league_published was actually emitted for this
	// league — NOT when it was confirmed on-chain, which for a scheduled
	// league is typically hours EARLIER than EnrollmentStart (the wave
	// anchoring in scheduler's scheduleEnrollment). NULL means "not yet
	// announced": announcePublishedLeague claims a league by conditionally
	// setting this (WHERE announced_at IS NULL), so confirming and
	// announcing can happen at different times without a caller having to
	// track which leagues still need the deferred announce — the column
	// itself is that record.
	AnnouncedAt *time.Time `gorm:"column:announced_at"`

	// ScheduleJobID and ScheduledFireAt are the structural identity of a mint.
	// A partial UNIQUE over the pair is the second guard against the duplicate
	// wave of issue #217; scheduled_job_fires carries the first.
	ScheduleJobID   *uuid.UUID `gorm:"type:uuid;index"`
	ScheduledFireAt *time.Time

	// Hidden takes a league off the players' screens without deleting its row.
	// Deleting was the only tool an operator had, and it left on-chain leagues
	// 45, 46 and 47 with no row and therefore outside every guard.
	//
	// The field is negative on purpose. GORM writes a bool's zero value, and
	// two call sites build this struct without naming every field, so a
	// positive `Visible` would make a forgotten field hide the league from
	// everyone. The safe state has to be the zero value.
	//
	// Display only: it never affects scoring, resolution, distribution or a
	// claim. See docs/DECISIONS.md, 2026-09-10.
	Hidden bool `gorm:"not null;default:false"`

	// WinnerShareBps and PayoutAlphaBps are this league's prize shape: how
	// much of the leaderboard is paid, and how steeply. 0 for both means the
	// platform default (top 30%, alpha 0.65), which is every league minted
	// before the columns existed — so the zero value is the safe one.
	// distribution.Ladder is what reads them.
	WinnerShareBps int `gorm:"column:winner_share_bps;not null;default:0"`
	PayoutAlphaBps int `gorm:"column:payout_alpha_bps;not null;default:0"`
	// Empty preserves the platform ladder for preexisting rows.
	FixedPrizeSplitBps pgarray.IntArray `gorm:"column:fixed_prize_split_bps;type:integer[];not null;default:'{}'"`

	DiscordGuildID   *string             `gorm:"column:discord_guild_id"`
	DiscordGuildName *string             `gorm:"column:discord_guild_name"`
	DiscordRoleIDs   pgarray.StringArray `gorm:"column:discord_role_ids;type:text[];not null;default:'{}'"`
	DiscordRoleNames pgarray.StringArray `gorm:"column:discord_role_names;type:text[];not null;default:'{}'"`
	DiscordChannelID *string             `gorm:"column:discord_channel_id"`
	DiscordInviteURL *string             `gorm:"column:discord_invite_url"`
	Unlisted         bool                `gorm:"column:unlisted;not null;default:false"`
	// MinXP is the lifetime XP a player needs to enter. 0 is no XP gate.
	MinXP int `gorm:"column:min_xp;not null;default:0"`

	// RoundDurationNs is how often this league plays a round. 0 means the
	// scheduler's global matchmaking_interval, which is every league minted
	// before schedules owned their own cadence.
	//
	// Carried onto the league rather than read back off its schedule: the
	// matchmaker walks rounds from start_time, so a cadence edited mid-league
	// would move matches that have already been played.
	RoundDurationNs int64 `gorm:"column:round_duration_ns;not null;default:0"`
}

/* there's duplication between this struct and the League struct,
 * it could be avoided via composition but if we had a LeagueBase struct
 * then we couldn't do League{ Name: "..." }, we'd instead have to do
 * League{ LeagueBase{ Name: "..." } }, which is kind of horrible
 */
type PendingLeague struct {
	ID            LeagueID `gorm:"column:id;primaryKey;type:uuid;default:gen_random_uuid()"`
	Name          string   `gorm:"column:name;not null;uniqueIndex:pending_leagues_name_key"`
	EntryCode     *string  `gorm:"column:entry_code"`
	CreatorUserID *UserID  `gorm:"column:creator_user_id"`
	// CreatorWallet is the wallet a Solana create voucher names, and the only
	// one a replay signs for. NULL on a Base pending league.
	CreatorWallet   *string   `gorm:"column:creator_wallet;type:text"`
	EnrollmentStart time.Time `gorm:"column:enrollment_start;not null"`
	EnrollmentEnd   time.Time `gorm:"column:enrollment_end;not null"`
	StartTime       time.Time `gorm:"column:start_time;not null"`
	EndTime         time.Time `gorm:"column:end_time;not null"`
	// EntryFee is the league entry fee in payment-token minor units (2-decimal
	// cents scale); the join voucher converts it 1:1 to the token's atomic units
	// (see HandleJoinLeague).
	EntryFee       uint                `gorm:"column:entry_fee;type:integer;not null"`
	SupportedCoins pgarray.StringArray `gorm:"column:supported_coins;type:text[];not null"`
	LeagueType     string              `gorm:"column:league_type;not null;default:'custom'"`
	// SponsorAmountUSDT mirrors League.SponsorAmountUSDT; survives the
	// pending → confirmed transition (see ToLeague). Set by the scheduler on
	// sponsored scheduled leagues; 0 elsewhere.
	SponsorAmountUSDT uint `gorm:"column:sponsor_amount_usdt;type:integer;not null;default:0"`
	// SponsorRequestedUSDT is what the schedule ASKED for, in the same scale.
	// SponsorAmountUSDT is what the treasury could actually cover, so a
	// shortfall is requested > applied — issue #160's whole subject. A league
	// that was never meant to carry a seed and one that was meant to and did
	// not were the same row before this column.
	SponsorRequestedUSDT uint `gorm:"column:sponsor_requested_usdt;type:integer;not null;default:0"`
	// SponsorSettledAt is when a non-zero seed actually landed. NULL with a
	// non-zero request is the alertable state.
	SponsorSettledAt *time.Time `gorm:"column:sponsor_settled_at"`
	// AnnounceAt is never set, and no announce reads it. Every league is
	// announced when enrollment opens (docs/DECISIONS.md, 2026-12-03). The
	// field keeps the column, so a new database matches production.
	AnnounceAt *time.Time `gorm:"column:announce_at"`
	// SuperSubs mirrors League.SuperSubs; survives the pending → confirmed transition.
	SuperSubs bool      `gorm:"column:super_subs;not null;default:false"`
	CreatedAt time.Time `gorm:"column:created_at;not null;default:CURRENT_TIMESTAMP"`
	// VoucherSignedAt is when the server last signed a Base create voucher for
	// this league. The cleanup keys on it, not on CreatedAt: a replay re-signs
	// with a fresh deadline. It is not copied to the confirmed league.
	VoucherSignedAt time.Time `gorm:"column:voucher_signed_at;not null;default:CURRENT_TIMESTAMP"`
	// DeploymentID and NativeLeagueReference mirror the confirmed league fields.
	// A Base pending league has its deployment from create and its reference
	// only once the chain assigns the league ID.
	DeploymentID          *string `gorm:"column:deployment_id;type:text"`
	NativeLeagueReference []byte  `gorm:"column:native_league_reference;type:bytea"`
	// SettlementMode mirrors League's; a Base pending league takes it at create.
	SettlementMode *uint8 `gorm:"column:settlement_mode;type:smallint"`

	// WaveID mirrors League.WaveID; survives the pending → confirmed transition (D-01).
	WaveID *uuid.UUID `gorm:"column:wave_id;type:uuid"`

	// ScheduleJobID and ScheduledFireAt are the structural identity of a mint.
	// A partial UNIQUE over the pair is the second guard against the duplicate
	// wave of issue #217; scheduled_job_fires carries the first.
	ScheduleJobID   *uuid.UUID `gorm:"type:uuid;index"`
	ScheduledFireAt *time.Time

	// Hidden takes a league off the players' screens without deleting its row.
	// Deleting was the only tool an operator had, and it left on-chain leagues
	// 45, 46 and 47 with no row and therefore outside every guard.
	//
	// The field is negative on purpose. GORM writes a bool's zero value, and
	// two call sites build this struct without naming every field, so a
	// positive `Visible` would make a forgotten field hide the league from
	// everyone. The safe state has to be the zero value.
	//
	// Display only: it never affects scoring, resolution, distribution or a
	// claim. See docs/DECISIONS.md, 2026-09-10.
	Hidden bool `gorm:"not null;default:false"`

	// WinnerShareBps and PayoutAlphaBps mirror League's; they survive the
	// pending → confirmed transition (ToLeague).
	WinnerShareBps     int                 `gorm:"column:winner_share_bps;not null;default:0"`
	PayoutAlphaBps     int                 `gorm:"column:payout_alpha_bps;not null;default:0"`
	FixedPrizeSplitBps pgarray.IntArray    `gorm:"column:fixed_prize_split_bps;type:integer[];not null;default:'{}'"`
	DiscordGuildID     *string             `gorm:"column:discord_guild_id"`
	DiscordGuildName   *string             `gorm:"column:discord_guild_name"`
	DiscordRoleIDs     pgarray.StringArray `gorm:"column:discord_role_ids;type:text[];not null;default:'{}'"`
	DiscordRoleNames   pgarray.StringArray `gorm:"column:discord_role_names;type:text[];not null;default:'{}'"`
	DiscordChannelID   *string             `gorm:"column:discord_channel_id"`
	DiscordInviteURL   *string             `gorm:"column:discord_invite_url"`
	Unlisted           bool                `gorm:"column:unlisted;not null;default:false"`
	MinXP              int                 `gorm:"column:min_xp;not null;default:0"`
	// RoundDurationNs mirrors League's; it survives the same transition.
	RoundDurationNs int64 `gorm:"column:round_duration_ns;not null;default:0"`
}

// ToLeague builds the confirmed League row this pending league promotes into,
// stamping the on-chain contract id the Gateway assigned. It is the SINGLE place
// the pending → confirmed field mapping lives: when a column is added to BOTH
// League and PendingLeague, it must be added here too — a forgotten field silently
// drops data on confirmation. Fields that exist only on League (PrizePool —
// maintained by the scheduler after confirmation) keep their zero value, which gorm
// omits so the column DEFAULT applies.
//
// deploymentID names the EVM deployment that assigned contractLeagueID. A pending
// row that already carries its deployment keeps it; otherwise the league is
// attributed to deploymentID. An EVM league takes the contract ID as its native
// reference. A Solana league has no contract ID: its pending row carries its
// deployment and League account address.
func (p PendingLeague) ToLeague(contractLeagueID *uint64, deploymentID *string) League {
	var cid *uint64
	if contractLeagueID != nil {
		value := *contractLeagueID
		cid = &value
	}
	deployment, reference := "", append([]byte(nil), p.NativeLeagueReference...)
	if p.DeploymentID != nil {
		deployment = *p.DeploymentID
	} else if deploymentID != nil && cid != nil {
		deployment = *deploymentID
	}
	if deployment != "" && reference == nil && cid != nil {
		reference = EVMLeagueReference(*cid)
	}
	return League{
		ID:                    p.ID,
		Name:                  p.Name,
		EntryCode:             p.EntryCode,
		CreatorUserID:         p.CreatorUserID,
		EnrollmentStart:       p.EnrollmentStart,
		EnrollmentEnd:         p.EnrollmentEnd,
		StartTime:             p.StartTime,
		EndTime:               p.EndTime,
		EntryFee:              p.EntryFee,
		SupportedCoins:        p.SupportedCoins,
		LeagueType:            p.LeagueType,
		SponsorAmountUSDT:     p.SponsorAmountUSDT,
		SponsorRequestedUSDT:  p.SponsorRequestedUSDT,
		SponsorSettledAt:      p.SponsorSettledAt,
		AnnounceAt:            p.AnnounceAt,
		SuperSubs:             p.SuperSubs,
		ContractLeagueID:      cid,
		DeploymentID:          deployment,
		NativeLeagueReference: reference,
		SettlementMode:        p.SettlementMode,
		WaveID:                p.WaveID,
		ScheduleJobID:         p.ScheduleJobID,
		ScheduledFireAt:       p.ScheduledFireAt,
		Hidden:                p.Hidden,
		WinnerShareBps:        p.WinnerShareBps,
		PayoutAlphaBps:        p.PayoutAlphaBps,
		FixedPrizeSplitBps:    append(pgarray.IntArray(nil), p.FixedPrizeSplitBps...),
		DiscordGuildID:        p.DiscordGuildID,
		DiscordGuildName:      p.DiscordGuildName,
		DiscordRoleIDs:        append(pgarray.StringArray{}, p.DiscordRoleIDs...),
		DiscordRoleNames:      append(pgarray.StringArray{}, p.DiscordRoleNames...),
		DiscordChannelID:      p.DiscordChannelID,
		DiscordInviteURL:      p.DiscordInviteURL,
		Unlisted:              p.Unlisted,
		MinXP:                 p.MinXP,
		RoundDurationNs:       p.RoundDurationNs,
	}
}

// Settlement modes, numbered as IGateway.SettlementMode.
const (
	SettlementModeLegacy uint8 = 0
	SettlementModeMerkle uint8 = 1
)

// EVMLeagueReference is the 32-byte big-endian native reference of an EVM
// league ID, the value leagues.native_league_reference holds for Base.
func EVMLeagueReference(contractLeagueID uint64) []byte {
	reference := make([]byte, 32)
	binary.BigEndian.PutUint64(reference[24:], contractLeagueID)
	return reference
}

type LeagueParticipant struct {
	LeagueID       LeagueID            `gorm:"column:league_id;type:uuid;primaryKey;uniqueIndex:idx_league_participants_discord_user,priority:1,where:discord_user_id IS NOT NULL"`
	UserID         UserID              `gorm:"column:user_id;primaryKey"`
	JoinedAt       time.Time           `gorm:"column:joined_at;not null;default:CURRENT_TIMESTAMP"`
	Captain        CoinID              `gorm:"column:captain;not null"`
	Players        pgarray.StringArray `gorm:"column:players;type:text[4];not null"`
	Reserves       pgarray.StringArray `gorm:"column:reserves;type:text[3]"`
	WalletAddress  string              `gorm:"column:wallet_address;not null"`
	SwapEvents     string              `gorm:"column:swap_events;type:jsonb;not null;default:'[]'"`
	ScoringVersion int16               `gorm:"column:scoring_version;not null;default:1"`
	// ShortCoins names the coins the player bets DOWN on; see short_coins.go.
	ShortCoins pgarray.StringArray `gorm:"column:short_coins;type:text[];not null;default:'{}'"`
	// RevealedAt is when the player first opened the league's winners reveal.
	// A column rather than browser storage, so the dashboard hides the league
	// on every device (docs/DECISIONS.md, 2026-09-14).
	RevealedAt    *time.Time `gorm:"column:revealed_at"`
	DiscordUserID *string    `gorm:"column:discord_user_id;uniqueIndex:idx_league_participants_discord_user,priority:2,where:discord_user_id IS NOT NULL"`
}

func (LeagueParticipant) TableName() string {
	return "league_participants"
}

// SwapEvent records a single per-slot transition in a participation's
// active set (Captain ∪ Players). Persisted as part of the JSONB
// swap_events array on league_participants; consumed by V2 calculateScore
// in scheduler/matchmaker.go. Insertion happens in HandleSwapTeam atomically
// with the team-update.
//
// Each event captures BOTH halves of a slot transition:
//
//   - the OUTGOING coin (the one leaving this slot) and the price at which
//     its prior segment closes — used by V2 to score the prior segment as
//     (OutgoingClosePrice - <segment_start_price_for_outgoing>) / <segment_start_price_for_outgoing>.
//
//   - the INCOMING coin (the one entering this slot) and the price at which
//     its new segment opens — used by V2 as the segment-start baseline.
//
// Both are needed: the outgoing segment scores as
// (P_swap - baseline_at_segment_start) / baseline_at_segment_start and is
// baked into the slot it occupied, and the replacement coin starts a new
// segment with baseline = P_swap_for_new_coin. Carrying both in the event
// makes V2 self-contained — no extra snapshot lookups beyond baseline+current.
//
// Slot encoding matches the participation's current shape:
//
//	"captain"    — Captain slot
//	"players[0]" .. "players[3]" — Players slot index
//
// (Reserves slots do not accumulate score and are never recorded here.)
type SwapEvent struct {
	Slot                  string    `json:"slot"`                    // "captain" | "players[0..3]"
	IncomingCoinID        CoinID    `json:"incoming_coin"`           // coin entering this slot at OccurredAt
	IncomingBaselinePrice float64   `json:"incoming_baseline_price"` // CoinSnapshot for IncomingCoinID at OccurredAt
	OutgoingCoinID        CoinID    `json:"outgoing_coin"`           // coin leaving this slot at OccurredAt
	OutgoingClosePrice    float64   `json:"outgoing_close_price"`    // CoinSnapshot for OutgoingCoinID at OccurredAt
	OccurredAt            time.Time `json:"occurred_at"`             // swap-request timestamp (single value per coordinated swap)
}

type PendingLeagueParticipant struct {
	LeagueID  LeagueID  `gorm:"column:league_id;type:uuid;primaryKey;uniqueIndex:idx_pending_league_participants_discord_user,priority:1,where:discord_user_id IS NOT NULL"`
	UserID    UserID    `gorm:"column:user_id;primaryKey"`
	CreatedAt time.Time `gorm:"column:created_at;not null;default:CURRENT_TIMESTAMP"`
	// VoucherSignedAt is when the server last signed a Base voucher for this
	// team. The cleanup keys on it, not on CreatedAt: a replay re-signs with a
	// fresh deadline, and CreatedAt stays the first intent that the ambiguous
	// PlayerApplied tie-break reads.
	VoucherSignedAt time.Time           `gorm:"column:voucher_signed_at;not null;default:CURRENT_TIMESTAMP"`
	Captain         CoinID              `gorm:"column:captain;not null"`
	Players         pgarray.StringArray `gorm:"column:players;type:text[4];not null"`
	Reserves        pgarray.StringArray `gorm:"column:reserves;type:text[3]"`
	WalletAddress   string              `gorm:"column:wallet_address;not null"`
	DiscordUserID   *string             `gorm:"column:discord_user_id;uniqueIndex:idx_pending_league_participants_discord_user,priority:2,where:discord_user_id IS NOT NULL"`
	// ShortCoins is the set chosen at draft time; promotePlayerApplied copies
	// it onto the confirmed row unchanged.
	ShortCoins pgarray.StringArray `gorm:"column:short_coins;type:text[];not null;default:'{}'"`
}

func (PendingLeagueParticipant) TableName() string {
	return "pending_league_participants"
}

type DiscordPost struct {
	LeagueID  LeagueID  `gorm:"column:league_id;type:uuid;primaryKey"`
	Kind      string    `gorm:"column:kind;primaryKey"`
	Round     int       `gorm:"column:round;primaryKey"`
	MessageID *string   `gorm:"column:message_id"`
	CreatedAt time.Time `gorm:"column:created_at;not null;default:CURRENT_TIMESTAMP"`
}

func (DiscordPost) TableName() string { return "discord_posts" }

type CoinSnapshot struct {
	Time      time.Time `gorm:"column:time;primaryKey" json:"time"`
	CoinID    CoinID    `gorm:"column:coin_id;primaryKey" json:"coin"`
	CoinValue float64   `gorm:"column:coin_value;type:double precision;not null" json:"value"`
}

type Match struct {
	ID             uuid.UUID `gorm:"column:id;primaryKey;type:uuid;default:gen_random_uuid()"`
	LeagueID       LeagueID  `gorm:"column:league_id;type:uuid;not null"`
	RoundNumber    int       `gorm:"column:round_number;type:integer;not null"`
	MatchTime      time.Time `gorm:"column:match_time;not null;default:CURRENT_TIMESTAMP"`
	IsAutomaticWin *bool     `gorm:"column:is_automatic_win"`
}

type MatchParticipant struct {
	MatchID     uuid.UUID           `gorm:"column:match_id;type:uuid;primaryKey"`
	UserID      UserID              `gorm:"column:user_id;primaryKey"`
	LeagueID    LeagueID            `gorm:"column:league_id;type:uuid;not null"`
	RoundNumber int                 `gorm:"column:round_number;type:integer;not null"`
	Captain     CoinID              `gorm:"column:captain;not null"`
	Players     pgarray.StringArray `gorm:"column:players;type:text[4];not null"`
	Score       *float64            `gorm:"column:score;type:double precision"`
	Points      *float32            `gorm:"column:points;type:real"`
	// ShortCoins is the starter part of the set. It is written at pairing and
	// rewritten with the lineup by every later writer — a swap through
	// UpdateTeamAtomic, and resolution through UpdateResolution — so it always
	// describes the captain and players beside it. It is what resolveRound
	// scores the side with when the league no longer lists the player.
	ShortCoins pgarray.StringArray `gorm:"column:short_coins;type:text[];not null;default:'{}'"`
}

type LeagueLeaderboard struct {
	ID            uuid.UUID `gorm:"column:id;primaryKey;type:uuid;default:gen_random_uuid()"`
	LeagueID      LeagueID  `gorm:"column:league_id;type:uuid;not null"`
	UserID        UserID    `gorm:"column:user_id;not null"`
	WalletAddress string    `gorm:"column:wallet_address;not null"`
	Rank          int       `gorm:"column:rank;type:integer;not null"`
	TotalPoints   float32   `gorm:"column:total_points;type:real;not null"`
	LpEarned      float64   `gorm:"column:lp_earned;type:numeric(20,4);not null;default:0"`
	CreatedAt     time.Time `gorm:"column:created_at;not null;default:CURRENT_TIMESTAMP"`

	// Multiplier is the badge LP-to-XP multiplier the player held at the
	// league's end (1.0 with no eligible badge). The scheduler sets it, and
	// FinalizeLeague pays XP = max(LpEarned, 0) * Multiplier. It is never baked
	// into LpEarned. Rows written before it was stored read 1.0.
	Multiplier float64 `gorm:"column:multiplier;type:numeric(6,4);not null;default:1"`
}

func (LeagueLeaderboard) TableName() string {
	return "league_leaderboards"
}

type LeagueReward struct {
	ID            uuid.UUID `gorm:"column:id;primaryKey;type:uuid;default:gen_random_uuid()"`
	LeagueID      LeagueID  `gorm:"column:league_id;type:uuid;not null"`
	UserID        UserID    `gorm:"column:user_id;not null"`
	WalletAddress string    `gorm:"column:wallet_address;not null"`
	AmountBps     int       `gorm:"column:amount_bps;type:integer;not null"`
	// AmountUSDT is the prize amount in the smallest unit of the configured
	// ERC-20 payment token. NOTE: the "USDT" in this (and every other *_usdt
	// field / column / json tag across the codebase) is HISTORICAL — it names
	// the production asset, not a hard dependency. The contract is token-agnostic
	// (Gateway.sol's _paymentToken, resolved at boot via PaymentToken(); decimals
	// come from cfg.TokenDecimals), so if the payment token ever changes, these
	// names stay but the denomination follows the contract. This is the canonical
	// note for the whole *_usdt convention; other sites just point here.
	AmountUSDT    string     `gorm:"column:amount_usdt;type:numeric(78,0);not null"`
	Claimed       bool       `gorm:"column:claimed;not null;default:false"`
	ClaimedAt     *time.Time `gorm:"column:claimed_at"`
	ClaimedTxHash *string    `gorm:"column:claimed_tx_hash"`
	// BlockNumber is the block at which the PrizeDistributed event that
	// produced this row was emitted. Nullable: older rows have NULL and are
	// treated as "always include" by the SumUnclaimedByWallet block filter.
	BlockNumber *uint64 `gorm:"column:block_number"`
	// GatewayAddress is the LOWERCASED hex address of the Gateway proxy that
	// emitted the PrizeDistributed event this row was derived from.
	//
	// Why it exists: `_claimables` lives in the proxy's storage, so swapping the
	// Gateway proxy resets every on-chain claimable to zero while the DB keeps
	// its (still substantively correct) debt rows. Without a per-row proxy
	// identity, the periodic claimable reconcile (scheduler/prizepool.go) compares
	// pre-swap debt against a brand-new empty mapping and emits a per-wallet
	// money-correctness ERROR forever — drowning the one alarm that guards real
	// funds. With it, pre-swap rows are partitioned into a single aggregate WARN
	// and same-proxy drift stays loud.
	//
	// Nullable. cmd/migrate/post_migrate.sql stamps a NULL row whose league is
	// on the configured Base deployment, so NULL survives only on a league of an
	// older deployment. Such a row is stranded when the operator has declared a
	// proxy lineage via contract.previous_gateway_addresses, and compared against
	// chain when no lineage is declared.
	GatewayAddress *string   `gorm:"column:gateway_address"`
	CreatedAt      time.Time `gorm:"column:created_at;not null;default:CURRENT_TIMESTAMP"`
}

func (LeagueReward) TableName() string {
	return "league_rewards"
}

// ReferralCredit is one immutable row in referral_credits. A Base credit is one
// per (league_id, referee_user_id); a Solana credit is one per payment event,
// because a Solana referee can pay into one league more than once. AmountUSDT is BIGINT-sized
// smallest-units (int64 over the NUMERIC(78,0) string shape used elsewhere, because
// referral magnitudes are bounded-by-design). That bound is ENFORCED at the mirror
// boundary: the scheduler's handleReferralAccrued/handleReferralClaimed skip (never
// clamp) any on-chain amount exceeding int64 and leave the event repairable, so no
// truncated value is ever written here. If the payment token ever moves to >6
// decimals the int64 mirror becomes too small (≈9.22 tokens at 18 decimals) and this
// column must migrate to the NUMERIC(78,0) decimal-string shape — the guard makes
// that failure loud rather than silent. SplitBps is frozen at attribution time;
// historical credits never reprice. GrossFee is the exact PlayerApplied fee less its prize contribution.
// NULL means the historical credit still needs receipt recovery.
type ReferralCredit struct {
	GrossFee       *int64    `gorm:"column:gross_fee"`
	ID             uuid.UUID `gorm:"column:id;primaryKey;type:uuid;default:gen_random_uuid()"`
	LeagueID       LeagueID  `gorm:"column:league_id;type:uuid;not null"`
	RefereeUserID  UserID    `gorm:"column:referee_user_id;not null"`
	ReferrerUserID UserID    `gorm:"column:referrer_user_id;not null"`
	AmountUSDT     int64     `gorm:"column:amount_usdt;not null"`
	SplitBps       int       `gorm:"column:split_bps;type:integer;not null"`
	CreatedAt      time.Time `gorm:"column:created_at;not null;default:CURRENT_TIMESTAMP"`
	// DeploymentID is the chain deployment that holds the credit. NULL only on a
	// row written before referrals were scoped and not yet assigned to Base.
	DeploymentID *string `gorm:"column:deployment_id;type:text"`
	// SourceEvent is the Solana join event that paid the credit, as
	// signature:ordinal. NULL on a Base credit.
	SourceEvent *string `gorm:"column:source_event;type:text"`
}

func (ReferralCredit) TableName() string {
	return "referral_credits"
}

// ReferralClaim is one immutable row in referral_claims — the timestamped
// claim ledger that makes fees_claimed time-sliceable for the admin
// time-range filters. It exists
// because the contract_events row the ReferralClaimed handler writes for
// idempotency carries Payload: "{}" deliberately (eventMarker), so no
// per-claim amount/timestamp is recoverable from that inbox — this table is
// the dedicated home for that data.
//
// AmountUSDT is the amount the chain paid. An older row can hold the smaller
// amount that the mirror moved out of pending at the time; those rows are not
// rewritten (docs/DECISIONS.md, 2026-11-17).
//
// Forward-only, no backfill: claims from before the table existed are not
// reconstructed.
//
// The "_usdt" suffix is historical, not a hard dependency — the value is
// denominated in whatever ERC-20 payment token the contract is configured
// with (see the canonical note on models.LeagueReward.AmountUSDT). Do NOT
// rename it.
type ReferralClaim struct {
	ID             uuid.UUID `gorm:"column:id;primaryKey;type:uuid;default:gen_random_uuid()"`
	ReferrerUserID UserID    `gorm:"column:referrer_user_id;not null"`
	AmountUSDT     int64     `gorm:"column:amount_usdt;not null"`
	TxHash         string    `gorm:"column:tx_hash;not null"`
	LogIndex       int       `gorm:"column:log_index;type:integer;not null"`
	BlockNumber    uint64    `gorm:"column:block_number;not null"`
	CreatedAt      time.Time `gorm:"column:created_at;not null;default:CURRENT_TIMESTAMP"`
	// DeploymentID is as on ReferralCredit. For Solana, TxHash is the base58
	// signature and LogIndex the outer instruction index.
	DeploymentID *string `gorm:"column:deployment_id;type:text"`
}

func (ReferralClaim) TableName() string {
	return "referral_claims"
}

// ReferralBalance is one referrer's referral money on one deployment. A claim
// on one chain can only move that chain's pending amount (docs/DECISIONS.md
// 2026-09-23 #10). users.referral_earnings_* stay the account-wide totals.
type ReferralBalance struct {
	DeploymentID   string    `gorm:"column:deployment_id;primaryKey;type:text"`
	ReferrerUserID UserID    `gorm:"column:referrer_user_id;primaryKey"`
	Pending        int64     `gorm:"column:pending;not null;default:0"`
	Claimed        int64     `gorm:"column:claimed;not null;default:0"`
	UpdatedAt      time.Time `gorm:"column:updated_at;not null;default:CURRENT_TIMESTAMP"`
}

func (ReferralBalance) TableName() string { return "referral_balances" }

// ReferralBalanceScope marks the one-time assignment of unscoped referral
// history to a Base deployment. Its row makes the assignment run once.
type ReferralBalanceScope struct {
	DeploymentID string    `gorm:"column:deployment_id;primaryKey;type:text"`
	ScopedAt     time.Time `gorm:"column:scoped_at;not null;default:CURRENT_TIMESTAMP"`
}

func (ReferralBalanceScope) TableName() string { return "referral_balance_scopes" }

// NotificationType is the discriminator the api-lib union narrows on. Adding a
// new value here is the only Go-side change needed for a new notification —
// the payload shape lives in JSONB.
type NotificationType string

const (
	NotifLeagueCompleted NotificationType = "league_completed"
	NotifReferralSignup  NotificationType = "referral_signup"
	NotifBadgePromotion  NotificationType = "badge_promotion"
	NotifBadgesLost      NotificationType = "badges_lost"
	NotifLeaguePublished NotificationType = "league_published"
	NotifStreakAtRisk    NotificationType = "streak_at_risk"
	NotifMatchWon        NotificationType = "match_won"
	NotifMatchLost       NotificationType = "match_lost"
	NotifXPAwarded       NotificationType = "xp_awarded"
)

// NotificationTypes is every type the product can emit, in the order the
// settings screen lists them. It exists so the preferences endpoint can answer
// "what can I turn off?" without the frontend hardcoding a second copy of the
// vocabulary — adding a type here is what makes its switch appear.
var NotificationTypes = []NotificationType{
	NotifLeaguePublished,
	NotifStreakAtRisk,
	NotifMatchWon,
	NotifMatchLost,
	NotifLeagueCompleted,
	NotifReferralSignup,
	NotifBadgePromotion,
	NotifBadgesLost,
	NotifXPAwarded,
}

// IsKnownNotificationType reports whether t is one the server recognises.
// The preferences endpoint rejects anything else rather than storing a
// preference row nothing will ever read.
func IsKnownNotificationType(t NotificationType) bool {
	for _, known := range NotificationTypes {
		if known == t {
			return true
		}
	}
	return false
}

// Notification is one in-app message addressed to a single user. Payload is
// stored as a JSON-encoded string (the column is JSONB); typed shapes are
// defined per-type in pkg/notifications and decoded at the api-models boundary.
type Notification struct {
	ID        uuid.UUID        `gorm:"column:id;primaryKey;type:uuid;default:gen_random_uuid()"`
	UserID    UserID           `gorm:"column:user_id;not null"`
	Type      NotificationType `gorm:"column:type;not null"`
	Payload   string           `gorm:"column:payload;type:jsonb;not null;default:'{}'"`
	CreatedAt time.Time        `gorm:"column:created_at;not null;default:CURRENT_TIMESTAMP"`
	ReadAt    *time.Time       `gorm:"column:read_at"`
}

func (Notification) TableName() string {
	return "notifications"
}

// PushSubscription is one BROWSER that has granted permission to be notified.
//
// Not one per user: a laptop and a phone are two rows, and unsubscribing on
// one must leave the other alone. Endpoint is the push service's own URL for
// that browser and is the row's real identity (UNIQUE) — the browser reports
// the same one until it drops the subscription, which is what makes
// re-subscribing an upsert rather than a duplicate.
//
// P256dh and Auth are RFC 8291 keying material in unpadded base64url, stored
// exactly as PushSubscription.toJSON() spells them. They are per-subscription
// public/shared values, not user secrets: possession of them alone lets you
// encrypt to a push endpoint you must ALSO be able to reach, and pkg/webpush
// signs every request with the VAPID private key on top.
type PushSubscription struct {
	ID            uuid.UUID  `gorm:"column:id;primaryKey;type:uuid;default:gen_random_uuid()"`
	UserID        UserID     `gorm:"column:user_id;not null;index:idx_push_subscriptions_user"`
	Endpoint      string     `gorm:"column:endpoint;not null;uniqueIndex:idx_push_subscriptions_endpoint"`
	P256dh        string     `gorm:"column:p256dh;not null"`
	Auth          string     `gorm:"column:auth;not null"`
	UserAgent     string     `gorm:"column:user_agent;not null;default:''"`
	CreatedAt     time.Time  `gorm:"column:created_at;not null;default:CURRENT_TIMESTAMP"`
	LastSuccessAt *time.Time `gorm:"column:last_success_at"`
}

func (PushSubscription) TableName() string {
	return "push_subscriptions"
}

// TelegramChat is one GROUP the bot currently belongs to and can post to.
//
// The row's mere existence IS the membership: there is no status column and
// no admin UI to add one by hand, on purpose. Telegram tells us about every
// membership change via the my_chat_member webhook update — the bot added,
// removed, promoted, or restricted — and that is the ONLY writer. Accepting a
// chat id from anywhere else would let something other than Telegram itself
// decide who the bot broadcasts to. A chat leaving or kicking the bot deletes
// the row; there is nothing worth keeping about a chat we can no longer reach.
//
// Channels and private (1:1 bot) chats are deliberately never stored here —
// the webhook handler filters to Type in {group, supergroup} before this
// model is ever touched, so a player DMing the bot can never end up on the
// broadcast list.
type TelegramChat struct {
	// autoIncrement:false is load-bearing, not decoration: an int64 GORM
	// primaryKey defaults to a SERIAL/IDENTITY column unless told otherwise,
	// which here would mean a bare `chat_id` INSERT silently gets the next
	// sequence value (1, 2, 3 — real Telegram user/chat ids) instead of
	// failing. schema-drift's own snapshot cannot see this: a bigserial's
	// information_schema.column data_type reports as plain "bigint",
	// identical to a real bigint, so only column_default actually reveals a
	// sequence default.
	ChatID int64  `gorm:"column:chat_id;primaryKey;autoIncrement:false"`
	Type   string `gorm:"column:type;not null"`
	Title  string `gorm:"column:title;not null;default:''"`
	// EventAt is Telegram's own timestamp for the my_chat_member update that
	// produced this row (its `date` field), NOT when we happened to write
	// it. Ordering guard: Telegram delivers webhook updates over up to 40
	// concurrent HTTPS connections with NO ordering guarantee, so an
	// added-then-kicked pair (or the reverse) can reach this handler out of
	// order. UpsertChat/RemoveChat both refuse to apply an event OLDER than
	// the one already recorded here (see their gorm implementations), so a
	// stale "member" delivered after a newer "kicked" can never resurrect a
	// chat the bot has actually left.
	EventAt   time.Time `gorm:"column:event_at;not null"`
	CreatedAt time.Time `gorm:"column:created_at;not null;default:CURRENT_TIMESTAMP"`
	UpdatedAt time.Time `gorm:"column:updated_at;not null;default:CURRENT_TIMESTAMP"`
}

func (TelegramChat) TableName() string {
	return "telegram_chats"
}

// TelegramAnnouncement marks a league as already announced to Telegram
// groups. A dedicated one-row-per-league table, not a column on League
// itself: this is purely a delivery concern for one channel, and keeping it
// out of the money-path model means nothing here can accidentally interact
// with league lifecycle logic.
//
// The row's mere EXISTENCE is the dedup — the same idea as
// idx_notifications_league_published_once, scoped to this one channel
// because EmitLeaguePublished's recipient count is the WRONG signal for
// Telegram: it is zero both on a genuine replay of league_published AND on
// a fresh deployment with no registered users yet, and conflating those two
// would silence the one channel whose entire purpose is reaching people who
// are not users yet.
type TelegramAnnouncement struct {
	LeagueID    LeagueID  `gorm:"column:league_id;primaryKey;type:uuid"`
	AnnouncedAt time.Time `gorm:"column:announced_at;not null;default:CURRENT_TIMESTAMP"`
}

func (TelegramAnnouncement) TableName() string {
	return "telegram_announcements"
}

// NotificationPreference is a per-(user, type) override of the default.
//
// A row exists only once the user has TOUCHED that switch; absence means the
// default, which is on. Storing only the deltas keeps a new user at zero rows
// and makes adding a notification type a code change rather than a backfill.
//
// It gates PUSH ONLY. The inbox always receives every notification:
// `league_completed` carries a claimable prize, and a switch flipped six weeks
// ago must not be able to hide money. This is the same split GitHub and Slack
// use — the feed is the record, the push is the interruption.
type NotificationPreference struct {
	UserID      UserID           `gorm:"column:user_id;primaryKey"`
	Type        NotificationType `gorm:"column:type;primaryKey"`
	PushEnabled bool             `gorm:"column:push_enabled;not null;default:true"`
	UpdatedAt   time.Time        `gorm:"column:updated_at;not null;default:CURRENT_TIMESTAMP"`
}

func (NotificationPreference) TableName() string {
	return "notification_preferences"
}

// AdminAuditLog is one immutable record of a privileged admin action taken via
// the /admin surface. It is deliberately DECOUPLED from the users
// FK graph: AdminName is a free-text ADMIN_KEYS key name (not a user), and the
// target columns carry no REFERENCES so an audit row survives deletion of the
// affected user. AdminName is the resolved name of the ADMIN_KEYS bearer key
// that authorized the action — never the key value itself (keys are never
// persisted or logged).
type AdminAuditLog struct {
	ID             uuid.UUID `gorm:"column:id;primaryKey;type:uuid;default:gen_random_uuid()"`
	AdminName      string    `gorm:"column:admin_name;not null"`
	Action         string    `gorm:"column:action;not null"`
	TargetUserID   *UserID   `gorm:"column:target_user_id"`
	TargetUsername *string   `gorm:"column:target_username"`
	Detail         *string   `gorm:"column:detail"`
	CreatedAt      time.Time `gorm:"column:created_at;not null;default:CURRENT_TIMESTAMP"`
}

func (AdminAuditLog) TableName() string {
	return "admin_audit_log"
}

// PublicXHandle is the handle other players may see: none when the player
// chose to be named by their username.
func (u User) PublicXHandle() *string {
	return publicXHandle(u.XHandle, u.Username, u.PrefersUsername)
}

// PublicXHandleOf is PublicXHandle for a projection that is not a whole User.
func PublicXHandleOf(handle *string, username string, prefersUsername bool) *string {
	return publicXHandle(handle, username, prefersUsername)
}

// A username that was never chosen (blank, or the raw DID that v1 wrote) does
// not replace the handle, or other players see a shortened DID instead of a
// name (docs/DECISIONS.md, 2026-11-26, row 1). packages/core isChosenUsername
// is the same rule.
func publicXHandle(handle *string, username string, prefersUsername bool) *string {
	username = strings.TrimSpace(username)
	chosen := username != "" && !strings.HasPrefix(strings.ToLower(username), "did:")
	if prefersUsername && chosen {
		return nil
	}
	return handle
}
