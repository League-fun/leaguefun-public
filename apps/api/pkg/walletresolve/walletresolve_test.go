package walletresolve

import (
	"context"
	"errors"
	"fmt"
	"runtime"
	"sync"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// ---------------------------------------------------------------------------
// walletResolveFakeStore: a minimal store.Store exposing only User(); every
// other accessor panics so an unexpected call surfaces loudly (mirrors
// scheduler/snapshotcleanup_test.go's snapCleanupFakeStore convention).
// ---------------------------------------------------------------------------

type walletResolveFakeStore struct {
	repo *walletResolveFakeUserRepo
}

var _ store.Store = (*walletResolveFakeStore)(nil)

func (f *walletResolveFakeStore) ScheduledJob() store.ScheduledJobRepo { panic("ScheduledJob") }
func (f *walletResolveFakeStore) ScheduledJobFire() store.ScheduledJobFireRepo {
	panic("ScheduledJobFire")
}

func (f *walletResolveFakeStore) User() store.UserRepo { return f.repo }

func (f *walletResolveFakeStore) IsErrNotFound(error) bool            { return false }
func (f *walletResolveFakeStore) IsErrAmbiguousContractID(error) bool { return false }

func (f *walletResolveFakeStore) League() store.LeagueRepo { panic("League") }
func (f *walletResolveFakeStore) LeagueParticipant() store.LeagueParticipantRepo {
	panic("LeagueParticipant")
}
func (f *walletResolveFakeStore) CoinSnapshot() store.CoinSnapshotRepo { panic("CoinSnapshot") }
func (f *walletResolveFakeStore) Match() store.MatchRepo               { panic("Match") }
func (f *walletResolveFakeStore) Leaderboard() store.LeaderboardRepo   { panic("Leaderboard") }
func (f *walletResolveFakeStore) XP() store.XPRepo                     { panic("XP") }
func (f *walletResolveFakeStore) Reward() store.RewardRepo             { panic("Reward") }
func (f *walletResolveFakeStore) Referral() store.ReferralRepo         { panic("Referral") }
func (f *walletResolveFakeStore) AdminAudit() store.AdminAuditRepo     { panic("AdminAudit") }
func (f *walletResolveFakeStore) AdminUser() store.AdminUserRepo       { panic("AdminUser") }
func (f *walletResolveFakeStore) AdminSession() store.AdminSessionRepo { panic("AdminSession") }

func (f *walletResolveFakeStore) ProPurchase() store.ProPurchaseRepo     { panic("ProPurchase") }
func (f *walletResolveFakeStore) PendingLeague() store.PendingLeagueRepo { panic("PendingLeague") }
func (f *walletResolveFakeStore) PendingLeagueParticipant() store.PendingLeagueParticipantRepo {
	panic("PendingLeagueParticipant")
}
func (f *walletResolveFakeStore) Voucher() store.VoucherRepo               { panic("Voucher") }
func (f *walletResolveFakeStore) ContractEvent() store.ContractEventRepo   { panic("ContractEvent") }
func (f *walletResolveFakeStore) ChainSyncState() store.ChainSyncStateRepo { panic("ChainSyncState") }
func (f *walletResolveFakeStore) SchedulerHeartbeat() store.SchedulerHeartbeatRepo {
	panic("SchedulerHeartbeat")
}
func (f *walletResolveFakeStore) Notification() store.NotificationRepo { panic("Notification") }
func (f *walletResolveFakeStore) Push() store.PushRepo                 { panic("Push") }
func (f *walletResolveFakeStore) Telegram() store.TelegramRepo         { panic("Telegram") }
func (f *walletResolveFakeStore) DiscordPost() store.DiscordPostRepo   { panic("DiscordPost") }
func (f *walletResolveFakeStore) Notify(context.Context, string, string) error {
	panic("Notify")
}
func (f *walletResolveFakeStore) WithTx(context.Context, func(store.Store) error) error {
	panic("WithTx")
}

// walletResolveFakeUserRepo implements store.UserRepo. Only the two methods
// ResolveNow uses are functional; SetWalletAddress PANICS — that panic IS the
// fill-only regression guard. Every other method not needed by this
// package's paths also panics.
type walletResolveFakeUserRepo struct {
	mu sync.Mutex

	setIfNullCalls []setIfNullCall
	setIfNullErr   error

	recordCalls []recordCall
	recordErr   error
}

func (r *walletResolveFakeUserRepo) ListWalletBindings(context.Context, int, int) ([]store.WalletBinding, error) {
	panic("walletResolveFakeUserRepo: ListWalletBindings")
}

func (r *walletResolveFakeUserRepo) CompareAndSwapWalletAddress(context.Context, models.UserID, string, string) (bool, error) {
	panic("walletResolveFakeUserRepo: CompareAndSwapWalletAddress")
}

type setIfNullCall struct {
	privyID models.UserID
	wallet  string
}

type recordCall struct {
	privyID models.UserID
	at      time.Time
	bucket  *string
}

var _ store.UserRepo = (*walletResolveFakeUserRepo)(nil)

// SetXHandle implements store.UserRepo. Unused by this fake's subject.
func (r *walletResolveFakeUserRepo) SetXHandle(context.Context, models.UserID, *string) error {
	return nil
}

// SnapshotGlobalRanks is unused by this fake's subject — the daily rank
// capture (issue #61 C1) is driven only by the scheduler.
func (r *walletResolveFakeUserRepo) SnapshotGlobalRanks(context.Context, time.Time, time.Duration) (int64, error) {
	return 0, nil
}

// MarkOnboardedIfNull is unused by this fake's subject — the onboarding
// stamp (issue #61 A1) is written only by HandleCompleteOnboarding.
func (r *walletResolveFakeUserRepo) MarkOnboardedIfNull(context.Context, models.UserID) error {
	return nil
}

func (r *walletResolveFakeUserRepo) SetWalletAddressIfNull(_ context.Context, privyID models.UserID, normalizedWallet string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.setIfNullCalls = append(r.setIfNullCalls, setIfNullCall{privyID: privyID, wallet: normalizedWallet})
	return r.setIfNullErr
}

func (r *walletResolveFakeUserRepo) RecordWalletResolutionAttempt(_ context.Context, privyID models.UserID, at time.Time, bucket *string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	var b *string
	if bucket != nil {
		v := *bucket
		b = &v
	}
	r.recordCalls = append(r.recordCalls, recordCall{privyID: privyID, at: at, bucket: b})
	return r.recordErr
}

func (r *walletResolveFakeUserRepo) setIfNullCallCount() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.setIfNullCalls)
}

