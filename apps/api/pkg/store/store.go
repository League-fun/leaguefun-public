package store

import (
	"context"
	"errors"
	"math/big"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/quests"
	"github.com/google/uuid"
)

// ErrAmbiguousContractID is returned by LeagueRepo.GetByContractID when two or
// more leagues rows share the same non-NULL contract_league_id. Duplicate rows
// exist in legacy data, so callers that can disambiguate branch on
// errors.Is(err, store.ErrAmbiguousContractID) and iterate ListByContractID;
// callers that cannot must log loudly instead of falling through silently.
var ErrAmbiguousContractID = errors.New("multiple leagues rows share this contract_league_id")

// ErrAmbiguousParticipantWallet prevents wallet attribution across users.
var ErrAmbiguousParticipantWallet = errors.New("multiple participants share this league wallet")

// ErrUserAlreadyRegistered is returned by UserRepo.Create when a row with the
// same privy_user_id exists. Raised via ON CONFLICT DO NOTHING so GORM does not
// log a raw SQLSTATE 23505; the handler maps it to 409 Conflict.
var ErrUserAlreadyRegistered = errors.New("user already registered")

// The Reward Hub claim refusals. XPRepo.ClaimQuest writes nothing for any of
// them.
var (
	// ErrXPBanned: the player is banned from new XP (users.xp_banned_at).
	ErrXPBanned = errors.New("the player is banned from new XP")
	// ErrQuestClaimed: the ledger already holds every level the claim pays.
	ErrQuestClaimed = errors.New("the quest is already claimed")
	// ErrQuestAccountUsed: the external account already paid this quest to
	// another player.
	ErrQuestAccountUsed = errors.New("the external account already paid this quest to another player")
)

type UserRepo interface {
	GetByPrivyID(ctx context.Context, privyId models.UserID) (models.User, error)
	// GetByUsername resolves a user by exact-match username (users.username has a
	// UNIQUE index). Returns gorm.ErrRecordNotFound on miss (catchable via
	// store.IsErrNotFound).
	GetByUsername(ctx context.Context, username string) (models.User, error)
	// GetByPrivyIDs returns a map[privy_user_id]User for the supplied ids in one
	// query, so bulk hydration does not fan out into a per-row GetByPrivyID N+1.
	// An id absent from the table is absent from the result; callers degrade to a
	// zero User.
	GetByPrivyIDs(ctx context.Context, ids []models.UserID) (map[models.UserID]models.User, error)
	// Create inserts a users row. A non-nil referrerID sets users.referrer_user_id
	// in the same INSERT. Self-referral (referrerID == &privyID) is rejected by a
	// DB CHECK constraint and surfaces as store.ErrSelfReferral.
	Create(ctx context.Context, privyID models.UserID, username string, referrerID *models.UserID) (models.User, error)
	// CreateInvited is Create for a player who signed up with an invite code.
	// It sets users.invited_by_user_id, never referrer_user_id, so the invite
	// earns no fee share. Self-invite surfaces as store.ErrSelfReferral.
	CreateInvited(ctx context.Context, privyID models.UserID, username string, inviterID models.UserID) (models.User, error)

	// UpdateProfile applies a partial update over {username, pfp_index, status}
	// only. Keys in `fields` are column names; an omitted key leaves the column
	// untouched. Pass a nil *string under "status" to clear it. username and
	// pfp_index are NOT NULL and must never be passed as nil. Returns the updated
	// user row.
	UpdateProfile(ctx context.Context, privyID models.UserID, fields map[string]any) (models.User, error)

	// SetNote writes users.note, the admin-only free-form note. The column is NOT
	// NULL, so "" clears it. It is separate from UpdateProfile so the user-facing
	// profile whitelist never carries the note field. Returns gorm.ErrRecordNotFound
	// (catchable via store.IsErrNotFound) when no row matches privyID. Bumps
	// updated_at.
	SetNote(ctx context.Context, privyID models.UserID, note string) (models.User, error)

	// ListRankedGlobal returns every user, sorted by xp DESC, privy_user_id ASC
	// for stable pagination. Every user appears regardless of XP; zero-XP users
	// sort to the bottom by the secondary key. The handler validates limit and
	// offset. Each row's Total is the unpaginated count from this same query
	// (see the gorm implementation) — the leaderboard response's `total` field,
	// self-consistent with the rows it came with.
	ListRankedGlobal(ctx context.Context, limit, offset int) ([]GlobalLeaderboardRow, error)

	// CountRankedGlobal returns the total user count for the leaderboard
	// response's `total` field, used only when ListRankedGlobal returns zero
	// rows (offset past the last user, where GlobalLeaderboardRow.Total has no
	// row to attach to). Every user is counted, not only those with xp > 0.
	CountRankedGlobal(ctx context.Context) (int64, error)

	// GetGlobalRank returns COUNT(*)+1 of users that rank above the given user
	// under the leaderboard sort order (xp DESC, privy_user_id ASC). Every user
	// has a rank; a zero-XP caller is valid and sorts to the bottom by the
	// tiebreak. The composite index idx_users_xp_id makes this an index range
	// scan.
	GetGlobalRank(ctx context.Context, xp float64, privyUserID models.UserID) (int64, error)

	// TotalVolume sums leagues.entry_fee over every league the user has joined,
	// confirmed participations only (pending_league_participants excluded).
	// Returns 0 for a user with no joins. entry_fee is in payment-token cents
	// (2-decimal minor units).
	TotalVolume(ctx context.Context, userID models.UserID) (uint64, error)

	// TotalVolumeBatch is TotalVolume for many users in one GROUP BY, so a
	// referrer's friends table needs no N+1 fan-out. A user with no confirmed
	// participations is absent from the map; callers treat a missing key as 0.
	TotalVolumeBatch(ctx context.Context, userIDs []models.UserID) (map[models.UserID]uint64, error)

	// SetWalletAddress records the user's canonical on-chain wallet
	// (users.wallet_address), first known at league join. Idempotent UPDATE; the
	// caller passes a normalized (lowercase) address (pkg/wallet.Normalize). A
	// missing user row affects 0 rows and is not an error.
	SetWalletAddress(ctx context.Context, privyID models.UserID, normalizedWallet string) error

	// SetWalletAddressIfNull writes users.wallet_address only while it is still
	// NULL. The canonical source is the Privy embedded wallet, so the join-time
	// capture must backfill and never overwrite — a user can join with a different
	// wallet than their embedded one. The caller passes a normalized (lowercase)
	// address. A missing row or an already-populated wallet affects 0 rows and is
	// not an error.
	SetWalletAddressIfNull(ctx context.Context, privyID models.UserID, normalizedWallet string) error

	// SetLeagueWalletAddressIfNull writes users.league_wallet_address only while
	// it is still NULL, as SetWalletAddressIfNull does for wallet_address.
	// The column is unique, so an address another user holds fails with a
	// unique violation (store.IsUniqueViolation).
	SetLeagueWalletAddressIfNull(ctx context.Context, privyID models.UserID, normalizedWallet string) error

	// ListWalletBindings returns a stable page for wallet reconciliation.
	ListWalletBindings(ctx context.Context, limit, offset int) ([]WalletBinding, error)
	// CompareAndSwapWalletAddress updates only the previewed binding. It returns
	// false when another writer changed or removed the row.
	CompareAndSwapWalletAddress(ctx context.Context, privyID models.UserID, oldWallet, newWallet string) (bool, error)

	// SetXHandle writes users.x_handle, or nil to unlink. The value must come from
	// Privy, never from a request body: the column names players on a public
	// leaderboard, so a client-supplied handle is a client-supplied claim.
	SetXHandle(ctx context.Context, privyID models.UserID, handle *string) error
	// SnapshotGlobalRanks captures every user's current global rank into
	// users.previous_global_rank and stamps users.rank_snapshot_at. It returns the
	// number of rows written.
	//
	// staleAfter is enforced in SQL rather than by the scheduler's ticker: a
	// ticker resets on every restart, so a restart-heavy day would snapshot far
	// more often than intended and shrink every player's arrow. Only the data can
	// say when it was last captured.
	//
	// One statement, whole-table, and a never-snapshotted table reads as
	// infinitely stale so the first run seeds it. There is no incremental version:
	// one player's XP change moves other players' ranks, so a partial refresh
	// would leave the board inconsistent.
	SnapshotGlobalRanks(ctx context.Context, now time.Time, staleAfter time.Duration) (int64, error)
	// MarkOnboardedIfNull stamps users.onboarded_at only while it is still NULL
	// (docs/DECISIONS.md #61 A1).
	// The value answers when the account first saw the carousel, so a replay from
	// the account menu or a double-submitted request must not rewind it. A missing
	// or already-stamped row affects 0 rows and is not an error, so the endpoint
	// is idempotent without a read first.
	//
	// The clock is the database's NOW(), never the client's: this is the only
	// writable timestamp a player controls the request for.
	MarkOnboardedIfNull(ctx context.Context, privyID models.UserID) error

	// ListUnresolvedDue returns users with a NULL wallet_address whose next
	// resolution attempt is due: last_attempt_at + min(backoffBase * 2^(attempts-1),
	// backoffCap) <= now. A user never attempted (last_attempt_at IS NULL) is always
	// due. Ordered wallet_resolution_last_attempt_at ASC NULLS FIRST, so never-
	// attempted users lead and then oldest-attempt-first; covered by
	// idx_users_wallet_unresolved. The caller validates limit.
	ListUnresolvedDue(ctx context.Context, now time.Time, backoffBase, backoffCap time.Duration, limit int) ([]UnresolvedWalletRow, error)

	// RecordWalletResolutionAttempt increments users.wallet_resolution_attempts by 1,
	// sets wallet_resolution_last_attempt_at = at and wallet_resolution_last_error =
	// bucket (nil clears it; a successful resolution passes nil). One UPDATE, no read-
	// modify-write, so it is race-safe under concurrent attempts from more than one
	// API replica. A missing user row affects 0 rows and is not an error. It never
	// touches wallet_address: SetWalletAddressIfNull is the only writer to that column
	// on any resolution path.
	RecordWalletResolutionAttempt(ctx context.Context, privyID models.UserID, at time.Time, bucket *string) error

	// ListUnresolvedWallets returns a page of users with a NULL wallet_address
	// regardless of backoff due-ness — the admin surface, not the backfill query (use
	// ListUnresolvedDue for that). Ordered wallet_resolution_last_attempt_at ASC NULLS
	// FIRST, privy_user_id ASC, so repeated same-offset calls return identical rows
	// even when two users share a timestamp. The handler validates limit and offset.
	ListUnresolvedWallets(ctx context.Context, limit, offset int) ([]UnresolvedWalletRow, error)

	// CountUnresolvedWallets returns the number of users with a NULL
	// wallet_address, for the admin surface's `total` field.
	CountUnresolvedWallets(ctx context.Context) (int64, error)

	// CountUnresolvedWalletsByBucket returns a map[bucket]count over users with a
	// NULL wallet_address and at least minAttempts resolution attempts. It groups
	// them by wallet_resolution_last_error. A NULL last_error maps to the key
	// "never_attempted", completing the closed bucket set. A bucket with no
	// matching users is absent from the map. A non-zero seenSince counts a
	// no_embedded_wallet user only when user_seen_days holds a day on or after
	// it; a zero seenSince counts every user.
	CountUnresolvedWalletsByBucket(ctx context.Context, minAttempts int, seenSince time.Time) (map[string]int64, error)

	// GetByWallet resolves a user by users.wallet_address. The scheduler uses it
	// to map a ReferralAccrued or ReferralClaimed event's wallet (chain truth)
	// back to a user row for the read-only referral mirror. Comparison is
	// case-insensitive at the boundary (the caller passes a pkg/wallet.Normalize'd
	// lowercase address). Returns gorm.ErrRecordNotFound on miss, which callers
	// catch with store.IsErrNotFound to log and skip rather than wedge the event
	// loop.
	GetByWallet(ctx context.Context, normalizedWallet string) (models.User, error)

	// GetByReferralWallet resolves the user a referral claim belongs to. A
	// league_wallet_address match wins over a wallet_address match, because new
	// referral credit goes to the League.fun wallet (docs/DECISIONS.md,
	// 2026-10-13). Ties break as in GetByWallet. A wallet that is neither profile
	// wallet resolves through user_chain_wallets, because an old balance stays on
	// the address that earned it; a wallet with two owners there is an error.
	// Returns gorm.ErrRecordNotFound on miss.
	GetByReferralWallet(ctx context.Context, normalizedWallet string) (models.User, error)

	// LatestParticipantWallet returns the user's most recent
	// league_participants.wallet_address (joined_at DESC), the on-chain wallet
	// fallback at apply-voucher issuance when users.wallet_address is not
	// populated. Returns ("", nil) — not an error — when the user has never
	// confirmed a join.
	LatestParticipantWallet(ctx context.Context, userID models.UserID) (string, error)

	// ClaimBadgeAtomic opens a transaction, locks the user row FOR UPDATE, then
	// invokes `decide` against the locked row so the caller's no-downgrade and
	// threshold rules run against fresh DB state inside the lock window. The
	// returned ClaimDecision drives the write:
	//   - Write=true → writes claimed_badge=Tier, claimed_at=claimedAt, returns the updated row.
	//   - Write=false + ErrCode=="" → idempotent no-op; returns the locked row unchanged.
	//   - Write=false + ErrCode!="" → domain error; returns (zero User, errCode, nil).
	// Transport errors (DB failures, decide returning err) propagate via the
	// final error return.
	ClaimBadgeAtomic(ctx context.Context, userID models.UserID, decide ClaimDecider, claimedAt time.Time) (models.User, string, error)

	// ClaimBadgeAtomicWithReferralCode is the Pro-target variant of
	// ClaimBadgeAtomic. It keeps the same tri-state semantics and, when the
	// decision writes claimed_badge=BadgeTierPro and the locked row's
	// referral_code IS NULL, generates a Crockford-32 code
	// (referral.GenerateCode) with up to 5 UNIQUE-collision retries and writes it
	// to users.referral_code in the same transaction as the badge UPDATE.
	//
	// Failure modes:
	//   - decide returns ErrCode!=""           → tx rolls back; (zero User, errCode, nil).
	//   - decide returns Write=false, ErrCode==""→ idempotent no-op; locked row returned, no code-gen.
	//   - decide returns Write=true, Tier!=Pro → only the badge UPDATE runs.
	//   - decide returns Write=true, Tier==Pro,
	//     locked.ReferralCode!=nil             → badge UPDATE only; the code is preserved.
	//   - decide returns Write=true, Tier==Pro,
	//     locked.ReferralCode==nil,
	//     5 UNIQUE collisions in a row         → tx rolls back; (zero User, "", store.ErrCodeGenerationExhausted).
	//                                            The badge claim aborts and the caller retries.
	//
	// This method is the only place UserRepo writes users.referral_code;
	// standalone code generation stays in ReferralRepo.SetInfluencerFlag.
	ClaimBadgeAtomicWithReferralCode(ctx context.Context, userID models.UserID, decide ClaimDecider, claimedAt time.Time) (models.User, string, error)

	// ClearClaimedBadge sets claimed_badge, claimed_at and badge_since to NULL. The dev
	// remove-pro endpoint and the streak-demotion path
	// (notifications.MaybeEmitBadgeTransitions) call it. It bypasses the
	// no-downgrade and earned-tier rules, which is what demotion needs. The claim
	// endpoints must not call it; they go through ClaimBadgeAtomic so the
	// no-downgrade invariant holds.
	ClearClaimedBadge(ctx context.Context, userID models.UserID) (models.User, error)

	// GetClaimedBadgesBulk returns a map[user_id]ClaimedBadgeRow for the supplied
	// ids in one query. A user with no row is absent from the map. Empty input
	// returns an empty, non-nil map.
	GetClaimedBadgesBulk(ctx context.Context, userIDs []models.UserID) (map[models.UserID]ClaimedBadgeRow, error)

	// SetLastNotifiedStreak writes users.last_notified_streak.
	// MaybeEmitBadgeTransitions calls it after emitting delta notifications so
	// the next call diffs from the current baseline.
	SetLastNotifiedStreak(ctx context.Context, userID models.UserID, streak int) error

	// ListEagerDemotionCandidates returns the privy_user_ids of every badge holder
	// (claimed_badge IS NOT NULL) whose pro came from neither the dev shortcut nor
	// a purchase (pro_via_dev = FALSE AND pro_via_purchase = FALSE). The
	// wave-close demotion pass re-evaluates each one's streak. Dev-granted pros
	// stay pro so frontend test fixtures hold; bought pros stay pro so a paying
	// user never loses PRO to a broken streak. The badge-holder set is small, so
	// there is no pagination. Returns an empty, non-nil slice when none match.
	ListEagerDemotionCandidates(ctx context.Context) ([]models.UserID, error)
}

