package main

import (
	"context"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/badges"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/google/uuid"
	"gorm.io/gorm"
)

// --- Focused in-memory store fake for the eager-demotion pass ----------------
//
// Co-located in this _test.go file so it never reaches the production binary.
// Scoped to exactly the methods demoteLapsedPros → MaybeEmitBadgeTransitions →
// badges.ComputeStreak touch:
//
//   - User().ListEagerDemotionCandidates  (the candidate query under test)
//   - User().GetByPrivyID                 (MaybeEmitBadgeTransitions read)
//   - User().ClearClaimedBadge            (the demotion WRITE we assert on)
//   - User().SetLastNotifiedStreak        (idempotency anchor write)
//   - LeagueParticipant().ListConfirmedJoinedWaveIDs (streak input)
//   - League().ListWavesAfterEnrollmentStart         (streak input)
//   - Notification().Create               (badges_lost emission)
//
// All other interface methods panic — they are never reached on this path.

type demoFakeStore struct {
	users map[models.UserID]*models.User
	// joinedWaves[userID] = wave_ids the user has confirmed-joined.
	joinedWaves map[models.UserID][]uuid.UUID
	// waves: global wave list, already ordered DESC by enrollment_start by the
	// test (ListWavesAfterEnrollmentStart promises that order).
	waves         []store.Wave
	notifications []models.Notification
}

func newDemoFakeStore() *demoFakeStore {
	return &demoFakeStore{
		users:       make(map[models.UserID]*models.User),
		joinedWaves: make(map[models.UserID][]uuid.UUID),
	}
}

func (f *demoFakeStore) IsErrNotFound(err error) bool { return err == gorm.ErrRecordNotFound }
func (f *demoFakeStore) IsErrAmbiguousContractID(err error) bool {
	return err == store.ErrAmbiguousContractID
}

func (f *demoFakeStore) ScheduledJob() store.ScheduledJobRepo         { panic("ScheduledJob") }
func (f *demoFakeStore) ScheduledJobFire() store.ScheduledJobFireRepo { panic("ScheduledJobFire") }

func (f *demoFakeStore) User() store.UserRepo { return &demoUserRepo{f} }
func (f *demoFakeStore) LeagueParticipant() store.LeagueParticipantRepo {
	return &demoParticipantRepo{f}
}
func (f *demoFakeStore) League() store.LeagueRepo             { return &demoLeagueRepo{f} }
func (f *demoFakeStore) Notification() store.NotificationRepo { return &demoNotificationRepo{f} }
func (f *demoFakeStore) Push() store.PushRepo                 { panic("demoFakeStore: Push") }
func (f *demoFakeStore) Telegram() store.TelegramRepo         { panic("demoFakeStore: Telegram") }
func (f *demoFakeStore) DiscordPost() store.DiscordPostRepo   { panic("demoFakeStore: DiscordPost") }

func (f *demoFakeStore) Voucher() store.VoucherRepo { panic("demoFakeStore: Voucher") }
func (f *demoFakeStore) PendingLeague() store.PendingLeagueRepo {
	panic("demoFakeStore: PendingLeague")
}
func (f *demoFakeStore) CoinSnapshot() store.CoinSnapshotRepo { panic("demoFakeStore: CoinSnapshot") }
func (f *demoFakeStore) Match() store.MatchRepo               { panic("demoFakeStore: Match") }
func (f *demoFakeStore) Leaderboard() store.LeaderboardRepo   { panic("demoFakeStore: Leaderboard") }
func (f *demoFakeStore) XP() store.XPRepo                     { panic("XP") }
func (f *demoFakeStore) Reward() store.RewardRepo             { panic("demoFakeStore: Reward") }
func (f *demoFakeStore) PendingLeagueParticipant() store.PendingLeagueParticipantRepo {
	panic("demoFakeStore: PendingLeagueParticipant")
}
func (f *demoFakeStore) ContractEvent() store.ContractEventRepo {
	panic("demoFakeStore: ContractEvent")
}
func (f *demoFakeStore) ChainSyncState() store.ChainSyncStateRepo {
	panic("demoFakeStore: ChainSyncState")
}
func (f *demoFakeStore) SchedulerHeartbeat() store.SchedulerHeartbeatRepo {
	panic("demoFakeStore: SchedulerHeartbeat")
}
func (f *demoFakeStore) Referral() store.ReferralRepo         { panic("demoFakeStore: Referral") }
func (f *demoFakeStore) AdminAudit() store.AdminAuditRepo     { panic("demoFakeStore: AdminAudit") }
func (f *demoFakeStore) AdminUser() store.AdminUserRepo       { panic("demoFakeStore: AdminUser") }
func (f *demoFakeStore) AdminSession() store.AdminSessionRepo { panic("demoFakeStore: AdminSession") }

