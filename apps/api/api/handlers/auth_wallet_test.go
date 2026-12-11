package handlers

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/League-fun/leaguefun/apps/api/pkg/walletresolve"
)

// walletTestSpyResolver counts GetEmbeddedWallet calls. While calls <=
// failUntil it returns err; once calls > failUntil it returns wallet
// (success). Used to prove HandleRegister's inline attempt fires and — for the
// retry-schedule cases — that the post-201 detached hand-off actually
// re-invokes Privy after RegistrationRetrySchedule's first delay elapses.
// failUntil == 0 means "always fail" (err must be non-nil in that case);
// failUntil >= callCount means "always succeed" from the start.
//
// Letting the retry succeed on its SECOND call (failUntil=1) rather than
// exhausting the whole ~12s schedule keeps these tests fast: runJob's loop
// returns as soon as one attempt reports BucketResolved, so Core.Stop()'s
// wg.Wait() (invoked via t.Cleanup) doesn't block on the full 1s->3s->8s chain.
type walletTestSpyResolver struct {
	calls     int32
	failUntil int32
	wallet    string
	err       error
}

func (s *walletTestSpyResolver) GetEmbeddedWallet(_ context.Context, _ models.UserID) (string, error) {
	n := atomic.AddInt32(&s.calls, 1)
	if n <= s.failUntil {
		return "", s.err
	}
	return s.wallet, nil
}

// GetEmbeddedWallets mirrors the singular method's fail-until-N spy logic
// sharing the same calls counter so a test asserting a call count
// keeps meaning what it meant, and returning a one-element set on success.
func (s *walletTestSpyResolver) GetEmbeddedWallets(_ context.Context, _ models.UserID) ([]privy.EmbeddedWallet, error) {
	n := atomic.AddInt32(&s.calls, 1)
	if n <= s.failUntil {
		return nil, s.err
	}
	return []privy.EmbeddedWallet{{Address: s.wallet}}, nil
}

// GetVerifiedWallets exists only to satisfy privy.WalletResolver —
// nothing in this package's tests calls it, since these fakes
// exercise walletresolve.Core, not pkg/walletmembership (the method's one
// real caller). Mirrors the same fail-until-N spy logic for consistency.
// GetXHandle implements privy.WalletResolver. Unused by this fake's
// subject — the X handle (issue #61 A3) is read only by HandleSyncXHandle.
func (r *walletTestSpyResolver) GetXAccount(ctx context.Context, id models.UserID) (privy.XAccount, error) {
	handle, err := r.GetXHandle(ctx, id)
	return privy.XAccount{Handle: handle, ID: handle}, err
}

func (r *walletTestSpyResolver) GetXHandle(context.Context, models.UserID) (string, error) {
	return "", privy.ErrNoXAccount
}

func (s *walletTestSpyResolver) GetVerifiedWallets(_ context.Context, _ models.UserID) ([]privy.VerifiedWallet, error) {
	n := atomic.AddInt32(&s.calls, 1)
	if n <= s.failUntil {
		return nil, s.err
	}
	return []privy.VerifiedWallet{{Address: s.wallet, WalletClientType: "privy"}}, nil
}

func (s *walletTestSpyResolver) callCount() int32 { return atomic.LoadInt32(&s.calls) }

var _ privy.WalletResolver = (*walletTestSpyResolver)(nil)

// authWalletFakeUserRepo is a minimal store.UserRepo covering exactly what
// HandleRegister and walletresolve.Core.ResolveNow touch: Create, UpdateProfile,
// GetGlobalRank (the handler), and SetWalletAddressIfNull /
// RecordWalletResolutionAttempt (the Core, sharing this same fake store).
// Every other method panics so an unexpected call surfaces loudly — including
// SetWalletAddress, whose panic IS this test's fill-only regression guard (D-04):
// if any resolution path in auth.go ever calls the unconditional setter again,
// every test case here fails immediately instead of silently passing.
type authWalletFakeUserRepo struct {
	mu   sync.Mutex
	user models.User
}

func (r *authWalletFakeUserRepo) ListWalletBindings(context.Context, int, int) ([]store.WalletBinding, error) {
	panic("authWalletFakeUserRepo: ListWalletBindings")
}