// EnrollmentStatus filters leagues by where "now" falls in their enrollment and
// play lifecycle. Naming the values pins the allowed set to the type, so a typo
// is a compile error and the set has a single home (see ValidEnrollmentStatus).
type EnrollmentStatus string

const (
	EnrollmentAny        EnrollmentStatus = ""            // no lifecycle filter
	EnrollmentEnrolling  EnrollmentStatus = "enrolling"   // now ∈ [enrollment_start, enrollment_end]
	EnrollmentUpcoming   EnrollmentStatus = "upcoming"    // now < enrollment_start
	EnrollmentInProgress EnrollmentStatus = "in_progress" // now ∈ [start_time, end_time]
	EnrollmentEnded      EnrollmentStatus = "ended"       // now >= end_time
)

// ValidEnrollmentStatus reports whether s is a known lifecycle filter, including
// the empty "any". Single source of the accepted set, so the HTTP handler
// validates against the same list the SQL switch dispatches on.
func ValidEnrollmentStatus(s string) bool {
	switch EnrollmentStatus(s) {
	case EnrollmentAny, EnrollmentEnrolling, EnrollmentUpcoming, EnrollmentInProgress, EnrollmentEnded:
		return true
	default:
		return false
	}
}

type LeagueFilter struct {
	Active           *bool            // nil = no filter, true = end_time > now, false = end_time <= now
	EndAfter         *time.Time       // nil = no filter, else end_time > EndAfter
	EnrollmentStatus EnrollmentStatus // EnrollmentAny = no filter
	LeagueType       string           // "", "scheduled", "custom"
	// Name is a case-insensitive substring of leagues.name. "" = no filter.
	//
	// It belongs on the FILTER rather than in the caller because the admin list
	// is paginated: a search applied to the page the caller already has would
	// only ever find what was on that page, which reads as a working search and
	// is not one.
	Name string
	// Chain limits the list to one chain or one deployment. The zero value is
	// no filter.
	Chain LeagueChainFilter
	// EndedJoinedOnly drops an ended league unless the viewer joined it. Only
	// List applies it, because it needs the viewer.
	EndedJoinedOnly bool
}

// LeagueChainFilter selects leagues by the deployment that holds them.
type LeagueChainFilter struct {
	// Chain is one chain, as its chain_deployments (family, network_identity)
	// pair; nil is any chain.
	Chain *ChainIdentity
	// DeploymentID is one deployment; "" is any deployment.
	DeploymentID string
}

// ChainIdentity is the stored identity of one chain.
type ChainIdentity struct {
	Family          uint8
	NetworkIdentity []byte
}

// GlobalLeaderboardRow is the projection returned by UserRepo.ListRankedGlobal:
// the leaderboard columns, all from the users table with no JOIN. ClaimedBadge
// is nil when the user has no claimed badge and drives the badge_bonus
// multiplier. The leaderboard names players (see docs/DECISIONS.md #61 B3), and
// those columns are free because the same users row is already scanned to rank
// it.
type GlobalLeaderboardRow struct {
	PrivyUserID models.UserID `gorm:"column:privy_user_id"`
	Username    string        `gorm:"column:username"`
	PfpIndex    int           `gorm:"column:pfp_index"`
	XHandle     *string       `gorm:"column:x_handle"`
	// PrefersUsername withholds XHandle from the board; see models.User.PublicXHandle.
	PrefersUsername bool `gorm:"column:prefers_username"`
	// PreviousGlobalRank is the rank captured by the last daily snapshot, or nil for
	// an account created since it ran (docs/DECISIONS.md #61 C1). Nil means the
	// movement is unknown, which is not the same as zero — see
	// apimodels.LeaderboardEntry.RankChange.
	PreviousGlobalRank *int              `gorm:"column:previous_global_rank"`
	XP                 float64           `gorm:"column:xp"`
	LeaguesWon         int               `gorm:"column:leagues_won"`
	LeaguesLost        int               `gorm:"column:leagues_lost"`
	ClaimedBadge       *models.BadgeTier `gorm:"column:claimed_badge"`
	// Total is the unpaginated row count, from the same query (see
	// ListRankedGlobal). Every row on a page carries the same value. Zero on a
	// row built by hand rather than scanned from that query.
	Total int64 `gorm:"column:total"`
}

// UnresolvedWalletRow is the projection returned by the wallet-resolution
// queries. Minimal by design: the DID is the only identifier an operator needs
// to investigate, and no username or email is disclosed. Bucket is nil for a
// never-attempted user.
type UnresolvedWalletRow struct {
	PrivyUserID   models.UserID `gorm:"column:privy_user_id"`
	Attempts      int           `gorm:"column:wallet_resolution_attempts"`
	LastAttemptAt *time.Time    `gorm:"column:wallet_resolution_last_attempt_at"`
	Bucket        *string       `gorm:"column:wallet_resolution_last_error"`
}

// WalletBinding is the minimal user projection used by wallet reconciliation.
type WalletBinding struct {
	PrivyUserID   models.UserID `gorm:"column:privy_user_id"`
	WalletAddress *string       `gorm:"column:wallet_address"`
}

// Wave is the per-wave projection used by ComputeStreak: one row per wave_id
// with MAX(enrollment_end). enrollment_start orders the query but is not
// projected back — badges.WalkStreak needs only EnrollmentEnd to tell an open
// wave (skip) from a closed one (terminate).
type Wave struct {
	WaveID        uuid.UUID `gorm:"column:wave_id"`
	EnrollmentEnd time.Time `gorm:"column:ee"`
}

// ClaimedBadgeRow is the per-user projection used by GetClaimedBadgesBulk. Both
// badge fields are nullable: a user with no claimed badge has ClaimedBadge ==
// nil and ClaimedAt == nil.
type ClaimedBadgeRow struct {
	PrivyUserID  models.UserID     `gorm:"column:privy_user_id"`
	ClaimedBadge *models.BadgeTier `gorm:"column:claimed_badge"`
	ClaimedAt    *time.Time        `gorm:"column:claimed_at"`
	BadgeSince   *time.Time        `gorm:"column:badge_since"`
}

// ClaimDecision is the verdict a ClaimDecider returns to
// UserRepo.ClaimBadgeAtomic after observing the locked user row. Set only one of
// Write or ErrCode:
//   - Write=true, Tier=<target>, ErrCode=""     → persists Tier + claimedAt.
//   - Write=false, ErrCode==""                  → idempotent no-op; the locked row is returned unchanged.
//   - Write=false, ErrCode!=""                  → domain error (e.g. "downgrade_not_allowed").
type ClaimDecision struct {
	Write   bool
	Tier    models.BadgeTier
	ErrCode string

	// ProViaDev co-writes users.pro_via_dev in the same badge UPDATE, keeping the
	// dev-pro exemption badge-scoped instead of a second, wider user write. nil
	// leaves the column untouched.
	//   - dev becomePro          → &true  (exempt from eager wave-close demotion)
	//   - earned claim (any tier) → &false (eligible for demotion)
	// Only consulted when Write=true.
	ProViaDev *bool

	// ProViaPurchase mirrors ProViaDev for the paid-pro path
	// (scheduler/probought.go awardPro). nil leaves the column untouched.
	//   - confirmed ProBought            → &true  (exempt from streak demotion)
	//   - earned claim (any tier)        → &false (eligible for demotion)
	// Only consulted when Write=true.
	ProViaPurchase *bool

	// KeepBadgeSince keeps the time of a badge the locked row already holds.
	// Over a lower tier, the write stamps claimed_at and puts the earlier time
	// in badge_since. Over the same tier, it writes neither time. The XP
	// multiplier gives x1.0 to a league that ended before that time, so a new
	// time would drop the multiplier the earlier badge earned on a league that
	// is not finalized yet. claimed_at stays the time of the current tier,
	// because the reveal reads it that way (docs/DECISIONS.md, 2026-11-27).
	// Without the flag, a write stamps claimed_at and sets badge_since to
	// NULL. The PRO purchase and the PRO code set it. Only consulted when
	// Write=true.
	KeepBadgeSince bool
}

// ClaimDecider is the callback UserRepo.ClaimBadgeAtomic invokes against the row
// read under SELECT FOR UPDATE in the same transaction. Read, decide and write
// all happen under the lock, so no TOCTOU window is open.
type ClaimDecider func(current models.User) (ClaimDecision, error)

