package handlers_test

// admin_wallets_test.go lives in an EXTERNAL test package (handlers_test), not
// the internal `handlers` package like the rest of this directory's tests. That
// is required, not stylistic: api/middleware imports api/handlers (for other
// wiring), so an internal `handlers`-package test file cannot import
// api/middleware without creating an import cycle. Building the negative-auth
// case against the REAL mw.RequireAdmin() requires exactly this external-package
// layout.

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/api/handlers"
	"github.com/League-fun/leaguefun/apps/api/api/middleware"
	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/League-fun/leaguefun/apps/api/pkg/walletresolve"
)

// fakeWalletsUserRepo implements only the three store.UserRepo methods
// HandleListUnresolvedWallets calls; embedding the nil store.UserRepo means
// any other method panics with a nil-pointer dereference, surfacing an
// unexpected call loudly instead of silently returning zero values (the
// scheduler/leagues_nonce_test.go embedded-nil-interface convention).
type fakeWalletsUserRepo struct {
	store.UserRepo

	countCalled bool
	countTotal  int64
	countErr    error

	bucketsCalled  bool
	buckets        map[string]int64
	stuckBuckets   map[string]int64
	bucketsErr     error
	gotMinAttempts []int

	listCalled          bool
	gotLimit, gotOffset int
	rows                []store.UnresolvedWalletRow
	rowsErr             error
}

func (r *fakeWalletsUserRepo) CountUnresolvedWallets(context.Context) (int64, error) {
	r.countCalled = true
	return r.countTotal, r.countErr
}

func (r *fakeWalletsUserRepo) CountUnresolvedWalletsByBucket(_ context.Context, minAttempts int, _ time.Time) (map[string]int64, error) {
	r.bucketsCalled = true
	r.gotMinAttempts = append(r.gotMinAttempts, minAttempts)
	if minAttempts > 0 {
		return r.stuckBuckets, r.bucketsErr
	}
	return r.buckets, r.bucketsErr
}

func (r *fakeWalletsUserRepo) ListUnresolvedWallets(_ context.Context, limit, offset int) ([]store.UnresolvedWalletRow, error) {
	r.listCalled = true
	r.gotLimit, r.gotOffset = limit, offset
	return r.rows, r.rowsErr
}

// anyStoreCallMade reports whether the handler body ever reached the store —
// used to prove the 401 paths never invoke the handler at all.
func (r *fakeWalletsUserRepo) anyStoreCallMade() bool {
	return r.countCalled || r.bucketsCalled || r.listCalled
}

type fakeWalletsStore struct {
	store.Store
	userRepo *fakeWalletsUserRepo
}

func (f *fakeWalletsStore) User() store.UserRepo { return f.userRepo }

// newTestEngine wires a real gin.Engine with the REAL mw.RequireAdmin() gate
// (adminKeys: {"testkey": "ops"}) in front of the real HandleListUnresolvedWallets,
// exactly mirroring middleware/admin_test.go's TestRequireAdmin idiom, so the
// negative-auth cases exercise the actual production gate, not a stub.
func newTestEngine(repo *fakeWalletsUserRepo) *gin.Engine {
	gin.SetMode(gin.TestMode)

	fs := &fakeWalletsStore{userRepo: repo}
	app := handlers.New(fs, nil, nil, nil, nil, nil, nil, nil, 6, nil, "", "", 31337)
	mgr := middleware.New(nil, config.Privy{}, map[string]string{"testkey": "ops"}, nil)

	engine := gin.New()
	admin := engine.Group("/admin", mgr.RequireAdmin())
	admin.GET("/wallets/unresolved", app.HandleListUnresolvedWallets)
	return engine
}

func doRequest(engine *gin.Engine, path, authHeader string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodGet, path, nil)
	if authHeader != "" {
		req.Header.Set("Authorization", authHeader)
	}
	rec := httptest.NewRecorder()
	engine.ServeHTTP(rec, req)
	return rec
}

// --- 401: the endpoint must be unreachable without a valid admin key ---