func (r *authWalletFakeUserRepo) CompareAndSwapWalletAddress(context.Context, models.UserID, string, string) (bool, error) {
	panic("authWalletFakeUserRepo: CompareAndSwapWalletAddress")
}

var _ store.UserRepo = (*authWalletFakeUserRepo)(nil)

func (r *authWalletFakeUserRepo) Create(_ context.Context, privyID models.UserID, username string, referrerID *models.UserID) (models.User, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.user = models.User{PrivyUserID: privyID, Username: username, ReferrerUserID: referrerID, CreatedAt: time.Now(), UpdatedAt: time.Now()}
	return r.user, nil
}

func (r *authWalletFakeUserRepo) UpdateProfile(_ context.Context, _ models.UserID, fields map[string]any) (models.User, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if v, ok := fields["pfp_index"]; ok {
		r.user.PfpIndex = v.(int)
	}
	return r.user, nil
}

func (r *authWalletFakeUserRepo) GetGlobalRank(_ context.Context, _ float64, _ models.UserID) (int64, error) {
	return 1, nil
}

// SetXHandle implements store.UserRepo. Unused by this fake's subject.
func (r *authWalletFakeUserRepo) SetXHandle(context.Context, models.UserID, *string) error {
	return nil
}

// SnapshotGlobalRanks is unused by this fake's subject — the daily rank
// capture (issue #61 C1) is driven only by the scheduler.
func (r *authWalletFakeUserRepo) SnapshotGlobalRanks(context.Context, time.Time, time.Duration) (int64, error) {
	return 0, nil
}

// MarkOnboardedIfNull is unused by this fake's subject — the onboarding
// stamp (issue #61 A1) is written only by HandleCompleteOnboarding.
func (r *authWalletFakeUserRepo) MarkOnboardedIfNull(context.Context, models.UserID) error {
	return nil
}

func (r *authWalletFakeUserRepo) SetWalletAddressIfNull(_ context.Context, _ models.UserID, normalizedWallet string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.user.WalletAddress == nil {
		addr := normalizedWallet
		r.user.WalletAddress = &addr
	}
	return nil
}

func (r *authWalletFakeUserRepo) RecordWalletResolutionAttempt(_ context.Context, _ models.UserID, at time.Time, bucket *string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.user.WalletResolutionAttempts++
	t := at
	r.user.WalletResolutionLastAttemptAt = &t
	r.user.WalletResolutionLastError = bucket
	return nil
}

func (r *authWalletFakeUserRepo) walletAddress() *string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.user.WalletAddress
}

// SetWalletAddress must NEVER be called on any resolution path: an
// unconditional overwrite is how a user's claimable prize gets stranded.
func (r *authWalletFakeUserRepo) SetWalletAddress(context.Context, models.UserID, string) error {
	panic("SetWalletAddress must never be called on a resolution path")
}

// errAuthWalletNoRow is what GetByPrivyID answers for a DID this fake has not
// created; authWalletFakeStore.IsErrNotFound recognizes it, as the real store
// recognizes gorm.ErrRecordNotFound.
var errAuthWalletNoRow = errors.New("authWalletFakeUserRepo: no row")

