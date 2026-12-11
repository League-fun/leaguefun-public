package middleware

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/golang-jwt/jwt/v5"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/League-fun/leaguefun/apps/api/pkg/walletresolve"
)

// --- Real-JWT test harness -------------------------------------------------
//
// authParam's normal path runs a real ES256 JWT verification
// (handlers.VerifyPrivyAccessToken), so exercising Authenticated() end-to-end
// (rather than stubbing verifyToken) requires a real signed token. This mirrors
// how a live Privy access token reaches the middleware.

const walletTestAppID = "test-app-id"

func generateWalletTestKey(t *testing.T) (*ecdsa.PrivateKey, string) {
	t.Helper()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate ECDSA key: %v", err)
	}
	pubBytes, err := x509.MarshalPKIXPublicKey(&priv.PublicKey)
	if err != nil {
		t.Fatalf("marshal public key: %v", err)
	}
	return priv, base64.StdEncoding.EncodeToString(pubBytes)
}

func signWalletTestToken(t *testing.T, priv *ecdsa.PrivateKey, sub string) string {
	t.Helper()
	claims := jwt.MapClaims{
		"aud": walletTestAppID,
		"iss": "privy.io",
		"exp": float64(time.Now().Add(time.Hour).Unix()),
		"sub": sub,
	}
	token := jwt.NewWithClaims(jwt.SigningMethodES256, claims)
	signed, err := token.SignedString(priv)
	if err != nil {
		t.Fatalf("sign token: %v", err)
	}
	return signed
}

// --- Spy resolver ------------------------------------------------------------

// walletMwSpyResolver counts GetEmbeddedWallet invocations, optionally blocking
// on a channel so a test can prove the lazy hook never delays the response.
type walletMwSpyResolver struct {
	calls   int32
	wallet  string
	err     error
	blockCh chan struct{} // if non-nil, GetEmbeddedWallet blocks until this is closed
}

func (s *walletMwSpyResolver) GetEmbeddedWallet(_ context.Context, _ models.UserID) (string, error) {
	atomic.AddInt32(&s.calls, 1)
	if s.blockCh != nil {
		<-s.blockCh
	}
	return s.wallet, s.err
}

// GetEmbeddedWallets mirrors the singular method's behavior, sharing
// the same calls counter and blocking channel, returning a one-element set on
// success.
func (s *walletMwSpyResolver) GetEmbeddedWallets(_ context.Context, _ models.UserID) ([]privy.EmbeddedWallet, error) {
	atomic.AddInt32(&s.calls, 1)
	if s.blockCh != nil {
		<-s.blockCh
	}
	if s.err != nil {
		return nil, s.err
	}
	return []privy.EmbeddedWallet{{Address: s.wallet}}, nil
}

// GetVerifiedWallets exists only to satisfy privy.WalletResolver — nothing in
// this package's tests calls it, since these tests exercise the auth
// middleware's wallet-resolution hook, not pkg/walletmembership (the method's
// one real caller). Mirrors the singular method's blocking/counting behavior
// for consistency. GetXHandle implements privy.WalletResolver. Unused by this
// fake's subject — the X handle (issue #61 A3) is read only by
// HandleSyncXHandle.
func (r *walletMwSpyResolver) GetXAccount(ctx context.Context, id models.UserID) (privy.XAccount, error) {
	handle, err := r.GetXHandle(ctx, id)
	return privy.XAccount{Handle: handle, ID: handle}, err
}

func (r *walletMwSpyResolver) GetXHandle(context.Context, models.UserID) (string, error) {
	return "", privy.ErrNoXAccount
}

func (s *walletMwSpyResolver) GetVerifiedWallets(_ context.Context, _ models.UserID) ([]privy.VerifiedWallet, error) {
	atomic.AddInt32(&s.calls, 1)
	if s.blockCh != nil {
		<-s.blockCh
	}
	if s.err != nil {
		return nil, s.err
	}
	return []privy.VerifiedWallet{{Address: s.wallet, WalletClientType: "privy"}}, nil
}

func (s *walletMwSpyResolver) callCount() int32 { return atomic.LoadInt32(&s.calls) }

var _ privy.WalletResolver = (*walletMwSpyResolver)(nil)