func (r *walletResolveFakeUserRepo) lastRecord() (recordCall, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.recordCalls) == 0 {
		return recordCall{}, false
	}
	return r.recordCalls[len(r.recordCalls)-1], true
}

// SetWalletAddress must NEVER be called on any resolution path.
func (r *walletResolveFakeUserRepo) SetWalletAddress(context.Context, models.UserID, string) error {
	panic("SetWalletAddress must never be called on a resolution path")
}

func (r *walletResolveFakeUserRepo) GetByPrivyID(context.Context, models.UserID) (models.User, error) {
	panic("GetByPrivyID")
}
func (r *walletResolveFakeUserRepo) GetByUsername(context.Context, string) (models.User, error) {
	panic("GetByUsername")
}
func (r *walletResolveFakeUserRepo) GetByPrivyIDs(context.Context, []models.UserID) (map[models.UserID]models.User, error) {
	panic("GetByPrivyIDs")
}
func (r *walletResolveFakeUserRepo) Create(context.Context, models.UserID, string, *models.UserID) (models.User, error) {
	panic("Create")
}
func (r *walletResolveFakeUserRepo) UpdateProfile(context.Context, models.UserID, map[string]any) (models.User, error) {
	panic("UpdateProfile")
}
func (r *walletResolveFakeUserRepo) SetNote(context.Context, models.UserID, string) (models.User, error) {
	panic("SetNote")
}
func (r *walletResolveFakeUserRepo) ListRankedGlobal(context.Context, int, int) ([]store.GlobalLeaderboardRow, error) {
	panic("ListRankedGlobal")
}
func (r *walletResolveFakeUserRepo) CountRankedGlobal(context.Context) (int64, error) {
	panic("CountRankedGlobal")
}
func (r *walletResolveFakeUserRepo) GetGlobalRank(context.Context, float64, models.UserID) (int64, error) {
	panic("GetGlobalRank")
}
func (r *walletResolveFakeUserRepo) TotalVolume(context.Context, models.UserID) (uint64, error) {
	panic("TotalVolume")
}
func (r *walletResolveFakeUserRepo) TotalVolumeBatch(context.Context, []models.UserID) (map[models.UserID]uint64, error) {
	panic("walletResolveFakeUserRepo: TotalVolumeBatch")
}
func (r *walletResolveFakeUserRepo) ListUnresolvedDue(context.Context, time.Time, time.Duration, time.Duration, int) ([]store.UnresolvedWalletRow, error) {
	panic("ListUnresolvedDue")
}
func (r *walletResolveFakeUserRepo) ListUnresolvedWallets(context.Context, int, int) ([]store.UnresolvedWalletRow, error) {
	panic("ListUnresolvedWallets")
}
func (r *walletResolveFakeUserRepo) CountUnresolvedWallets(context.Context) (int64, error) {
	panic("CountUnresolvedWallets")
}
func (r *walletResolveFakeUserRepo) CountUnresolvedWalletsByBucket(context.Context, int, time.Time) (map[string]int64, error) {
	panic("CountUnresolvedWalletsByBucket")
}
func (r *walletResolveFakeUserRepo) GetByWallet(context.Context, string) (models.User, error) {
	panic("GetByWallet")
}
func (r *walletResolveFakeUserRepo) LatestParticipantWallet(context.Context, models.UserID) (string, error) {
	panic("LatestParticipantWallet")
}
func (r *walletResolveFakeUserRepo) ClaimBadgeAtomic(context.Context, models.UserID, store.ClaimDecider, time.Time) (models.User, string, error) {
	panic("ClaimBadgeAtomic")
}
func (r *walletResolveFakeUserRepo) ClaimBadgeAtomicWithReferralCode(context.Context, models.UserID, store.ClaimDecider, time.Time) (models.User, string, error) {
	panic("ClaimBadgeAtomicWithReferralCode")
}
func (r *walletResolveFakeUserRepo) ClearClaimedBadge(context.Context, models.UserID) (models.User, error) {
	panic("ClearClaimedBadge")
}
func (r *walletResolveFakeUserRepo) GetClaimedBadgesBulk(context.Context, []models.UserID) (map[models.UserID]store.ClaimedBadgeRow, error) {
	panic("GetClaimedBadgesBulk")
}
func (r *walletResolveFakeUserRepo) SetLastNotifiedStreak(context.Context, models.UserID, int) error {
	panic("SetLastNotifiedStreak")
}
func (r *walletResolveFakeUserRepo) ListEagerDemotionCandidates(context.Context) ([]models.UserID, error) {
	panic("ListEagerDemotionCandidates")
}

