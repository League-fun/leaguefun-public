package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	sentry "github.com/getsentry/sentry-go"

	"github.com/League-fun/leaguefun/apps/api/pkg/errtrack"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/League-fun/leaguefun/apps/api/pkg/walletresolve"
)

// ---------------------------------------------------------------------------
// walletResolutionFakeStore / walletResolutionFakeUserRepo: a minimal
// store.Store exposing only User(); every other accessor panics so an
// unexpected call surfaces loudly (mirrors snapshotcleanup_test.go's
// snapCleanupFakeStore / pkg/walletresolve/walletresolve_test.go's
// walletResolveFakeStore convention).
// ---------------------------------------------------------------------------

type walletResolutionFakeStore struct {
	repo *walletResolutionFakeUserRepo
}

var _ store.Store = (*walletResolutionFakeStore)(nil)

func (f *walletResolutionFakeStore) ScheduledJob() store.ScheduledJobRepo { panic("ScheduledJob") }
func (f *walletResolutionFakeStore) ScheduledJobFire() store.ScheduledJobFireRepo {
	panic("ScheduledJobFire")
}

func (f *walletResolutionFakeStore) User() store.UserRepo { return f.repo }

func (f *walletResolutionFakeStore) IsErrNotFound(error) bool            { return false }
func (f *walletResolutionFakeStore) IsErrAmbiguousContractID(error) bool { return false }

func (f *walletResolutionFakeStore) League() store.LeagueRepo { panic("League") }
func (f *walletResolutionFakeStore) LeagueParticipant() store.LeagueParticipantRepo {
	panic("LeagueParticipant")
}
func (f *walletResolutionFakeStore) CoinSnapshot() store.CoinSnapshotRepo { panic("CoinSnapshot") }
func (f *walletResolutionFakeStore) Match() store.MatchRepo               { panic("Match") }
func (f *walletResolutionFakeStore) Leaderboard() store.LeaderboardRepo   { panic("Leaderboard") }
func (f *walletResolutionFakeStore) XP() store.XPRepo                     { panic("XP") }
func (f *walletResolutionFakeStore) Reward() store.RewardRepo             { panic("Reward") }
func (f *walletResolutionFakeStore) Referral() store.ReferralRepo         { panic("Referral") }
func (f *walletResolutionFakeStore) AdminAudit() store.AdminAuditRepo     { panic("AdminAudit") }
func (f *walletResolutionFakeStore) AdminUser() store.AdminUserRepo       { panic("AdminUser") }
func (f *walletResolutionFakeStore) AdminSession() store.AdminSessionRepo { panic("AdminSession") }

func (f *walletResolutionFakeStore) ProPurchase() store.ProPurchaseRepo { panic("ProPurchase") }
func (f *walletResolutionFakeStore) PendingLeague() store.PendingLeagueRepo {
	panic("PendingLeague")
}
func (f *walletResolutionFakeStore) PendingLeagueParticipant() store.PendingLeagueParticipantRepo {
	panic("PendingLeagueParticipant")
}
func (f *walletResolutionFakeStore) Voucher() store.VoucherRepo             { panic("Voucher") }
func (f *walletResolutionFakeStore) ContractEvent() store.ContractEventRepo { panic("ContractEvent") }
func (f *walletResolutionFakeStore) ChainSyncState() store.ChainSyncStateRepo {
	panic("ChainSyncState")
}
func (f *walletResolutionFakeStore) SchedulerHeartbeat() store.SchedulerHeartbeatRepo {
	panic("SchedulerHeartbeat")
}
func (f *walletResolutionFakeStore) Notification() store.NotificationRepo { panic("Notification") }
func (f *walletResolutionFakeStore) Push() store.PushRepo                 { panic("Push") }
func (f *walletResolutionFakeStore) Telegram() store.TelegramRepo         { panic("Telegram") }
func (f *walletResolutionFakeStore) DiscordPost() store.DiscordPostRepo   { panic("DiscordPost") }
func (f *walletResolutionFakeStore) Notify(context.Context, string, string) error {
	panic("Notify")
}
func (f *walletResolutionFakeStore) WithTx(context.Context, func(store.Store) error) error {
	panic("WithTx")
}