func (f *demoFakeStore) ProPurchase() store.ProPurchaseRepo { panic("demoFakeStore: ProPurchase") }
func (f *demoFakeStore) Notify(ctx context.Context, channel, payload string) error {
	return nil
}
func (f *demoFakeStore) WithTx(ctx context.Context, fn func(store.Store) error) error {
	return fn(f)
}

// --- demoUserRepo -----------------------------------------------------------

type demoUserRepo struct{ s *demoFakeStore }

func (r *demoUserRepo) ListWalletBindings(context.Context, int, int) ([]store.WalletBinding, error) {
	panic("demoUserRepo: ListWalletBindings")
}

func (r *demoUserRepo) CompareAndSwapWalletAddress(context.Context, models.UserID, string, string) (bool, error) {
	panic("demoUserRepo: CompareAndSwapWalletAddress")
}

func (r *demoUserRepo) ListEagerDemotionCandidates(ctx context.Context) ([]models.UserID, error) {
	out := make([]models.UserID, 0)
	for id, u := range r.s.users {
		// Mirrors the gorm predicate: claimed_badge IS NOT NULL AND
		// pro_via_dev = FALSE AND pro_via_purchase = FALSE.
		if u.ClaimedBadge != nil && !u.ProViaDev && !u.ProViaPurchase {
			out = append(out, id)
		}
	}
	return out, nil
}

func (r *demoUserRepo) GetByPrivyID(ctx context.Context, id models.UserID) (models.User, error) {
	u, ok := r.s.users[id]
	if !ok {
		return models.User{}, gorm.ErrRecordNotFound
	}
	return *u, nil
}

func (r *demoUserRepo) GetByUsername(context.Context, string) (models.User, error) {
	panic("demoUserRepo: GetByUsername not used")
}

func (r *demoUserRepo) SetNote(context.Context, models.UserID, string) (models.User, error) {
	panic("demoUserRepo: SetNote not used")
}

func (r *demoUserRepo) GetByPrivyIDs(_ context.Context, ids []models.UserID) (map[models.UserID]models.User, error) {
	out := make(map[models.UserID]models.User, len(ids))
	for _, id := range ids {
		if u, ok := r.s.users[id]; ok {
			out[id] = *u
		}
	}
	return out, nil
}

func (r *demoUserRepo) ClearClaimedBadge(ctx context.Context, id models.UserID) (models.User, error) {
	u, ok := r.s.users[id]
	if !ok {
		return models.User{}, gorm.ErrRecordNotFound
	}
	u.ClaimedBadge = nil
	u.ClaimedAt = nil
	u.ProViaDev = false      // mirrors the gorm ClearClaimedBadge (#155)
	u.ProViaPurchase = false // mirrors the gorm ClearClaimedBadge (migration 027)
	return *u, nil
}

func (r *demoUserRepo) SetLastNotifiedStreak(ctx context.Context, id models.UserID, streak int) error {
	if u, ok := r.s.users[id]; ok {
		u.LastNotifiedStreak = streak
	}
	return nil
}