// ---------------------------------------------------------------------------
// fakeResolver: a small local privy.WalletResolver, so tests can produce every
// bucket (including the HTTP/decode/transport branches MockResolver structurally
// cannot reach) without a network dependency.
// ---------------------------------------------------------------------------

type fakeResolver struct {
	mu       sync.Mutex
	calls    int
	sequence []func(models.UserID) (string, error) // consumed in order; last one repeats
}

func (f *fakeResolver) GetEmbeddedWallet(_ context.Context, privyUserID models.UserID) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	idx := f.calls
	if idx >= len(f.sequence) {
		idx = len(f.sequence) - 1
	}
	f.calls++
	return f.sequence[idx](privyUserID)
}

// GetEmbeddedWallets mirrors GetEmbeddedWallet's scripted sequence,
// sharing the same calls counter, returning a one-element set on success.
func (f *fakeResolver) GetEmbeddedWallets(_ context.Context, privyUserID models.UserID) ([]privy.EmbeddedWallet, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	idx := f.calls
	if idx >= len(f.sequence) {
		idx = len(f.sequence) - 1
	}
	f.calls++
	w, err := f.sequence[idx](privyUserID)
	if err != nil {
		return nil, err
	}
	return []privy.EmbeddedWallet{{Address: w}}, nil
}

