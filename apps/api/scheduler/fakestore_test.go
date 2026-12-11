package main

// Shared in-memory store fake for the scheduler's chain-sync handler tests,
// consumed by the handler test files (leaguecreated_test.go, claimed_test.go,
// prizedistributed_test.go, referralmirror_test.go) and by probought_test.go,
// prizepool_test.go, cleanup_test.go, solvency_test.go and tracked_test.go.

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"math/big"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"gorm.io/gorm"
)

// --- In-memory store fake (test-only) ---------------------------------------
//
// Scoped narrowly to the methods handleLeagueCreated exercises on its happy
// path + the idempotency contract. The two test scenarios
// (Vector A replay, Vector B live race) only ever reach:
//
//   - Store.League().GetByContractID  (the happy-path short-circuit lookup)
//   - Store.League().ConfirmFromPending  (the scheduler-side write in Vector B)
//   - Store.IsErrNotFound
//   - Store.Notify  (logs the post-fallback success; unreached on the happy path
//     but invoked for safety should the fallback ever run)
//
// All other interface methods are present as panic stubs so the file compiles
// against store.Store without leaking production-shaped fakes into runtime
// code. The fake is co-located in this _test.go file so it never reaches
// the production binary.

type prizeCredit struct {
	league models.LeagueID
	atomic string
}

type sponsorCredit struct {
	league models.LeagueID
	cents  uint
}

type fakeStore struct {
	mu             sync.Mutex
	leagues        map[models.LeagueID]models.League
	pendingLeagues map[models.LeagueID]models.PendingLeague
	vouchers       map[string]models.Voucher // digest -> Voucher
	rewards        []models.LeagueReward     // seeded by handleClaimed tests
	notifies       []string                  // captured "channel|payload" entries (debug aid)
	processed      map[string]struct{}       // contract_events inbox: "txHash|logIndex" markers

	// What a sponsorship credited, so the LeagueSponsored tests can assert the
	// chain listener is the thing that moves the money — once.
	prizeCredits   []prizeCredit
	sponsorCredits []sponsorCredit

	// participants / leaderboards / notifications back the three repos
	// handlePrizeDistributed needs (participant→user mapping, bps re-derivation
	// source, and the advisory league_completed notification sink). Seeded by the
	// handlePrizeDistributed tests; empty for every other test.
	participants         map[models.LeagueID][]models.LeagueParticipant
	pendingParticipants  map[models.LeagueID][]models.PendingLeagueParticipant
	participantCreateErr error
	leaderboards         map[models.LeagueID][]models.LeagueLeaderboard
	notifications        []models.Notification

	// barSent and barErr are what fakeXPRepo.AwardBarMilestones answers.
	barSent []models.Notification
	barErr  error

	// Referral-mirror test state. usersByWallet backs UserRepo.GetByWallet
	// (keyed by normalized/lowercase wallet, matching wallet.Normalize at the
	// handler boundary); mirrorAccrued / mirrorClaimed capture the ReferralRepo
	// mirror calls so a test can assert a skipped event wrote NOTHING.
	usersByWallet map[string]models.User
	usersByID     map[models.UserID]models.User
	mirrorAccrued []models.ReferralCredit
	mirrorClaimed []models.ReferralClaim

	// Test-controlled state for HasParticipationInDuplicateContract — when true,
	// the duplicate-contract participation lookup returns true for any wallet.
	// Used to exercise the permanent-mismatch branch in isPermanentClaimMismatch
	// without needing to wire up a real participation table in this fake.
	hasDuplicateParticipation bool

	// allUsers is the fleet CreateBroadcast fans out to (the league_published
	// audience). Seeded by the tests that exercise it; empty everywhere else,
	// which makes a broadcast a harmless no-op rather than a panic.
	allUsers []models.UserID

	// telegramAnnounced backs fakeTelegramRepo.MarkAnnounced with the same
	// ON-CONFLICT-DO-NOTHING semantics the real gorm implementation has —
	// see fakeTelegramRepo's own doc comment.
	telegramAnnounced map[models.LeagueID]bool

	settlementLists  map[models.LeagueID]models.SettlementList
	settlementLeaves map[models.LeagueID][]models.SettlementLeaf
}

func newFakeStore() *fakeStore {
	return &fakeStore{
		leagues:             make(map[models.LeagueID]models.League),
		pendingLeagues:      make(map[models.LeagueID]models.PendingLeague),
		vouchers:            make(map[string]models.Voucher),
		processed:           make(map[string]struct{}),
		participants:        make(map[models.LeagueID][]models.LeagueParticipant),
		pendingParticipants: make(map[models.LeagueID][]models.PendingLeagueParticipant),
		leaderboards:        make(map[models.LeagueID][]models.LeagueLeaderboard),
		usersByWallet:       make(map[string]models.User),
		usersByID:           make(map[models.UserID]models.User),
	}
}

func (f *fakeStore) IsErrNotFound(err error) bool {
	return errors.Is(err, gorm.ErrRecordNotFound)
}

func (f *fakeStore) IsErrAmbiguousContractID(err error) bool {
	return errors.Is(err, store.ErrAmbiguousContractID)
}

func (f *fakeStore) League() store.LeagueRepo                     { return &fakeLeagueRepo{f} }
func (f *fakeStore) Voucher() store.VoucherRepo                   { return &fakeVoucherRepo{f} }
func (f *fakeStore) PendingLeague() store.PendingLeagueRepo       { return &fakePendingLeagueRepo{f} }
func (f *fakeStore) ScheduledJob() store.ScheduledJobRepo         { panic("ScheduledJob") }
func (f *fakeStore) ScheduledJobFire() store.ScheduledJobFireRepo { panic("ScheduledJobFire") }