// Unused on the demotion path.
func (r *demoUserRepo) Create(context.Context, models.UserID, string, *models.UserID) (models.User, error) {
	panic("demoUserRepo: Create")
}
func (r *demoUserRepo) UpdateProfile(context.Context, models.UserID, map[string]any) (models.User, error) {
	panic("demoUserRepo: UpdateProfile")
}
func (r *demoUserRepo) ListRankedGlobal(context.Context, int, int) ([]store.GlobalLeaderboardRow, error) {
	panic("demoUserRepo: ListRankedGlobal")
}
func (r *demoUserRepo) CountRankedGlobal(context.Context) (int64, error) {
	panic("demoUserRepo: CountRankedGlobal")
}
func (r *demoUserRepo) GetGlobalRank(context.Context, float64, models.UserID) (int64, error) {
	panic("demoUserRepo: GetGlobalRank")
}
func (r *demoUserRepo) TotalVolume(context.Context, models.UserID) (uint64, error) {
	panic("demoUserRepo: TotalVolume")
}
func (r *demoUserRepo) TotalVolumeBatch(context.Context, []models.UserID) (map[models.UserID]uint64, error) {
	panic("demoUserRepo: TotalVolumeBatch")
}
func (r *demoUserRepo) ClaimBadgeAtomic(context.Context, models.UserID, store.ClaimDecider, time.Time) (models.User, string, error) {
	panic("demoUserRepo: ClaimBadgeAtomic")
}
func (r *demoUserRepo) ClaimBadgeAtomicWithReferralCode(context.Context, models.UserID, store.ClaimDecider, time.Time) (models.User, string, error) {
	panic("demoUserRepo: ClaimBadgeAtomicWithReferralCode")
}
func (r *demoUserRepo) GetClaimedBadgesBulk(context.Context, []models.UserID) (map[models.UserID]store.ClaimedBadgeRow, error) {
	panic("demoUserRepo: GetClaimedBadgesBulk")
}

// SetWalletAddress + LatestParticipantWallet are never reached on the demotion
// path — stubbed so this fake keeps satisfying store.UserRepo.
func (r *demoUserRepo) SetWalletAddress(context.Context, models.UserID, string) error {
	panic("demoUserRepo: SetWalletAddress")
}

// SetXHandle implements store.UserRepo. Unused by this fake's subject.
func (r *demoUserRepo) SetXHandle(context.Context, models.UserID, *string) error {
	return nil
}

// SnapshotGlobalRanks is unused by this fake's subject — the daily rank
// capture (issue #61 C1) is driven only by the scheduler.
func (r *demoUserRepo) SnapshotGlobalRanks(context.Context, time.Time, time.Duration) (int64, error) {
	return 0, nil
}

// MarkOnboardedIfNull is unused by this fake's subject — the onboarding
// stamp (issue #61 A1) is written only by HandleCompleteOnboarding.
func (r *demoUserRepo) MarkOnboardedIfNull(context.Context, models.UserID) error {
	return nil
}

func (r *demoUserRepo) SetWalletAddressIfNull(context.Context, models.UserID, string) error {
	panic("demoUserRepo: SetWalletAddressIfNull")
}
func (r *demoUserRepo) GetByWallet(context.Context, string) (models.User, error) {
	panic("demoUserRepo: GetByWallet")
}
func (r *demoUserRepo) LatestParticipantWallet(context.Context, models.UserID) (string, error) {
	return "", nil
}

// ListUnresolvedDue/RecordWalletResolutionAttempt/ListUnresolvedWallets/
// CountUnresolvedWallets/CountUnresolvedWalletsByBucket are never reached on
// the demotion path — stubbed so this fake keeps satisfying store.UserRepo.
func (r *demoUserRepo) ListUnresolvedDue(context.Context, time.Time, time.Duration, time.Duration, int) ([]store.UnresolvedWalletRow, error) {
	panic("demoUserRepo: ListUnresolvedDue")
}
func (r *demoUserRepo) RecordWalletResolutionAttempt(context.Context, models.UserID, time.Time, *string) error {
	panic("demoUserRepo: RecordWalletResolutionAttempt")
}
func (r *demoUserRepo) ListUnresolvedWallets(context.Context, int, int) ([]store.UnresolvedWalletRow, error) {
	panic("demoUserRepo: ListUnresolvedWallets")
}
func (r *demoUserRepo) CountUnresolvedWallets(context.Context) (int64, error) {
	panic("demoUserRepo: CountUnresolvedWallets")
}
func (r *demoUserRepo) CountUnresolvedWalletsByBucket(context.Context, int, time.Time) (map[string]int64, error) {
	panic("demoUserRepo: CountUnresolvedWalletsByBucket")
}

// --- demoParticipantRepo (only ListConfirmedJoinedWaveIDs is used) ----------

type demoParticipantRepo struct{ s *demoFakeStore }

func (r *demoParticipantRepo) GetByWalletAndLeague(context.Context, string, models.LeagueID) (models.LeagueParticipant, error) {
	panic("demoParticipantRepo: GetByWalletAndLeague")
}

func (r *demoParticipantRepo) ListConfirmedJoinedWaveIDs(ctx context.Context, userID models.UserID) ([]uuid.UUID, error) {
	return r.s.joinedWaves[userID], nil
}