// GetVerifiedWallets exists only to satisfy privy.WalletResolver — nothing in
// this package's tests calls it, since this fake exercises
// walletresolve.Core, not pkg/walletmembership (the method's one real
// caller). Mirrors GetEmbeddedWallet(s)'s scripted sequence. GetXHandle
// implements privy.WalletResolver. Unused by this fake's subject — the X
// handle (issue #61 A3) is read only by HandleSyncXHandle.
func (r *fakeResolver) GetXAccount(ctx context.Context, id models.UserID) (privy.XAccount, error) {
	handle, err := r.GetXHandle(ctx, id)
	return privy.XAccount{Handle: handle, ID: handle}, err
}

func (r *fakeResolver) GetXHandle(context.Context, models.UserID) (string, error) {
	return "", privy.ErrNoXAccount
}

func (f *fakeResolver) GetVerifiedWallets(_ context.Context, privyUserID models.UserID) ([]privy.VerifiedWallet, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	idx := f.calls
	if idx >= len(f.sequence) {
		idx = len(f.sequence) - 1
	}
	f.calls++
	w, err := f.sequence[idx](privyUserID)
	if err != nil {
		return nil, err
	}
	return []privy.VerifiedWallet{{Address: w, WalletClientType: "privy"}}, nil
}

func (f *fakeResolver) callCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.calls
}

func alwaysWallet(addr string) func(models.UserID) (string, error) {
	return func(models.UserID) (string, error) { return addr, nil }
}

func alwaysErr(err error) func(models.UserID) (string, error) {
	return func(models.UserID) (string, error) { return "", err }
}

const testUser = models.UserID("did:privy:walletresolve-test")

// ---------------------------------------------------------------------------
// ResolveNow
// ---------------------------------------------------------------------------

func TestResolveNow_FillOnly(t *testing.T) {
	repo := &walletResolveFakeUserRepo{}
	s := &walletResolveFakeStore{repo: repo}
	resolver := &fakeResolver{sequence: []func(models.UserID) (string, error){alwaysWallet("0xAbC0000000000000000000000000000000000001")}}
	c := New(s, resolver)

	b, err := c.ResolveNow(context.Background(), testUser)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if b != BucketResolved {
		t.Fatalf("bucket = %q, want %q", b, BucketResolved)
	}
	if repo.setIfNullCallCount() != 1 {
		t.Fatalf("SetWalletAddressIfNull called %d times, want 1", repo.setIfNullCallCount())
	}
	call := repo.setIfNullCalls[0]
	if call.wallet != "0xabc0000000000000000000000000000000000001" {
		t.Errorf("wallet written = %q, want lowercase-normalized", call.wallet)
	}
	rec, ok := repo.lastRecord()
	if !ok {
		t.Fatal("RecordWalletResolutionAttempt was not called")
	}
	if rec.bucket != nil {
		t.Errorf("recorded bucket = %v, want nil (success clears the column)", *rec.bucket)
	}
}

func TestResolveNow_AlreadyPresent(t *testing.T) {
	// SetWalletAddressIfNull returning "no rows affected" is represented here as
	// a nil error (the real gorm impl's WHERE ... AND wallet_address IS NULL
	// guard makes this a silent 0-row no-op, not an error) — ResolveNow must
	// still report BucketResolved and must not retry.
	repo := &walletResolveFakeUserRepo{}
	s := &walletResolveFakeStore{repo: repo}
	resolver := &fakeResolver{sequence: []func(models.UserID) (string, error){alwaysWallet("0xabc0000000000000000000000000000000000001")}}
	c := New(s, resolver)

	b, err := c.ResolveNow(context.Background(), testUser)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if b != BucketResolved {
		t.Fatalf("bucket = %q, want %q", b, BucketResolved)
	}
	if repo.setIfNullCallCount() != 1 {
		t.Fatalf("SetWalletAddressIfNull called %d times, want 1", repo.setIfNullCallCount())
	}
}

