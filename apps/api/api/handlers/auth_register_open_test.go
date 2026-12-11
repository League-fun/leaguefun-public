package handlers

import (
	"net/http"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// Signup is open: a referral code is optional (docs/DECISIONS.md, 2026-10-06).
func TestHandleRegister_NewIdentityWithoutCodeRegisters(t *testing.T) {
	engine, repo := newWalletTestHarness(t, nil)

	rec := doRegister(engine)

	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201; body %s", rec.Code, rec.Body.String())
	}
	if repo.user.PrivyUserID != authWalletTestDID || repo.user.ReferrerUserID != nil {
		t.Fatalf("user = %+v, want a row with no referrer", repo.user)
	}
}

// The web app re-sends registration on every page load, so an existing
// account must answer 409.
func TestHandleRegister_ExistingAccountAnswersConflict(t *testing.T) {
	engine, repo := newWalletTestHarness(t, nil)
	repo.user = models.User{PrivyUserID: authWalletTestDID, Username: "walltest", CreatedAt: time.Now()}

	rec := doRegister(engine)

	if rec.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409; body %s", rec.Code, rec.Body.String())
	}
}