// walletResolutionFakeUserRepo implements store.UserRepo. Only the methods the
// backfill tick and walletresolve.Core actually use are functional;
// SetWalletAddress PANICS — that panic IS the fill-only regression guard.
// Every other method not needed by this path also panics.
type walletResolutionFakeUserRepo struct {
	mu sync.Mutex

	// ListUnresolvedDue
	listRows       []store.UnresolvedWalletRow
	listErr        error
	listCalled     bool
	gotNow         time.Time
	gotBackoffBase time.Duration
	gotBackoffCap  time.Duration
	gotLimit       int

	// CountUnresolvedWallets
	countRet    int64
	countErr    error
	countCalled bool

	// CountUnresolvedWalletsByBucket
	stuckBuckets   map[string]int64
	stuckErr       error
	gotMinAttempts []int
	gotSeenSince   []time.Time

	// SetWalletAddressIfNull (via walletresolve.Core.ResolveNow)
	setIfNullCalls []setIfNullCall

	// RecordWalletResolutionAttempt (via walletresolve.Core.ResolveNow)
	recordCalls []recordCall
}

func (r *walletResolutionFakeUserRepo) ListWalletBindings(context.Context, int, int) ([]store.WalletBinding, error) {
	panic("walletResolutionFakeUserRepo: ListWalletBindings")
}

func (r *walletResolutionFakeUserRepo) CompareAndSwapWalletAddress(context.Context, models.UserID, string, string) (bool, error) {
	panic("walletResolutionFakeUserRepo: CompareAndSwapWalletAddress")
}

type setIfNullCall struct {
	privyID models.UserID
	wallet  string
}

type recordCall struct {
	privyID models.UserID
	bucket  *string
}

var _ store.UserRepo = (*walletResolutionFakeUserRepo)(nil)

func (r *walletResolutionFakeUserRepo) ListUnresolvedDue(_ context.Context, now time.Time, backoffBase, backoffCap time.Duration, limit int) ([]store.UnresolvedWalletRow, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.listCalled = true
	r.gotNow = now
	r.gotBackoffBase = backoffBase
	r.gotBackoffCap = backoffCap
	r.gotLimit = limit
	return r.listRows, r.listErr
}

func (r *walletResolutionFakeUserRepo) CountUnresolvedWallets(context.Context) (int64, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.countCalled = true
	return r.countRet, r.countErr
}

// SetXHandle implements store.UserRepo. Unused by this fake's subject.
func (r *walletResolutionFakeUserRepo) SetXHandle(context.Context, models.UserID, *string) error {
	return nil
}

// SnapshotGlobalRanks is unused by this fake's subject — the daily rank
// capture (issue #61 C1) is driven only by the scheduler.
func (r *walletResolutionFakeUserRepo) SnapshotGlobalRanks(context.Context, time.Time, time.Duration) (int64, error) {
	return 0, nil
}

// MarkOnboardedIfNull is unused by this fake's subject — the onboarding
// stamp (issue #61 A1) is written only by HandleCompleteOnboarding.
func (r *walletResolutionFakeUserRepo) MarkOnboardedIfNull(context.Context, models.UserID) error {
	return nil
}

func (r *walletResolutionFakeUserRepo) SetWalletAddressIfNull(_ context.Context, privyID models.UserID, normalizedWallet string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.setIfNullCalls = append(r.setIfNullCalls, setIfNullCall{privyID: privyID, wallet: normalizedWallet})
	return nil
}

func (r *walletResolutionFakeUserRepo) RecordWalletResolutionAttempt(_ context.Context, privyID models.UserID, _ time.Time, bucket *string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	var b *string
	if bucket != nil {
		v := *bucket
		b = &v
	}
	r.recordCalls = append(r.recordCalls, recordCall{privyID: privyID, bucket: b})
	return nil
}

func (r *walletResolutionFakeUserRepo) resolveOrder() []models.UserID {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make([]models.UserID, 0, len(r.recordCalls))
	for _, c := range r.recordCalls {
		out = append(out, c.privyID)
	}
	return out
}

// SetWalletAddress must NEVER be called on any resolution path.
func (r *walletResolutionFakeUserRepo) SetWalletAddress(context.Context, models.UserID, string) error {
	panic("SetWalletAddress must never be called on a resolution path")
}