func TestResolveNow_NoEmbeddedWallet(t *testing.T) {
	repo := &walletResolveFakeUserRepo{}
	s := &walletResolveFakeStore{repo: repo}
	resolver := &fakeResolver{sequence: []func(models.UserID) (string, error){alwaysErr(privy.ErrNoEmbeddedWallet)}}
	c := New(s, resolver)

	b, _ := c.ResolveNow(context.Background(), testUser)
	if b != BucketNoEmbeddedWallet {
		t.Fatalf("bucket = %q, want %q", b, BucketNoEmbeddedWallet)
	}
	// Fill-only guard: no wallet write must ever occur on a failure path.
	if repo.setIfNullCallCount() != 0 {
		t.Fatalf("SetWalletAddressIfNull called %d times, want 0", repo.setIfNullCallCount())
	}
	rec, ok := repo.lastRecord()
	if !ok {
		t.Fatal("RecordWalletResolutionAttempt was not called")
	}
	if rec.bucket == nil || *rec.bucket != string(BucketNoEmbeddedWallet) {
		t.Errorf("recorded bucket = %v, want %q", rec.bucket, BucketNoEmbeddedWallet)
	}
}

func TestResolveNow_RateLimited(t *testing.T) {
	repo := &walletResolveFakeUserRepo{}
	s := &walletResolveFakeStore{repo: repo}
	resolver := &fakeResolver{sequence: []func(models.UserID) (string, error){alwaysErr(&privy.StatusError{StatusCode: 429})}}
	c := New(s, resolver)

	b, _ := c.ResolveNow(context.Background(), testUser)
	if b != BucketRateLimited {
		t.Fatalf("bucket = %q, want %q", b, BucketRateLimited)
	}
	rec, ok := repo.lastRecord()
	if !ok {
		t.Fatal("RecordWalletResolutionAttempt was not called")
	}
	if rec.bucket == nil || *rec.bucket != string(BucketRateLimited) {
		t.Errorf("recorded bucket = %v, want %q", rec.bucket, BucketRateLimited)
	}
}

func TestResolveNow_Unconfigured(t *testing.T) {
	repo := &walletResolveFakeUserRepo{}
	s := &walletResolveFakeStore{repo: repo}
	c := New(s, nil) // no resolver wired

	b, err := c.ResolveNow(context.Background(), testUser)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if b != BucketUnconfigured {
		t.Fatalf("bucket = %q, want %q", b, BucketUnconfigured)
	}
	if repo.setIfNullCallCount() != 0 {
		t.Fatalf("SetWalletAddressIfNull called %d times, want 0", repo.setIfNullCallCount())
	}
	rec, ok := repo.lastRecord()
	if !ok {
		t.Fatal("RecordWalletResolutionAttempt was not called")
	}
	if rec.bucket == nil || *rec.bucket != string(BucketUnconfigured) {
		t.Errorf("recorded bucket = %v, want %q", rec.bucket, BucketUnconfigured)
	}
}

func TestResolveNow_NilCore(t *testing.T) {
	var c *Core
	b, err := c.ResolveNow(context.Background(), testUser)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if b != BucketUnconfigured {
		t.Fatalf("bucket = %q, want %q", b, BucketUnconfigured)
	}
}

func TestResolveNow_RecordFailureIsSwallowed(t *testing.T) {
	repo := &walletResolveFakeUserRepo{recordErr: errors.New("db down")}
	s := &walletResolveFakeStore{repo: repo}
	resolver := &fakeResolver{sequence: []func(models.UserID) (string, error){alwaysWallet("0xabc0000000000000000000000000000000000001")}}
	c := New(s, resolver)

	b, err := c.ResolveNow(context.Background(), testUser)
	if err != nil {
		t.Fatalf("RecordWalletResolutionAttempt failure must not surface as a caller-visible error, got: %v", err)
	}
	if b != BucketResolved {
		t.Fatalf("bucket = %q, want %q", b, BucketResolved)
	}
}

// ---------------------------------------------------------------------------
// ResolveDetached / ResolveDetachedWithRetries
// ---------------------------------------------------------------------------

