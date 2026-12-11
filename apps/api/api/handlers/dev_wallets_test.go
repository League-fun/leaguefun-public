package handlers

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
)

func newDevAddWalletsTestRouter(app *App, userID string) *gin.Engine {
	gin.SetMode(gin.TestMode)
	engine := gin.New()
	engine.POST("/dev/user/wallets", func(c *gin.Context) {
		c.Set("user_id", userID)
		app.HandleDevAddWallets(c)
	})
	return engine
}

func postDevAddWallets(t *testing.T, router *gin.Engine, body any) *httptest.ResponseRecorder {
	t.Helper()
	b, err := json.Marshal(body)
	if err != nil {
		t.Fatalf("marshal body: %v", err)
	}
	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/dev/user/wallets", bytes.NewReader(b))
	req.Header.Set("Content-Type", "application/json")
	router.ServeHTTP(w, req)
	return w
}

func TestHandleDevAddWallets_MalformedAddress(t *testing.T) {
	mock := &privy.MockResolver{}
	app := &App{PrivyWallet: mock, WalletMembership: &spyOwnershipChecker{}}
	router := newDevAddWalletsTestRouter(app, "did-1")

	w := postDevAddWallets(t, router, map[string]any{"wallet_addresses": []string{"not-an-address"}})

	if w.Code != http.StatusBadRequest {
		t.Fatalf("expected 400, got %d body=%s", w.Code, w.Body.String())
	}
	var decoded map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &decoded); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if decoded["error"] != "invalid_wallet_address" {
		t.Fatalf("expected invalid_wallet_address, got %v", decoded)
	}
}

func TestHandleDevAddWallets_EmptyBody(t *testing.T) {
	mock := &privy.MockResolver{}
	app := &App{PrivyWallet: mock, WalletMembership: &spyOwnershipChecker{}}
	router := newDevAddWalletsTestRouter(app, "did-1")

	w := postDevAddWallets(t, router, map[string]any{"wallet_addresses": []string{}})

	if w.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 on empty wallet_addresses, got %d", w.Code)
	}
}

func TestHandleDevAddWallets_NonMockResolver(t *testing.T) {
	app := &App{PrivyWallet: &fakeResolverForDevTest{}, WalletMembership: &spyOwnershipChecker{}}
	router := newDevAddWalletsTestRouter(app, "did-1")

	w := postDevAddWallets(t, router, map[string]any{"wallet_addresses": []string{"0x1111111111111111111111111111111111111111"}})

	if w.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503, got %d body=%s", w.Code, w.Body.String())
	}
	var decoded map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &decoded); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if decoded["error"] != "dev_mock_resolver_unavailable" {
		t.Fatalf("expected dev_mock_resolver_unavailable, got %v", decoded)
	}
}

func TestHandleDevAddWallets_UnionAndInvalidate(t *testing.T) {
	mock := &privy.MockResolver{}
	spy := &spyOwnershipChecker{}
	app := &App{PrivyWallet: mock, WalletMembership: spy}
	router := newDevAddWalletsTestRouter(app, "did-1")

	w1 := postDevAddWallets(t, router, map[string]any{"wallet_addresses": []string{"0x1111111111111111111111111111111111111111"}})
	if w1.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d body=%s", w1.Code, w1.Body.String())
	}

	w2 := postDevAddWallets(t, router, map[string]any{"wallet_addresses": []string{"0x2222222222222222222222222222222222222222"}})
	if w2.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d body=%s", w2.Code, w2.Body.String())
	}

	var decoded struct {
		WalletAddresses []string `json:"wallet_addresses"`
	}
	if err := json.Unmarshal(w2.Body.Bytes(), &decoded); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(decoded.WalletAddresses) != 2 {
		t.Fatalf("expected union of 2 addresses, got %v", decoded.WalletAddresses)
	}

	// Confirm the mock actually holds the union.
	got, err := mock.GetEmbeddedWallets(context.Background(), "did-1")
	if err != nil {
		t.Fatalf("GetEmbeddedWallets: %v", err)
	}
	if len(got) != 2 {
		t.Fatalf("expected 2 wallets in mock, got %d", len(got))
	}

	if len(spy.invalidateDIDs) != 2 {
		t.Fatalf("expected Invalidate called twice (once per request), got %d: %v", len(spy.invalidateDIDs), spy.invalidateDIDs)
	}
	for _, did := range spy.invalidateDIDs {
		if did != "did-1" {
			t.Fatalf("expected Invalidate called with did-1, got %q", did)
		}
	}
}

// TestHandleDevAddWallets_ExternalWallets_MalformedAddress: a malformed entry
// in external_wallet_addresses 400s exactly like a malformed embedded one.
func TestHandleDevAddWallets_ExternalWallets_MalformedAddress(t *testing.T) {
	mock := &privy.MockResolver{}
	app := &App{PrivyWallet: mock, WalletMembership: &spyOwnershipChecker{}}
	router := newDevAddWalletsTestRouter(app, "did-1")

	w := postDevAddWallets(t, router, map[string]any{
		"wallet_addresses":          []string{"0x1111111111111111111111111111111111111111"},
		"external_wallet_addresses": []string{"not-an-address"},
	})

	if w.Code != http.StatusBadRequest {
		t.Fatalf("expected 400, got %d body=%s", w.Code, w.Body.String())
	}
	var decoded map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &decoded); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if decoded["error"] != "invalid_wallet_address" {
		t.Fatalf("expected invalid_wallet_address, got %v", decoded)
	}
}