// NextPendingMatch is the projection returned by
// MatchRepo.GetNextPendingForUser: the pending match, the caller's and the
// opponent's MatchParticipant rows, the opponent's users.pfp_index, and the
// opponent's league_participants wallet_address — the wallet the opponent joined
// this league with, not users.wallet_address.
//
// When the caller is the round's unpaired participant (odd N, no
// match_participants row for the round), the repo returns
// gorm.ErrRecordNotFound; callers branch via store.IsErrNotFound to answer 204.
type NextPendingMatch struct {
	Match                 models.Match
	Self                  models.MatchParticipant
	Opponent              models.MatchParticipant
	OpponentPfpIndex      int
	OpponentWalletAddress string
}
type LeagueRepo interface {
	// GetByID returns a single league by ID. When user != nil the visibility
	// predicate filters the result:
	//   - user == nil → unfiltered (trusted internal callers: scheduler, sync.go, dev-api).
	//   - user.PrivyUserID == "" → anonymous sentinel; only public leagues (entry_code IS NULL) match.
	//   - user.PrivyUserID != "" → public leagues plus private leagues created or joined by this user.
	// An HTTP handler must resolve a user (real or anonymous sentinel) before any
	// read on this interface; only internal callers may pass nil.
	GetByID(ctx context.Context, id models.LeagueID, user *models.User) (models.League, error)
	List(ctx context.Context, filter LeagueFilter, user *models.User) ([]models.League, error)
	Create(ctx context.Context, league models.League) (models.League, error)
	GetLatest(ctx context.Context, filter LeagueFilter, user *models.User) (models.League, error)
	GetByContractID(ctx context.Context, contractLeagueID uint64, user *models.User) (models.League, error)

	// FindByEntryCodeOpen returns every confirmed league whose entry_code matches
	// `code` and whose enrollment window contains NOW()
	// (enrollment_start <= NOW() <= enrollment_end).
	//
	// The caller classifies by slice length:
	//   - 0 → 404, indistinguishable from an unknown code.
	//   - 1 → 200 with the league payload (entry_code redacted on the way out).
	//   - 2 or more → 409 entry-code collision among concurrently open leagues.
	//
	// Reads only `leagues`, never `pending_leagues`: the existence of a pending
	// private league must not leak, and a pending league has no
	// contract_league_id so a follow-up join cannot work yet.
	//
	// No visibility predicate. A user who knows the code must be able to surface a
	// league they have not joined, and the predicate would filter every such row
	// out; the entry_code is the access-control gate. The handler validates the
	// code format first, so the DB is never hit on malformed input.
	FindByEntryCodeOpen(ctx context.Context, code string) ([]models.League, error)

	ExistsByName(ctx context.Context, name string) (bool, error)

	// GetMaxScheduledIndex returns the largest per-season index parsed from
	// scheduled-league names matching namePrefix, scanning both `leagues` and
	// `pending_leagues`. The union matters: a league sits in pending_leagues for
	// one or more ticks before on-chain confirmation promotes it, and back-to-back
	// scheduler ticks must not reuse an index a pending row already took.
	//
	// namePrefix is the literal name prefix (for example "Degen Summer - #") and
	// the index is the integer that follows it. Returns 0 when no name matches, so
	// the caller derives the first index as max+1 == 1.
	GetMaxScheduledIndex(ctx context.Context, namePrefix string) (int, error)

	// ListWavesAfterEnrollmentStart returns one row per wave_id where
	// MAX(enrollment_start) <= NOW(), ordered by MAX(enrollment_start) DESC. The
	// row count is small (roughly 50-150 waves a year), so callers load it all.
	ListWavesAfterEnrollmentStart(ctx context.Context) ([]Wave, error)

	// ListByContractID returns every leagues row whose contract_league_id matches,
	// in any order. handlePlayerApplied uses it to recover from the ambiguous
	// duplicate-row case: it iterates candidates and picks the one where the
	// wallet has a pending_league_participants row. Single-row callers use
	// GetByContractID. No visibility predicate — internal callers only.
	ListByContractID(ctx context.Context, contractLeagueID uint64) ([]models.League, error)

	// HasParticipationInDuplicateContract reports whether the wallet has a
	// league_participants row in any league whose contract_league_id is held by
	// two or more rows. processNewEvents uses it to tell a permanent Claimed
	// amount mismatch (a PrizeDistributed skipped on a duplicate contract id,
	// unrecoverable without manual cleanup) from a transient one (a
	// PrizeDistributed not yet processed, which a later catch-up pass resolves). A
	// permanent mismatch must advance the cursor so the scheduler does not wedge;
	// a transient one must abort the chunk so the cursor stays put.
	//
	// Comparison on wallet_address is case-insensitive, matching handleClaimed's
	// SumUnclaimedByWallet. An empty result returns false with no error.
	HasParticipationInDuplicateContract(ctx context.Context, walletAddress string) (bool, error)

	// ConfirmFromPending performs the pending->leagues promotion in one
	// transaction:
	//   1) SELECT the pending_leagues row by pendingID. When absent, return
	//      the leagues row with that id, or gorm.ErrRecordNotFound if none
	//   2) INSERT the leagues row, copying the pending fields and setting
	//      ContractLeagueID = &contractLeagueID
	//   3) DELETE the pending_leagues row by pendingID
	//   4) UPDATE vouchers SET consumed_at = NOW() WHERE digest = voucherDigest
	// Any error rolls back all four. Returns the inserted League.
	//
	// Idempotency: when a leagues row for this pendingID already exists, it
	// returns that row with no error and without re-running the pending delete or
	// the voucher consume — whichever caller won the race already did both. That
	// is what makes the scheduler-side write win while the WebSocket-side handler
	// no-ops.
	//
	// Concurrent callers for one pendingID all get the league back with no error.
	// Postgres logs no unique violation for them (issue #291), except in a narrow TOCTOU gap.
	// That gap happens when a concurrent winner commits between the winner lookup and the fallback insert.
	// The insert absorbs a conflict on any unique index on leagues.
	// These indexes are id, name, contract_league_id, (schedule_job_id, scheduled_fire_at),
	// and (deployment_id, native_league_reference).
	// Two callers racing the same pendingID insert the same row.
	// They collide on name and id too, not only contract_league_id.
	// An insert armed against only one index would still raise the violation on another index.
	// A different league that already holds the name, contract id, native reference, or schedule fire is not a replay.
	// That case returns pgerrcode.UniqueViolation.
	//
	// deploymentID names the Base deployment whose Gateway assigned
	// contractLeagueID; the league row records it with the contract ID as its
	// native reference. nil leaves both columns as the pending row has them.
	//
	// A Solana league passes a nil contractLeagueID and an empty voucherDigest:
	// its pending row names its deployment, and no voucher row exists.
	ConfirmFromPending(ctx context.Context, pendingID models.LeagueID, contractLeagueID *uint64, deploymentID *string, voucherDigest string) (models.League, error)

	// CreditPrizePool adds contribution (atomic token units, decimal string) to
	// leagues.prize_pool in a single numeric UPDATE. The scheduler calls it on
	// each freshly confirmed application, gated to the non-replay path so a
	// replayed PlayerApplied never double-credits. The running sum equals the
	// on-chain getLeague().prizepool.
	CreditPrizePool(ctx context.Context, leagueID models.LeagueID, contribution string) error

	// SeedPrizePool sets leagues.prize_pool to seed only while it is '0'. A
	// Solana create and the boot repair (repairSeedCredits) both write the
	// seed, so the first write wins and the second changes nothing.
	SeedPrizePool(ctx context.Context, leagueID models.LeagueID, seed string) error

	// MarkAnnouncedIfNull sets leagues.announced_at to now() only while it is NULL,
	// and reports whether this call set it. For a scheduled league, confirming and
	// becoming joinable are different moments, so announcePublishedLeague runs for one
	// league from two places — inline at confirm time for an already-open league, and
	// from the deferred runAnnounceOpenLeagues tick once EnrollmentStart arrives. This
	// is what makes the second call a no-op instead of a second broadcast.
	MarkAnnouncedIfNull(ctx context.Context, leagueID models.LeagueID) (claimed bool, err error)

	// CreditSponsorship adds to the sponsored share of a league's prizepool and
	// stamps when a seed landed. Called from the LeagueSponsored chain handler,
	// which is the only writer: `sponsorLeague` is permissionless, so the event
	// is the one thing every sponsorship has in common — a write in the admin
	// endpoint would miss every sponsorship this platform did not send.
	//
	// It does NOT move sponsor_requested_usdt. That column is what a SCHEDULE
	// asked for, and it is what makes a shortfall legible (issue #160); a
	// third-party top-up is not a request this platform made.
	CreditSponsorship(ctx context.Context, leagueID models.LeagueID, cents uint, settledAt time.Time) error

	// SetHidden takes a league off the players' screens, or puts it back. It is
	// the whole of what an operator needed when they deleted four rows by hand
	// and orphaned the on-chain leagues behind them: the row survives, so the
	// league stays stamped, stays guarded and stays reconcilable.
	SetHidden(ctx context.Context, leagueID models.LeagueID, hidden bool) error
	// ListSponsorshipShortfalls returns leagues that asked for a treasury seed
	// and did not get all of it. Issue #160: the scheduler degrades to unseeded
	// rather than reverting on chain, which is right, but nothing recorded the
	// intent, so the degradation was invisible to everyone including the twelve
	// players who joined.
	ListSponsorshipShortfalls(ctx context.Context) ([]models.League, error)

	// SetPrizePool writes amount (atomic token units, decimal string) to
	// leagues.prize_pool only while the column still holds from, and reports
	// whether it wrote. The reconcile reads the pool before its eth_call, so a
	// CreditPrizePool that commits in between must not be overwritten.
	SetPrizePool(ctx context.Context, leagueID models.LeagueID, from, amount string) (bool, error)
}

// LeagueMembership is one user's relation to one league.
type LeagueMembership struct {
	Joined   bool
	Revealed bool
}

type LeagueParticipantRepo interface {
	Exists(ctx context.Context, leagueID models.LeagueID, userID models.UserID) (bool, error)
	ExistsDiscordUser(ctx context.Context, leagueID models.LeagueID, userID models.UserID, discordUserID string) (bool, error)
	// MembershipBulkByUser answers parallel to leagueIDs, in one query, so a
	// league list does not fan out N+1.
	MembershipBulkByUser(ctx context.Context, userID models.UserID, leagueIDs []models.LeagueID) ([]LeagueMembership, error)
	// MarkRevealedIfNull stamps revealed_at with the database clock while it is
	// NULL. A repeat, or a user with no row, affects 0 rows and is not an error.
	MarkRevealedIfNull(ctx context.Context, leagueID models.LeagueID, userID models.UserID) error
	Create(ctx context.Context, participation models.LeagueParticipant) error
	GetByLeagueAndUser(ctx context.Context, leagueID models.LeagueID, userID models.UserID) (models.LeagueParticipant, error)
	// GetByWalletAndLeague resolves a confirmed on-chain participant wallet.
	// It fails when more than one user has the same normalized wallet.
	GetByWalletAndLeague(ctx context.Context, walletAddress string, leagueID models.LeagueID) (models.LeagueParticipant, error)
	Update(ctx context.Context, participation models.LeagueParticipant) error
	// UpdateTeamAtomic locks the caller's participation row FOR UPDATE, passes it
	// to mutate, and writes the returned captain/players/reserves/swap_events in
	// the same transaction, so concurrent swaps serialize and a read-modify-write
	// on swap_events cannot lose an event. A non-nil error from mutate rolls the
	// tx back and is returned unchanged; ErrRecordNotFound when no row exists.
	// The pending match_participants rows of the same user follow the new
	// captain and players in the same transaction; a resolved row keeps the
	// lineup its score used.
	UpdateTeamAtomic(ctx context.Context, leagueID models.LeagueID, userID models.UserID, mutate func(current models.LeagueParticipant) (models.LeagueParticipant, error)) error
	ListByLeague(ctx context.Context, leagueID models.LeagueID) ([]models.LeagueParticipant, error)

	// CountByLeague returns the number of confirmed participants in the league.
	// pending_league_participants are excluded: a pending row exists before USDT
	// has been paid on-chain.
	CountByLeague(ctx context.Context, leagueID models.LeagueID) (int, error)

	// CountBulkByLeagues returns confirmed participant counts parallel to the
	// input slice (out[i] is the count for leagueIDs[i]), backed by one GROUP BY
	// so rendering a league list does not fan out N+1. Same confirmed-only
	// semantics as CountByLeague.
	CountBulkByLeagues(ctx context.Context, leagueIDs []models.LeagueID) ([]int, error)

	// ListConfirmedJoinedWaveIDs returns the distinct wave_ids the user has
	// confirmed participation in. pending_league_participants are excluded: a
	// pending row is a voucher issued, not USDT paid, and a streak bumps only on
	// on-chain confirmation.
	ListConfirmedJoinedWaveIDs(ctx context.Context, userID models.UserID) ([]uuid.UUID, error)

	// ListUserIDsByWave returns every user with a confirmed participation in any
	// league of waveID. Same pending exclusion as ListConfirmedJoinedWaveIDs.
	ListUserIDsByWave(ctx context.Context, waveID uuid.UUID) ([]models.UserID, error)

	// ListConfirmedJoinedWaveIDsBulk is ListConfirmedJoinedWaveIDs for many users
	// in one GROUP BY, keyed by user. A user with no confirmed joins is absent
	// from the map rather than present with an empty slice.
	//
	// The streak-reminder tick needs it to run badges.WalkStreak over a whole
	// candidate set without an N+1: the walk is the only authority on what a
	// streak is, so the tick must not reimplement it in SQL.
	ListConfirmedJoinedWaveIDsBulk(ctx context.Context, userIDs []models.UserID) (map[models.UserID][]uuid.UUID, error)
}