func (r *walletResolutionFakeUserRepo) GetByPrivyID(context.Context, models.UserID) (models.User, error) {
	panic("GetByPrivyID")
}
func (r *walletResolutionFakeUserRepo) GetByUsername(context.Context, string) (models.User, error) {
	panic("GetByUsername")
}
func (r *walletResolutionFakeUserRepo) GetByPrivyIDs(context.Context, []models.UserID) (map[models.UserID]models.User, error) {
	panic("GetByPrivyIDs")
}
func (r *walletResolutionFakeUserRepo) Create(context.Context, models.UserID, string, *models.UserID) (models.User, error) {
	panic("Create")
}
func (r *walletResolutionFakeUserRepo) UpdateProfile(context.Context, models.UserID, map[string]any) (models.User, error) {
	panic("UpdateProfile")
}
func (r *walletResolutionFakeUserRepo) SetNote(context.Context, models.UserID, string) (models.User, error) {
	panic("SetNote")
}
func (r *walletResolutionFakeUserRepo) ListRankedGlobal(context.Context, int, int) ([]store.GlobalLeaderboardRow, error) {
	panic("ListRankedGlobal")
}
func (r *walletResolutionFakeUserRepo) CountRankedGlobal(context.Context) (int64, error) {
	panic("CountRankedGlobal")
}
func (r *walletResolutionFakeUserRepo) GetGlobalRank(context.Context, float64, models.UserID) (int64, error) {
	panic("GetGlobalRank")
}
func (r *walletResolutionFakeUserRepo) TotalVolume(context.Context, models.UserID) (uint64, error) {
	panic("TotalVolume")
}
func (r *walletResolutionFakeUserRepo) TotalVolumeBatch(context.Context, []models.UserID) (map[models.UserID]uint64, error) {
	panic("walletResolutionFakeUserRepo: TotalVolumeBatch")
}
func (r *walletResolutionFakeUserRepo) ListUnresolvedWallets(context.Context, int, int) ([]store.UnresolvedWalletRow, error) {
	panic("ListUnresolvedWallets")
}
func (r *walletResolutionFakeUserRepo) CountUnresolvedWalletsByBucket(_ context.Context, minAttempts int, seenSince time.Time) (map[string]int64, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.gotMinAttempts = append(r.gotMinAttempts, minAttempts)
	r.gotSeenSince = append(r.gotSeenSince, seenSince)
	return r.stuckBuckets, r.stuckErr
}
func (r *walletResolutionFakeUserRepo) GetByWallet(context.Context, string) (models.User, error) {
	panic("GetByWallet")
}
func (r *walletResolutionFakeUserRepo) LatestParticipantWallet(context.Context, models.UserID) (string, error) {
	panic("LatestParticipantWallet")
}
func (r *walletResolutionFakeUserRepo) ClaimBadgeAtomic(context.Context, models.UserID, store.ClaimDecider, time.Time) (models.User, string, error) {
	panic("ClaimBadgeAtomic")
}
func (r *walletResolutionFakeUserRepo) ClaimBadgeAtomicWithReferralCode(context.Context, models.UserID, store.ClaimDecider, time.Time) (models.User, string, error) {
	panic("ClaimBadgeAtomicWithReferralCode")
}
func (r *walletResolutionFakeUserRepo) ClearClaimedBadge(context.Context, models.UserID) (models.User, error) {
	panic("ClearClaimedBadge")
}
func (r *walletResolutionFakeUserRepo) GetClaimedBadgesBulk(context.Context, []models.UserID) (map[models.UserID]store.ClaimedBadgeRow, error) {
	panic("GetClaimedBadgesBulk")
}
func (r *walletResolutionFakeUserRepo) SetLastNotifiedStreak(context.Context, models.UserID, int) error {
	panic("SetLastNotifiedStreak")
}
func (r *walletResolutionFakeUserRepo) ListEagerDemotionCandidates(context.Context) ([]models.UserID, error) {
	panic("ListEagerDemotionCandidates")
}

// ---------------------------------------------------------------------------
// walletResolutionFakeResolver: a local privy.WalletResolver so tests can
// script per-user outcomes (success / error) without a network dependency.
// ---------------------------------------------------------------------------

type walletResolutionFakeResolver struct {
	mu      sync.Mutex
	calls   []models.UserID
	outcome func(models.UserID) (string, error)
}

func (f *walletResolutionFakeResolver) GetEmbeddedWallet(_ context.Context, privyUserID models.UserID) (string, error) {
	f.mu.Lock()
	f.calls = append(f.calls, privyUserID)
	f.mu.Unlock()
	return f.outcome(privyUserID)
}

// GetEmbeddedWallets mirrors GetEmbeddedWallet's outcome scripting,
// sharing the same calls slice, returning a one-element set on success.
func (f *walletResolutionFakeResolver) GetEmbeddedWallets(_ context.Context, privyUserID models.UserID) ([]privy.EmbeddedWallet, error) {
	f.mu.Lock()
	f.calls = append(f.calls, privyUserID)
	f.mu.Unlock()
	w, err := f.outcome(privyUserID)
	if err != nil {
		return nil, err
	}
	return []privy.EmbeddedWallet{{Address: w}}, nil
}