func TestHandleListUnresolvedWallets_Unauthorized(t *testing.T) {
	cases := []struct {
		name       string
		authHeader string
	}{
		{"no Authorization header", ""},
		{"unknown bearer key", "Bearer nope"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			repo := &fakeWalletsUserRepo{}
			engine := newTestEngine(repo)

			rec := doRequest(engine, "/admin/wallets/unresolved", tc.authHeader)

			if rec.Code != http.StatusUnauthorized {
				t.Fatalf("status = %d, want 401 (body %s)", rec.Code, rec.Body.String())
			}
			if repo.anyStoreCallMade() {
				t.Fatal("handler body ran on a 401 path — the admin gate did not abort the chain")
			}
		})
	}
}

// --- 200: valid admin key reaches the handler ---

func TestHandleListUnresolvedWallets_Success(t *testing.T) {
	lastAttempt := time.Date(2026, 7, 31, 12, 0, 0, 0, time.UTC)
	bucket := "no_embedded_wallet"

	repo := &fakeWalletsUserRepo{
		countTotal: 56,
		buckets: map[string]int64{
			"no_embedded_wallet": 16,
		},
		stuckBuckets: map[string]int64{
			"no_embedded_wallet": 3,
			"privy_http_error":   2,
		},
		rows: []store.UnresolvedWalletRow{
			{PrivyUserID: "did:privy:xxx", Attempts: 3, LastAttemptAt: &lastAttempt, Bucket: &bucket},
		},
	}
	engine := newTestEngine(repo)

	rec := doRequest(engine, "/admin/wallets/unresolved", "Bearer testkey")

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body %s)", rec.Code, rec.Body.String())
	}

	var body struct {
		Total         int64            `json:"total"`
		Buckets       map[string]int64 `json:"buckets"`
		Stuck         int64            `json:"stuck"`
		StuckAttempts int              `json:"stuck_attempts"`
		Entries       []struct {
			PrivyUserID   string  `json:"privy_user_id"`
			Attempts      int     `json:"attempts"`
			LastAttemptAt *string `json:"last_attempt_at"`
			Bucket        string  `json:"bucket"`
		} `json:"entries"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode response: %v (body %s)", err, rec.Body.String())
	}

	if body.Total != 56 {
		t.Errorf("total = %d, want 56", body.Total)
	}
	if body.Stuck != 5 || body.StuckAttempts != walletresolve.StuckAttempts {
		t.Errorf("stuck = %d at %d attempts, want 5 at %d", body.Stuck, body.StuckAttempts, walletresolve.StuckAttempts)
	}
	if len(repo.gotMinAttempts) != 2 || repo.gotMinAttempts[0] != 0 || repo.gotMinAttempts[1] != walletresolve.StuckAttempts {
		t.Errorf("minAttempts = %v, want [0 %d]", repo.gotMinAttempts, walletresolve.StuckAttempts)
	}

	// Every operator bucket must be present, zero-filled where absent from the
	// store's grouped result.
	for _, b := range walletresolve.AllOperatorBuckets {
		got, ok := body.Buckets[string(b)]
		if !ok {
			t.Errorf("bucket %q missing from response — must be zero-filled, never absent", b)
			continue
		}
		if b == walletresolve.BucketNoEmbeddedWallet {
			if got != 16 {
				t.Errorf("bucket %q = %d, want 16", b, got)
			}
		} else if got != 0 {
			t.Errorf("bucket %q = %d, want 0 (zero-filled)", b, got)
		}
	}
	if len(body.Buckets) != len(walletresolve.AllOperatorBuckets) {
		t.Errorf("buckets has %d keys, want exactly %d (closed set)", len(body.Buckets), len(walletresolve.AllOperatorBuckets))
	}

	if len(body.Entries) != 1 {
		t.Fatalf("entries len = %d, want 1", len(body.Entries))
	}
	e := body.Entries[0]
	if e.PrivyUserID != "did:privy:xxx" || e.Attempts != 3 || e.Bucket != "no_embedded_wallet" {
		t.Errorf("entry = %+v, unexpected", e)
	}
	if e.LastAttemptAt == nil {
		t.Error("last_attempt_at should be present (non-nil) for an attempted user")
	}

	if !repo.countCalled || !repo.bucketsCalled || !repo.listCalled {
		t.Error("handler did not call all three store methods")
	}
}

// --- NULL bucket column renders as "never_attempted", never null ---

func TestHandleListUnresolvedWallets_NullBucketMapsToNeverAttempted(t *testing.T) {
	repo := &fakeWalletsUserRepo{
		countTotal: 1,
		buckets:    map[string]int64{},
		rows: []store.UnresolvedWalletRow{
			{PrivyUserID: "did:privy:never", Attempts: 0, LastAttemptAt: nil, Bucket: nil},
		},
	}
	engine := newTestEngine(repo)

	rec := doRequest(engine, "/admin/wallets/unresolved", "Bearer testkey")
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body %s)", rec.Code, rec.Body.String())
	}

	var body struct {
		Entries []struct {
			Bucket        string  `json:"bucket"`
			LastAttemptAt *string `json:"last_attempt_at"`
		} `json:"entries"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if len(body.Entries) != 1 {
		t.Fatalf("entries len = %d, want 1", len(body.Entries))
	}
	if body.Entries[0].Bucket != "never_attempted" {
		t.Errorf("bucket = %q, want %q", body.Entries[0].Bucket, "never_attempted")
	}
	if body.Entries[0].LastAttemptAt != nil {
		t.Errorf("last_attempt_at = %v, want null", *body.Entries[0].LastAttemptAt)
	}
}