func (r *demoParticipantRepo) ListUserIDsByWave(context.Context, uuid.UUID) ([]models.UserID, error) {
	panic("demoParticipantRepo: ListUserIDsByWave")
}
func (r *demoParticipantRepo) ListConfirmedJoinedWaveIDsBulk(context.Context, []models.UserID) (map[models.UserID][]uuid.UUID, error) {
	panic("demoParticipantRepo: ListConfirmedJoinedWaveIDsBulk")
}

func (r *demoParticipantRepo) Exists(context.Context, models.LeagueID, models.UserID) (bool, error) {
	panic("demoParticipantRepo: Exists")
}

func (r *demoParticipantRepo) ExistsDiscordUser(context.Context, models.LeagueID, models.UserID, string) (bool, error) {
	panic("demoParticipantRepo: ExistsDiscordUser")
}
func (r *demoParticipantRepo) MembershipBulkByUser(context.Context, models.UserID, []models.LeagueID) ([]store.LeagueMembership, error) {
	panic("demoParticipantRepo: MembershipBulkByUser")
}
func (r *demoParticipantRepo) MarkRevealedIfNull(context.Context, models.LeagueID, models.UserID) error {
	panic("demoParticipantRepo: MarkRevealedIfNull")
}
func (r *demoParticipantRepo) Create(context.Context, models.LeagueParticipant) error {
	panic("demoParticipantRepo: Create")
}
func (r *demoParticipantRepo) GetByLeagueAndUser(context.Context, models.LeagueID, models.UserID) (models.LeagueParticipant, error) {
	panic("demoParticipantRepo: GetByLeagueAndUser")
}
func (r *demoParticipantRepo) Update(context.Context, models.LeagueParticipant) error {
	panic("demoParticipantRepo: Update")
}
func (r *demoParticipantRepo) UpdateTeamAtomic(context.Context, models.LeagueID, models.UserID, func(models.LeagueParticipant) (models.LeagueParticipant, error)) error {
	panic("demoParticipantRepo: UpdateTeamAtomic")
}
func (r *demoParticipantRepo) ListByLeague(context.Context, models.LeagueID) ([]models.LeagueParticipant, error) {
	panic("demoParticipantRepo: ListByLeague")
}
func (r *demoParticipantRepo) CountByLeague(context.Context, models.LeagueID) (int, error) {
	panic("demoParticipantRepo: CountByLeague")
}
func (r *demoParticipantRepo) CountBulkByLeagues(context.Context, []models.LeagueID) ([]int, error) {
	panic("demoParticipantRepo: CountBulkByLeagues")
}

// --- demoLeagueRepo (only ListWavesAfterEnrollmentStart is used) -------------

func (r *demoLeagueRepo) ListSponsorshipShortfalls(context.Context) ([]models.League, error) {
	panic("demoLeagueRepo: ListSponsorshipShortfalls not implemented")
}

type demoLeagueRepo struct{ s *demoFakeStore }

func (r *demoLeagueRepo) ListWavesAfterEnrollmentStart(ctx context.Context) ([]store.Wave, error) {
	return r.s.waves, nil
}

func (r *demoLeagueRepo) GetByID(context.Context, models.LeagueID, *models.User) (models.League, error) {
	panic("demoLeagueRepo: GetByID")
}
func (r *demoLeagueRepo) List(context.Context, store.LeagueFilter, *models.User) ([]models.League, error) {
	panic("demoLeagueRepo: List")
}
func (r *demoLeagueRepo) Create(context.Context, models.League) (models.League, error) {
	panic("demoLeagueRepo: Create")
}
func (r *demoLeagueRepo) GetLatest(context.Context, store.LeagueFilter, *models.User) (models.League, error) {
	panic("demoLeagueRepo: GetLatest")
}
func (r *demoLeagueRepo) ExistsByName(context.Context, string) (bool, error) {
	panic("demoLeagueRepo: ExistsByName")
}
func (r *demoLeagueRepo) GetByContractID(context.Context, uint64, *models.User) (models.League, error) {
	panic("demoLeagueRepo: GetByContractID")
}
func (r *demoLeagueRepo) ListByContractID(context.Context, uint64) ([]models.League, error) {
	panic("demoLeagueRepo: ListByContractID")
}
func (r *demoLeagueRepo) HasParticipationInDuplicateContract(context.Context, string) (bool, error) {
	panic("demoLeagueRepo: HasParticipationInDuplicateContract")
}
func (r *demoLeagueRepo) ConfirmFromPending(context.Context, models.LeagueID, *uint64, *string, string) (models.League, error) {
	panic("demoLeagueRepo: ConfirmFromPending")
}
func (r *demoLeagueRepo) FindByEntryCodeOpen(context.Context, string) ([]models.League, error) {
	panic("demoLeagueRepo: FindByEntryCodeOpen")
}
func (r *demoLeagueRepo) SeedPrizePool(context.Context, models.LeagueID, string) error {
	panic("demoLeagueRepo: SeedPrizePool")
}