type CoinSnapshotRepo interface {
	CreateBulk(ctx context.Context, snapshots []models.CoinSnapshot) error
	// CreateBulkIfAbsent keeps an existing row on a (time, coin_id) conflict, so
	// the first price stored for a scoring boundary is the one every reader sees.
	CreateBulkIfAbsent(ctx context.Context, snapshots []models.CoinSnapshot) error
	// GetLatestByCoins returns the most recent snapshot for each coin.
	GetLatestByCoins(ctx context.Context, coinIDs []models.CoinID) (map[models.CoinID]models.CoinSnapshot, error)
	// GetClosestAtOrBefore returns the latest snapshot for each coin at or before
	// targetTime — the scoring baseline.
	GetClosestAtOrBefore(ctx context.Context, coinIDs []models.CoinID, targetTime time.Time) (map[models.CoinID]models.CoinSnapshot, error)
	// GetHourlySeriesSince returns one snapshot per clock hour for each coin at or
	// after since — the last snapshot inside each hour, oldest first. It is the
	// draft screen's trend line, so it downsamples in SQL: the tick writes six
	// rows an hour and a caller that read them all would carry six times the rows
	// to draw the same line. A coin with no snapshot in the window is absent.
	GetHourlySeriesSince(ctx context.Context, coinIDs []models.CoinID, since time.Time) (map[models.CoinID][]models.CoinSnapshot, error)

	// DeleteUnreferenced purges coin_snapshots rows no league's scoring can read
	// again. The scheduler accumulates a snapshot every 10m forever, but scoring
	// reads them only through GetClosestAtOrBefore at a league's StartTime, its
	// rounds' match_times (all <= EndTime), and its EndTime.
	//
	// A row (time, coin_id) is deleted only when both hold:
	//   1. time < cutoff (= now - retention) — a hard floor that never touches
	//      anything recent, so in-flight snapshotting and the live current-strength
	//      reads stay safe whatever the league-window logic below does.
	//   2. The row is inside no league's scoring window: there is no league L with
	//      coin_id ∈ L.supported_coins AND
	//      time >= L.start_time - baselineMargin AND time <= L.end_time.
	//
	// Why that is scoring-safe: the latest read a league makes is at its EndTime,
	// which is condition (2)'s upper bound. A baseline read at StartTime returns
	// the closest snapshot at or before StartTime, which can be slightly older —
	// hence the baselineMargin lower bound. Any active or future league has
	// end_time >= now, so its in-window rows are protected. What goes is the
	// between-window rows and the post-EndTime tails of ended leagues. Swap prices
	// live in league_participants.swap_events JSONB, so deleting their
	// coin_snapshots row is also safe.
	//
	// baselineMargin must exceed one snapshot interval (10m) so a pre-start
	// baseline is never the row immediately before the window. Returns the number
	// of rows deleted.
	DeleteUnreferenced(ctx context.Context, cutoff time.Time, baselineMargin time.Duration) (int64, error)
}

type MatchRepo interface {
	ListByLeague(ctx context.Context, leagueID models.LeagueID) ([]models.Match, []models.MatchParticipant, error)

	CreateWithParticipants(ctx context.Context, match models.Match, participants []models.MatchParticipant) (models.Match, error)

	// CreatePendingWithParticipants inserts a Match plus its MatchParticipant rows
	// for the pending lifecycle: callers pass participants with Score = nil and
	// Points = nil, and the parent Match with IsAutomaticWin = nil.
	//
	// The participant insert uses ON CONFLICT (league_id, round_number, user_id)
	// DO NOTHING against the match_participants_unique_round constraint, so
	// re-running pairing generation for an already-paired (league, round) is a
	// no-op. When every participant row already exists, the matches row rolls back
	// with the transaction and the returned match has ID == uuid.Nil and no error;
	// a caller that cares about the no-op case queries afterward.
	CreatePendingWithParticipants(ctx context.Context, match models.Match, participants []models.MatchParticipant) (models.Match, error)

	GetLatestByLeague(ctx context.Context, leagueID models.LeagueID) (models.Match, error)
	GetUserTotalPoints(ctx context.Context, leagueID models.LeagueID) (map[models.UserID]float32, error)
	GetParticipants(ctx context.Context, matchID uuid.UUID) ([]models.MatchParticipant, error)
	GetPointsBulk(ctx context.Context, participations []models.LeagueParticipant) ([]float32, error)

	// GetResolvedByLeagueAndUser returns the league's matches where the user has a
	// resolved (points IS NOT NULL) MatchParticipant row, ordered by round_number
	// ASC.
	GetResolvedByLeagueAndUser(ctx context.Context, leagueID models.LeagueID, userID models.UserID) ([]models.Match, error)

	// GetNextPendingForUser returns the caller's next pending match in the league,
	// where pending means mp_self.points IS NULL; ordered by round_number ASC,
	// LIMIT 1. Joins the opponent's user row for pfp_index and the opponent's
	// league_participants row for the per-league wallet_address.
	//
	// Returns gorm.ErrRecordNotFound when the caller has no pending match in the
	// league: not yet in_progress, ended with all rounds played, or the caller is
	// the round's unpaired participant.
	GetNextPendingForUser(ctx context.Context, leagueID models.LeagueID, userID models.UserID) (NextPendingMatch, error)

	// GetPendingByLeagueAndRound returns the pending Match rows in (leagueID,
	// roundNumber) with their MatchParticipant rows preloaded. Pending means the
	// match has at least one MatchParticipant with points IS NULL. Returns
	// ([], nil) when the round is fully resolved or not yet generated.
	GetPendingByLeagueAndRound(ctx context.Context, leagueID models.LeagueID, roundNumber int) ([]models.Match, error)

	// GetOpponentsByLeagueAndRound returns the head-to-head opponent of every
	// paired participant in (leagueID, roundNumber), keyed by user, in both
	// directions: a pair (a,b) yields map[a]=b and map[b]=a, so a caller can ask
	// from either side without a second lookup.
	//
	// An odd-N round's bye recipient has a match row with a single participant, so
	// the self-join yields nothing and they are absent from the map — a bye is not
	// an opponent. Pending rows count: the pairing exists from the moment
	// generateRound writes it.
	//
	// generateRound uses it to avoid pairing the same two players in consecutive
	// rounds. Returns an empty, non-nil map when the round has no matches.
	GetOpponentsByLeagueAndRound(ctx context.Context, leagueID models.LeagueID, roundNumber int) (map[models.UserID]models.UserID, error)

	// GetLowestPendingRound returns the lowest round_number in the league that
	// still has a pending match, using the same definition as
	// GetPendingByLeagueAndRound. Returns 0 when nothing is pending.
	//
	// It scans the whole league rather than the latest round: scheduler downtime
	// can leave a contiguous gap of unresolved rounds below a resolved latest
	// round, which a latest-round-only check reports as "nothing pending" while
	// those rounds stay unresolved forever. Their points then count as 0 in
	// GetUserTotalPoints and understate lp_earned.
	GetLowestPendingRound(ctx context.Context, leagueID models.LeagueID) (int, error)

	// UpdateResolution sets score and points on one match_participants row only
	// while its points column is NULL, so a re-run on a resolved row is a no-op
	// with no error. It writes the lineup the score describes with it: the row
	// carries whatever lineup the last writer left, and the score is computed
	// on the lineup at match_time, which a swap either side of that instant
	// moves. shortCoins is that lineup's Down set, narrowed to the same
	// starters, so the row's direction and its lineup can never describe
	// different teams.
	//
	// shortCoins must not be nil: the column is NOT NULL, and a nil slice
	// encodes as SQL NULL. models.StarterShorts and models.NormalizeShortCoins
	// both return an empty slice instead, and are the only intended sources.
	UpdateResolution(ctx context.Context, matchID uuid.UUID, userID models.UserID, score float64, points float32, captain models.CoinID, players []string, shortCoins []models.CoinID) error

	// UpdateAutomaticWin sets matches.is_automatic_win on one matches row only
	// while that column is NULL.
	UpdateAutomaticWin(ctx context.Context, matchID uuid.UUID, value bool) error
}

// XPRepo writes the XP ledger outside a league result. League XP is written
// by LeaderboardRepo.FinalizeLeague.
type XPRepo interface {
	// AwardBarMilestones pays every paid-league bar milestone that a user who
	// finished a league since the given time reached and was not yet paid. It
	// returns the xp_awarded notification rows it committed with the XP.
	AwardBarMilestones(ctx context.Context, since time.Time) ([]models.Notification, error)
	// LeagueXP is the XP each finisher of the league got, from its ledger
	// rows. A league finalized before the ledger shipped has none.
	LeagueXP(ctx context.Context, leagueID models.LeagueID) (map[models.UserID]float64, error)

	// Quests lists every quest row in sort order, disabled rows included.
	Quests(ctx context.Context) ([]models.Quest, error)
	// UpdateQuest writes the operator's fields of one quest (title,
	// description, url, xp, levels, enabled) and returns the row. A missing ID
	// returns a not-found error.
	UpdateQuest(ctx context.Context, q models.Quest) (models.Quest, error)
	// QuestFacts reads what pkg/quests needs to decide a player's quests.
	QuestFacts(ctx context.Context, user models.User) (quests.Facts, error)
	// ClaimQuest pays a verified claim in one transaction. It returns the XP it
	// paid and the xp_awarded notification row it committed, which has no ID
	// when the claim paid 0 XP. It refuses with ErrXPBanned,
	// ErrQuestAccountUsed or ErrQuestClaimed and then writes nothing.
	ClaimQuest(ctx context.Context, claim QuestClaim) (float64, models.Notification, error)
	// XPHistory returns up to limit ledger rows of the user, newest first,
	// from before the cursor (nil for the first page). earlier is users.xp
	// less the sum of every ledger row: the XP earned before the ledger.
	XPHistory(ctx context.Context, userID models.UserID, before *XPCursor, limit int) (rows []XPHistoryRow, earlier float64, err error)
	// Grant pays an operator's XP grant to one user, or to every user when
	// UserID is nil, and writes each paid user's xp_awarded notification row.
	// A banned user is skipped. A repeated grant ID pays nobody again. It
	// returns the users it paid.
	Grant(ctx context.Context, grant XPGrant) ([]models.UserID, error)
	// EachLedgerRow calls fn for every ledger row, oldest first, of one user
	// or of every user when userID is nil.
	EachLedgerRow(ctx context.Context, userID *models.UserID, fn func(LedgerRow) error) error

	// CurrentRepostPost is the repost quest's current post, nil when there
	// is none.
	CurrentRepostPost(ctx context.Context) (*models.RepostPost, error)
	// OfferRepostPost records a post that the poll found. It writes the post
	// only when its tweet ID is above every polled ID, and reports whether
	// it did.
	OfferRepostPost(ctx context.Context, post models.RepostPost) (bool, error)
	// RepostPollMark is the highest tweet ID that the poll has seen, 0 when
	// it has seen none. An admin's post counts only after the poll sees it.
	RepostPollMark(ctx context.Context) (int64, error)
	// SetRepostPost makes a post current now, as an admin's override. It
	// returns the row.
	SetRepostPost(ctx context.Context, post models.RepostPost) (models.RepostPost, error)

	// EnsureInviteCode returns the user's invite code, and makes one first
	// when the user has none.
	EnsureInviteCode(ctx context.Context, userID models.UserID) (string, error)
	// InviteCodeOwner is the user who holds an invite code. A missing code
	// returns a not-found error.
	InviteCodeOwner(ctx context.Context, code string) (models.User, error)
	// InvitedFriends lists the players who signed up with the inviter's
	// code, newest first.
	InvitedFriends(ctx context.Context, inviterID models.UserID) ([]InvitedFriend, error)
	// AwardInviteXP pays every invite reward that is due (docs/DECISIONS.md,
	// 2026-11-21): the friend's welcome XP, and the inviter's XP when the
	// funding check passes. A failed check writes an invite_voids row. It
	// returns the xp_awarded rows it committed and the invites still pending
	// past InvitePendingAlert.
	AwardInviteXP(ctx context.Context, sweep InviteSweep) (InviteSweepResult, error)
	// ApproveInvite pays a void invite reward, as an admin's override. It
	// refuses with ErrInviteNotVoid or ErrXPBanned and then writes nothing.
	ApproveInvite(ctx context.Context, friendID models.UserID, admin string) (models.Notification, error)
	// InviteVoids lists the void invites, newest first. overridden selects
	// the approved ones instead.
	InviteVoids(ctx context.Context, overridden bool, limit int) ([]InviteVoidRow, error)
}

// InviteStatus is what the inviter sees for one friend.
type InviteStatus string

const (
	InviteJoined   InviteStatus = "joined"
	InvitePlayed   InviteStatus = "played"
	InviteRewarded InviteStatus = "rewarded"
	InviteInReview InviteStatus = "in_review"
)

// InvitedFriend is one row of the inviter's list. Total counts every friend
// of the inviter, including the rows past the list's limit.
type InvitedFriend struct {
	Username  string
	CreatedAt time.Time
	Status    InviteStatus
	Total     int
}

// InviteSweep configures one AwardInviteXP run.
type InviteSweep struct {
	Now time.Time
	// SharedFunders is config invites.shared_funders, normalized.
	SharedFunders map[string]bool
}

// InvitePendingAlert is how long after the friend's first bar league ended
// an invite may stay pending before the sweep reports it.
const InvitePendingAlert = 48 * time.Hour