func (f *fakeStore) User() store.UserRepo { return &refMirrorUserRepo{s: f} }
func (f *fakeStore) LeagueParticipant() store.LeagueParticipantRepo {
	return &fakeLeagueParticipantRepo{s: f}
}
func (f *fakeStore) CoinSnapshot() store.CoinSnapshotRepo {
	panic("fakeStore: CoinSnapshot not implemented")
}
func (f *fakeStore) Match() store.MatchRepo             { panic("fakeStore: Match not implemented") }
func (f *fakeStore) Leaderboard() store.LeaderboardRepo { return &fakeLeaderboardRepo{s: f} }
func (f *fakeStore) Reward() store.RewardRepo           { return &fakeRewardRepo{f} }
func (f *fakeStore) XP() store.XPRepo                   { return fakeXPRepo{s: f} }
func (f *fakeStore) PendingLeagueParticipant() store.PendingLeagueParticipantRepo {
	return &fakePendingLeagueParticipantRepo{s: f}
}
func (f *fakeStore) ContractEvent() store.ContractEventRepo { return &fakeContractEventRepo{f} }
func (f *fakeStore) ChainSyncState() store.ChainSyncStateRepo {
	panic("fakeStore: ChainSyncState not implemented")
}
func (f *fakeStore) SchedulerHeartbeat() store.SchedulerHeartbeatRepo {
	panic("fakeStore: SchedulerHeartbeat not implemented")
}
func (f *fakeStore) Referral() store.ReferralRepo { return &refMirrorReferralRepo{s: f} }
func (f *fakeStore) AdminAudit() store.AdminAuditRepo {
	panic("fakeStore: AdminAudit not implemented")
}
func (f *fakeStore) AdminUser() store.AdminUserRepo       { panic("fakeStore: AdminUser") }
func (f *fakeStore) AdminSession() store.AdminSessionRepo { panic("fakeStore: AdminSession") }

func (f *fakeStore) Notification() store.NotificationRepo { return &fakeNotificationRepo{s: f} }
func (f *fakeStore) Push() store.PushRepo                 { panic("fakeStore: Push") }
func (f *fakeStore) Telegram() store.TelegramRepo         { return &fakeTelegramRepo{s: f} }
func (f *fakeStore) DiscordPost() store.DiscordPostRepo   { panic("fakeStore: DiscordPost") }
func (f *fakeStore) ProPurchase() store.ProPurchaseRepo {
	panic("fakeStore: ProPurchase not implemented")
}

func (f *fakeStore) Notify(ctx context.Context, channel, payload string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.notifies = append(f.notifies, channel+"|"+payload)
	return nil
}

// WithTx runs fn against the same fake store. The in-memory fake does not model
// rollback (handler tests assert committed state on the happy path; the
// exactly-once tests assert the marker dedup), so a straight pass-through is the
// correct fidelity here.
func (f *fakeStore) WithTx(ctx context.Context, fn func(store.Store) error) error {
	return fn(f)
}

// fakeTelegramRepo backs announcePublishedLeague's Telegram dedup call.
// MarkAnnounced is the only method any test in this package actually
// exercises — UpsertChat/RemoveChat/ListActiveChats panic, surfacing an
// unexpected access, since nothing here drives the webhook handler.
//
// MarkAnnounced mirrors the real gorm implementation's ON-CONFLICT-DO-NOTHING
// semantics: true on the FIRST call for a given league, false on every later
// call for the SAME league — independent of anything about push/inbox
// recipients, which is exactly the property TestAnnouncePublishedLeague_TelegramMarksEvenWithNoUsers
// exists to prove.
type fakeTelegramRepo struct{ s *fakeStore }

func (r *fakeTelegramRepo) UpsertChat(context.Context, int64, string, string, time.Time) error {
	panic("fakeTelegramRepo: UpsertChat not implemented")
}
func (r *fakeTelegramRepo) RemoveChat(context.Context, int64, time.Time) error {
	panic("fakeTelegramRepo: RemoveChat not implemented")
}
func (r *fakeTelegramRepo) ListActiveChats(context.Context) ([]models.TelegramChat, error) {
	panic("fakeTelegramRepo: ListActiveChats not implemented")
}

func (r *fakeTelegramRepo) MarkAnnounced(_ context.Context, leagueID models.LeagueID) (bool, error) {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	if r.s.telegramAnnounced == nil {
		r.s.telegramAnnounced = make(map[models.LeagueID]bool)
	}
	if r.s.telegramAnnounced[leagueID] {
		return false, nil
	}
	r.s.telegramAnnounced[leagueID] = true
	return true, nil
}

// fakeContractEventRepo implements the contract_events inbox over an in-memory
// set keyed by "txHash|logIndex", mirroring the ON CONFLICT DO NOTHING semantics
// of the gorm MarkProcessed.
type fakeContractEventRepo struct{ s *fakeStore }

func (r *fakeContractEventRepo) MarkProcessed(ctx context.Context, event models.ContractEvent) (bool, error) {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	key := event.TxHash + "|" + fmt.Sprintf("%d", event.LogIndex)
	if _, ok := r.s.processed[key]; ok {
		return false, nil // already processed
	}
	r.s.processed[key] = struct{}{}
	return true, nil
}

func (r *fakeContractEventRepo) IsProcessed(ctx context.Context, txHash string, logIndex int) (bool, error) {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	_, ok := r.s.processed[txHash+"|"+fmt.Sprintf("%d", logIndex)]
	return ok, nil
}

// --- fakeLeagueRepo ---------------------------------------------------------