func (r *demoLeagueRepo) CreditPrizePool(context.Context, models.LeagueID, string) error {
	panic("demoLeagueRepo: CreditPrizePool")
}
func (r *demoLeagueRepo) CreditSponsorship(context.Context, models.LeagueID, uint, time.Time) error {
	panic("demoLeagueRepo: CreditSponsorship not implemented")
}

func (r *demoLeagueRepo) SetHidden(context.Context, models.LeagueID, bool) error {
	panic("demoLeagueRepo: SetHidden not implemented")
}

func (r *demoLeagueRepo) MarkAnnouncedIfNull(context.Context, models.LeagueID) (bool, error) {
	panic("demoLeagueRepo: MarkAnnouncedIfNull")
}
func (r *demoLeagueRepo) SetPrizePool(context.Context, models.LeagueID, string, string) (bool, error) {
	panic("demoLeagueRepo: SetPrizePool")
}

// GetMaxScheduledIndex is never reached on the demotion path; stubbed so this
// fake satisfies store.LeagueRepo.
func (r *demoLeagueRepo) GetMaxScheduledIndex(context.Context, string) (int, error) {
	panic("demoLeagueRepo: GetMaxScheduledIndex")
}

// --- demoNotificationRepo (only Create is used) -----------------------------

type demoNotificationRepo struct{ s *demoFakeStore }

func (r *demoNotificationRepo) Create(ctx context.Context, n models.Notification) (models.Notification, error) {
	r.s.notifications = append(r.s.notifications, n)
	return n, nil
}

func (r *demoNotificationRepo) CreateOnce(context.Context, models.Notification) (bool, error) {
	panic("demoNotificationRepo: CreateOnce")
}

func (r *demoNotificationRepo) CreateBroadcast(context.Context, models.NotificationType, string, []models.UserID) ([]models.UserID, error) {
	panic("demoNotificationRepo: CreateBroadcast")
}

func (r *demoNotificationRepo) ListByUser(context.Context, models.UserID, bool) ([]models.Notification, error) {
	panic("demoNotificationRepo: ListByUser")
}
func (r *demoNotificationRepo) GetByID(context.Context, uuid.UUID) (models.Notification, error) {
	panic("demoNotificationRepo: GetByID")
}
func (r *demoNotificationRepo) MarkRead(context.Context, uuid.UUID, models.UserID) (int64, error) {
	panic("demoNotificationRepo: MarkRead")
}

// --- helpers ----------------------------------------------------------------

// proUser builds a badge=pro user with a given last_notified_streak and dev flag.
func proUser(id models.UserID, lastNotified int, viaDev bool) *models.User {
	tier := models.BadgeTierPro
	return &models.User{
		PrivyUserID:        id,
		ClaimedBadge:       &tier,
		LastNotifiedStreak: lastNotified,
		ProViaDev:          viaDev,
	}
}

// purchasedProUser builds a badge=pro user granted via a genuine purchase
// (pro_via_purchase=true) — the counterpart to proUser's viaDev.
func purchasedProUser(id models.UserID, lastNotified int) *models.User {
	tier := models.BadgeTierPro
	return &models.User{
		PrivyUserID:        id,
		ClaimedBadge:       &tier,
		LastNotifiedStreak: lastNotified,
		ProViaPurchase:     true,
	}
}