// InviteSweepResult is what one AwardInviteXP run did.
type InviteSweepResult struct {
	Sent []models.Notification
	// StalePending is the number of invites pending past InvitePendingAlert.
	StalePending int
}

// InviteVoidRow is one void invite for the admin panel.
type InviteVoidRow struct {
	models.InviteVoid
	FriendUsername  string
	InviterUserID   models.UserID
	InviterUsername string
}

// ErrInviteNotVoid: the invite has no void row, or an admin approved it.
var ErrInviteNotVoid = errors.New("the invite is not void")

// ErrQuestPostReplaced: the repost claim names a post that is not current.
var ErrQuestPostReplaced = errors.New("the repost quest's post was replaced")

// QuestClaim is a claim the handler verified. AccountID is the external
// account (X's user ID or a Discord user ID), empty for a quest without one,
// and AccountKind its network (quests.AccountKind).
type QuestClaim struct {
	UserID      models.UserID
	Quest       models.Quest
	Pay         []quests.Pay
	AccountKind string
	AccountID   string
	// PostID is the tweet ID a repost claim names, 0 for another quest. The
	// claim refuses with ErrQuestPostReplaced unless it is the current post.
	PostID int64
}

// XPCursor is the position of the last row of a history page.
type XPCursor struct {
	CreatedAt time.Time
	ID        uuid.UUID
}

// XPHistoryRow is one ledger row with what it refers to. League fields are
// set for a league row whose league and leaderboard row exist; QuestTitle for
// a quest row.
type XPHistoryRow struct {
	models.XPLedgerEntry
	LeagueName *string
	LpEarned   *float64
	Multiplier *float64
	QuestTitle *string
}

// XPGrant is an operator's grant. ID makes a repeated grant pay once.
type XPGrant struct {
	ID     uuid.UUID
	UserID *models.UserID
	XP     float64
	// Payload is the xp_awarded notification each paid player gets.
	Payload []byte
}

// LedgerRow is one ledger row for the CSV export.
type LedgerRow struct {
	models.XPLedgerEntry
	Username string
}

type LeaderboardRepo interface {
	// FinalizeLeague inserts the leaderboard rows (with lp_earned set by the
	// caller) and pays each row's user max(lp_earned, 0) * multiplier XP
	// through the XP ledger, in a single transaction.
	//
	// Idempotency: the caller must gate on ExistsByLeagueID first. The UNIQUE
	// (league_id, user_id) constraint on league_leaderboards is the backstop that
	// rolls back the whole tx, xp increments included, when a concurrent caller
	// races past the gate (D-14).
	//
	// When league.LeagueType == "scheduled", the same transaction also
	// increments users.leagues_won/leagues_lost, with
	// distribution.WinnerCutoff(rows) deciding winners. A custom league still
	// writes leaderboard rows with real lp_earned and rank but pays no XP and
	// skips the won/lost counters.
	FinalizeLeague(ctx context.Context, league models.League, rows []models.LeagueLeaderboard) error
	GetByLeagueID(ctx context.Context, leagueID models.LeagueID) ([]models.LeagueLeaderboard, error)
	ExistsByLeagueID(ctx context.Context, leagueID models.LeagueID) (bool, error)
}

// SettlementRepo holds each Merkle league's list and its leaves.
type SettlementRepo interface {
	// SaveList stores a list and its leaves. It replaces an unpublished list and
	// keeps a published one, so a publish retry cannot change what was paid out.
	SaveList(ctx context.Context, list models.SettlementList, leaves []models.SettlementLeaf) error
	// GetList returns the league's list, or nil when none is stored.
	GetList(ctx context.Context, leagueID models.LeagueID) (*models.SettlementList, error)
	// MarkPublished records the publish transaction only when every value the
	// chain committed matches the stored list.
	MarkPublished(ctx context.Context, leagueID models.LeagueID, kind uint8, root []byte, total string, listHash []byte, txHash string, at time.Time) (bool, error)
	// MarkClaimed records a paid leaf. It returns false when no such leaf is stored.
	MarkClaimed(ctx context.Context, leagueID models.LeagueID, index uint64, txHash string, at time.Time) (bool, error)
	// Leaves returns a league's leaves in index order.
	Leaves(ctx context.Context, leagueID models.LeagueID) ([]models.SettlementLeaf, error)
	// UnclaimedLeaves returns the unclaimed leaves of published lists that pay
	// one of accounts.
	UnclaimedLeaves(ctx context.Context, accounts []string) ([]models.SettlementLeaf, error)
	// PublishedLeaves returns every leaf of published lists that pays one of
	// accounts, claimed or not.
	PublishedLeaves(ctx context.Context, accounts []string) ([]models.SettlementLeaf, error)
	// MarkCancelled records the league's cancellation once.
	MarkCancelled(ctx context.Context, leagueID models.LeagueID, at time.Time) error
	// CancelledUnpublished lists the deployment's cancelled Merkle leagues whose
	// refund list is not published.
	CancelledUnpublished(ctx context.Context, deploymentID string) ([]models.League, error)
	// PendingOffsite returns every list whose file is not stored off-site yet,
	// oldest first.
	PendingOffsite(ctx context.Context) ([]models.SettlementList, error)
	// MarkOffsite records the off-site copy of the list with this hash. It
	// returns false when the league's list was replaced meanwhile.
	MarkOffsite(ctx context.Context, leagueID models.LeagueID, listHash []byte, at time.Time) (bool, error)
}

type RewardRepo interface {
	CreateBulk(ctx context.Context, rows []models.LeagueReward) error
	GetByLeagueID(ctx context.Context, leagueID models.LeagueID) ([]models.LeagueReward, error)
	GetByLeagueAndUser(ctx context.Context, leagueID models.LeagueID, userID models.UserID) (models.LeagueReward, error)

	// ListByUserID returns every league_rewards row for the user, claimed and
	// unclaimed, ordered by created_at DESC. Returns an empty slice — never nil —
	// and no error when the user has no rewards.
	ListByUserID(ctx context.Context, userID models.UserID) ([]models.LeagueReward, error)

	ExistsByLeagueID(ctx context.Context, leagueID models.LeagueID) (bool, error)

	// ExistsByWallet reports whether any league_rewards row exists for the wallet,
	// claimed or not. handleClaimed uses it to tell "all rows already claimed"
	// (sum=0, exists=true) from "no rows at all" (sum=0, exists=false); both are a
	// silent skip.
	ExistsByWallet(ctx context.Context, walletAddress string) (bool, error)

	// MarkClaimedByWallet flips every unclaimed league_rewards row for the wallet
	// in one UPDATE and returns rowsAffected so the caller can detect the zero-row
	// case. The repo lowercases the wallet at the boundary.
	//
	// maxBlock pairs with SumUnclaimedByWallet's filter: when non-nil, only rows
	// whose block_number is NULL or <= *maxBlock are flipped, so rewards written
	// by the live subscription after the Claimed event are not marked as part of
	// this claim. Legacy rows (block_number IS NULL) are always included.
	MarkClaimedByWallet(ctx context.Context, walletAddress string, txHash string, claimedAt time.Time, maxBlock *uint64) (int64, error)

	// SumUnclaimedByWallet returns the sum of amount_usdt over the wallet's
	// unclaimed rows plus the rows themselves, for the amount-mismatch debug log.
	// An empty result returns big.NewInt(0), a nil slice and no error.
	//
	// maxBlock, when non-nil, restricts the sum to rows whose block_number is NULL
	// or <= *maxBlock. handleClaimed must compare the on-chain Claimed amount
	// against the rewards that existed at that block height, not against current
	// DB state, which can already hold post-claim PrizeDistributed rows written by
	// the live WebSocket subscription while the catch-up cursor was behind. Legacy
	// rows (block_number IS NULL) are always included. nil disables the filter.
	SumUnclaimedByWallet(ctx context.Context, walletAddress string, maxBlock *uint64) (*big.Int, []models.LeagueReward, error)

	// ListWalletsWithUnclaimedRewards returns the distinct, lowercased wallets
	// with at least one unclaimed league_rewards row, bounding the periodic
	// claimable reconcile (the deep-reorg backstop) to wallets that are owed
	// money. Returns an empty slice — never nil — when nothing is owed.
	ListWalletsWithUnclaimedRewards(ctx context.Context) ([]string, error)
}

// ReferrerStats is one row of the admin referral analytics view, returned by
// ReferralRepo.ListReferrerStats: a user plus their aggregate referral
// performance. One row per user — every user appears, not only referrers, so an
// admin can promote anyone from the list. A user with no referral_code has
// ReferralCode "" (COALESCE, never NULL) and zeroed aggregates.
//
// ClaimedBadge and IsInfluencerReferrer are the columns badges.UserIsPro and
// referral.SplitBps need to derive the live split at the call site.
//
// FeesGenerated, FeesAssigned, FeesClaimed and RefereesCount are scoped to the
// `since` window ListReferrerStats was given, else all-time. FeesPending is
// never windowed: it is a live balance, not a flow. RefereesCountTotal is always
// all-time, because it feeds the pkg/referral tier ladder and a windowed referee
// count would silently collapse the split tier.
type ReferrerStats struct {
	PrivyUserID          models.UserID     `gorm:"column:privy_user_id"`
	Username             string            `gorm:"column:username"`
	ReferralCode         string            `gorm:"column:referral_code"`
	IsInfluencerReferrer bool              `gorm:"column:is_influencer_referrer"`
	ClaimedBadge         *models.BadgeTier `gorm:"column:claimed_badge"`
	// Note is the referrer's internal admin annotation (users.note); "" when
	// unset. Read-only here; UserRepo.SetNote writes it.
	Note string `gorm:"column:note"`
	// RefereesCount is the display count: windowed on users.created_at >= since
	// when since != nil, else all-time. Do not feed it to the tier ladder; use
	// RefereesCountTotal.
	RefereesCount int `gorm:"column:referees_count"`
	// RefereesCountTotal is always all-time, regardless of the window. Feed this,
	// never RefereesCount, to referral.SplitBps and ReferralsToNextSplit.
	RefereesCountTotal int `gorm:"column:referees_count_total"`
	// FeesGenerated is the gross owner-fee slice this referrer's referrals
	// produced, reconstructed from referral_credits as
	// SUM(ROUND(amount_usdt * 10000 / split_bps)) because amount_usdt is the
	// referrer's cut = grossOwnerFee * split_bps/10000. It is approximate:
	// attribution-time credits were integer-floored, so it can be off by a few
	// atomic units per credit. Windowed when since != nil.
	FeesGenerated int64 `gorm:"column:fees_generated"`
	// FeesAssigned is resolved in SQL, so the store is the single home of the
	// stock-versus-flow switch: FeesPending + FeesClaimed when since == nil, and a
	// windowed SUM(amount_usdt) over in-window credits when since != nil.
	FeesAssigned int64 `gorm:"column:fees_assigned"`
	// FeesPending is users.referral_earnings_pending unconditionally, never
	// windowed: it is a live balance, not a flow a date range can slice.
	FeesPending int64 `gorm:"column:fees_pending"`
	// FeesClaimed is users.referral_earnings_claimed (the authoritative all-time
	// balance) when since == nil, and SUM(referral_claims.amount_usdt) in window
	// when since != nil. The ledger is forward-only: it cannot see claims that
	// predate its deploy.
	FeesClaimed int64 `gorm:"column:fees_claimed"`
}

// ReferralPlatformTotals is the platform-wide referral aggregate returned by
// ReferralRepo.ReferralTotals.
type ReferralPlatformTotals struct {
	MissingFeeCount int64 `gorm:"column:missing_fee_count"`
	// TotalFeesGenerated sums exact gross fees, with split-based estimates for legacy credits.
	TotalFeesGenerated int64 `gorm:"column:total_fees_generated"`
	// TotalPaidOutInSplits = SUM(amount_usdt) over all referral_credits, the exact
	// sum of referrer cuts credited (0 when there are no credits).
	TotalPaidOutInSplits int64 `gorm:"column:total_paid_out_in_splits"`
}

// AdminAuditRepo owns the admin_audit_log table: an append-only record of
// privileged /admin actions. Decoupled from the users FK graph so a row survives
// user deletion (see models.AdminAuditLog).
type AdminAuditRepo interface {
	// Insert appends one audit row. Callers set AdminName (from the admin bearer
	// key or the admin session's email), Action, and the optional target fields;
	// ID and CreatedAt are DB-defaulted.
	Insert(ctx context.Context, entry models.AdminAuditLog) error
	// List returns audit rows newest-first. The handler validates limit and
	// offset.
	List(ctx context.Context, limit, offset int) ([]models.AdminAuditLog, error)
}