func (r *fakeLeagueRepo) CreditSponsorship(_ context.Context, id models.LeagueID, cents uint, _ time.Time) error {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	r.s.sponsorCredits = append(r.s.sponsorCredits, sponsorCredit{league: id, cents: cents})
	return nil
}

func (r *fakeLeagueRepo) SetHidden(context.Context, models.LeagueID, bool) error {
	panic("fakeLeagueRepo: SetHidden not implemented")
}

func (r *fakeLeagueRepo) ListSponsorshipShortfalls(context.Context) ([]models.League, error) {
	panic("fakeLeagueRepo: ListSponsorshipShortfalls not implemented")
}

type fakeLeagueRepo struct{ s *fakeStore }

// GetByContractID mirrors gormLeagueRepo's Count-then-branch semantics:
// 0 rows → gorm.ErrRecordNotFound; ==1 row → that row; >=2 rows →
// store.ErrAmbiguousContractID. The `user` predicate is ignored (internal
// caller passes nil throughout sync.go's call sites).
func (r *fakeLeagueRepo) GetByContractID(ctx context.Context, contractLeagueID uint64, user *models.User) (models.League, error) {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	var matches []models.League
	for _, l := range r.s.leagues {
		if l.ContractLeagueID != nil && *l.ContractLeagueID == contractLeagueID {
			matches = append(matches, l)
		}
	}
	switch len(matches) {
	case 0:
		return models.League{}, gorm.ErrRecordNotFound
	case 1:
		return matches[0], nil
	default:
		return models.League{}, store.ErrAmbiguousContractID
	}
}

func (r *fakeLeagueRepo) ListByContractID(ctx context.Context, contractLeagueID uint64) ([]models.League, error) {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	var out []models.League
	for _, l := range r.s.leagues {
		if l.ContractLeagueID != nil && *l.ContractLeagueID == contractLeagueID {
			out = append(out, l)
		}
	}
	// Map order is random; a test that depends on candidate order sets ids.
	sort.Slice(out, func(i, j int) bool { return out[i].ID.String() < out[j].ID.String() })
	return out, nil
}

// ConfirmFromPending mirrors the gorm implementation's idempotency contract:
// if a leagues row with the same pendingID already exists, return it WITHOUT
// re-running the pending-delete or voucher-consume side effects. Otherwise
// copy the pending row to leagues, set contract_league_id, delete the pending
// row, and consume the voucher.
func (r *fakeLeagueRepo) ConfirmFromPending(ctx context.Context, pendingID models.LeagueID, contractLeagueID *uint64, deploymentID *string, voucherDigest string) (models.League, error) {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()

	if existing, ok := r.s.leagues[pendingID]; ok {
		// Idempotent return — caller relies on this for the "scheduler-side
		// write wins, WS-side handler no-ops" contract.
		return existing, nil
	}

	pending, ok := r.s.pendingLeagues[pendingID]
	if !ok {
		return models.League{}, gorm.ErrRecordNotFound
	}

	league := pending.ToLeague(contractLeagueID, deploymentID)
	r.s.leagues[pendingID] = league
	delete(r.s.pendingLeagues, pendingID)

	if v, ok := r.s.vouchers[voucherDigest]; ok {
		now := time.Now()
		v.ConsumedAt = &now
		r.s.vouchers[voucherDigest] = v
	}

	return league, nil
}

// The remaining LeagueRepo methods are panic stubs — the two tests in this
// file never exercise them. Keeping them present (rather than dropping the
// interface) preserves compile-time guarantees: if the real interface grows
// a method handleLeagueCreated starts calling, this fake will fail to build
// and force a test update.
// GetByID is real (not a stub) because announcePublishedLeague re-reads the
// promoted row to decide whether it is private before broadcasting it.
func (r *fakeLeagueRepo) GetByID(ctx context.Context, id models.LeagueID, user *models.User) (models.League, error) {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	league, ok := r.s.leagues[id]
	if !ok {
		return models.League{}, gorm.ErrRecordNotFound
	}
	return league, nil
}

// List supports the two filter shapes the scheduler uses, with the gorm repo's
// semantics: store.EnrollmentEnrolling (runAnnounceOpenLeagues), meaning
// now ∈ [enrollment_start, enrollment_end), and Active alone
// (reconcilePrizePools), meaning end_time > now. Anything else panics,
// surfacing an unexpected access, same as every other fake in this file.
func (r *fakeLeagueRepo) List(ctx context.Context, filter store.LeagueFilter, user *models.User) ([]models.League, error) {
	enrolling := filter.EnrollmentStatus == store.EnrollmentEnrolling && filter.Active == nil
	byActive := filter.EnrollmentStatus == store.EnrollmentAny && filter.Active != nil
	if (!enrolling && !byActive) || filter.LeagueType != "" {
		panic("fakeLeagueRepo: List only implements LeagueFilter{EnrollmentStatus: EnrollmentEnrolling} and LeagueFilter{Active: ...}")
	}
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	now := time.Now()
	var out []models.League
	for _, l := range r.s.leagues {
		if enrolling && !now.Before(l.EnrollmentStart) && now.Before(l.EnrollmentEnd) {
			out = append(out, l)
		}
		if byActive && l.EndTime.After(now) == *filter.Active {
			out = append(out, l)
		}
	}
	return out, nil
}