// GetVerifiedWallets exists only to satisfy privy.WalletResolver — nothing in
// this package's tests calls it, since these scheduler tests exercise
// walletresolve.Core, not pkg/walletmembership (the method's one real caller).
// Mirrors GetEmbeddedWallet(s)'s outcome scripting. GetXHandle implements
// privy.WalletResolver. Unused by this fake's subject — the X handle (issue #61
// A3) is read only by HandleSyncXHandle.
func (r *walletResolutionFakeResolver) GetXAccount(ctx context.Context, id models.UserID) (privy.XAccount, error) {
	handle, err := r.GetXHandle(ctx, id)
	return privy.XAccount{Handle: handle, ID: handle}, err
}

func (r *walletResolutionFakeResolver) GetXHandle(context.Context, models.UserID) (string, error) {
	return "", privy.ErrNoXAccount
}

func (f *walletResolutionFakeResolver) GetVerifiedWallets(_ context.Context, privyUserID models.UserID) ([]privy.VerifiedWallet, error) {
	f.mu.Lock()
	f.calls = append(f.calls, privyUserID)
	f.mu.Unlock()
	w, err := f.outcome(privyUserID)
	if err != nil {
		return nil, err
	}
	return []privy.VerifiedWallet{{Address: w, WalletClientType: "privy"}}, nil
}

func (f *walletResolutionFakeResolver) callCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.calls)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

func TestRunWalletResolutionBackfillPassesBackoffAndLimit(t *testing.T) {
	repo := &walletResolutionFakeUserRepo{}
	s := &walletResolutionFakeStore{repo: repo}
	resolver := &walletResolutionFakeResolver{outcome: func(models.UserID) (string, error) { return "0xabc", nil }}
	core := walletresolve.New(s, resolver)

	before := time.Now()
	runWalletResolutionBackfill(s, core, false)
	after := time.Now()

	if !repo.listCalled {
		t.Fatal("ListUnresolvedDue was not called")
	}
	if repo.gotBackoffBase != walletresolve.BackoffBase {
		t.Errorf("backoffBase = %v, want %v", repo.gotBackoffBase, walletresolve.BackoffBase)
	}
	if repo.gotBackoffCap != walletresolve.BackoffCap {
		t.Errorf("backoffCap = %v, want %v", repo.gotBackoffCap, walletresolve.BackoffCap)
	}
	if repo.gotLimit != walletResolutionBatchSize {
		t.Errorf("limit = %d, want %d", repo.gotLimit, walletResolutionBatchSize)
	}
	if repo.gotNow.Before(before) || repo.gotNow.After(after) {
		t.Errorf("now = %v, not in expected window [%v, %v]", repo.gotNow, before, after)
	}
	if !repo.countCalled {
		t.Error("CountUnresolvedWallets was not called")
	}
}

func TestRunWalletResolutionBackfillSwallowsError(t *testing.T) {
	// An error path must not panic — the scheduler tick keeps running.
	repo := &walletResolutionFakeUserRepo{listErr: errors.New("boom")}
	s := &walletResolutionFakeStore{repo: repo}
	resolver := &walletResolutionFakeResolver{outcome: func(models.UserID) (string, error) { return "0xabc", nil }}
	core := walletresolve.New(s, resolver)

	runWalletResolutionBackfill(s, core, false) // must return cleanly

	if !repo.listCalled {
		t.Fatal("ListUnresolvedDue was not called on the error path")
	}
	if resolver.callCount() != 0 {
		t.Errorf("resolver called %d times, want 0 (no rows to process on a list error)", resolver.callCount())
	}
	if repo.countCalled {
		t.Error("CountUnresolvedWallets should not be reached after a ListUnresolvedDue error (function returns early)")
	}
}