// AdminUserRepo owns the admin_users table (docs/ADMIN_AUTH.md): the human
// operators of the admin panel. Independent of the users table — admin identity
// is email plus argon2id password plus mandatory TOTP, never Privy.
type AdminUserRepo interface {
	// Create inserts a new enabled admin with the given email and PHC-encoded
	// argon2id password hash. Returns the created row (ID and CreatedAt are
	// DB-defaulted). A duplicate email surfaces as a DB unique-violation error.
	Create(ctx context.Context, email, passwordHash string) (models.AdminUser, error)
	// GetByEmail resolves an admin by exact email (unique index). Returns
	// gorm.ErrRecordNotFound on miss (catchable via store.IsErrNotFound).
	GetByEmail(ctx context.Context, email string) (models.AdminUser, error)
	// GetByID resolves an admin by primary key. Returns gorm.ErrRecordNotFound on
	// miss.
	GetByID(ctx context.Context, id uuid.UUID) (models.AdminUser, error)
	// SetTOTPSecret stores the AES-256-GCM-encrypted TOTP seed. Enrollment can
	// call it repeatedly when the operator restarts before activating; the seed
	// becomes authoritative only once SetTOTPEnrolled runs. Returns
	// ErrAdminTOTPEnrollmentChanged once the account is enrolled.
	SetTOTPSecret(ctx context.Context, id uuid.UUID, secretEnc string) error
	// SetTOTPEnrolled marks enrollment complete (totp_enrolled_at = at) after the
	// operator proved possession with a code from secretEnc. Returns
	// ErrAdminTOTPEnrollmentChanged when the account is already enrolled or its
	// stored seed is no longer secretEnc.
	SetTOTPEnrolled(ctx context.Context, id uuid.UUID, secretEnc string, at time.Time) error
	// ConsumeTOTPStep records step as the account's last accepted TOTP step.
	// Returns ErrAdminTOTPStepUsed when step is not later than the stored one,
	// so one code authenticates at most one request.
	ConsumeTOTPStep(ctx context.Context, id uuid.UUID, step int64) error
	// Disable sets disabled_at, locking the account out of login at once and
	// killing existing sessions on their next request, which the middleware
	// re-checks. Returns gorm.ErrRecordNotFound when no admin has that email.
	Disable(ctx context.Context, email string, at time.Time) error
	// RotatePassword replaces the password hash, sets password_rotated_at and
	// deletes that admin's sessions in one transaction, leaving the TOTP
	// enrollment. Returns the number of sessions deleted,
	// gorm.ErrRecordNotFound for an unknown email, or ErrAdminDisabled.
	RotatePassword(ctx context.Context, email, passwordHash string) (int64, error)
}

// AdminSessionRepo owns the admin_sessions table: opaque-cookie sessions for the
// admin panel. The primary key is the SHA-256 hash of the cookie token; the raw
// token is never stored (see models.AdminSession).
type AdminSessionRepo interface {
	// Create inserts a session row, built by the login handler with a fresh token
	// hash, totp_verified=false and a short pre-TOTP expiry.
	Create(ctx context.Context, session models.AdminSession) error
	// GetByTokenHash resolves a session by the hash of the presented cookie.
	// Returns gorm.ErrRecordNotFound on miss. The caller checks expiry against its
	// own clock (a test seam), so expired rows still resolve here.
	GetByTokenHash(ctx context.Context, tokenHash string) (models.AdminSession, error)
	// SetTOTPVerified flips totp_verified to true and extends expires_at — the
	// promotion from a password-only session to a fully authenticated one.
	SetTOTPVerified(ctx context.Context, tokenHash string, expiresAt time.Time) error
	// Delete removes a session (logout). Deleting an absent hash is a no-op.
	Delete(ctx context.Context, tokenHash string) error
	// DeleteExpiredBefore garbage-collects sessions with expires_at < cutoff.
	// Correctness never depends on it, because expiry is enforced on read; it only
	// keeps the table small.
	DeleteExpiredBefore(ctx context.Context, cutoff time.Time) (int64, error)
}

// ReferralRepo owns the whole referral domain: the users.referral_* columns and
// the referral_credits table. It is the one repo not named after a single table,
// because splitting a feature this small would scatter related logic.
//
// Idempotency and error semantics:
//   - The chain-mirror writers (MirrorReferralAccrued, MirrorReferralClaimed)
//     are idempotent on a replayed event: a duplicate is a no-op that returns
//     nil, not an error, so the scheduler event loop never livelocks. Referrers
//     self-claim on-chain via the Gateway, so the backend only mirrors and
//     referral_credits is fed solely by ReferralAccrued events.
//   - Code generation returns store.ErrCodeGenerationExhausted after 5
//     UNIQUE-collision retries (D-03).
//
// The repo trusts the caller: it does not pre-check amount > 0, splitBps > 0 or
// refereeID != referrerID. DB constraints are the backstop.
//
// There is no SetReferrer: UserRepo.Create sets the referrer link atomically.
type ReferralRepo interface {
	// SetGrossFee records the gross fee of the Base credit for one league and
	// referee.
	SetGrossFee(ctx context.Context, leagueID models.LeagueID, refereeID models.UserID, fee int64) error
	// GetCredit returns the Base credit for one league and referee.
	GetCredit(ctx context.Context, leagueID models.LeagueID, refereeID models.UserID) (models.ReferralCredit, error)

	// GetUserByCode looks up a user by referral_code, upper-casing the
	// caller-supplied code at the boundary. Returns gorm.ErrRecordNotFound on
	// miss (catchable via store.IsErrNotFound).
	GetUserByCode(ctx context.Context, code string) (models.User, error)

	// CountReferees returns the number of users whose referrer_user_id matches
	// referrerID.
	CountReferees(ctx context.Context, referrerID models.UserID) (int, error)

	// ListReferees returns every user who signed up with this user's referral
	// code, ordered created_at DESC with a privy_user_id ASC tiebreak for stable
	// ordering. Backed by idx_users_referrer_user_id. Returns an empty slice, not
	// an error, when the user has referred no one.
	ListReferees(ctx context.Context, referrerID models.UserID) ([]models.User, error)

	// SetReferrer records the referrer of a player who signed up without one.
	// It writes only a NULL referrer_user_id: the referrer earns from every
	// later league, so it is set once. Returns ErrReferrerAlreadySet when the
	// row has one, and ErrSelfReferral when the CHECK constraint trips.
	SetReferrer(ctx context.Context, refereeID, referrerID models.UserID) error

	// SetInfluencerFlag toggles users.is_influencer_referrer. Flipping it on also
	// generates and assigns a referral_code when the user has none. Turning it off
	// preserves the existing code.
	SetInfluencerFlag(ctx context.Context, userID models.UserID, isInfluencer bool) error

	// MirrorReferralAccrued upserts a referral_credits row from an on-chain
	// ReferralAccrued event and bumps users.referral_earnings_pending by the
	// chain-reported amount, atomically. The credit's amount is the contract's
	// accrued value, not a backend recompute; credit.SplitBps is informational
	// (the voucher bps when available, else 0).
	//
	// Idempotent on its source, (league_id, referee_user_id) for a Base credit
	// and source_event for a Solana one. The unique conflict from a replayed
	// event is swallowed to nil, so the event-replay loop never livelocks.
	MirrorReferralAccrued(ctx context.Context, credit models.ReferralCredit) error

	// MirrorReferralClaimed records an on-chain ReferralClaimed event at the
	// chain amount. The backend broadcasts nothing — referrers self-claim
	// on-chain via the Gateway — so this only mirrors the resulting on-chain state
	// into the read columns.
	//
	// The referral_claims ledger row and the claimed totals take claim.AmountUSDT
	// as passed in. Pending falls by the smaller of the claim and the mirrored
	// pending amount, so it never goes below 0. A duplicate (tx_hash, log_index)
	// hits the ledger's UNIQUE constraint; the tx rolls back and this method
	// returns nil.
	MirrorReferralClaimed(ctx context.Context, claim models.ReferralClaim) error

	// SumReferralPending is the sum of the pending referral balances on one
	// deployment. The scheduler's mirror check compares it with the chain's
	// referral pool.
	SumReferralPending(ctx context.Context, deploymentID string) (int64, error)

	// ListReferrerStats returns one ReferrerStats row per user — every user, not
	// only referrers, so an admin can pick anyone from the list and promote them
	// via POST /admin/users/influencer. A user with no code has ReferralCode "" and
	// zeroed aggregates. Ordered by fees_generated DESC then username ASC.
	//
	// since, when non-nil, scopes the flow metrics (fees_generated, fees_assigned,
	// fees_claimed, referees_count) to activity with created_at >= *since; nil
	// means all-time:
	//
	//   field          | since == nil (default)                | since != nil (windowed)
	//   ---------------|----------------------------------------|--------------------------------
	//   fees_generated | SUM(exact gross fee or legacy estimate)| same, credits with created_at >= since
	//                  | over all referral_credits              |
	//   fees_assigned  | referral_earnings_pending + claimed    | SUM(amount_usdt) over credits in window
	//   fees_pending   | referral_earnings_pending              | referral_earnings_pending (unconditional)
	//   fees_claimed   | referral_earnings_claimed              | SUM(referral_claims.amount_usdt) in window
	//   referees_count | COUNT(*) of all referees               | referees with users.created_at >= since
	//
	// RefereesCountTotal is always all-time regardless of since: it feeds the
	// pkg/referral tier ladder, which a windowed referee count would silently
	// collapse. Returns an empty, non-nil slice when there are no users.
	ListReferrerStats(ctx context.Context, since *time.Time) ([]ReferrerStats, error)

	// ReferralTotals returns platform-wide referral aggregates:
	// total_fees_generated (the same receipt-first calculation as ListReferrerStats, summed
	// over all referral_credits) and total_paid_out_in_splits (SUM of amount_usdt
	// over all referral_credits). Both are 0, not NULL, when there are no credits.
	//
	// since, when non-nil, restricts both aggregates to referral_credits with
	// created_at >= *since; nil is all-time. Both totals are credit-derived, so
	// windowing needs no stock-versus-flow split here.
	ReferralTotals(ctx context.Context, since *time.Time) (ReferralPlatformTotals, error)
}

type PendingLeagueRepo interface {
	Create(ctx context.Context, league models.PendingLeague) (models.PendingLeague, error)
	GetByID(ctx context.Context, id models.LeagueID) (models.PendingLeague, error)
	GetByName(ctx context.Context, name string) (models.PendingLeague, error)
	Delete(ctx context.Context, id models.LeagueID) error
	ExistsByName(ctx context.Context, name string) (bool, error)

	// BindCreatorWallet stores wallet as the creator of a pending league that
	// names none, and returns the creator the row holds afterwards. A creator
	// already stored wins, so the answer differs from wallet when another
	// wallet created the league.
	BindCreatorWallet(ctx context.Context, id models.LeagueID, wallet string) (string, error)

	// List returns every pending_leagues row, newest first (created_at DESC). The
	// table is small by construction — a row exists only between createLeague
	// voucher issuance and either on-chain confirmation or the TTL sweep
	// (DeleteStaleBefore) — so there is no pagination. It backs the admin surface,
	// where a league created but never confirmed on-chain sits.
	List(ctx context.Context) ([]models.PendingLeague, error)

	// MarkVoucherSigned sets voucher_signed_at to now on the pending league. A
	// Base create calls it before it signs a voucher. It reports false when the
	// pending league no longer exists.
	MarkVoucherSigned(ctx context.Context, id models.LeagueID) (bool, error)

	// DeleteStaleBefore deletes pending_leagues rows whose last voucher was
	// signed strictly before cutoff and returns the number removed. The scheduler's TTL sweep reaps
	// pending leagues whose voucher expired without producing an on-chain
	// LeagueCreated; the row would otherwise live forever. cutoff is
	// now - (voucher validity + buffer), so a row goes only once its voucher can
	// no longer be redeemed. Rows on a Solana deployment are skipped: the Solana
	// event reader expires them once it knows the League account never landed.
	DeleteStaleBefore(ctx context.Context, cutoff time.Time) (int64, error)
}

type PendingLeagueParticipantRepo interface {
	Create(ctx context.Context, participation models.PendingLeagueParticipant) error
	GetByLeagueAndUser(ctx context.Context, leagueID models.LeagueID, userID models.UserID) (models.PendingLeagueParticipant, error)
	GetByWalletAndLeague(ctx context.Context, walletAddress string, leagueID models.LeagueID) (models.PendingLeagueParticipant, error)
	// GetApplicationOwner returns the account that holds the wallet's application
	// in the league. It finds nothing on a legacy Base league.
	GetApplicationOwner(ctx context.Context, deploymentID string, leagueID models.LeagueID, walletAddress string) (models.UserID, error)
	Delete(ctx context.Context, leagueID models.LeagueID, userID models.UserID) error
	// DeleteOnWallet deletes the user's pending team only while it names the wallet.
	DeleteOnWallet(ctx context.Context, leagueID models.LeagueID, userID models.UserID, walletAddress string) error
	Exists(ctx context.Context, leagueID models.LeagueID, userID models.UserID) (bool, error)
	// MarkVoucherSigned sets voucher_signed_at to now on the user's pending team
	// while it names the wallet. A Base join calls it before it signs a voucher.
	// It reports false when no such team exists.
	MarkVoucherSigned(ctx context.Context, leagueID models.LeagueID, userID models.UserID, walletAddress string) (bool, error)

	// DeleteStaleBefore deletes pending_league_participants rows whose last
	// voucher was signed strictly before cutoff, and returns the number removed.
	// The scheduler's TTL sweep reaps join intents whose voucher expired before
	// the user submitted the on-chain applyLeague tx; the row would otherwise
	// persist forever. Rows of a league on a Solana deployment are skipped, as
	// for pending leagues.
	DeleteStaleBefore(ctx context.Context, cutoff time.Time) (int64, error)
}

