package handlers

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// GET /users/:id is public, so the recorded wallet reaches only the caller's
// own profile (docs/DECISIONS.md, 2026-09-14).

const selfWallet = "0x73907cd7720f87e81ef94ad8c00151c72474edde"

type getUserRepo struct {
	store.UserRepo
	row models.User
}

func (r *getUserRepo) GetByPrivyID(context.Context, models.UserID) (models.User, error) {
	return r.row, nil
}
func (r *getUserRepo) GetGlobalRank(context.Context, float64, models.UserID) (int64, error) {
	return 1, nil
}
func (r *getUserRepo) TotalVolume(context.Context, models.UserID) (uint64, error) { return 0, nil }

type getUserStore struct {
	store.Store
	users *getUserRepo
}

func (s *getUserStore) User() store.UserRepo { return s.users }

func getUserBody(t *testing.T, id string, caller string) map[string]any {
	t.Helper()
	gin.SetMode(gin.TestMode)
	wallet := selfWallet
	app := &App{store: &getUserStore{users: &getUserRepo{row: models.User{
		PrivyUserID:   "did:privy:me",
		Username:      "player",
		WalletAddress: &wallet,
	}}}}

	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Params = gin.Params{{Key: "id", Value: id}}
	if caller != "" {
		c.Set("user_id", caller)
	}
	c.Request = httptest.NewRequest(http.MethodGet, "/users/"+id, nil)
	app.HandleGetUser(c)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body %s)", rec.Code, rec.Body.String())
	}
	var body map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	return body
}

func TestGetUser_SelfCarriesTheRecordedWallet(t *testing.T) {
	body := getUserBody(t, "self", "did:privy:me")
	if body["wallet_address"] != selfWallet {
		t.Fatalf("wallet_address = %v, want %s", body["wallet_address"], selfWallet)
	}
}

func TestGetUser_PublicProfileOmitsTheWallet(t *testing.T) {
	body := getUserBody(t, "did:privy:me", "")
	if _, present := body["wallet_address"]; present {
		t.Fatalf("a public profile carried wallet_address: %v", body["wallet_address"])
	}
}