func (r *authWalletFakeUserRepo) GetByPrivyID(_ context.Context, privyID models.UserID) (models.User, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.user.PrivyUserID != privyID {
		return models.User{}, errAuthWalletNoRow
	}
	return r.user, nil
}
func (r *authWalletFakeUserRepo) GetByUsername(context.Context, string) (models.User, error) {
	panic("authWalletFakeUserRepo: GetByUsername")
}
func (r *authWalletFakeUserRepo) GetByPrivyIDs(context.Context, []models.UserID) (map[models.UserID]models.User, error) {
	panic("authWalletFakeUserRepo: GetByPrivyIDs")
}
func (r *authWalletFakeUserRepo) SetNote(context.Context, models.UserID, string) (models.User, error) {
	panic("authWalletFakeUserRepo: SetNote")
}
func (r *authWalletFakeUserRepo) ListRankedGlobal(context.Context, int, int) ([]store.GlobalLeaderboardRow, error) {
	panic("authWalletFakeUserRepo: ListRankedGlobal")
}
func (r *authWalletFakeUserRepo) CountRankedGlobal(context.Context) (int64, error) {
	panic("authWalletFakeUserRepo: CountRankedGlobal")
}
func (r *authWalletFakeUserRepo) TotalVolume(context.Context, models.UserID) (uint64, error) {
	panic("authWalletFakeUserRepo: TotalVolume")
}
func (r *authWalletFakeUserRepo) TotalVolumeBatch(context.Context, []models.UserID) (map[models.UserID]uint64, error) {
	panic("authWalletFakeUserRepo: TotalVolumeBatch")
}
func (r *authWalletFakeUserRepo) ListUnresolvedDue(context.Context, time.Time, time.Duration, time.Duration, int) ([]store.UnresolvedWalletRow, error) {
	panic("authWalletFakeUserRepo: ListUnresolvedDue")
}
func (r *authWalletFakeUserRepo) ListUnresolvedWallets(context.Context, int, int) ([]store.UnresolvedWalletRow, error) {
	panic("authWalletFakeUserRepo: ListUnresolvedWallets")
}
func (r *authWalletFakeUserRepo) CountUnresolvedWallets(context.Context) (int64, error) {
	panic("authWalletFakeUserRepo: CountUnresolvedWallets")
}
func (r *authWalletFakeUserRepo) CountUnresolvedWalletsByBucket(context.Context, int, time.Time) (map[string]int64, error) {
	panic("authWalletFakeUserRepo: CountUnresolvedWalletsByBucket")
}
func (r *authWalletFakeUserRepo) GetByWallet(context.Context, string) (models.User, error) {
	panic("authWalletFakeUserRepo: GetByWallet")
}
func (r *authWalletFakeUserRepo) LatestParticipantWallet(context.Context, models.UserID) (string, error) {
	panic("authWalletFakeUserRepo: LatestParticipantWallet")
}
func (r *authWalletFakeUserRepo) ClaimBadgeAtomic(context.Context, models.UserID, store.ClaimDecider, time.Time) (models.User, string, error) {
	panic("authWalletFakeUserRepo: ClaimBadgeAtomic")
}
func (r *authWalletFakeUserRepo) ClaimBadgeAtomicWithReferralCode(context.Context, models.UserID, store.ClaimDecider, time.Time) (models.User, string, error) {
	panic("authWalletFakeUserRepo: ClaimBadgeAtomicWithReferralCode")
}
func (r *authWalletFakeUserRepo) ClearClaimedBadge(context.Context, models.UserID) (models.User, error) {
	panic("authWalletFakeUserRepo: ClearClaimedBadge")
}
func (r *authWalletFakeUserRepo) GetClaimedBadgesBulk(context.Context, []models.UserID) (map[models.UserID]store.ClaimedBadgeRow, error) {
	panic("authWalletFakeUserRepo: GetClaimedBadgesBulk")
}
func (r *authWalletFakeUserRepo) SetLastNotifiedStreak(context.Context, models.UserID, int) error {
	panic("authWalletFakeUserRepo: SetLastNotifiedStreak")
}
func (r *authWalletFakeUserRepo) ListEagerDemotionCandidates(context.Context) ([]models.UserID, error) {
	panic("authWalletFakeUserRepo: ListEagerDemotionCandidates")
}

// authWalletFakeStore is a minimal store.Store exposing only User(); every other
// accessor panics so an unexpected call surfaces loudly (the established
// convention — see scheduler/snapshotcleanup_test.go).
type authWalletFakeStore struct {
	repo *authWalletFakeUserRepo
}

var _ store.Store = (*authWalletFakeStore)(nil)

func (f *authWalletFakeStore) ScheduledJob() store.ScheduledJobRepo { panic("ScheduledJob") }
func (f *authWalletFakeStore) ScheduledJobFire() store.ScheduledJobFireRepo {
	panic("ScheduledJobFire")
}

func (f *authWalletFakeStore) User() store.UserRepo { return f.repo }