type VoucherRepo interface {
	Create(ctx context.Context, voucher models.Voucher) error
	Delete(ctx context.Context, digest string) error
	GetLatestUnconsumedByWallet(ctx context.Context, walletAddress string, selector string) (models.Voucher, error)
	GetLatestUnconsumedByUserAndLeague(ctx context.Context, userID models.UserID, leagueID models.LeagueID, selector string) (models.Voucher, error)
	GetLatestUnconsumedByWalletAndLeague(ctx context.Context, walletAddress string, leagueID models.LeagueID, selector string) (models.Voucher, error)
	MarkConsumed(ctx context.Context, digest string, consumedAt time.Time) error

	// GetBySignature returns the voucher row whose `signature` column matches
	// exactly. handleLeagueCreated's crash-recovery fallback uses it to map a
	// decoded calldata signature back to the originating pending UUID. Returns
	// gorm.ErrRecordNotFound (caught by IsErrNotFound) when not found.
	GetBySignature(ctx context.Context, signature string) (models.Voucher, error)
}

// ContractEventRepo owns the contract_events table, the chain-event inbox. Its
// UNIQUE(tx_hash, log_index) key makes it the idempotency ledger for
// at-least-once WebSocket and catch-up delivery.
type ContractEventRepo interface {
	// MarkProcessed idempotently claims the event identified by (tx_hash,
	// log_index) with INSERT ... ON CONFLICT (tx_hash, log_index) DO NOTHING. It
	// returns true when this call inserted the row (the first delivery — run the
	// event's side-effects) and false when the row existed (a replay — skip).
	//
	// Run it inside Store.WithTx so the marker commits in the same transaction as
	// the handler's core financial writes: a crash can then never leave a
	// committed side-effect without its marker, or the reverse. That is what makes
	// the wrapped core exactly-once instead of at-least-once.
	MarkProcessed(ctx context.Context, event models.ContractEvent) (bool, error)

	// IsProcessed reports whether a marker for (tx_hash, log_index) exists.
	// Handlers whose body cannot fit one transaction — a multi-repo core with a
	// best-effort tail — check at entry and mark after the body. Those bodies are
	// individually idempotent, so marker-last only skips redundant replay work: a
	// crash before the mark re-runs the idempotent body next time.
	IsProcessed(ctx context.Context, txHash string, logIndex int) (bool, error)
}

type ChainSyncStateRepo interface {
	Get(ctx context.Context) (models.ChainSyncState, error)
	Update(ctx context.Context, blockNumber uint64) error
}

// SchedulerHeartbeatRepo records the last successful run of each scheduler
// ticker for liveness probing.
type SchedulerHeartbeatRepo interface {
	// Upsert writes or refreshes the heartbeat row for tickerName, setting
	// last_run_at = now() and last_processed_block = block (nil for a time-based
	// ticker with no chain cursor). Called on a ticker's successful completion, so
	// a missing or stale row signals a wedged loop.
	Upsert(ctx context.Context, tickerName string, lastProcessedBlock *uint64) error
}

// NotificationRepo is the in-app notification feed.
type NotificationRepo interface {
	// Create inserts a notification. The caller marshals the typed payload with
	// pkg/notifications.MarshalPayload first.
	Create(ctx context.Context, n models.Notification) (models.Notification, error)

	// ListByUser returns notifications addressed to userID, ordered by created_at
	// DESC. With includeRead false, only rows with read_at IS NULL are returned,
	// which hits idx_notifications_user_unread.
	ListByUser(ctx context.Context, userID models.UserID, includeRead bool) ([]models.Notification, error)

	// GetByID fetches one notification for ownership and existence checks. Returns
	// ErrRecordNotFound when the id does not exist. The caller compares UserID and
	// answers 404, so the existence of another user's notification never leaks.
	GetByID(ctx context.Context, id uuid.UUID) (models.Notification, error)

	// MarkRead sets read_at = NOW() for (id, userID). Gated on user_id so a
	// guessed UUID cannot mark another user's notification read, and on read_at IS
	// NULL so a repeated POST preserves the original timestamp. Returns 1 when a
	// row was just marked and 0 when the row was already read or the (id, userID)
	// pair matches nothing; the caller separates those two via GetByID.
	MarkRead(ctx context.Context, id uuid.UUID, userID models.UserID) (int64, error)

	// CreateBroadcast writes one row per user — the same type and payload for
	// everybody — in a single INSERT ... SELECT, and returns the recipients. N
	// Create calls would put N round-trips on a scheduler tick that is already
	// holding a chain-event handler open.
	//
	// `exclude` drops users who must not receive it: for a published league that
	// is its creator, who is already in it. The returned slice must reflect the
	// rows actually inserted, because the push dispatcher fans out to it.
	CreateBroadcast(ctx context.Context, t models.NotificationType, payload string, exclude []models.UserID) ([]models.UserID, error)

	// CreateOnce is Create for a notification that must exist at most once per
	// (user, subject), where a partial unique index on `notifications` names the
	// subject. Returns false when the row already existed.
	//
	// A ticker-driven caller re-evaluates the same condition every few minutes, so
	// only the database can decide who is new. The caller gates its push on the
	// bool, so a repeat tick re-sends nothing.
	CreateOnce(ctx context.Context, n models.Notification) (created bool, err error)
}

// PushRepo owns reaching a user outside the app: the browsers that granted
// permission, and the per-type switches that decide whether to use them.
//
// Subscriptions and preferences share a repo because SubscriptionsToNotify
// answers both at once — which endpoints this notification should go to — and
// splitting them would mean two round-trips and a join done in Go.
type PushRepo interface {
	// UpsertSubscription registers a browser, keyed on endpoint. An upsert, not an
	// insert: the same browser can post the same endpoint again after the server
	// pruned its row, or a second account can sign in on the device, and neither
	// is an error.
	//
	// The row re-points at the new owner, because one browser holds one endpoint.
	// Leaving it attached to the previous user would send that user's prize
	// notifications to somebody else's screen.
	UpsertSubscription(ctx context.Context, sub models.PushSubscription) (models.PushSubscription, error)

	// DeleteSubscription removes one endpoint owned by userID — turning push off
	// on this device. Scoped to the owner so an endpoint string learned elsewhere
	// cannot silence another account.
	DeleteSubscription(ctx context.Context, userID models.UserID, endpoint string) (int64, error)

	// DeleteSubscriptionByEndpoint removes an endpoint regardless of owner: the
	// gone path, not a user action. A push service answering 404 or 410 says the
	// browser is permanently unreachable, and the row would otherwise be retried
	// on every future notification.
	DeleteSubscriptionByEndpoint(ctx context.Context, endpoint string) (int64, error)

	// ListSubscriptions returns every browser registered to userID, so the
	// settings screen can say how many devices are on.
	ListSubscriptions(ctx context.Context, userID models.UserID) ([]models.PushSubscription, error)

	// MarkSubscriptionSuccess stamps last_success_at. Best-effort liveness for
	// operators; nothing reads it on the send path.
	MarkSubscriptionSuccess(ctx context.Context, id uuid.UUID) error

	// SubscriptionsToNotify is the send path's only query: every subscription
	// belonging to a user in userIDs who has not turned type t off. The default is
	// on, so it is a LEFT JOIN with COALESCE rather than an inner join — a user
	// who never opened the settings screen has no preference row and must still be
	// reachable.
	SubscriptionsToNotify(ctx context.Context, t models.NotificationType, userIDs []models.UserID) ([]models.PushSubscription, error)

	// ListPreferences returns only the rows the user has touched. Callers fill the
	// rest in from the default; the table carries no row per (user, type) that
	// nobody has changed.
	ListPreferences(ctx context.Context, userID models.UserID) ([]models.NotificationPreference, error)

	// SetPreference upserts one switch.
	SetPreference(ctx context.Context, userID models.UserID, t models.NotificationType, enabled bool) error
}

// TelegramRepo owns the group chats the announcement bot belongs to. The
// webhook handler is the only writer, so the table tracks Telegram's own
// membership rather than an admin surface (see models.TelegramChat).
type TelegramRepo interface {
	// UpsertChat records, or refreshes the title of, an active membership. Called
	// when a my_chat_member update reports the bot as creator, administrator,
	// member or restricted — every status that still lets it post. eventAt is
	// Telegram's own timestamp for the update, not now(): an update whose eventAt
	// is not strictly after the stored one is a no-op, because Telegram's webhook
	// delivery over up to 40 concurrent connections carries no ordering guarantee
	// and a stale "member" must not resurrect a chat the bot has left.
	UpsertChat(ctx context.Context, chatID int64, chatType, title string, eventAt time.Time) error

	// RemoveChat deletes a membership the bot no longer holds — a my_chat_member
	// update reporting left or kicked. Removing a chat that was never stored, or
	// was already removed, is a no-op rather than an error, because Telegram
	// retries can redeliver the same update. Same eventAt ordering guard as
	// UpsertChat.
	RemoveChat(ctx context.Context, chatID int64, eventAt time.Time) error

	// ListActiveChats is the send path's whole audience: every group the bot can
	// currently reach.
	ListActiveChats(ctx context.Context) ([]models.TelegramChat, error)

	// MarkAnnounced records that leagueID has been announced to Telegram groups
	// and reports whether this call is the one that did it. This channel needs its
	// own dedup signal: EmitLeaguePublished's recipient count reads zero both on a
	// replay and on a fresh deployment with no registered users, and those are not
	// the same thing here.
	MarkAnnounced(ctx context.Context, leagueID models.LeagueID) (bool, error)
}

type DiscordPostRepo interface {
	Claim(ctx context.Context, leagueID models.LeagueID, kind string, round int) (bool, error)
	SetMessageID(ctx context.Context, leagueID models.LeagueID, kind string, round int, messageID string) error
}

// ProPurchaseRepo owns the pending_pro_purchases and pro_purchases tables behind
// the paid-PRO badge purchase path.
//
// The two-table pending/confirmed pattern mirrors pending_leagues -> leagues: an
// API-side row binds (user_id, wallet_address) before the on-chain tx is
// broadcast, and the scheduler promotes it to a confirmed pro_purchases row when
// the ProBought event lands.
//
// Wallet normalization happens at the boundary (LOWER(wallet_address)), so
// callers can pass mixed-case checksum addresses directly. Every read and write
// names the deployment that takes the payment.
type ProPurchaseRepo interface {
	// CreatePending inserts a pending_pro_purchases row just before the frontend
	// broadcasts buyPRO. A UNIQUE(deployment_id, LOWER(wallet_address)) violation
	// — an open pending row already exists for the wallet on that deployment —
	// returns store.ErrProPurchasePendingExists, which the handler maps to 409
	// pending_purchase_exists.
	CreatePending(ctx context.Context, p models.PendingProPurchase) (models.PendingProPurchase, error)

	// GetPendingByWallet returns the open pending row for the wallet, lowercased
	// at the boundary. Returns gorm.ErrRecordNotFound (catchable via
	// store.IsErrNotFound) when no pending row exists.
	GetPendingByWallet(ctx context.Context, deploymentID, walletAddress string) (models.PendingProPurchase, error)

	// ConfirmFromPending promotes the pending row to pro_purchases in one
	// transaction: SELECT FOR UPDATE the pending row by wallet, INSERT
	// pro_purchases, DELETE pending. A UNIQUE(deployment_id, tx_hash) violation is
	// an idempotent replay — it returns the existing pro_purchases row and its user_id with no
	// error. No pending row returns gorm.ErrRecordNotFound so the scheduler can
	// log and skip instead of livelocking.
	//
	// onChainAmount is the value actually transferred (ProBought.amount, atomic
	// units as a decimal string) and is what pro_purchases.amount stores, not the
	// init-time quote on the pending row, which can be stale.
	ConfirmFromPending(ctx context.Context, deploymentID, walletAddress, txHash, onChainAmount string, blockNumber uint64, purchasedAt time.Time) (models.ProPurchase, models.UserID, error)

	// GetByTxHash returns the confirmed pro_purchases row for a tx hash, or
	// gorm.ErrRecordNotFound (catchable via store.IsErrNotFound). The scheduler
	// uses it as the ProBought idempotency pre-check and to recover the user_id,
	// so a replay can re-affirm the PRO badge when an earlier pass committed the
	// purchase but not the badge.
	GetByTxHash(ctx context.Context, deploymentID, txHash string) (models.ProPurchase, error)

	// DeleteStalePendingBefore deletes pending_pro_purchases rows created strictly
	// before cutoff and returns the number removed. Without the scheduler's TTL
	// sweep an abandoned purchase intent would block the wallet's pending slot
	// on that deployment forever. Only the pending side is swept; confirmed
	// pro_purchases rows are permanent.
	DeleteStalePendingBefore(ctx context.Context, cutoff time.Time) (int64, error)
}