// MarkAnnouncedIfNull mirrors the gorm repo's conditional-write contract:
// claims the league (sets AnnouncedAt) only if it is still nil, and reports
// whether THIS call was the one that claimed it.
func (r *fakeLeagueRepo) MarkAnnouncedIfNull(ctx context.Context, leagueID models.LeagueID) (bool, error) {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	league, ok := r.s.leagues[leagueID]
	if !ok {
		return false, gorm.ErrRecordNotFound
	}
	if league.AnnouncedAt != nil {
		return false, nil
	}
	now := time.Now()
	league.AnnouncedAt = &now
	r.s.leagues[leagueID] = league
	return true, nil
}
func (r *fakeLeagueRepo) Create(ctx context.Context, league models.League) (models.League, error) {
	panic("fakeLeagueRepo: Create not implemented")
}
func (r *fakeLeagueRepo) SeedPrizePool(_ context.Context, leagueID models.LeagueID, seed string) error {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	if league, ok := r.s.leagues[leagueID]; ok && (league.PrizePool == "" || league.PrizePool == "0") {
		league.PrizePool = seed
		r.s.leagues[leagueID] = league
	}
	return nil
}

func (r *fakeLeagueRepo) CreditPrizePool(_ context.Context, leagueID models.LeagueID, contribution string) error {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	r.s.prizeCredits = append(r.s.prizeCredits, prizeCredit{league: leagueID, atomic: contribution})
	if league, ok := r.s.leagues[leagueID]; ok {
		pool, _ := new(big.Int).SetString(league.PrizePool, 10)
		if pool == nil {
			pool = new(big.Int)
		}
		add, ok := new(big.Int).SetString(contribution, 10)
		if !ok {
			return fmt.Errorf("fakeLeagueRepo: unparseable contribution %q", contribution)
		}
		league.PrizePool = pool.Add(pool, add).String()
		r.s.leagues[leagueID] = league
	}
	return nil
}
func (r *fakeLeagueRepo) SetPrizePool(ctx context.Context, leagueID models.LeagueID, from, amount string) (bool, error) {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	league, ok := r.s.leagues[leagueID]
	if !ok || league.PrizePool != from {
		return false, nil
	}
	league.PrizePool = amount
	r.s.leagues[leagueID] = league
	return true, nil
}
func (r *fakeLeagueRepo) GetLatest(ctx context.Context, filter store.LeagueFilter, user *models.User) (models.League, error) {
	panic("fakeLeagueRepo: GetLatest not implemented")
}
func (r *fakeLeagueRepo) ExistsByName(ctx context.Context, name string) (bool, error) {
	panic("fakeLeagueRepo: ExistsByName not implemented")
}
func (r *fakeLeagueRepo) GetMaxScheduledIndex(ctx context.Context, namePrefix string) (int, error) {
	panic("fakeLeagueRepo: GetMaxScheduledIndex not implemented")
}
func (r *fakeLeagueRepo) ListWavesAfterEnrollmentStart(ctx context.Context) ([]store.Wave, error) {
	panic("fakeLeagueRepo: ListWavesAfterEnrollmentStart not implemented")
}
func (r *fakeLeagueRepo) FindByEntryCodeOpen(ctx context.Context, code string) ([]models.League, error) {
	panic("fakeLeagueRepo: FindByEntryCodeOpen not implemented")
}
func (r *fakeLeagueRepo) HasParticipationInDuplicateContract(ctx context.Context, walletAddress string) (bool, error) {
	// Default: no duplicate-affected participations. Tests that exercise the
	// permanent-mismatch branch set this state directly on fakeStore (see
	// TestIsPermanentClaimMismatch).
	return r.s.hasDuplicateParticipation, nil
}

// --- fakeVoucherRepo (only GetBySignature is reachable, and only via the
// fallback path which the tests deliberately avoid by pre-populating leagues
// before invoking handleLeagueCreated). All methods present for interface
// satisfaction; only the panic stubs would fire if the test setup ever drifted
// into a state where handleLeagueCreated walked off the happy path.

type fakeVoucherRepo struct{ s *fakeStore }

func (r *fakeVoucherRepo) Create(ctx context.Context, v models.Voucher) error {
	panic("fakeVoucherRepo: Create not implemented")
}
func (r *fakeVoucherRepo) Delete(ctx context.Context, digest string) error {
	panic("fakeVoucherRepo: Delete not implemented")
}

// GetLatestUnconsumedByWallet is the creator-address heuristic
// (recoverPendingByCreator) — reachable only for legacy-topic events, which
// carry no correlation id. The gorm impl orders by issued_at DESC; this fake
// deliberately does not model an ordering, so any test relying on it must seed
// at most ONE candidate voucher per wallet. That constraint is the point: when
// more than one is in flight the heuristic has no defensible answer.
func (r *fakeVoucherRepo) GetLatestUnconsumedByWallet(ctx context.Context, walletAddress string, selector string) (models.Voucher, error) {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	wantWallet := lower(walletAddress)
	for _, v := range r.s.vouchers {
		if v.ConsumedAt != nil || v.Selector != selector {
			continue
		}
		if v.WalletAddress == nil || lower(*v.WalletAddress) != wantWallet {
			continue
		}
		return v, nil
	}
	return models.Voucher{}, gorm.ErrRecordNotFound
}
func (r *fakeVoucherRepo) GetLatestUnconsumedByUserAndLeague(ctx context.Context, userID models.UserID, leagueID models.LeagueID, selector string) (models.Voucher, error) {
	panic("fakeVoucherRepo: GetLatestUnconsumedByUserAndLeague not implemented")
}