func TestRunWalletResolutionBackfillSequentialAndTolerant(t *testing.T) {
	user1 := models.UserID("did:privy:user1")
	user2 := models.UserID("did:privy:user2")
	user3 := models.UserID("did:privy:user3")

	repo := &walletResolutionFakeUserRepo{
		listRows: []store.UnresolvedWalletRow{
			{PrivyUserID: user1},
			{PrivyUserID: user2},
			{PrivyUserID: user3},
		},
	}
	s := &walletResolutionFakeStore{repo: repo}

	resolver := &walletResolutionFakeResolver{
		outcome: func(id models.UserID) (string, error) {
			if id == user1 {
				// A single user's Privy failure must not abort the batch.
				return "", errors.New("boom")
			}
			return "0xABCDEF0000000000000000000000000000ABCD", nil
		},
	}
	core := walletresolve.New(s, resolver)

	runWalletResolutionBackfill(s, core, false)

	if resolver.callCount() != 3 {
		t.Fatalf("resolver called %d times, want 3 (all rows attempted despite user1's failure)", resolver.callCount())
	}
	if len(repo.setIfNullCalls) != 2 {
		t.Fatalf("SetWalletAddressIfNull called %d times, want 2 (user2, user3 only)", len(repo.setIfNullCalls))
	}

	// Sequential processing: the record order must match the row order exactly
	// (never parallel, so no interleaving is possible).
	gotOrder := repo.resolveOrder()
	wantOrder := []models.UserID{user1, user2, user3}
	if len(gotOrder) != len(wantOrder) {
		t.Fatalf("recorded %d attempts, want %d", len(gotOrder), len(wantOrder))
	}
	for i, want := range wantOrder {
		if gotOrder[i] != want {
			t.Errorf("resolve order[%d] = %s, want %s (rows must process sequentially in order)", i, gotOrder[i], want)
		}
	}
}

func TestRunWalletResolutionBackfillDryRunWritesNothing(t *testing.T) {
	user1 := models.UserID("did:privy:user1")
	repo := &walletResolutionFakeUserRepo{
		listRows: []store.UnresolvedWalletRow{{PrivyUserID: user1}},
		countRet: 5,
	}
	s := &walletResolutionFakeStore{repo: repo}
	resolver := &walletResolutionFakeResolver{outcome: func(models.UserID) (string, error) { return "0xabc", nil }}
	core := walletresolve.New(s, resolver)

	runWalletResolutionBackfill(s, core, true) // dryRun

	if !repo.listCalled {
		t.Fatal("ListUnresolvedDue was not called in dry-run mode")
	}
	if !repo.countCalled {
		t.Fatal("CountUnresolvedWallets was not called in dry-run mode")
	}
	if resolver.callCount() != 0 {
		t.Errorf("resolver called %d times, want 0 in dry-run mode", resolver.callCount())
	}
	if len(repo.setIfNullCalls) != 0 {
		t.Errorf("SetWalletAddressIfNull called %d times, want 0 in dry-run mode", len(repo.setIfNullCalls))
	}
	if len(repo.recordCalls) != 0 {
		t.Errorf("RecordWalletResolutionAttempt called %d times, want 0 in dry-run mode", len(repo.recordCalls))
	}
}

// TestRunWalletResolutionBackfillLogsZeroFilledBucketSummary proves the
// operator surface: exactly one slog.Info summary per run, carrying
// candidates/resolved/unresolved_total plus a zero-filled count for every
// bucket in walletresolve.AllOperatorBuckets — so an operator sees
// "privy_rate_limited": 0 explicitly rather than an absent key.
func TestRunWalletResolutionBackfillLogsZeroFilledBucketSummary(t *testing.T) {
	user1 := models.UserID("did:privy:user1")
	repo := &walletResolutionFakeUserRepo{
		listRows: []store.UnresolvedWalletRow{{PrivyUserID: user1}},
		countRet: 7,
	}
	s := &walletResolutionFakeStore{repo: repo}
	resolver := &walletResolutionFakeResolver{outcome: func(models.UserID) (string, error) { return "0xABCDEF0000000000000000000000000000ABCD", nil }}
	core := walletresolve.New(s, resolver)

	var buf bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&buf, nil)))
	defer slog.SetDefault(prev)

	runWalletResolutionBackfill(s, core, false)

	var lines []map[string]any
	for _, line := range bytes.Split(bytes.TrimSpace(buf.Bytes()), []byte("\n")) {
		if len(line) == 0 {
			continue
		}
		var m map[string]any
		if err := json.Unmarshal(line, &m); err != nil {
			t.Fatalf("log line is not valid JSON: %v\nline: %s", err, line)
		}
		if m["msg"] == "wallet resolution backfill summary" {
			lines = append(lines, m)
		}
	}
	if len(lines) != 1 {
		t.Fatalf("got %d 'wallet resolution backfill summary' log lines, want exactly 1", len(lines))
	}
	summary := lines[0]

	if v, ok := summary["candidates"]; !ok || int(v.(float64)) != 1 {
		t.Errorf("candidates = %v, want 1", v)
	}
	if v, ok := summary["resolved"]; !ok || int(v.(float64)) != 1 {
		t.Errorf("resolved = %v, want 1", v)
	}
	if v, ok := summary["unresolved_total"]; !ok || int(v.(float64)) != 7 {
		t.Errorf("unresolved_total = %v, want 7", v)
	}
	if v, ok := summary["dry_run"]; !ok || v.(bool) != false {
		t.Errorf("dry_run = %v, want false", v)
	}
	for _, b := range walletresolve.AllOperatorBuckets {
		if _, ok := summary[string(b)]; !ok {
			t.Errorf("summary missing zero-filled key %q", string(b))
		}
	}
}