// --- Minimal store.Store / store.UserRepo fake -------------------------------

// walletMwFakeUserRepo implements exactly what authParam(true) and the Core
// touch: GetByPrivyID (the middleware's user-row load) plus
// SetWalletAddressIfNull / RecordWalletResolutionAttempt (the Core's writes,
// sharing this SAME fake store — exactly like production, where the Manager
// and the Core are constructed over the same store.Store). Every other method
// panics so an unreached call surfaces loudly, including SetWalletAddress
// (the fill-only regression guard).
type walletMwFakeUserRepo struct {
	user    models.User
	userErr error
}

func (r *walletMwFakeUserRepo) ListWalletBindings(context.Context, int, int) ([]store.WalletBinding, error) {
	panic("walletMwFakeUserRepo: ListWalletBindings")
}

func (r *walletMwFakeUserRepo) CompareAndSwapWalletAddress(context.Context, models.UserID, string, string) (bool, error) {
	panic("walletMwFakeUserRepo: CompareAndSwapWalletAddress")
}

var _ store.UserRepo = (*walletMwFakeUserRepo)(nil)

func (r *walletMwFakeUserRepo) GetByPrivyID(context.Context, models.UserID) (models.User, error) {
	return r.user, r.userErr
}

// SetXHandle implements store.UserRepo. Unused by this fake's subject.
func (r *walletMwFakeUserRepo) SetXHandle(context.Context, models.UserID, *string) error {
	return nil
}

// SnapshotGlobalRanks is unused by this fake's subject — the daily rank
// capture (issue #61 C1) is driven only by the scheduler.
func (r *walletMwFakeUserRepo) SnapshotGlobalRanks(context.Context, time.Time, time.Duration) (int64, error) {
	return 0, nil
}

// MarkOnboardedIfNull is unused by this fake's subject — the onboarding
// stamp (issue #61 A1) is written only by HandleCompleteOnboarding.
func (r *walletMwFakeUserRepo) MarkOnboardedIfNull(context.Context, models.UserID) error {
	return nil
}