// makeWaves builds n closed (enrollment ended beyond the walk's grace) waves
// ordered DESC, and returns the wave IDs. A "joined" subset can then be derived by the caller.
func makeWaves(n int, now time.Time) []store.Wave {
	out := make([]store.Wave, n)
	for i := 0; i < n; i++ {
		out[i] = store.Wave{
			WaveID: uuid.New(),
			// Closed: enrollment ended before the grace. DESC order: index 0 is
			// most recent. Spacing is irrelevant — WalkStreak only checks
			// closed-vs-open.
			EnrollmentEnd: now.Add(-badges.WaveCloseGrace - time.Duration(i+1)*time.Hour),
		}
	}
	return out
}

func waveIDs(waves []store.Wave) []uuid.UUID {
	ids := make([]uuid.UUID, len(waves))
	for i, w := range waves {
		ids[i] = w.WaveID
	}
	return ids
}

// --- Tests ------------------------------------------------------------------

// The candidate query must EXCLUDE dev-granted and bought pros, and INCLUDE
// earned pros.
func TestListEagerDemotionCandidates_FilterExcludesDevAndBoughtPro(t *testing.T) {
	now := time.Now()
	_ = now
	f := newDemoFakeStore()
	f.users["earned-pro"] = proUser("earned-pro", 16, false)   // included
	f.users["dev-pro"] = proUser("dev-pro", 16, true)          // excluded (pro_via_dev)
	f.users["bought-pro"] = purchasedProUser("bought-pro", 16) // excluded (pro_via_purchase)
	rookieTier := models.BadgeTierRookie
	f.users["earned-rookie"] = &models.User{PrivyUserID: "earned-rookie", ClaimedBadge: &rookieTier} // included (badge-holder)
	f.users["no-badge"] = &models.User{PrivyUserID: "no-badge"}                                      // excluded (no badge)

	got, err := f.User().ListEagerDemotionCandidates(context.Background())
	if err != nil {
		t.Fatalf("ListEagerDemotionCandidates: %v", err)
	}
	set := make(map[models.UserID]bool, len(got))
	for _, id := range got {
		set[id] = true
	}
	if !set["earned-pro"] {
		t.Errorf("expected earned-pro to be a candidate")
	}
	if !set["earned-rookie"] {
		t.Errorf("expected earned-rookie (badge-holder) to be a candidate")
	}
	if set["dev-pro"] {
		t.Errorf("dev-pro must be EXCLUDED (pro_via_dev=true)")
	}
	if set["bought-pro"] {
		t.Errorf("bought-pro must be EXCLUDED (pro_via_purchase=true)")
	}
	if set["no-badge"] {
		t.Errorf("no-badge user must be EXCLUDED (claimed_badge IS NULL)")
	}
	if len(got) != 2 {
		t.Errorf("expected exactly 2 candidates, got %d (%v)", len(got), got)
	}
}

// End-to-end demotion-pass behavior:
//   - earned pro with a sub-threshold streak IS demoted (claimed_badge cleared)
//   - dev pro with a sub-threshold streak is NOT demoted (exempt via candidate query)
//   - earned pro still at/above threshold is KEPT
func TestDemoteLapsedPros_DevExemptionAndThreshold(t *testing.T) {
	now := time.Now()

	// 20 closed waves so an at-threshold user (joined the most-recent 16) keeps
	// pro, and a lapsed user (joined an OLD wave but missed the recent ones) is
	// demoted because the walk terminates at the first recent closed-not-joined
	// wave → streak 0.
	waves := makeWaves(20, now)
	ids := waveIDs(waves)

	f := newDemoFakeStore()
	f.waves = waves

	// earned-lapsed: pro, earned, broke streak (joined only the oldest wave, so
	// the walk hits a recent closed-not-joined wave immediately → streak 0 < 16).
	f.users["earned-lapsed"] = proUser("earned-lapsed", 16, false)
	f.joinedWaves["earned-lapsed"] = []uuid.UUID{ids[19]}

	// dev-lapsed: SAME sub-threshold join history but pro_via_dev=true → exempt.
	f.users["dev-lapsed"] = proUser("dev-lapsed", 16, true)
	f.joinedWaves["dev-lapsed"] = []uuid.UUID{ids[19]}

	// earned-kept: pro, earned, joined the most-recent 16 waves → streak 16 ≥ 16.
	f.users["earned-kept"] = proUser("earned-kept", 16, false)
	f.joinedWaves["earned-kept"] = ids[:16]

	demoteLapsedPros(context.Background(), f)

	// earned-lapsed: demoted → claimed_badge cleared.
	if f.users["earned-lapsed"].ClaimedBadge != nil {
		t.Errorf("earned-lapsed should have been demoted (claimed_badge cleared), got %v", *f.users["earned-lapsed"].ClaimedBadge)
	}

	// dev-lapsed: NOT demoted (never a candidate) → still pro.
	if f.users["dev-lapsed"].ClaimedBadge == nil || *f.users["dev-lapsed"].ClaimedBadge != models.BadgeTierPro {
		t.Errorf("dev-lapsed must remain pro (exempt from eager demotion)")
	}

	// earned-kept: still at threshold → still pro.
	if f.users["earned-kept"].ClaimedBadge == nil || *f.users["earned-kept"].ClaimedBadge != models.BadgeTierPro {
		t.Errorf("earned-kept must remain pro (streak still ≥ threshold)")
	}

	// Exactly one badges_lost notification (for earned-lapsed) should have fired.
	lost := 0
	for _, n := range f.notifications {
		if n.Type == models.NotifBadgesLost {
			lost++
		}
	}
	if lost != 1 {
		t.Errorf("expected exactly 1 badges_lost notification, got %d", lost)
	}
}

