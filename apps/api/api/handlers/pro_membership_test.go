package handlers

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/League-fun/leaguefun/apps/api/pkg/walletmembership"
)

// errProPurchaseNotFound is this test file's own not-found sentinel, decoupled
// from gorm.ErrRecordNotFound — the fixtures below only ever need to represent
// "no pending row for this wallet", never a real database error.
var errProPurchaseNotFound = errors.New("pro_membership_test: no pending row")

// fakeProPurchaseRepo implements only the store.ProPurchaseRepo methods
// requireProPurchaseWallet / HandleInitProPurchase touch on the paths these
// tests exercise. It embeds the nil store.ProPurchaseRepo so any unexpected
// call panics loudly (the admin_wallets_test.go embedded-nil-interface
// convention) — CreatePending always panics: a passing rejection test with no
// recovered panic is the proof no row was written.
type fakeProPurchaseRepo struct {
	store.ProPurchaseRepo

	pendingRow models.PendingProPurchase
	pendingErr error

	getCalls      int
	gotDeployment string
	gotWallet     string
}

func (r *fakeProPurchaseRepo) GetPendingByWallet(_ context.Context, deployment, wallet string) (models.PendingProPurchase, error) {
	r.getCalls++
	r.gotDeployment = deployment
	r.gotWallet = wallet
	return r.pendingRow, r.pendingErr
}

func (r *fakeProPurchaseRepo) CreatePending(context.Context, models.PendingProPurchase) (models.PendingProPurchase, error) {
	panic("CreatePending must not be called when the ownership gate refuses")
}

// fakeProMembershipStore implements only store.Store.ProPurchase() and
// IsErrNotFound; embeds the nil store.Store so any other call panics loudly.
type fakeProMembershipStore struct {
	store.Store
	repo *fakeProPurchaseRepo
}

func (f *fakeProMembershipStore) ProPurchase() store.ProPurchaseRepo { return f.repo }

func (f *fakeProMembershipStore) IsErrNotFound(err error) bool {
	return errors.Is(err, errProPurchaseNotFound)
}

// newProPurchaseTestRouter wires a real gin.Engine to the full
// app.HandleInitProPurchase, injecting the caller's DID the same way
// mw.Authenticated() does (via the "user_id" context key authUserID reads).
// app.GatewayClient is left nil deliberately: only cases that return BEFORE
// touching it (400 and 403) may use this router — a nil-pointer panic here
// would prove the gate is in the wrong place.
func newProPurchaseTestRouter(app *App, userID models.UserID) *gin.Engine {
	gin.SetMode(gin.TestMode)
	engine := gin.New()
	engine.Use(func(c *gin.Context) {
		c.Set("user_id", string(userID))
	})
	engine.POST("/pro/init", app.HandleInitProPurchase)
	return engine
}

func doProPurchaseRequest(engine *gin.Engine, walletAddress string) *httptest.ResponseRecorder {
	body, _ := json.Marshal(map[string]string{"wallet_address": walletAddress})
	req := httptest.NewRequest(http.MethodPost, "/pro/init", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	engine.ServeHTTP(w, req)
	return w
}

// newProGateProbeRouter wires directly to app.requireProPurchaseWallet — the
// same "probe route" idiom wallet_membership_test.go uses for
// requireWalletOwnership. Used only for the two cases where the gate PASSES:
// routing those through the full handler would reach the (deliberately nil in
// these tests) app.GatewayClient and panic on chain RPC, which is downstream of
// and irrelevant to the gate decision under test here.
func newProGateProbeRouter(app *App, userID models.UserID, address string) *gin.Engine {
	gin.SetMode(gin.TestMode)
	engine := gin.New()
	engine.GET("/probe", func(c *gin.Context) {
		if !app.requireProPurchaseWallet(c, userID, proTestDeployment, address) {
			return
		}
		c.Status(http.StatusOK)
	})
	return engine
}

const (
	proTestWallet     = "0x1111111111111111111111111111111111111111"
	proTestDeployment = "lfd1_base"
)

// newProTestApp is an App whose box registered a Base deployment.
func newProTestApp(fs store.Store, checker walletOwnershipChecker) *App {
	app := &App{store: fs, WalletMembership: checker}
	app.ConfigureChains(ChainConfig{BaseDeployment: proTestDeployment})
	return app
}

func TestHandleInitProPurchase_WalletNotOwned(t *testing.T) {
	spy := &spyOwnershipChecker{owned: false, src: walletmembership.SourcePrivy}
	repo := &fakeProPurchaseRepo{pendingErr: errProPurchaseNotFound}
	fs := &fakeProMembershipStore{repo: repo}
	app := newProTestApp(fs, spy)
	engine := newProPurchaseTestRouter(app, "did-caller")

	w := doProPurchaseRequest(engine, proTestWallet)

	if w.Code != http.StatusForbidden {
		t.Fatalf("status = %d, want 403 (body %s)", w.Code, w.Body.String())
	}
	var decoded map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &decoded); err != nil {
		t.Fatalf("decode body: %v (body %s)", err, w.Body.String())
	}
	if len(decoded) != 1 {
		t.Fatalf("expected exactly one key in body, got %v", decoded)
	}
	if decoded["error"] != "wallet_not_owned" {
		t.Fatalf("error = %v, want wallet_not_owned", decoded["error"])
	}
	if repo.getCalls != 1 {
		t.Fatalf("GetPendingByWallet calls = %d, want 1 (the refusal-path exemption lookup)", repo.getCalls)
	}
	// CreatePending is never called: the fake would have panicked above this
	// assertion if it had been, so reaching here with no recovered panic IS
	// the proof (T-02-03).
}