func (r *walletMwFakeUserRepo) SetWalletAddressIfNull(context.Context, models.UserID, string) error {
	return nil
}
func (r *walletMwFakeUserRepo) RecordWalletResolutionAttempt(context.Context, models.UserID, time.Time, *string) error {
	return nil
}
func (r *walletMwFakeUserRepo) SetWalletAddress(context.Context, models.UserID, string) error {
	panic("SetWalletAddress must never be called on a resolution path")
}
func (r *walletMwFakeUserRepo) GetByUsername(context.Context, string) (models.User, error) {
	panic("walletMwFakeUserRepo: GetByUsername")
}
func (r *walletMwFakeUserRepo) GetByPrivyIDs(context.Context, []models.UserID) (map[models.UserID]models.User, error) {
	panic("walletMwFakeUserRepo: GetByPrivyIDs")
}
func (r *walletMwFakeUserRepo) Create(context.Context, models.UserID, string, *models.UserID) (models.User, error) {
	panic("walletMwFakeUserRepo: Create")
}
func (r *walletMwFakeUserRepo) UpdateProfile(context.Context, models.UserID, map[string]any) (models.User, error) {
	panic("walletMwFakeUserRepo: UpdateProfile")
}
func (r *walletMwFakeUserRepo) SetNote(context.Context, models.UserID, string) (models.User, error) {
	panic("walletMwFakeUserRepo: SetNote")
}
func (r *walletMwFakeUserRepo) ListRankedGlobal(context.Context, int, int) ([]store.GlobalLeaderboardRow, error) {
	panic("walletMwFakeUserRepo: ListRankedGlobal")
}
func (r *walletMwFakeUserRepo) CountRankedGlobal(context.Context) (int64, error) {
	panic("walletMwFakeUserRepo: CountRankedGlobal")
}
func (r *walletMwFakeUserRepo) GetGlobalRank(context.Context, float64, models.UserID) (int64, error) {
	panic("walletMwFakeUserRepo: GetGlobalRank")
}
func (r *walletMwFakeUserRepo) TotalVolume(context.Context, models.UserID) (uint64, error) {
	panic("walletMwFakeUserRepo: TotalVolume")
}
func (r *walletMwFakeUserRepo) TotalVolumeBatch(context.Context, []models.UserID) (map[models.UserID]uint64, error) {
	panic("walletMwFakeUserRepo: TotalVolumeBatch")
}
func (r *walletMwFakeUserRepo) ListUnresolvedDue(context.Context, time.Time, time.Duration, time.Duration, int) ([]store.UnresolvedWalletRow, error) {
	panic("walletMwFakeUserRepo: ListUnresolvedDue")
}
func (r *walletMwFakeUserRepo) ListUnresolvedWallets(context.Context, int, int) ([]store.UnresolvedWalletRow, error) {
	panic("walletMwFakeUserRepo: ListUnresolvedWallets")
}
func (r *walletMwFakeUserRepo) CountUnresolvedWallets(context.Context) (int64, error) {
	panic("walletMwFakeUserRepo: CountUnresolvedWallets")
}
func (r *walletMwFakeUserRepo) CountUnresolvedWalletsByBucket(context.Context, int, time.Time) (map[string]int64, error) {
	panic("walletMwFakeUserRepo: CountUnresolvedWalletsByBucket")
}
func (r *walletMwFakeUserRepo) GetByWallet(context.Context, string) (models.User, error) {
	panic("walletMwFakeUserRepo: GetByWallet")
}
func (r *walletMwFakeUserRepo) LatestParticipantWallet(context.Context, models.UserID) (string, error) {
	panic("walletMwFakeUserRepo: LatestParticipantWallet")
}
func (r *walletMwFakeUserRepo) ClaimBadgeAtomic(context.Context, models.UserID, store.ClaimDecider, time.Time) (models.User, string, error) {
	panic("walletMwFakeUserRepo: ClaimBadgeAtomic")
}
func (r *walletMwFakeUserRepo) ClaimBadgeAtomicWithReferralCode(context.Context, models.UserID, store.ClaimDecider, time.Time) (models.User, string, error) {
	panic("walletMwFakeUserRepo: ClaimBadgeAtomicWithReferralCode")
}
func (r *walletMwFakeUserRepo) ClearClaimedBadge(context.Context, models.UserID) (models.User, error) {
	panic("walletMwFakeUserRepo: ClearClaimedBadge")
}
func (r *walletMwFakeUserRepo) GetClaimedBadgesBulk(context.Context, []models.UserID) (map[models.UserID]store.ClaimedBadgeRow, error) {
	panic("walletMwFakeUserRepo: GetClaimedBadgesBulk")
}
func (r *walletMwFakeUserRepo) SetLastNotifiedStreak(context.Context, models.UserID, int) error {
	panic("walletMwFakeUserRepo: SetLastNotifiedStreak")
}
func (r *walletMwFakeUserRepo) ListEagerDemotionCandidates(context.Context) ([]models.UserID, error) {
	panic("walletMwFakeUserRepo: ListEagerDemotionCandidates")
}

// walletMwFakeStore is a minimal store.Store exposing only User(); every other
// accessor panics (the established convention — see
// scheduler/snapshotcleanup_test.go and api/handlers/auth_wallet_test.go).
type walletMwFakeStore struct {
	repo *walletMwFakeUserRepo
}

var _ store.Store = (*walletMwFakeStore)(nil)

func (f *walletMwFakeStore) ScheduledJob() store.ScheduledJobRepo         { panic("ScheduledJob") }
func (f *walletMwFakeStore) ScheduledJobFire() store.ScheduledJobFireRepo { panic("ScheduledJobFire") }

func (f *walletMwFakeStore) User() store.UserRepo { return f.repo }

func (f *walletMwFakeStore) IsErrNotFound(error) bool            { return false }
func (f *walletMwFakeStore) IsErrAmbiguousContractID(error) bool { return false }