// The newest missed wave is still open to the streak walker during the grace.
// An earned badge must survive the eager pass while the next league is minted.
func TestDemoteLapsedPros_MissedWaveWithinGraceKeepsBadge(t *testing.T) {
	now := time.Now()
	older := makeWaves(16, now)
	newest := store.Wave{
		WaveID:        uuid.New(),
		EnrollmentEnd: now.Add(-badges.WaveCloseGrace + time.Minute),
	}

	f := newDemoFakeStore()
	f.waves = append([]store.Wave{newest}, older...)
	f.users["earned-pro"] = proUser("earned-pro", 16, false)
	f.joinedWaves["earned-pro"] = waveIDs(older)

	demoteLapsedPros(context.Background(), f)

	if got := f.users["earned-pro"].ClaimedBadge; got == nil || *got != models.BadgeTierPro {
		t.Fatal("earned pro badge was revoked inside the wave-close grace")
	}
	for _, n := range f.notifications {
		if n.Type == models.NotifBadgesLost {
			t.Fatal("badges_lost was emitted inside the wave-close grace")
		}
	}
}

// Idempotency: a second pass after a demotion does no further work and emits no
// duplicate notification (MaybeEmitBadgeTransitions fast-paths on
// last_notified_streak).
func TestDemoteLapsedPros_Idempotent(t *testing.T) {
	now := time.Now()
	waves := makeWaves(20, now)
	ids := waveIDs(waves)

	f := newDemoFakeStore()
	f.waves = waves
	f.users["earned-lapsed"] = proUser("earned-lapsed", 16, false)
	f.joinedWaves["earned-lapsed"] = []uuid.UUID{ids[19]}

	demoteLapsedPros(context.Background(), f) // first pass: demotes
	firstCount := len(f.notifications)

	// Sanity: streak verified 0, anchor written.
	if got := f.users["earned-lapsed"].LastNotifiedStreak; got != 0 {
		t.Fatalf("expected last_notified_streak reset to 0 after demotion, got %d", got)
	}
	// After demotion the badge is cleared, so the user is no longer even a
	// candidate; but run again to prove no duplicate emission regardless.
	demoteLapsedPros(context.Background(), f)
	if len(f.notifications) != firstCount {
		t.Errorf("second pass emitted duplicate notifications: %d → %d", firstCount, len(f.notifications))
	}
}