// --- An empty page renders entries: [], never null ---

func TestHandleListUnresolvedWallets_EmptyPageRendersEmptyArray(t *testing.T) {
	repo := &fakeWalletsUserRepo{countTotal: 0, buckets: map[string]int64{}, rows: nil}
	engine := newTestEngine(repo)

	rec := doRequest(engine, "/admin/wallets/unresolved", "Bearer testkey")
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body %s)", rec.Code, rec.Body.String())
	}
	if got := rec.Body.String(); !jsonContainsEmptyEntries(got) {
		t.Errorf("body %s does not render entries as an empty array", got)
	}
}

func jsonContainsEmptyEntries(body string) bool {
	var m map[string]json.RawMessage
	if err := json.Unmarshal([]byte(body), &m); err != nil {
		return false
	}
	raw, ok := m["entries"]
	if !ok {
		return false
	}
	return string(raw) == "[]"
}

// --- Defaults: no limit/offset params → limit=50, offset=0 ---

func TestHandleListUnresolvedWallets_Defaults(t *testing.T) {
	repo := &fakeWalletsUserRepo{buckets: map[string]int64{}}
	engine := newTestEngine(repo)

	rec := doRequest(engine, "/admin/wallets/unresolved", "Bearer testkey")
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body %s)", rec.Code, rec.Body.String())
	}
	if repo.gotLimit != 50 {
		t.Errorf("limit = %d, want default 50", repo.gotLimit)
	}
	if repo.gotOffset != 0 {
		t.Errorf("offset = %d, want default 0", repo.gotOffset)
	}
}

// --- Pagination bounds ---

func TestHandleListUnresolvedWallets_LimitBounds(t *testing.T) {
	cases := []struct {
		name       string
		query      string
		wantStatus int
	}{
		{"limit=0", "?limit=0", http.StatusBadRequest},
		{"limit=-1", "?limit=-1", http.StatusBadRequest},
		{"offset=-1", "?offset=-1", http.StatusBadRequest},
		{"limit=201 (over hard max)", "?limit=201", http.StatusBadRequest},
		{"limit=200 (at hard max)", "?limit=200", http.StatusOK},
		{"non-numeric limit", "?limit=abc", http.StatusBadRequest},
		{"non-numeric offset", "?offset=abc", http.StatusBadRequest},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			repo := &fakeWalletsUserRepo{buckets: map[string]int64{}}
			engine := newTestEngine(repo)

			rec := doRequest(engine, "/admin/wallets/unresolved"+tc.query, "Bearer testkey")
			if rec.Code != tc.wantStatus {
				t.Fatalf("status = %d, want %d (body %s)", rec.Code, tc.wantStatus, rec.Body.String())
			}
			if tc.wantStatus == http.StatusBadRequest && repo.anyStoreCallMade() {
				t.Fatal("store was called despite an out-of-bounds/invalid pagination param")
			}
		})
	}
}