func (f *authWalletFakeStore) IsErrNotFound(err error) bool {
	return errors.Is(err, errAuthWalletNoRow)
}
func (f *authWalletFakeStore) IsErrAmbiguousContractID(error) bool { return false }

func (f *authWalletFakeStore) League() store.LeagueRepo { panic("League") }
func (f *authWalletFakeStore) LeagueParticipant() store.LeagueParticipantRepo {
	panic("LeagueParticipant")
}
func (f *authWalletFakeStore) CoinSnapshot() store.CoinSnapshotRepo { panic("CoinSnapshot") }
func (f *authWalletFakeStore) Match() store.MatchRepo               { panic("Match") }
func (f *authWalletFakeStore) Leaderboard() store.LeaderboardRepo   { panic("Leaderboard") }
func (f *authWalletFakeStore) XP() store.XPRepo                     { panic("XP") }
func (f *authWalletFakeStore) Reward() store.RewardRepo             { panic("Reward") }
func (f *authWalletFakeStore) Referral() store.ReferralRepo         { panic("Referral") }
func (f *authWalletFakeStore) AdminAudit() store.AdminAuditRepo     { panic("AdminAudit") }
func (f *authWalletFakeStore) AdminUser() store.AdminUserRepo       { panic("AdminUser") }
func (f *authWalletFakeStore) AdminSession() store.AdminSessionRepo { panic("AdminSession") }

func (f *authWalletFakeStore) ProPurchase() store.ProPurchaseRepo { panic("ProPurchase") }
func (f *authWalletFakeStore) PendingLeague() store.PendingLeagueRepo {
	panic("PendingLeague")
}
func (f *authWalletFakeStore) PendingLeagueParticipant() store.PendingLeagueParticipantRepo {
	panic("PendingLeagueParticipant")
}
func (f *authWalletFakeStore) Voucher() store.VoucherRepo               { panic("Voucher") }
func (f *authWalletFakeStore) ContractEvent() store.ContractEventRepo   { panic("ContractEvent") }
func (f *authWalletFakeStore) ChainSyncState() store.ChainSyncStateRepo { panic("ChainSyncState") }
func (f *authWalletFakeStore) SchedulerHeartbeat() store.SchedulerHeartbeatRepo {
	panic("SchedulerHeartbeat")
}
func (f *authWalletFakeStore) Notification() store.NotificationRepo { panic("Notification") }
func (f *authWalletFakeStore) Push() store.PushRepo                 { panic("Push") }
func (f *authWalletFakeStore) Telegram() store.TelegramRepo         { panic("Telegram") }
func (f *authWalletFakeStore) DiscordPost() store.DiscordPostRepo   { panic("DiscordPost") }
func (f *authWalletFakeStore) Notify(context.Context, string, string) error {
	panic("Notify")
}
func (f *authWalletFakeStore) WithTx(context.Context, func(store.Store) error) error {
	panic("WithTx")
}

// walletTestHarness bundles everything one HandleRegister test case needs: a
// real gin engine wired to a real *App, and (unless resolver is nil) a real
// *walletresolve.Core sharing the SAME fake store the handler uses — exactly
// like production, where app.store and the Core's store are the same
// *gormstore.Store. Registers t.Cleanup to stop the Core.
func newWalletTestHarness(t *testing.T, resolver privy.WalletResolver) (*gin.Engine, *authWalletFakeUserRepo) {
	t.Helper()
	gin.SetMode(gin.TestMode)

	repo := &authWalletFakeUserRepo{}
	fakeStore := &authWalletFakeStore{repo: repo}

	app := &App{}
	app.store = fakeStore

	if resolver != nil {
		core := walletresolve.New(fakeStore, resolver)
		core.Start()
		t.Cleanup(core.Stop)
		app.WalletResolve = core
	} // else: app.WalletResolve stays nil — the "no Privy configured" case.

	engine := gin.New()
	engine.POST("/auth/register", func(c *gin.Context) {
		c.Set("user_id", authWalletTestDID)
		app.HandleRegister(c)
	})
	return engine, repo
}

// The DID every request through newWalletTestHarness carries.
const authWalletTestDID models.UserID = "did:privy:wall03-test"