func (f *walletMwFakeStore) League() store.LeagueRepo { panic("League") }
func (f *walletMwFakeStore) LeagueParticipant() store.LeagueParticipantRepo {
	panic("LeagueParticipant")
}
func (f *walletMwFakeStore) CoinSnapshot() store.CoinSnapshotRepo { panic("CoinSnapshot") }
func (f *walletMwFakeStore) Match() store.MatchRepo               { panic("Match") }
func (f *walletMwFakeStore) Leaderboard() store.LeaderboardRepo   { panic("Leaderboard") }
func (f *walletMwFakeStore) XP() store.XPRepo                     { panic("XP") }
func (f *walletMwFakeStore) Reward() store.RewardRepo             { panic("Reward") }
func (f *walletMwFakeStore) Referral() store.ReferralRepo         { panic("Referral") }
func (f *walletMwFakeStore) AdminAudit() store.AdminAuditRepo     { panic("AdminAudit") }
func (f *walletMwFakeStore) AdminUser() store.AdminUserRepo       { panic("AdminUser") }
func (f *walletMwFakeStore) AdminSession() store.AdminSessionRepo { panic("AdminSession") }

func (f *walletMwFakeStore) ProPurchase() store.ProPurchaseRepo { panic("ProPurchase") }
func (f *walletMwFakeStore) PendingLeague() store.PendingLeagueRepo {
	panic("PendingLeague")
}
func (f *walletMwFakeStore) PendingLeagueParticipant() store.PendingLeagueParticipantRepo {
	panic("PendingLeagueParticipant")
}
func (f *walletMwFakeStore) Voucher() store.VoucherRepo               { panic("Voucher") }
func (f *walletMwFakeStore) ContractEvent() store.ContractEventRepo   { panic("ContractEvent") }
func (f *walletMwFakeStore) ChainSyncState() store.ChainSyncStateRepo { panic("ChainSyncState") }
func (f *walletMwFakeStore) SchedulerHeartbeat() store.SchedulerHeartbeatRepo {
	panic("SchedulerHeartbeat")
}
func (f *walletMwFakeStore) Notification() store.NotificationRepo { panic("Notification") }
func (f *walletMwFakeStore) Push() store.PushRepo                 { panic("Push") }
func (f *walletMwFakeStore) Telegram() store.TelegramRepo         { panic("Telegram") }
func (f *walletMwFakeStore) DiscordPost() store.DiscordPostRepo   { panic("DiscordPost") }
func (f *walletMwFakeStore) Notify(context.Context, string, string) error {
	panic("Notify")
}
func (f *walletMwFakeStore) WithTx(context.Context, func(store.Store) error) error {
	panic("WithTx")
}

// --- Harness -----------------------------------------------------------------

// newWalletMwHarness builds a real gin engine with the real Authenticated(),
// Optional() and AuthenticatedRegistration() middleware backed by a Manager
// built directly (unexported fields, same package — admin_test.go's idiom) and
// a real *walletresolve.Core (unless resolver is nil) sharing the SAME fake
// store the middleware reads the user row from, exactly like production.
func newWalletMwHarness(t *testing.T, user models.User, resolver privy.WalletResolver) (engine *gin.Engine, priv *ecdsa.PrivateKey, sawDownstream *int32) {
	t.Helper()
	gin.SetMode(gin.TestMode)

	privKey, pubB64 := generateWalletTestKey(t)
	repo := &walletMwFakeUserRepo{user: user}
	fakeStore := &walletMwFakeStore{repo: repo}

	m := &Manager{store: fakeStore, privyAppID: walletTestAppID, privyVerifKey: pubB64}
	if resolver != nil {
		core := walletresolve.New(fakeStore, resolver)
		core.Start()
		t.Cleanup(core.Stop)
		m.walletResolve = core
	}

	var counter int32
	engine = gin.New()
	downstream := func(c *gin.Context) {
		atomic.AddInt32(&counter, 1)
		c.JSON(http.StatusOK, gin.H{"ok": true})
	}
	engine.GET("/authenticated", m.Authenticated(), downstream)
	engine.GET("/optional", m.Optional(), downstream)
	engine.GET("/registration", m.AuthenticatedRegistration(), downstream)

	return engine, privKey, &counter
}

func doGet(engine *gin.Engine, path, bearer string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodGet, path, nil)
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	rec := httptest.NewRecorder()
	engine.ServeHTTP(rec, req)
	return rec
}