// GetLatestUnconsumedByWalletAndLeague mirrors the gorm impl's filter:
// case-insensitive wallet match AND league_id match AND selector match AND
// consumed_at IS NULL. This is the lookup handleLeagueCreated's correlation-id
// path uses to find the digest to consume — scoped by league, so it cannot
// return another league's voucher the way the wallet-only lookup could.
func (r *fakeVoucherRepo) GetLatestUnconsumedByWalletAndLeague(ctx context.Context, walletAddress string, leagueID models.LeagueID, selector string) (models.Voucher, error) {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	wantWallet := lower(walletAddress)
	for _, v := range r.s.vouchers {
		if v.ConsumedAt != nil || v.LeagueID == nil || *v.LeagueID != leagueID {
			continue
		}
		if v.WalletAddress == nil || lower(*v.WalletAddress) != wantWallet || v.Selector != selector {
			continue
		}
		return v, nil
	}
	return models.Voucher{}, gorm.ErrRecordNotFound
}
func (r *fakeVoucherRepo) MarkConsumed(ctx context.Context, digest string, consumedAt time.Time) error {
	panic("fakeVoucherRepo: MarkConsumed not implemented")
}
func (r *fakeVoucherRepo) GetBySignature(ctx context.Context, signature string) (models.Voucher, error) {
	panic("fakeVoucherRepo: GetBySignature not implemented (fallback path unreached in these tests)")
}

// --- fakePendingLeagueRepo — present for interface satisfaction; no method
// is invoked by handleLeagueCreated on the happy or fallback path.

type fakePendingLeagueRepo struct{ s *fakeStore }

func (r *fakePendingLeagueRepo) BindCreatorWallet(context.Context, models.LeagueID, string) (string, error) {
	panic("fakePendingLeagueRepo: BindCreatorWallet not implemented")
}

func (r *fakePendingLeagueRepo) Create(ctx context.Context, l models.PendingLeague) (models.PendingLeague, error) {
	panic("fakePendingLeagueRepo: Create not implemented")
}

// GetByID is the primary-key lookup handleLeagueCreated's correlation-id path
// performs once it has decoded voucherLeagueId back into a UUID.
func (r *fakePendingLeagueRepo) GetByID(ctx context.Context, id models.LeagueID) (models.PendingLeague, error) {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	pending, ok := r.s.pendingLeagues[id]
	if !ok {
		return models.PendingLeague{}, gorm.ErrRecordNotFound
	}
	return pending, nil
}
func (r *fakePendingLeagueRepo) GetByName(ctx context.Context, name string) (models.PendingLeague, error) {
	panic("fakePendingLeagueRepo: GetByName not implemented")
}
func (r *fakePendingLeagueRepo) Delete(ctx context.Context, id models.LeagueID) error {
	panic("fakePendingLeagueRepo: Delete not implemented")
}
func (r *fakePendingLeagueRepo) ExistsByName(ctx context.Context, name string) (bool, error) {
	panic("fakePendingLeagueRepo: ExistsByName not implemented")
}
func (r *fakePendingLeagueRepo) MarkVoucherSigned(context.Context, models.LeagueID) (bool, error) {
	panic("fakePendingLeagueRepo: MarkVoucherSigned not implemented")
}
func (r *fakePendingLeagueRepo) DeleteStaleBefore(ctx context.Context, cutoff time.Time) (int64, error) {
	panic("fakePendingLeagueRepo: DeleteStaleBefore not implemented")
}
func (r *fakePendingLeagueRepo) List(ctx context.Context) ([]models.PendingLeague, error) {
	panic("fakePendingLeagueRepo: List not implemented")
}

// --- fakeRewardRepo ---------------------------------------------------------
//
// Implements just the slice of RewardRepo that handleClaimed exercises
// (SumUnclaimedByWallet, ExistsByWallet, MarkClaimedByWallet). Other methods
// panic so a future test that wires them in must implement them deliberately.

type fakeRewardRepo struct{ s *fakeStore }

// SumUnclaimedByWallet mirrors the gorm impl's filter semantics: lowercase
// wallet comparison, claimed=false, plus the maxBlock filter (NULL block
// always included, non-NULL block only when <= *maxBlock). The list returned
// alongside the sum is not used by handleClaimed today, but we populate it
// for parity with the production interface.
func (r *fakeRewardRepo) SumUnclaimedByWallet(ctx context.Context, walletAddress string, maxBlock *uint64) (*big.Int, []models.LeagueReward, error) {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	wantLower := lower(walletAddress)
	sum := new(big.Int)
	var rows []models.LeagueReward
	for _, row := range r.s.rewards {
		if lower(row.WalletAddress) != wantLower || row.Claimed {
			continue
		}
		if maxBlock != nil && row.BlockNumber != nil && *row.BlockNumber > *maxBlock {
			continue
		}
		v, ok := new(big.Int).SetString(row.AmountUSDT, 10)
		if !ok {
			return nil, nil, errors.New("fakeRewardRepo: invalid amount_usdt")
		}
		sum.Add(sum, v)
		rows = append(rows, row)
	}
	return sum, rows, nil
}

func (r *fakeRewardRepo) ExistsByWallet(ctx context.Context, walletAddress string) (bool, error) {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	wantLower := lower(walletAddress)
	for _, row := range r.s.rewards {
		if lower(row.WalletAddress) == wantLower {
			return true, nil
		}
	}
	return false, nil
}

func (r *fakeRewardRepo) MarkClaimedByWallet(ctx context.Context, walletAddress string, txHash string, claimedAt time.Time, maxBlock *uint64) (int64, error) {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	wantLower := lower(walletAddress)
	var n int64
	for i := range r.s.rewards {
		if lower(r.s.rewards[i].WalletAddress) != wantLower || r.s.rewards[i].Claimed {
			continue
		}
		if maxBlock != nil && r.s.rewards[i].BlockNumber != nil && *r.s.rewards[i].BlockNumber > *maxBlock {
			continue
		}
		r.s.rewards[i].Claimed = true
		t := claimedAt
		r.s.rewards[i].ClaimedAt = &t
		h := txHash
		r.s.rewards[i].ClaimedTxHash = &h
		n++
	}
	return n, nil
}

