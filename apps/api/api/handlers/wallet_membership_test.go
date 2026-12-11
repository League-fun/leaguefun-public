package handlers

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/walletmembership"
)

// spyOwnershipChecker implements walletOwnershipChecker for tests. Records the
// DID and address it received and returns a configured verdict/Source.
type spyOwnershipChecker struct {
	mu sync.Mutex

	owned bool
	src   walletmembership.Source
	set   []string

	isOwnedCalls   int
	gotDID         models.UserID
	gotAddress     string
	invalidateDIDs []models.UserID
}

func (s *spyOwnershipChecker) IsOwned(_ context.Context, did models.UserID, address string) (bool, walletmembership.Source) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.isOwnedCalls++
	s.gotDID = did
	s.gotAddress = address
	return s.owned, s.src
}

func (s *spyOwnershipChecker) ResolveSet(_ context.Context, _ models.UserID) ([]string, walletmembership.Source, error) {
	return s.set, walletmembership.SourceNone, nil
}

func (s *spyOwnershipChecker) Invalidate(did models.UserID) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.invalidateDIDs = append(s.invalidateDIDs, did)
}

var _ walletOwnershipChecker = (*spyOwnershipChecker)(nil)

// newRequireOwnershipTestRouter builds a one-route gin engine that calls
// requireWalletOwnership with a fixed did/address and writes 200 on true.
func newRequireOwnershipTestRouter(app *App, did models.UserID, address string) *gin.Engine {
	gin.SetMode(gin.TestMode)
	engine := gin.New()
	engine.GET("/probe", func(c *gin.Context) {
		if !app.requireWalletOwnership(c, did, address) {
			return
		}
		c.Status(http.StatusOK)
	})
	return engine
}

func TestRequireWalletOwnership_Owned(t *testing.T) {
	spy := &spyOwnershipChecker{owned: true, src: walletmembership.SourceStore}
	app := &App{WalletMembership: spy}
	router := newRequireOwnershipTestRouter(app, "did-1", "0xaaa")

	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/probe", nil)
	router.ServeHTTP(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d body=%s", w.Code, w.Body.String())
	}
	if w.Body.Len() != 0 {
		t.Fatalf("expected empty body on allow, got %q", w.Body.String())
	}
}

func TestRequireWalletOwnership_NotOwned(t *testing.T) {
	spy := &spyOwnershipChecker{owned: false, src: walletmembership.SourcePrivy}
	app := &App{WalletMembership: spy}
	router := newRequireOwnershipTestRouter(app, "did-1", "0xaaa")

	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/probe", nil)
	router.ServeHTTP(w, req)

	if w.Code != http.StatusForbidden {
		t.Fatalf("expected 403, got %d", w.Code)
	}
}

func TestRequireWalletOwnership_BodyShape(t *testing.T) {
	spy := &spyOwnershipChecker{owned: false, src: walletmembership.SourcePrivy}
	app := &App{WalletMembership: spy}
	router := newRequireOwnershipTestRouter(app, "did-1", "0xaaa")

	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/probe", nil)
	router.ServeHTTP(w, req)

	var decoded map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &decoded); err != nil {
		t.Fatalf("failed to decode body: %v (body=%s)", err, w.Body.String())
	}
	if len(decoded) != 1 {
		t.Fatalf("expected exactly one key in body, got %v", decoded)
	}
	if decoded["error"] != "wallet_not_owned" {
		t.Fatalf("expected error=wallet_not_owned, got %v", decoded)
	}
}

func TestRequireWalletOwnership_BodyNamesNoOtherAddress(t *testing.T) {
	// The spy is configured as though it internally resolved a DIFFERENT
	// address than the one requested — but IsOwned's return contract never
	// carries that set back to the caller, so the response body must never
	// mention it.
	spy := &spyOwnershipChecker{owned: false, src: walletmembership.SourcePrivy}
	app := &App{WalletMembership: spy}
	router := newRequireOwnershipTestRouter(app, "did-1", "0xrequested")

	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/probe", nil)
	router.ServeHTTP(w, req)

	body := w.Body.String()
	forbiddenSubstrings := []string{"0xaaa", "0xbbb", "0xccc", "resolved", "wallets"}
	for _, s := range forbiddenSubstrings {
		if strings.Contains(body, s) {
			t.Fatalf("response body unexpectedly contains %q: %s", s, body)
		}
	}
}

func TestRequireWalletOwnership_NilChecker(t *testing.T) {
	app := &App{WalletMembership: nil}
	router := newRequireOwnershipTestRouter(app, "did-1", "0xaaa")

	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/probe", nil)
	router.ServeHTTP(w, req)

	if w.Code != http.StatusForbidden {
		t.Fatalf("expected 403 (fail closed), got %d", w.Code)
	}
	var decoded map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &decoded); err != nil {
		t.Fatalf("failed to decode body: %v", err)
	}
	if decoded["error"] != "wallet_not_owned" {
		t.Fatalf("expected error=wallet_not_owned, got %v", decoded)
	}
}

func TestRequireWalletOwnership_PassesRawAddressAndCallerDID(t *testing.T) {
	spy := &spyOwnershipChecker{owned: true, src: walletmembership.SourceStore}
	app := &App{WalletMembership: spy}
	router := newRequireOwnershipTestRouter(app, "did-caller", "0xMiXeDcAsE")

	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/probe", nil)
	router.ServeHTTP(w, req)

	if spy.isOwnedCalls != 1 {
		t.Fatalf("expected exactly 1 IsOwned call, got %d", spy.isOwnedCalls)
	}
	if spy.gotDID != "did-caller" {
		t.Fatalf("expected DID did-caller, got %q", spy.gotDID)
	}
	if spy.gotAddress != "0xMiXeDcAsE" {
		t.Fatalf("expected raw (unnormalised) address passed through, got %q", spy.gotAddress)
	}
}