// TestResolveDetached_ContextSurvival is the single most important test in the
// package: the caller cancels a request-scoped context immediately after calling
// ResolveDetached; the job must still run to completion and still write.
func TestResolveDetached_ContextSurvival(t *testing.T) {
	repo := &walletResolveFakeUserRepo{}
	s := &walletResolveFakeStore{repo: repo}
	resolver := &fakeResolver{sequence: []func(models.UserID) (string, error){alwaysWallet("0xabc0000000000000000000000000000000000001")}}
	c := New(s, resolver)
	c.Start()
	defer c.Stop()

	// Simulate a Gin handler: a request context that gets cancelled the instant
	// the (simulated) response is written.
	reqCtx, cancel := context.WithCancel(context.Background())
	c.ResolveDetached(testUser) // takes NO context argument by construction
	cancel()                    // the request context dies immediately after

	deadline := time.After(2 * time.Second)
	for {
		if repo.setIfNullCallCount() == 1 {
			break
		}
		select {
		case <-deadline:
			t.Fatal("detached job did not complete after request context cancellation")
		case <-time.After(5 * time.Millisecond):
		}
	}
	_ = reqCtx // reqCtx cancellation must have zero effect on the detached job
}

// TestResolveDetached_PoolFull: with the queue saturated, further calls return
// immediately, record nothing, spawn no goroutine, and do not panic. After
// Stop(), goroutine count returns to its pre-test level (no leak).
func TestResolveDetached_PoolFull(t *testing.T) {
	before := runtime.NumGoroutine()

	repo := &walletResolveFakeUserRepo{}
	s := &walletResolveFakeStore{repo: repo}

	// A resolver whose calls block until released, so workers stay busy and the
	// queue fills up predictably.
	release := make(chan struct{})
	blocking := &blockingResolver{release: release}
	c := New(s, blocking)
	c.Start()

	// Saturate all 8 workers with in-flight (blocked) jobs, then fill the queue.
	for i := 0; i < PoolWorkers; i++ {
		c.ResolveDetached(models.UserID(fmt.Sprintf("worker-%d", i)))
	}
	// Give workers a moment to pick jobs off the channel and start blocking.
	time.Sleep(50 * time.Millisecond)

	for i := 0; i < QueueCapacity; i++ {
		c.ResolveDetached(models.UserID(fmt.Sprintf("queued-%d", i)))
	}
	// One more call must be dropped cleanly — no panic, no goroutine growth, no record.
	c.ResolveDetached("overflow-user")

	close(release) // unblock all workers so Stop() can drain
	c.Stop()

	after := runtime.NumGoroutine()
	// Allow generous slack for unrelated goroutines (GC, testing harness); the
	// key assertion is that this test's own pool did not leak.
	if after > before+5 {
		t.Errorf("goroutine count after Stop = %d, before test = %d — possible leak", after, before)
	}
}

type blockingResolver struct {
	release chan struct{}
}

func (b *blockingResolver) GetEmbeddedWallet(ctx context.Context, _ models.UserID) (string, error) {
	select {
	case <-b.release:
	case <-ctx.Done():
	}
	return "", privy.ErrNoEmbeddedWallet
}

// GetEmbeddedWallets blocks identically to the singular method so
// its timeout semantics are preserved regardless of which method a caller uses.
func (b *blockingResolver) GetEmbeddedWallets(ctx context.Context, _ models.UserID) ([]privy.EmbeddedWallet, error) {
	select {
	case <-b.release:
	case <-ctx.Done():
	}
	return nil, privy.ErrNoEmbeddedWallet
}

// GetVerifiedWallets exists only to satisfy privy.WalletResolver;
// blocks identically to the other two methods so timeout
// semantics stay preserved regardless of which method a caller uses.
// GetXHandle implements privy.WalletResolver. Unused by this fake's
// subject — the X handle (issue #61 A3) is read only by HandleSyncXHandle.
func (r *blockingResolver) GetXAccount(context.Context, models.UserID) (privy.XAccount, error) {
	return privy.XAccount{}, privy.ErrNoXAccount
}

func (r *blockingResolver) GetXHandle(context.Context, models.UserID) (string, error) {
	return "", privy.ErrNoXAccount
}