// CreateBulk / ExistsByLeagueID back handlePrizeDistributed's insert path (the
// gateway_address persistence test).
func (r *fakeRewardRepo) CreateBulk(ctx context.Context, rows []models.LeagueReward) error {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	r.s.rewards = append(r.s.rewards, rows...)
	return nil
}
func (r *fakeRewardRepo) GetByLeagueID(ctx context.Context, leagueID models.LeagueID) ([]models.LeagueReward, error) {
	panic("fakeRewardRepo: GetByLeagueID not implemented")
}
func (r *fakeRewardRepo) GetByLeagueAndUser(ctx context.Context, leagueID models.LeagueID, userID models.UserID) (models.LeagueReward, error) {
	panic("fakeRewardRepo: GetByLeagueAndUser not implemented")
}
func (r *fakeRewardRepo) ListByUserID(ctx context.Context, userID models.UserID) ([]models.LeagueReward, error) {
	panic("fakeRewardRepo: ListByUserID not implemented")
}
func (r *fakeRewardRepo) ExistsByLeagueID(ctx context.Context, leagueID models.LeagueID) (bool, error) {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	for _, row := range r.s.rewards {
		if row.LeagueID == leagueID {
			return true, nil
		}
	}
	return false, nil
}

// ListWalletsWithUnclaimedRewards mirrors the gorm impl: the DISTINCT, LOWERCASED
// set of wallets with at least one unclaimed row. Insertion order is preserved
// (the real query's order is unspecified, but a deterministic order keeps the
// claimable-reconcile tests' log assertions stable).
func (r *fakeRewardRepo) ListWalletsWithUnclaimedRewards(ctx context.Context) ([]string, error) {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	seen := make(map[string]bool, len(r.s.rewards))
	out := make([]string, 0, len(r.s.rewards))
	for _, row := range r.s.rewards {
		if row.Claimed {
			continue
		}
		w := lower(row.WalletAddress)
		if seen[w] {
			continue
		}
		seen[w] = true
		out = append(out, w)
	}
	return out, nil
}

// lower is a local copy of strings.ToLower so the fake's filter semantics
// stay identical to the production wallet-normalization (D-03) without
// pulling strings into the import block for one helper.
func lower(s string) string {
	out := make([]byte, len(s))
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c >= 'A' && c <= 'Z' {
			c += 'a' - 'A'
		}
		out[i] = c
	}
	return string(out)
}

// Compile-time interface satisfaction guard.
var _ store.Store = (*fakeStore)(nil)

// --- fakeLeagueParticipantRepo ----------------------------------------------
//
// Only ListByLeague is reachable (handlePrizeDistributed's wallet→user_id map
// and its per-participant notification loop). The embedded nil interface
// nil-panics on anything else, per the monorepo fake-store convention.

type fakeLeagueParticipantRepo struct {
	store.LeagueParticipantRepo
	s *fakeStore
}

func (r *fakeLeagueParticipantRepo) Create(_ context.Context, participant models.LeagueParticipant) error {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	if r.s.participantCreateErr != nil {
		return r.s.participantCreateErr
	}
	r.s.participants[participant.LeagueID] = append(r.s.participants[participant.LeagueID], participant)
	return nil
}

func (r *fakeLeagueParticipantRepo) GetByLeagueAndUser(_ context.Context, leagueID models.LeagueID, userID models.UserID) (models.LeagueParticipant, error) {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	for _, participant := range r.s.participants[leagueID] {
		if participant.UserID == userID {
			return participant, nil
		}
	}
	return models.LeagueParticipant{}, gorm.ErrRecordNotFound
}

func (r *fakeLeagueParticipantRepo) ListByLeague(ctx context.Context, leagueID models.LeagueID) ([]models.LeagueParticipant, error) {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	return r.s.participants[leagueID], nil
}

func (r *fakeLeagueParticipantRepo) GetByWalletAndLeague(_ context.Context, walletAddress string, leagueID models.LeagueID) (models.LeagueParticipant, error) {
	var matches []models.LeagueParticipant
	for _, participant := range r.s.participants[leagueID] {
		if lower(participant.WalletAddress) == lower(walletAddress) {
			matches = append(matches, participant)
		}
	}
	if len(matches) == 0 {
		return models.LeagueParticipant{}, gorm.ErrRecordNotFound
	}
	if len(matches) > 1 {
		return models.LeagueParticipant{}, store.ErrAmbiguousParticipantWallet
	}
	return matches[0], nil
}

type fakePendingLeagueParticipantRepo struct {
	store.PendingLeagueParticipantRepo
	s *fakeStore
}

// GetApplicationOwner finds nothing: these fixtures are legacy Base leagues.
func (r *fakePendingLeagueParticipantRepo) GetApplicationOwner(context.Context, string, models.LeagueID, string) (models.UserID, error) {
	return "", gorm.ErrRecordNotFound
}

func (r *fakePendingLeagueParticipantRepo) Delete(_ context.Context, leagueID models.LeagueID, userID models.UserID) error {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	rows := r.s.pendingParticipants[leagueID]
	kept := rows[:0]
	for _, row := range rows {
		if row.UserID != userID {
			kept = append(kept, row)
		}
	}
	r.s.pendingParticipants[leagueID] = kept
	return nil
}

func (r *fakePendingLeagueParticipantRepo) GetByWalletAndLeague(_ context.Context, walletAddress string, leagueID models.LeagueID) (models.PendingLeagueParticipant, error) {
	var matches []models.PendingLeagueParticipant
	for _, participant := range r.s.pendingParticipants[leagueID] {
		if lower(participant.WalletAddress) == lower(walletAddress) {
			matches = append(matches, participant)
		}
	}
	if len(matches) == 0 {
		return models.PendingLeagueParticipant{}, gorm.ErrRecordNotFound
	}
	if len(matches) > 1 {
		return models.PendingLeagueParticipant{}, store.ErrAmbiguousParticipantWallet
	}
	return matches[0], nil
}