// ScheduledJobRepo owns the scheduled_jobs table: one row per recurring
// league. The boot reconcile enables the jobs the configuration names, so an
// operator edit takes effect on the next tick with no reload path.
type ScheduledJobRepo interface {
	// ListEnabled returns every job with enabled = true, ordered by
	// display_name. The tick reads the table on every pass and holds no
	// cache, so this is the whole reload mechanism.
	ListEnabled(ctx context.Context) ([]models.ScheduledJob, error)
	// ListOneShotDue is the set the one-shot tick plans: jobs that mint once
	// and are either enabled, or disabled with a failure still worth retrying.
	//
	// The second arm exists because a one-shot job retires itself on the CLAIM.
	// A mint that then fails leaves a disabled job with an open failed fire, and
	// without this the operator's single league is lost to a log line.
	// The league tick lists enabled jobs only, so this list is what retries
	// that failed fire.
	ListOneShotDue(ctx context.Context) ([]models.ScheduledJob, error)
	// GetByID returns one job by primary key. It reports
	// gorm.ErrRecordNotFound on a miss.
	GetByID(ctx context.Context, id uuid.UUID) (*models.ScheduledJob, error)
	// UpsertByName inserts the job or refreshes its mutable columns by
	// display_name. It never overwrites last_fire_at or next_index, so
	// re-running the importer cannot rewind the cursor or the counter. The
	// job carries its database ID on return, on both paths.
	UpsertByName(ctx context.Context, job *models.ScheduledJob) error
	// ClaimFire takes ownership of one scheduled time and records the
	// decision in the same transaction. It returns (nil, 0, nil) when
	// another caller owns the cursor, the existing row with index 0 when
	// the fire is already decided, and the new row with the claimed #N
	// index when this call won. Callers branch on row Status, never on
	// index alone.
	ClaimFire(ctx context.Context, jobID uuid.UUID, prev *time.Time, fire time.Time, status, reason string) (row *models.ScheduledJobFire, index int, claimed bool, err error)
	// ListOpenFailures returns this job's failed or claimed fires whose
	// enrollment window still contains now, oldest first. A rewound cursor
	// would race the claim, so retries read their own rows here instead.
	ListOpenFailures(ctx context.Context, jobID uuid.UUID, now time.Time, enrollment time.Duration) ([]models.ScheduledJobFire, error)
	// List returns every job, enabled or not, ordered by display_name.
	List(ctx context.Context) ([]models.ScheduledJob, error)
	// ClaimForManualMint takes a fire an operator is minting by hand and
	// returns the display index to render.
	//
	// It converts a `skipped` row, which is the row catch-up writes for the
	// fire an outage swallowed and therefore the only one an operator ever
	// needs. It refuses `minted` and an in-flight `claimed`: the first is the
	// duplicate this design exists to stop, the second may be on the wire.
	ClaimForManualMint(ctx context.Context, jobID uuid.UUID, fire time.Time) (index int, err error)

	// Create inserts one job. The admin panel owns every column, so unlike
	// UpsertByName this refuses a duplicate display name rather than silently
	// adopting the existing row.
	Create(ctx context.Context, job *models.ScheduledJob) error
	// Update writes the mutable columns of one job by id. The cursor and the
	// counter are NOT mutable here: only a claim moves them, or a rewound
	// cursor would re-plan fires the unique index then refuses, on every tick.
	Update(ctx context.Context, job *models.ScheduledJob) error
	// SetEnabled pauses or resumes ONE job, which is the only way `enabled`
	// ever changes after the cutover. Migration 028 sets it once; nothing
	// rewrites it at boot.
	SetEnabled(ctx context.Context, id uuid.UUID, enabled bool) error
	// Delete removes a job that has never fired. A job with history is
	// disabled instead — its fire rows are what refuse a replay, and
	// scheduled_job_fires_job_fkey is ON DELETE RESTRICT to make that true in
	// the database rather than only in a handler.
	Delete(ctx context.Context, id uuid.UUID) error
	// CountFires reports how many decisions this job has recorded.
	CountFires(ctx context.Context, id uuid.UUID) (int64, error)
}

// ScheduledJobFireRepo owns the scheduled_job_fires table: one row per
// decision per scheduled time. The unique index on (job_id, fire_at) makes
// a replay find the row and stop.
type ScheduledJobFireRepo interface {
	// SetOutcome settles one fire: it moves the row ClaimFire wrote to a
	// terminal status and links the league rows the mint produced. A nil
	// leagueID or pendingID writes NULL.
	//
	// It keys on (job_id, fire_at), which IS the fire's identity and which
	// every caller already holds. Without this call every claimed fire stays
	// `claimed` forever: the audit trail never names its league, and a manual
	// mint can never convert the row, because ClaimForManualMint refuses a
	// claimed one as possibly on the wire.
	SetOutcome(ctx context.Context, jobID uuid.UUID, fireAt time.Time, status, reason string, leagueID, pendingID *uuid.UUID) error
	// RecordFire inserts one fire row as given. A duplicate (job_id,
	// fire_at) reports a unique-violation error; ClaimFire is the path
	// that treats a duplicate as an answer instead.
	RecordFire(ctx context.Context, fire models.ScheduledJobFire) error
}

type SeenRepo interface {
	RecordSeenDay(ctx context.Context, userID models.UserID, day time.Time) (bool, error)
}

type SeenStore interface {
	Seen() SeenRepo
}

// ProCodeRepo owns pro_codes, the single-use codes that grant PRO.
type ProCodeRepo interface {
	// CreateBatch inserts codes as one batch and returns them. It regenerates
	// a code that collides with an existing one.
	CreateBatch(ctx context.Context, batchID uuid.UUID, label, createdBy string, count int) ([]models.ProCode, error)
	// List returns one page of codes newest first, with the redeeming
	// player's username, and the number of codes that match the filter.
	List(ctx context.Context, filter ProCodeFilter) ([]ProCodeRow, int, error)
	// Batches counts every batch's codes by state, newest batch first.
	Batches(ctx context.Context) ([]ProCodeBatchSummary, error)
	// Redeem stamps a free code for the user. It refuses with
	// ErrProCodeNotFound, ErrProCodeRedeemed, ErrProCodeRevoked or
	// ErrProCodeUserRedeemed. Run it in the transaction that grants the badge.
	Redeem(ctx context.Context, code string, userID models.UserID, at time.Time) (models.ProCode, error)
	// Revoke stamps a free code as revoked. A revoked code stays revoked, and
	// a repeat is a no-op. It refuses a redeemed code with ErrProCodeRedeemed.
	Revoke(ctx context.Context, code, by string, at time.Time) (models.ProCode, error)
}

// ProCodeFilter narrows ProCodeRepo.List. A zero field matches every code.
type ProCodeFilter struct {
	BatchID *uuid.UUID
	Status  models.ProCodeStatus
	// Query matches part of the code or of the redeemer's username, in any
	// case.
	Query  string
	Limit  int
	Offset int
}

// ProCodeBatchSummary is one batch with its codes counted by state.
type ProCodeBatchSummary struct {
	BatchID    uuid.UUID `gorm:"column:batch_id" json:"batch_id"`
	BatchLabel string    `gorm:"column:batch_label" json:"batch_label"`
	CreatedAt  time.Time `gorm:"column:created_at" json:"created_at"`
	Total      int       `gorm:"column:total" json:"total"`
	Free       int       `gorm:"column:free" json:"free"`
	Redeemed   int       `gorm:"column:redeemed" json:"redeemed"`
	Revoked    int       `gorm:"column:revoked" json:"revoked"`
}

// ProCodeRow is one code plus the username of the player who redeemed it.
type ProCodeRow struct {
	models.ProCode
	RedeemedUsername *string `gorm:"column:redeemed_username"`
}

// ProCodeStore is a separate interface so that the many partial fake stores
// in tests do not each need a stub.
type ProCodeStore interface {
	ProCode() ProCodeRepo
}

// BotStore is a separate interface so that the many partial fake stores in
// tests do not each need a stub (docs/DECISIONS.md, 2026-12-03).
type BotStore interface {
	Bot() BotRepo
}

// BotPlan is one change to the bots of one competition. ApplyPlan writes it
// in one transaction.
type BotPlan struct {
	Allocation models.BotAllocation
	// NewBots are users rows to create before Add refers to them.
	NewBots []models.User
	Add     []models.BotEntry
	// Remove are entries to delete. A joined entry also loses its
	// league_participants row.
	Remove []models.BotEntry
	// ExpectedEntries is the number of entries the caller read before it
	// planned. ApplyPlan refuses with ErrBotPlanStale when the competition
	// holds another number, because two plans from one read would both add.
	ExpectedEntries int
	// RemoveJoined allows Remove to take a joined bot. The caller sets it only
	// before the league starts, so no match holds the bot yet. An entry that
	// joined after the caller read it is checked again here.
	RemoveJoined bool
}

// ErrBotPlanStale means the bots of the competition changed after the caller
// read them. The caller reads again and plans again.
var ErrBotPlanStale = errors.New("the bots changed after they were read")

// BotNameSample is what the bot name and icon draw reads from real players.
type BotNameSample struct {
	RealUsernames []string
	RealPfps      []int
	// AllUsernames holds every username, real and bot, for the look-alike
	// check.
	AllUsernames []string
}

type BotRepo interface {
	// GetAllocation returns the allocation of a competition. ok is false when
	// there is none.
	GetAllocation(ctx context.Context, mode models.GameMode, competitionID uuid.UUID) (alloc models.BotAllocation, ok bool, err error)
	// Entries lists the bots planned into a competition, joined or not.
	Entries(ctx context.Context, mode models.GameMode, competitionID uuid.UUID) ([]models.BotEntry, error)
	// NameSample reads the newest realLimit real players' names and icons,
	// and every username.
	NameSample(ctx context.Context, realLimit int) (BotNameSample, error)
	// IdleBots returns up to limit bots, in random order, that hold no entry
	// in the competition.
	IdleBots(ctx context.Context, mode models.GameMode, competitionID uuid.UUID, limit int) ([]models.User, error)
	// ApplyPlan writes the allocation, the new bots, and the entry changes in
	// one transaction. It locks the allocation row first, so two plans for one
	// competition run one after the other. It returns ErrBotPlanStale when the
	// entries are not the ones the plan was made from.
	ApplyPlan(ctx context.Context, plan BotPlan) error
	// DueEntries returns up to limit entries of a mode that are not joined and
	// whose JoinAt is at or before now, oldest first.
	DueEntries(ctx context.Context, mode models.GameMode, now time.Time, limit int) ([]models.BotEntry, error)
	// JoinLeague stamps the entry joined and writes the bot's
	// league_participants row, in one transaction. An entry that is gone or
	// already joined writes nothing, so a bot removed during the join never
	// enters the league. A bot already in the league keeps its row.
	JoinLeague(ctx context.Context, entry models.BotEntry, participant models.LeagueParticipant, at time.Time) error
	// DropEntry deletes one entry that has not joined.
	DropEntry(ctx context.Context, entry models.BotEntry) error
}

type KPIDayRepo interface {
	ListByRange(ctx context.Context, start, end time.Time) ([]models.KPIDay, error)
	LatestRecompute(ctx context.Context) (models.KPIRecomputeRequest, bool, error)
	CreateRecompute(ctx context.Context, request models.KPIRecomputeRequest) (models.KPIRecomputeRequest, bool, error)
}

type KPIDayStore interface {
	KPIDay() KPIDayRepo
}

type Store interface {
	IsErrNotFound(err error) bool
	IsErrAmbiguousContractID(err error) bool

	User() UserRepo
	League() LeagueRepo
	LeagueParticipant() LeagueParticipantRepo
	CoinSnapshot() CoinSnapshotRepo
	Match() MatchRepo
	Leaderboard() LeaderboardRepo
	XP() XPRepo
	Reward() RewardRepo
	Referral() ReferralRepo
	AdminAudit() AdminAuditRepo
	AdminUser() AdminUserRepo
	AdminSession() AdminSessionRepo
	ProPurchase() ProPurchaseRepo

	PendingLeague() PendingLeagueRepo
	PendingLeagueParticipant() PendingLeagueParticipantRepo
	Voucher() VoucherRepo
	ContractEvent() ContractEventRepo
	ChainSyncState() ChainSyncStateRepo
	SchedulerHeartbeat() SchedulerHeartbeatRepo
	Notification() NotificationRepo
	Push() PushRepo
	Telegram() TelegramRepo
	DiscordPost() DiscordPostRepo
	ScheduledJob() ScheduledJobRepo
	ScheduledJobFire() ScheduledJobFireRepo
	Settlement() SettlementRepo

	Notify(ctx context.Context, channel, payload string) error

	// WithTx runs fn inside a single database transaction. The Store handed to fn
	// has every repo bound to that transaction, so writes spanning repos commit or
	// roll back together. A non-nil error from fn rolls back; nil commits. The
	// chain-event handlers use it to commit a contract_events marker
	// (ContractEvent().MarkProcessed) in the same tx as their financial writes,
	// which is what makes them exactly-once.
	//
	// Postgres aborts the entire transaction on the first statement error, so a
	// best-effort, log-and-continue step cannot live inside fn — an advisory
	// side-effect such as a notification or badge emit must run outside WithTx.
	WithTx(ctx context.Context, fn func(tx Store) error) error
}