func registerRequestBody() []byte {
	body, _ := json.Marshal(map[string]any{
		"username":  "walltest",
		"pfp_index": 0,
	})
	return body
}

func doRegister(engine *gin.Engine) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodPost, "/auth/register", bytes.NewReader(registerRequestBody()))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	engine.ServeHTTP(rec, req)
	return rec
}

// waitForCallCount polls the spy resolver's call count up to timeout, so tests
// can observe the detached retry actually re-invoking Privy after
// RegistrationRetrySchedule's first ~1s delay without racing a fixed sleep
// against the scheduler. Returns the last observed count.
func waitForCallCount(spy *walletTestSpyResolver, want int32, timeout time.Duration) int32 {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if spy.callCount() >= want {
			return spy.callCount()
		}
		time.Sleep(20 * time.Millisecond)
	}
	return spy.callCount()
}

// TestHandleRegister_PrivySuccess: Privy returns a wallet immediately -> 201,
// wallet written via SetWalletAddressIfNull, and NO detached retry queued (the
// inline attempt already resolved, so the post-201 hand-off is skipped).
func TestHandleRegister_PrivySuccess(t *testing.T) {
	spy := &walletTestSpyResolver{wallet: "0xABCDEF0000000000000000000000000000ABCD"}
	engine, repo := newWalletTestHarness(t, spy)

	rec := doRegister(engine)

	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201 (body %s)", rec.Code, rec.Body.String())
	}
	if addr := repo.walletAddress(); addr == nil || *addr == "" {
		t.Fatalf("wallet_address was not filled by the inline ResolveNow attempt")
	}

	// No retry should ever be queued when the inline attempt already resolved —
	// give the (nonexistent) retry a moment to prove it doesn't happen.
	if got := waitForCallCount(spy, 2, 200*time.Millisecond); got != 1 {
		t.Fatalf("resolver called %d times, want exactly 1 (no retry should be queued on inline success)", got)
	}
}

// TestHandleRegister_NoEmbeddedWallet: Privy answers with ErrNoEmbeddedWallet ->
// 201, no wallet written, and a detached retry IS queued (RegistrationRetrySchedule).
func TestHandleRegister_NoEmbeddedWallet(t *testing.T) {
	// failUntil=1: the inline attempt (call #1) fails with ErrNoEmbeddedWallet;
	// the queued retry's first attempt (call #2, fired ~1s later) succeeds, so
	// runJob exits early instead of running the full ~12s schedule.
	spy := &walletTestSpyResolver{err: privy.ErrNoEmbeddedWallet, failUntil: 1, wallet: "0xABCDEF0000000000000000000000000000ABCD"}
	engine, repo := newWalletTestHarness(t, spy)

	rec := doRegister(engine)

	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201 (body %s)", rec.Code, rec.Body.String())
	}
	if addr := repo.walletAddress(); addr != nil {
		t.Fatalf("wallet_address = %v, want nil (Privy reported no embedded wallet)", *addr)
	}

	// RegistrationRetrySchedule's first delay is 1s: the inline attempt is call
	// #1, so a queued retry produces call #2 shortly after 1s elapses.
	if got := waitForCallCount(spy, 2, 3*time.Second); got < 2 {
		t.Fatalf("resolver called %d times within 3s, want >= 2 (detached retry was not queued/fired)", got)
	}
}

// TestHandleRegister_PrivyHTTPError: Privy answers with a transient HTTP/rate-limit
// or transport error -> 201, no wallet written, and a detached retry IS queued.
func TestHandleRegister_PrivyHTTPError(t *testing.T) {
	cases := []struct {
		name string
		err  error
	}{
		{"http_500", &privy.StatusError{StatusCode: 500}},
		{"rate_limited_429", &privy.StatusError{StatusCode: 429}},
		{"transport_error", privy.ErrTransport},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			// failUntil=1: inline call fails with tc.err; the retry's first
			// attempt succeeds so runJob exits early (see NoEmbeddedWallet's
			// comment above for why this keeps the test fast).
			spy := &walletTestSpyResolver{err: tc.err, failUntil: 1, wallet: "0xABCDEF0000000000000000000000000000ABCD"}
			engine, repo := newWalletTestHarness(t, spy)

			rec := doRegister(engine)

			if rec.Code != http.StatusCreated {
				t.Fatalf("status = %d, want 201 (body %s)", rec.Code, rec.Body.String())
			}
			if addr := repo.walletAddress(); addr != nil {
				t.Fatalf("wallet_address = %v, want nil", *addr)
			}
			if got := waitForCallCount(spy, 2, 3*time.Second); got < 2 {
				t.Fatalf("resolver called %d times within 3s, want >= 2 (detached retry was not queued/fired)", got)
			}
		})
	}
}