// --- fakeLeaderboardRepo ----------------------------------------------------

type fakeLeaderboardRepo struct {
	store.LeaderboardRepo
	s *fakeStore
}

func (r *fakeLeaderboardRepo) GetByLeagueID(ctx context.Context, leagueID models.LeagueID) ([]models.LeagueLeaderboard, error) {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	return r.s.leaderboards[leagueID], nil
}

// fakeXPRepo answers with the test's barSent and barErr. The gorm tests
// cover the bar itself.
type fakeXPRepo struct {
	store.XPRepo
	s *fakeStore
}

func (r fakeXPRepo) AwardBarMilestones(context.Context, time.Time) ([]models.Notification, error) {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	return r.s.barSent, r.s.barErr
}

// --- fakeNotificationRepo ---------------------------------------------------
//
// handlePrizeDistributed's league_completed emission is advisory (errors are
// logged, never rolled back), but it must not panic — so Create records instead.

type fakeNotificationRepo struct {
	store.NotificationRepo
	s *fakeStore
}

// CreateBroadcast fans out to every known user, honoring `exclude` — the same
// contract the SQL implementation has, so the league_published tests assert
// against real semantics rather than a stub that always returns everybody.
func (r *fakeNotificationRepo) CreateBroadcast(ctx context.Context, t models.NotificationType, payload string, exclude []models.UserID) ([]models.UserID, error) {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()

	excluded := make(map[models.UserID]bool, len(exclude))
	for _, id := range exclude {
		excluded[id] = true
	}
	// Mirrors idx_notifications_league_published_once + ON CONFLICT DO NOTHING
	// (cmd/migrate/post_migrate.sql): one row per (user, league), and only the rows actually
	// written come back — which is what the push fan-out is built from.
	already := func(id models.UserID) bool {
		for _, n := range r.s.notifications {
			if n.UserID == id && n.Type == t && n.Payload == payload {
				return true
			}
		}
		return false
	}

	var recipients []models.UserID
	for _, id := range r.s.allUsers {
		if excluded[id] || already(id) {
			continue
		}
		r.s.notifications = append(r.s.notifications, models.Notification{UserID: id, Type: t, Payload: payload})
		recipients = append(recipients, id)
	}
	return recipients, nil
}

func (r *fakeNotificationRepo) Create(ctx context.Context, n models.Notification) (models.Notification, error) {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	r.s.notifications = append(r.s.notifications, n)
	return n, nil
}

// --- refMirrorUserRepo ------------------------------------------------------
//
// Only GetByWallet is reachable from the referral handlers; it reads the
// usersByWallet map seeded by the test. The embedded nil interface nil-panics
// on anything else, per the monorepo fake-store convention.

type refMirrorUserRepo struct {
	store.UserRepo
	s *fakeStore
}

func (r *refMirrorUserRepo) GetByWallet(ctx context.Context, normalizedWallet string) (models.User, error) {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	u, ok := r.s.usersByWallet[normalizedWallet]
	if !ok {
		return models.User{}, gorm.ErrRecordNotFound
	}
	return u, nil
}

// GetByReferralWallet matches a usersByID entry's LeagueWalletAddress first,
// then falls back to usersByWallet, as the gorm store does.
func (r *refMirrorUserRepo) GetByReferralWallet(ctx context.Context, normalizedWallet string) (models.User, error) {
	r.s.mu.Lock()
	for _, u := range r.s.usersByID {
		if u.LeagueWalletAddress != nil && strings.EqualFold(*u.LeagueWalletAddress, normalizedWallet) {
			r.s.mu.Unlock()
			return u, nil
		}
	}
	r.s.mu.Unlock()
	return r.GetByWallet(ctx, normalizedWallet)
}

func (r *refMirrorUserRepo) GetByPrivyID(_ context.Context, userID models.UserID) (models.User, error) {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	u, ok := r.s.usersByID[userID]
	if !ok {
		return models.User{}, gorm.ErrRecordNotFound
	}
	return u, nil
}

func (r *refMirrorUserRepo) GetByPrivyIDs(_ context.Context, userIDs []models.UserID) (map[models.UserID]models.User, error) {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	out := make(map[models.UserID]models.User, len(userIDs))
	for _, id := range userIDs {
		if user, ok := r.s.usersByID[id]; ok {
			out[id] = user
		}
	}
	return out, nil
}

// --- refMirrorReferralRepo --------------------------------------------------
//
// MirrorReferralAccrued / MirrorReferralClaimed record their arguments so the
// overflow-guard tests can assert a skipped event mirrored NOTHING and a
// mirrored event carried the exact chain amount. Neither models the production
// idempotency internally — exactly-once is owned by processOnce's inbox marker,
// which these tests exercise via the fakeContractEventRepo.

type refMirrorReferralRepo struct {
	store.ReferralRepo
	s *fakeStore
}

func (r *refMirrorReferralRepo) GetCredit(_ context.Context, leagueID models.LeagueID, refereeID models.UserID) (models.ReferralCredit, error) {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	for _, credit := range r.s.mirrorAccrued {
		if credit.LeagueID == leagueID && credit.RefereeUserID == refereeID {
			return credit, nil
		}
	}
	return models.ReferralCredit{}, gorm.ErrRecordNotFound
}