func waitForMwCallCount(spy *walletMwSpyResolver, want int32, timeout time.Duration) int32 {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if spy.callCount() >= want {
			return spy.callCount()
		}
		time.Sleep(10 * time.Millisecond)
	}
	return spy.callCount()
}

// --- Tests ---------------------------------------------------------------

// TestAuthenticated_LazyResolve covers every invocation/non-invocation
// case: NULL wallet + never attempted (due) invokes; a populated wallet never
// invokes regardless of attempt state; backoff-not-elapsed doesn't invoke;
// backoff-elapsed does invoke; and a nil Core never invokes and never panics.
func TestAuthenticated_LazyResolve(t *testing.T) {
	tenMinutesAgo := time.Now().Add(-10 * time.Minute)
	twentyMinutesAgo := time.Now().Add(-20 * time.Minute)

	cases := []struct {
		name       string
		user       models.User
		nilCore    bool
		wantInvoke bool
	}{
		{
			name:       "never_attempted_due",
			user:       models.User{PrivyUserID: "did:privy:u1", WalletAddress: nil, WalletResolutionAttempts: 0, WalletResolutionLastAttemptAt: nil},
			wantInvoke: true,
		},
		{
			name:       "wallet_already_set",
			user:       models.User{PrivyUserID: "did:privy:u2", WalletAddress: strPtr("0xabc"), WalletResolutionAttempts: 5, WalletResolutionLastAttemptAt: &twentyMinutesAgo},
			wantInvoke: false,
		},
		{
			name:       "backoff_not_elapsed",
			user:       models.User{PrivyUserID: "did:privy:u3", WalletAddress: nil, WalletResolutionAttempts: 1, WalletResolutionLastAttemptAt: &tenMinutesAgo},
			wantInvoke: false,
		},
		{
			name:       "backoff_elapsed",
			user:       models.User{PrivyUserID: "did:privy:u4", WalletAddress: nil, WalletResolutionAttempts: 1, WalletResolutionLastAttemptAt: &twentyMinutesAgo},
			wantInvoke: true,
		},
		{
			name:       "nil_core",
			user:       models.User{PrivyUserID: "did:privy:u5", WalletAddress: nil, WalletResolutionAttempts: 0, WalletResolutionLastAttemptAt: nil},
			nilCore:    true,
			wantInvoke: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			spy := &walletMwSpyResolver{wallet: "0xresolved"}
			var resolver privy.WalletResolver = spy
			if tc.nilCore {
				resolver = nil
			}
			engine, privKey, sawDownstream := newWalletMwHarness(t, tc.user, resolver)
			token := signWalletTestToken(t, privKey, tc.user.PrivyUserID)

			rec := doGet(engine, "/authenticated", token)
			if rec.Code != http.StatusOK {
				t.Fatalf("status = %d, want 200 (body %s)", rec.Code, rec.Body.String())
			}
			if atomic.LoadInt32(sawDownstream) != 1 {
				t.Fatalf("downstream handler did not run exactly once")
			}
			var body map[string]any
			if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
				t.Fatalf("invalid JSON body: %v", err)
			}
			if ok, _ := body["ok"].(bool); !ok {
				t.Fatalf("unexpected response body: %v", body)
			}

			if tc.wantInvoke {
				if got := waitForMwCallCount(spy, 1, time.Second); got < 1 {
					t.Fatalf("resolver called %d times, want >= 1 (hook should have fired)", got)
				}
			} else {
				if got := waitForMwCallCount(spy, 1, 150*time.Millisecond); got != 0 {
					t.Fatalf("resolver called %d times, want 0 (hook should not have fired)", got)
				}
			}
		})
	}
}

// TestAuthenticated_LazyResolve_NeverBlocks proves the hook is genuinely
// fire-and-forget: a resolver that blocks for seconds must not delay the
// response past a small bound.
func TestAuthenticated_LazyResolve_NeverBlocks(t *testing.T) {
	blockCh := make(chan struct{})
	defer close(blockCh) // release the blocked goroutine so the test process can exit cleanly
	spy := &walletMwSpyResolver{wallet: "0xresolved", blockCh: blockCh}

	user := models.User{PrivyUserID: "did:privy:blocker", WalletAddress: nil}
	engine, privKey, _ := newWalletMwHarness(t, user, spy)
	token := signWalletTestToken(t, privKey, user.PrivyUserID)

	start := time.Now()
	rec := doGet(engine, "/authenticated", token)
	elapsed := time.Since(start)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body %s)", rec.Code, rec.Body.String())
	}
	if elapsed > 200*time.Millisecond {
		t.Fatalf("request took %v, want well under 200ms (a blocking resolver must not delay the response)", elapsed)
	}
}