// TestHandleRegister_NilCore: no Privy configured (Core is nil) -> 201, no
// panic, no retry attempted (there is nothing to retry with).
func TestHandleRegister_NilCore(t *testing.T) {
	engine, repo := newWalletTestHarness(t, nil)

	rec := doRegister(engine)

	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201 (body %s)", rec.Code, rec.Body.String())
	}
	if addr := repo.walletAddress(); addr != nil {
		t.Fatalf("wallet_address = %v, want nil (no Core configured)", *addr)
	}
}

// TestHandleRegister_ResponseShapeUnchanged: the 201 response body carries the
// same field set regardless of the Privy outcome (D-07) — no "wallet unresolved"
// field, no new error, no status change.
func TestHandleRegister_ResponseShapeUnchanged(t *testing.T) {
	scenarios := []struct {
		name     string
		resolver privy.WalletResolver
	}{
		{"privy_success", &walletTestSpyResolver{wallet: "0xABCDEF0000000000000000000000000000ABCD"}},
		{"privy_failure", &walletTestSpyResolver{err: privy.ErrNoEmbeddedWallet, failUntil: 1, wallet: "0xABCDEF0000000000000000000000000000ABCD"}},
		{"nil_core", nil},
	}

	var bodies []map[string]any
	for _, sc := range scenarios {
		engine, _ := newWalletTestHarness(t, sc.resolver)
		rec := doRegister(engine)
		if rec.Code != http.StatusCreated {
			t.Fatalf("%s: status = %d, want 201", sc.name, rec.Code)
		}
		var body map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatalf("%s: invalid JSON body: %v", sc.name, err)
		}
		// The wallet-resolution outcome must never leak into the response shape.
		if _, present := body["wallet_unresolved"]; present {
			t.Fatalf("%s: response leaked a wallet_unresolved field: %v", sc.name, body)
		}
		bodies = append(bodies, body)
	}

	// Every scenario's response must carry the exact same key set.
	wantKeys := keySet(bodies[0])
	for i, b := range bodies {
		if got := keySet(b); !sameKeySet(got, wantKeys) {
			t.Fatalf("scenario %d (%s) key set = %v, want %v (response shape must not vary with the Privy outcome)", i, scenarios[i].name, got, wantKeys)
		}
	}
}

func keySet(m map[string]any) map[string]bool {
	s := make(map[string]bool, len(m))
	for k := range m {
		s[k] = true
	}
	return s
}

func sameKeySet(a, b map[string]bool) bool {
	if len(a) != len(b) {
		return false
	}
	for k := range a {
		if !b[k] {
			return false
		}
	}
	return true
}

func (f *authWalletFakeStore) Settlement() store.SettlementRepo { panic("Settlement") }

func (r *authWalletFakeUserRepo) SetLeagueWalletAddressIfNull(context.Context, models.UserID, string) error {
	panic("authWalletFakeUserRepo: SetLeagueWalletAddressIfNull not used")
}

func (r *authWalletFakeUserRepo) GetByReferralWallet(context.Context, string) (models.User, error) {
	panic("authWalletFakeUserRepo: GetByReferralWallet not used")
}

func (r *authWalletFakeUserRepo) CreateInvited(_ context.Context, privyID models.UserID, username string, inviterID models.UserID) (models.User, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.user = models.User{PrivyUserID: privyID, Username: username, InvitedByUserID: &inviterID, CreatedAt: time.Now(), UpdatedAt: time.Now()}
	return r.user, nil
}