func (r *refMirrorReferralRepo) MirrorReferralAccrued(ctx context.Context, credit models.ReferralCredit) error {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	r.s.mirrorAccrued = append(r.s.mirrorAccrued, credit)
	return nil
}

func (r *refMirrorReferralRepo) MirrorReferralClaimed(ctx context.Context, claim models.ReferralClaim) error {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	r.s.mirrorClaimed = append(r.s.mirrorClaimed, claim)
	return nil
}

func (r *refMirrorReferralRepo) SetGrossFee(_ context.Context, leagueID models.LeagueID, refereeID models.UserID, fee int64) error {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	for i := range r.s.mirrorAccrued {
		row := &r.s.mirrorAccrued[i]
		if row.LeagueID == leagueID && row.RefereeUserID == refereeID {
			if row.GrossFee != nil && *row.GrossFee != fee {
				return fmt.Errorf("gross fee differs from stored receipt")
			}
			row.GrossFee = &fee
		}
	}
	return nil
}

func (f *fakeStore) Settlement() store.SettlementRepo { return &fakeSettlementRepo{f} }

// fakeSettlementRepo keeps the gorm repo's rules: a published list is never
// replaced, and MarkPublished matches on the root.
type fakeSettlementRepo struct{ f *fakeStore }

func (r *fakeSettlementRepo) SaveList(_ context.Context, list models.SettlementList, leaves []models.SettlementLeaf) error {
	r.f.mu.Lock()
	defer r.f.mu.Unlock()
	if r.f.settlementLists == nil {
		r.f.settlementLists = map[models.LeagueID]models.SettlementList{}
		r.f.settlementLeaves = map[models.LeagueID][]models.SettlementLeaf{}
	}
	if existing, ok := r.f.settlementLists[list.LeagueID]; ok && existing.PublishTx != nil {
		return nil
	}
	r.f.settlementLists[list.LeagueID] = list
	r.f.settlementLeaves[list.LeagueID] = append([]models.SettlementLeaf(nil), leaves...)
	return nil
}

func (r *fakeSettlementRepo) GetList(_ context.Context, leagueID models.LeagueID) (*models.SettlementList, error) {
	r.f.mu.Lock()
	defer r.f.mu.Unlock()
	list, ok := r.f.settlementLists[leagueID]
	if !ok {
		return nil, nil
	}
	return &list, nil
}

func (r *fakeSettlementRepo) MarkPublished(_ context.Context, leagueID models.LeagueID, kind uint8, root []byte, total string, listHash []byte, txHash string, at time.Time) (bool, error) {
	r.f.mu.Lock()
	defer r.f.mu.Unlock()
	list, ok := r.f.settlementLists[leagueID]
	if !ok || list.Kind != kind || !bytes.Equal(list.Root, root) || list.Total != total || !bytes.Equal(list.ListHash, listHash) {
		return false, nil
	}
	list.PublishTx, list.PublishedAt = &txHash, &at
	r.f.settlementLists[leagueID] = list
	return true, nil
}

func (r *fakeSettlementRepo) MarkClaimed(_ context.Context, leagueID models.LeagueID, index uint64, txHash string, at time.Time) (bool, error) {
	r.f.mu.Lock()
	defer r.f.mu.Unlock()
	for i, leaf := range r.f.settlementLeaves[leagueID] {
		if leaf.LeafIndex == index {
			r.f.settlementLeaves[leagueID][i].ClaimTx, r.f.settlementLeaves[leagueID][i].ClaimedAt = &txHash, &at
			return true, nil
		}
	}
	return false, nil
}

func (r *fakeSettlementRepo) Leaves(_ context.Context, leagueID models.LeagueID) ([]models.SettlementLeaf, error) {
	r.f.mu.Lock()
	defer r.f.mu.Unlock()
	return append([]models.SettlementLeaf(nil), r.f.settlementLeaves[leagueID]...), nil
}

func (r *fakeSettlementRepo) UnclaimedLeaves(context.Context, []string) ([]models.SettlementLeaf, error) {
	panic("UnclaimedLeaves")
}

func (r *fakeSettlementRepo) PublishedLeaves(context.Context, []string) ([]models.SettlementLeaf, error) {
	panic("PublishedLeaves")
}

func (r *fakeSettlementRepo) MarkCancelled(_ context.Context, leagueID models.LeagueID, at time.Time) error {
	r.f.mu.Lock()
	defer r.f.mu.Unlock()
	league := r.f.leagues[leagueID]
	if league.CancelledAt == nil {
		league.CancelledAt = &at
		r.f.leagues[leagueID] = league
	}
	return nil
}

func (r *fakeSettlementRepo) CancelledUnpublished(context.Context, string) ([]models.League, error) {
	panic("CancelledUnpublished")
}

func (r *fakeSettlementRepo) PendingOffsite(context.Context) ([]models.SettlementList, error) {
	r.f.mu.Lock()
	defer r.f.mu.Unlock()
	var lists []models.SettlementList
	for _, list := range r.f.settlementLists {
		if list.OffsiteAt == nil {
			lists = append(lists, list)
		}
	}
	sort.Slice(lists, func(i, j int) bool { return lists[i].LeagueID.String() < lists[j].LeagueID.String() })
	return lists, nil
}

func (r *fakeSettlementRepo) MarkOffsite(_ context.Context, leagueID models.LeagueID, listHash []byte, at time.Time) (bool, error) {
	r.f.mu.Lock()
	defer r.f.mu.Unlock()
	list, ok := r.f.settlementLists[leagueID]
	if !ok || list.OffsiteAt != nil || !bytes.Equal(list.ListHash, listHash) {
		return false, nil
	}
	list.OffsiteAt = &at
	r.f.settlementLists[leagueID] = list
	return true, nil
}