// runStuckSweep runs one dry-run sweep against the given stuck-bucket counts and
// returns its fake repo.
func runStuckSweep(t *testing.T, stuck map[string]int64) *walletResolutionFakeUserRepo {
	t.Helper()
	repo := &walletResolutionFakeUserRepo{stuckBuckets: stuck}
	s := &walletResolutionFakeStore{repo: repo}
	core := walletresolve.New(s, &walletResolutionFakeResolver{outcome: func(models.UserID) (string, error) { return "", nil }})
	runWalletResolutionBackfill(s, core, true)
	return repo
}

// A stuck user is otherwise invisible, because the backoff never gives up
// (issue #362). The sweep runs hourly and a stuck user stays stuck, so the
// second run on one day sends nothing.
func TestRunWalletResolutionBackfill_WarnsOnceWithFixedFingerprint(t *testing.T) {
	tr := enableDailyWarnings(t)

	before := time.Now()
	repo := runStuckSweep(t, map[string]int64{"no_embedded_wallet": 2, "privy_http_error": 1})
	runStuckSweep(t, map[string]int64{"no_embedded_wallet": 4})
	after := time.Now()
	errtrack.Flush(2 * time.Second)

	if len(repo.gotMinAttempts) != 1 || repo.gotMinAttempts[0] != walletresolve.StuckAttempts {
		t.Errorf("minAttempts = %v, want [%d]", repo.gotMinAttempts, walletresolve.StuckAttempts)
	}
	// A dormant no_embedded_wallet user is left out in the store query, so the
	// sweep must pass a seen-since cutoff of stuckSeenWindow ago.
	if len(repo.gotSeenSince) != 1 {
		t.Fatalf("seenSince = %v, want one cutoff", repo.gotSeenSince)
	}
	if got := repo.gotSeenSince[0]; got.Before(before.Add(-stuckSeenWindow)) || got.After(after.Add(-stuckSeenWindow)) {
		t.Errorf("seenSince = %v, want %v before the run", got, stuckSeenWindow)
	}
	events := tr.captured()
	if len(events) != 1 {
		t.Fatalf("captured %d events for two runs on one day, want 1", len(events))
	}
	if !strings.Contains(events[0].Message, "3 user(s)") ||
		!strings.Contains(events[0].Message, "no_embedded_wallet=2, privy_http_error=1") {
		t.Errorf("message lacks the total or the buckets: %q", events[0].Message)
	}
	if want := []string{"wallet-resolution-stuck"}; !equalStrings(events[0].Fingerprint, want) {
		t.Errorf("fingerprint = %v, want %v", events[0].Fingerprint, want)
	}
	if events[0].Level != sentry.LevelWarning {
		t.Errorf("level = %q, want warning", events[0].Level)
	}
}

func TestRunWalletResolutionBackfill_NoStuckUsersSendsNothing(t *testing.T) {
	tr := enableDailyWarnings(t)

	runStuckSweep(t, map[string]int64{})
	errtrack.Flush(2 * time.Second)

	if n := len(tr.captured()); n != 0 {
		t.Errorf("captured %d events with no stuck users, want 0", n)
	}
}

func (f *walletResolutionFakeStore) Settlement() store.SettlementRepo { panic("Settlement") }

func (r *walletResolutionFakeUserRepo) SetLeagueWalletAddressIfNull(context.Context, models.UserID, string) error {
	panic("walletResolutionFakeUserRepo: SetLeagueWalletAddressIfNull not used")
}

func (r *walletResolutionFakeUserRepo) GetByReferralWallet(context.Context, string) (models.User, error) {
	panic("walletResolutionFakeUserRepo: GetByReferralWallet not used")
}

func (r *walletResolutionFakeUserRepo) CreateInvited(context.Context, models.UserID, string, models.UserID) (models.User, error) {
	panic("CreateInvited")
}