// TestOptional_NeverTriggersLazyResolve proves Optional() never fires the hook
// — it uses no user row at all, so the hook (scoped to Authenticated())
// must never run on this path.
func TestOptional_NeverTriggersLazyResolve(t *testing.T) {
	spy := &walletMwSpyResolver{wallet: "0xresolved"}
	user := models.User{PrivyUserID: "did:privy:optional", WalletAddress: nil}
	engine, privKey, sawDownstream := newWalletMwHarness(t, user, spy)
	token := signWalletTestToken(t, privKey, user.PrivyUserID)

	rec := doGet(engine, "/optional", token)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body %s)", rec.Code, rec.Body.String())
	}
	if atomic.LoadInt32(sawDownstream) != 1 {
		t.Fatalf("downstream handler did not run exactly once")
	}
	if got := waitForMwCallCount(spy, 1, 150*time.Millisecond); got != 0 {
		t.Fatalf("resolver called %d times via Optional(), want 0", got)
	}
}

// TestAuthenticatedRegistration_NeverTriggersLazyResolve proves
// AuthenticatedRegistration() never fires the hook — requireUserExists=false
// means no user row is loaded, so WalletAddress/attempt state is unknowable.
func TestAuthenticatedRegistration_NeverTriggersLazyResolve(t *testing.T) {
	spy := &walletMwSpyResolver{wallet: "0xresolved"}
	user := models.User{PrivyUserID: "did:privy:reg", WalletAddress: nil}
	engine, privKey, sawDownstream := newWalletMwHarness(t, user, spy)
	token := signWalletTestToken(t, privKey, user.PrivyUserID)

	rec := doGet(engine, "/registration", token)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body %s)", rec.Code, rec.Body.String())
	}
	if atomic.LoadInt32(sawDownstream) != 1 {
		t.Fatalf("downstream handler did not run exactly once")
	}
	if got := waitForMwCallCount(spy, 1, 150*time.Millisecond); got != 0 {
		t.Fatalf("resolver called %d times via AuthenticatedRegistration(), want 0", got)
	}
}

// TestAuthenticated_InvalidToken_Still401s proves the hook's insertion point
// does not weaken the invalid-token 401 behaviour: a bad token must still 401
// before any user row or hook logic runs.
func TestAuthenticated_InvalidToken_Still401s(t *testing.T) {
	spy := &walletMwSpyResolver{wallet: "0xresolved"}
	user := models.User{PrivyUserID: "did:privy:invalid", WalletAddress: nil}
	engine, _, sawDownstream := newWalletMwHarness(t, user, spy)

	rec := doGet(engine, "/authenticated", "not-a-real-jwt")
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401 (body %s)", rec.Code, rec.Body.String())
	}
	if atomic.LoadInt32(sawDownstream) != 0 {
		t.Fatalf("downstream handler ran on an invalid token")
	}
	if got := waitForMwCallCount(spy, 1, 150*time.Millisecond); got != 0 {
		t.Fatalf("resolver called %d times on an invalid token, want 0", got)
	}
}

func strPtr(s string) *string { return &s }

func (f *walletMwFakeStore) Settlement() store.SettlementRepo { panic("Settlement") }

func (r *walletMwFakeUserRepo) SetLeagueWalletAddressIfNull(context.Context, models.UserID, string) error {
	panic("walletMwFakeUserRepo: SetLeagueWalletAddressIfNull not used")
}

func (r *walletMwFakeUserRepo) GetByReferralWallet(context.Context, string) (models.User, error) {
	panic("walletMwFakeUserRepo: GetByReferralWallet not used")
}

func (r *walletMwFakeUserRepo) CreateInvited(context.Context, models.UserID, string, models.UserID) (models.User, error) {
	panic("CreateInvited")
}