// A user who BOUGHT pro (pro_via_purchase=true, claimed_badge=pro,
// last_notified_streak set to the pre-purchase value because awardPro never seeds
// that field) must NEVER be demoted by a streak drop — including the "underwater"
// case where the drop crosses no EarnedTiers boundary, which would otherwise slip
// past the plain tier-diff check via the claimedBelowThreshold guard. The whole
// point of paying for PRO is that it does not depend on the streak.
func TestDemoteLapsedPros_BoughtProStreakDroppedIsNeverDemoted(t *testing.T) {
	now := time.Now()

	waves := makeWaves(20, now)
	ids := waveIDs(waves)

	f := newDemoFakeStore()
	f.waves = waves

	// bought-pro: claimed_badge=pro, last_notified_streak=3 (low pre-purchase
	// anchor — awardPro never updates last_notified_streak), pro_via_purchase=true.
	f.users["bought-pro"] = purchasedProUser("bought-pro", 3)
	// Joined only the 2 most-recent closed waves → live streak = 2, a DROP from
	// the anchor of 3. EarnedTiers(3)=[rookie] and EarnedTiers(2)=[rookie] lose no
	// tier (ThresholdRookie=2), so only the (now-exempt) underwater guard could
	// have caught this — and it must not.
	f.joinedWaves["bought-pro"] = ids[:2]

	demoteLapsedPros(context.Background(), f)

	if f.users["bought-pro"].ClaimedBadge == nil || *f.users["bought-pro"].ClaimedBadge != models.BadgeTierPro {
		t.Errorf("bought-pro streak drop (3→2): expected claimed_badge=pro RETAINED, got %v", f.users["bought-pro"].ClaimedBadge)
	}

	for _, n := range f.notifications {
		if n.Type == models.NotifBadgesLost {
			t.Errorf("bought-pro streak drop: no badges_lost notification expected (no earned tier was lost), but one fired")
		}
	}
}

// Counterpart guard: a bought-pro user who has NOT lost a streak must also KEEP
// the purchased badge even though their streak is below the pro threshold.
func TestDemoteLapsedPros_BoughtProMaintainedKept(t *testing.T) {
	now := time.Now()

	waves := makeWaves(20, now)
	ids := waveIDs(waves)

	f := newDemoFakeStore()
	f.waves = waves

	// bought-pro: claimed_badge=pro, last_notified_streak=3, pro_via_purchase=true.
	f.users["bought-pro"] = purchasedProUser("bought-pro", 3)
	// Joined the 3 most-recent closed waves → live streak = 3 == anchor: the
	// streak was maintained, no loss. The badge must be retained.
	f.joinedWaves["bought-pro"] = ids[:3]

	demoteLapsedPros(context.Background(), f)

	if f.users["bought-pro"].ClaimedBadge == nil {
		t.Errorf("bought-pro maintained (streak 3, no loss): expected claimed_badge=pro retained, got cleared")
	}

	for _, n := range f.notifications {
		if n.Type == models.NotifBadgesLost {
			t.Errorf("bought-pro maintained: no badges_lost notification expected, but one fired")
		}
	}
}

// An EARNED pro (pro_via_dev=false, pro_via_purchase=false) must still be
// demoted on a streak drop — the purchase/dev exemption must not swallow the
// real case.
func TestDemoteLapsedPros_EarnedProStreakDroppedIsStillDemoted(t *testing.T) {
	now := time.Now()

	waves := makeWaves(20, now)
	ids := waveIDs(waves)

	f := newDemoFakeStore()
	f.waves = waves

	f.users["earned-pro"] = proUser("earned-pro", 16, false)
	// Streak collapses to 0 (joined only the oldest wave).
	f.joinedWaves["earned-pro"] = []uuid.UUID{ids[19]}

	demoteLapsedPros(context.Background(), f)

	if f.users["earned-pro"].ClaimedBadge != nil {
		t.Errorf("earned-pro should have been demoted (claimed_badge cleared), got %v", *f.users["earned-pro"].ClaimedBadge)
	}
}

// Guard: ComputeStreak wiring sanity — an at-threshold user computes exactly 16.
func TestDemoFake_StreakWiringSanity(t *testing.T) {
	now := time.Now()
	waves := makeWaves(20, now)
	ids := waveIDs(waves)
	f := newDemoFakeStore()
	f.waves = waves
	f.joinedWaves["u"] = ids[:16]
	got, err := badges.ComputeStreak(context.Background(), f, "u", now)
	if err != nil {
		t.Fatalf("ComputeStreak: %v", err)
	}
	if got != 16 {
		t.Fatalf("expected streak 16, got %d", got)
	}
}

func (f *demoFakeStore) Settlement() store.SettlementRepo { panic("Settlement") }

func (r *demoUserRepo) SetLeagueWalletAddressIfNull(context.Context, models.UserID, string) error {
	panic("demoUserRepo: SetLeagueWalletAddressIfNull not used")
}

func (r *demoUserRepo) GetByReferralWallet(context.Context, string) (models.User, error) {
	panic("demoUserRepo: GetByReferralWallet not used")
}

func (r *demoUserRepo) CreateInvited(context.Context, models.UserID, string, models.UserID) (models.User, error) {
	panic("CreateInvited")
}