func (b *blockingResolver) GetVerifiedWallets(ctx context.Context, _ models.UserID) ([]privy.VerifiedWallet, error) {
	select {
	case <-b.release:
	case <-ctx.Done():
	}
	return nil, privy.ErrNoEmbeddedWallet
}

func TestResolveDetachedWithRetries_SucceedsOnRetry(t *testing.T) {
	repo := &walletResolveFakeUserRepo{}
	s := &walletResolveFakeStore{repo: repo}
	resolver := &fakeResolver{sequence: []func(models.UserID) (string, error){
		alwaysErr(privy.ErrNoEmbeddedWallet),
		alwaysErr(privy.ErrNoEmbeddedWallet),
		alwaysWallet("0xabc0000000000000000000000000000000000001"),
	}}
	c := New(s, resolver)
	c.Start()
	defer c.Stop()

	delays := []time.Duration{1 * time.Millisecond, 3 * time.Millisecond, 8 * time.Millisecond}
	c.ResolveDetachedWithRetries(testUser, delays)

	deadline := time.After(2 * time.Second)
	for {
		if resolver.callCount() == 3 {
			break
		}
		select {
		case <-deadline:
			t.Fatalf("expected 3 resolver calls, got %d after timeout", resolver.callCount())
		case <-time.After(5 * time.Millisecond):
		}
	}
	// Give the successful attempt's write a moment to land.
	time.Sleep(20 * time.Millisecond)
	if repo.setIfNullCallCount() != 1 {
		t.Fatalf("SetWalletAddressIfNull called %d times, want 1", repo.setIfNullCallCount())
	}
}

func TestResolveDetachedWithRetries_ExhaustsAttempts(t *testing.T) {
	repo := &walletResolveFakeUserRepo{}
	s := &walletResolveFakeStore{repo: repo}
	resolver := &fakeResolver{sequence: []func(models.UserID) (string, error){alwaysErr(privy.ErrNoEmbeddedWallet)}}
	c := New(s, resolver)
	c.Start()
	defer c.Stop()

	delays := []time.Duration{1 * time.Millisecond, 3 * time.Millisecond, 8 * time.Millisecond}
	c.ResolveDetachedWithRetries(testUser, delays)

	deadline := time.After(2 * time.Second)
	for {
		if resolver.callCount() >= len(delays) {
			break
		}
		select {
		case <-deadline:
			t.Fatalf("expected %d resolver calls, got %d after timeout", len(delays), resolver.callCount())
		case <-time.After(5 * time.Millisecond):
		}
	}
	// Give a moment to ensure no further calls happen beyond len(delays).
	time.Sleep(30 * time.Millisecond)
	if got := resolver.callCount(); got != len(delays) {
		t.Fatalf("resolver called %d times, want exactly %d", got, len(delays))
	}
	if repo.setIfNullCallCount() != 0 {
		t.Fatalf("SetWalletAddressIfNull called %d times, want 0 (never resolved)", repo.setIfNullCallCount())
	}
}

// ---------------------------------------------------------------------------
// Nil-receiver safety
// ---------------------------------------------------------------------------

func TestNilCore_SafeNoOps(t *testing.T) {
	var c *Core
	// None of these must panic.
	c.Start()
	c.Stop()
	c.ResolveDetached(testUser)
	c.ResolveDetachedWithRetries(testUser, []time.Duration{time.Millisecond})
}

func (f *walletResolveFakeStore) Settlement() store.SettlementRepo { panic("Settlement") }

func (r *walletResolveFakeUserRepo) SetLeagueWalletAddressIfNull(context.Context, models.UserID, string) error {
	panic("walletResolveFakeUserRepo: SetLeagueWalletAddressIfNull not used")
}

func (r *walletResolveFakeUserRepo) GetByReferralWallet(context.Context, string) (models.User, error) {
	panic("walletResolveFakeUserRepo: GetByReferralWallet not used")
}

func (r *walletResolveFakeUserRepo) CreateInvited(context.Context, models.UserID, string, models.UserID) (models.User, error) {
	panic("CreateInvited")
}