func TestHandleInitProPurchase_OtherUsersPendingStillRejected(t *testing.T) {
	spy := &spyOwnershipChecker{owned: false, src: walletmembership.SourcePrivy}
	repo := &fakeProPurchaseRepo{pendingRow: models.PendingProPurchase{UserID: "did-someone-else"}}
	fs := &fakeProMembershipStore{repo: repo}
	app := newProTestApp(fs, spy)
	engine := newProPurchaseTestRouter(app, "did-caller")

	w := doProPurchaseRequest(engine, proTestWallet)

	if w.Code != http.StatusForbidden {
		t.Fatalf("status = %d, want 403 (NOT 409 — a non-owner must not learn a pending row exists), body %s", w.Code, w.Body.String())
	}
	var decoded map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &decoded); err != nil {
		t.Fatalf("decode body: %v (body %s)", err, w.Body.String())
	}
	if decoded["error"] != "wallet_not_owned" {
		t.Fatalf("error = %v, want wallet_not_owned (not pending_purchase_exists)", decoded["error"])
	}
}

func TestHandleInitProPurchase_SameUserRetryExempt(t *testing.T) {
	spy := &spyOwnershipChecker{owned: false, src: walletmembership.SourcePrivy}
	repo := &fakeProPurchaseRepo{pendingRow: models.PendingProPurchase{UserID: "did-caller"}}
	fs := &fakeProMembershipStore{repo: repo}
	app := newProTestApp(fs, spy)
	engine := newProGateProbeRouter(app, "did-caller", proTestWallet)

	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/probe", nil)
	engine.ServeHTTP(w, req)

	if w.Code == http.StatusForbidden {
		t.Fatalf("expected the gate to pass for a same-user retry (no 403), body %s", w.Body.String())
	}
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200 from the probe route, got %d", w.Code)
	}
	if repo.getCalls != 1 {
		t.Fatalf("GetPendingByWallet calls = %d, want 1", repo.getCalls)
	}
	if repo.gotWallet != proTestWallet {
		t.Fatalf("GetPendingByWallet wallet = %q, want %q", repo.gotWallet, proTestWallet)
	}
	if repo.gotDeployment != proTestDeployment {
		t.Fatalf("GetPendingByWallet deployment = %q, want %q", repo.gotDeployment, proTestDeployment)
	}
}

func TestHandleInitProPurchase_WalletOwned_Proceeds(t *testing.T) {
	spy := &spyOwnershipChecker{owned: true, src: walletmembership.SourceStore}
	repo := &fakeProPurchaseRepo{} // GetPendingByWallet must never be reached.
	fs := &fakeProMembershipStore{repo: repo}
	app := newProTestApp(fs, spy)
	engine := newProGateProbeRouter(app, "did-caller", proTestWallet)

	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/probe", nil)
	engine.ServeHTTP(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("expected the gate to pass, got %d body=%s", w.Code, w.Body.String())
	}
	if repo.getCalls != 0 {
		t.Fatalf("GetPendingByWallet calls = %d, want 0 (the exemption lookup must cost nothing on the happy path)", repo.getCalls)
	}
}

func TestHandleInitProPurchase_InvalidAddressStill400(t *testing.T) {
	spy := &spyOwnershipChecker{owned: true, src: walletmembership.SourceStore}
	repo := &fakeProPurchaseRepo{}
	fs := &fakeProMembershipStore{repo: repo}
	app := newProTestApp(fs, spy)
	engine := newProPurchaseTestRouter(app, "did-caller")

	w := doProPurchaseRequest(engine, "not-a-hex-address")

	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400 (body %s)", w.Code, w.Body.String())
	}
	var decoded map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &decoded); err != nil {
		t.Fatalf("decode body: %v (body %s)", err, w.Body.String())
	}
	if decoded["error"] != "invalid_wallet_address" {
		t.Fatalf("error = %v, want invalid_wallet_address", decoded["error"])
	}
	if spy.isOwnedCalls != 0 {
		t.Fatalf("checker was consulted (%d calls) for a malformed address that should 400 first", spy.isOwnedCalls)
	}
}

// A box with no registered Base deployment has nowhere to record the purchase,
// so the request stops before the ownership check and before any RPC.
func TestHandleInitProPurchase_NoBaseDeployment503(t *testing.T) {
	spy := &spyOwnershipChecker{owned: true, src: walletmembership.SourceStore}
	app := &App{store: &fakeProMembershipStore{repo: &fakeProPurchaseRepo{}}, WalletMembership: spy}
	engine := newProPurchaseTestRouter(app, "did-caller")

	w := doProPurchaseRequest(engine, proTestWallet)

	if w.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503 (body %s)", w.Code, w.Body.String())
	}
	if spy.isOwnedCalls != 0 {
		t.Fatalf("checker was consulted (%d calls) with no deployment to record the purchase on", spy.isOwnedCalls)
	}
}