// TestHandleDevAddWallets_ExternalWallets_SeedsVerifiedButNotEmbedded proves
// the dev seam: an external_wallet_addresses entry becomes visible to
// GetVerifiedWallets (what pkg/walletmembership consumes) but is EXCLUDED
// from GetEmbeddedWallets — mirroring MockResolver's own split.
func TestHandleDevAddWallets_ExternalWallets_SeedsVerifiedButNotEmbedded(t *testing.T) {
	mock := &privy.MockResolver{}
	spy := &spyOwnershipChecker{}
	app := &App{PrivyWallet: mock, WalletMembership: spy}
	router := newDevAddWalletsTestRouter(app, "did-1")

	embedded := "0x1111111111111111111111111111111111111111"
	external := "0x2222222222222222222222222222222222222222"

	w := postDevAddWallets(t, router, map[string]any{
		"wallet_addresses":          []string{embedded},
		"external_wallet_addresses": []string{external},
	})
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d body=%s", w.Code, w.Body.String())
	}

	var decoded struct {
		WalletAddresses         []string `json:"wallet_addresses"`
		ExternalWalletAddresses []string `json:"external_wallet_addresses"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &decoded); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(decoded.WalletAddresses) != 1 || decoded.WalletAddresses[0] != embedded {
		t.Fatalf("expected embedded set = [%q], got %v", embedded, decoded.WalletAddresses)
	}
	if len(decoded.ExternalWalletAddresses) != 1 || decoded.ExternalWalletAddresses[0] != external {
		t.Fatalf("expected external set = [%q], got %v", external, decoded.ExternalWalletAddresses)
	}

	// GetEmbeddedWallets must exclude the external address entirely.
	embeddedOnly, err := mock.GetEmbeddedWallets(context.Background(), "did-1")
	if err != nil {
		t.Fatalf("GetEmbeddedWallets: %v", err)
	}
	if len(embeddedOnly) != 1 || embeddedOnly[0].Address != embedded {
		t.Fatalf("GetEmbeddedWallets got = %+v, want exactly the embedded wallet", embeddedOnly)
	}

	// GetVerifiedWallets must include BOTH.
	verified, err := mock.GetVerifiedWallets(context.Background(), "did-1")
	if err != nil {
		t.Fatalf("GetVerifiedWallets: %v", err)
	}
	if len(verified) != 2 {
		t.Fatalf("GetVerifiedWallets got = %+v, want 2 entries", verified)
	}

	if len(spy.invalidateDIDs) != 1 || spy.invalidateDIDs[0] != "did-1" {
		t.Fatalf("expected Invalidate called once with did-1, got %v", spy.invalidateDIDs)
	}
}

// TestHandleDevAddWallets_NoExternalWallets_OmitsEmptyExternalSet: when
// external_wallet_addresses is absent, the response's external set stays
// empty/nil and AddExternalWallets is never invoked.
func TestHandleDevAddWallets_NoExternalWallets_OmitsEmptyExternalSet(t *testing.T) {
	mock := &privy.MockResolver{}
	app := &App{PrivyWallet: mock, WalletMembership: &spyOwnershipChecker{}}
	router := newDevAddWalletsTestRouter(app, "did-1")

	w := postDevAddWallets(t, router, map[string]any{"wallet_addresses": []string{"0x1111111111111111111111111111111111111111"}})
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d body=%s", w.Code, w.Body.String())
	}

	var decoded struct {
		ExternalWalletAddresses []string `json:"external_wallet_addresses"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &decoded); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(decoded.ExternalWalletAddresses) != 0 {
		t.Fatalf("expected empty external set, got %v", decoded.ExternalWalletAddresses)
	}
}

// fakeResolverForDevTest is a privy.WalletResolver that is NOT a
// *privy.MockResolver, to exercise the 503 dev_mock_resolver_unavailable branch.
type fakeResolverForDevTest struct{}

func (f *fakeResolverForDevTest) GetEmbeddedWallet(_ context.Context, _ models.UserID) (string, error) {
	return "", privy.ErrNoEmbeddedWallet
}

func (f *fakeResolverForDevTest) GetEmbeddedWallets(_ context.Context, _ models.UserID) ([]privy.EmbeddedWallet, error) {
	return nil, privy.ErrNoEmbeddedWallet
}

// GetVerifiedWallets exists only to satisfy privy.WalletResolver;
// this fake's whole purpose is exercising the "not a
// *privy.MockResolver" 503 branch, which never reaches any resolver method.
// GetXHandle implements privy.WalletResolver. Unused by this fake's
// subject — the X handle (issue #61 A3) is read only by HandleSyncXHandle.
func (r *fakeResolverForDevTest) GetXAccount(ctx context.Context, id models.UserID) (privy.XAccount, error) {
	handle, err := r.GetXHandle(ctx, id)
	return privy.XAccount{Handle: handle, ID: handle}, err
}

func (r *fakeResolverForDevTest) GetXHandle(context.Context, models.UserID) (string, error) {
	return "", privy.ErrNoXAccount
}

func (f *fakeResolverForDevTest) GetVerifiedWallets(_ context.Context, _ models.UserID) ([]privy.VerifiedWallet, error) {
	return nil, privy.ErrNoEmbeddedWallet
}

var _ privy.WalletResolver = (*fakeResolverForDevTest)(nil)
