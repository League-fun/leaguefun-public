package handlers_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/api/handlers"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

type farcasterWalletsStub struct {
	addrs []string
	err   error
}

func (f farcasterWalletsStub) ClientWallets(context.Context, models.UserID) ([]string, error) {
	return f.addrs, f.err
}

func getFarcasterWallets(t *testing.T, app *handlers.App) (int, handlers.FarcasterWalletsResponse) {
	t.Helper()
	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.GET("/users/self/farcaster-wallets",
		func(c *gin.Context) { c.Set("user_id", "did:privy:fc") },
		app.HandleGetSelfFarcasterWallets)
	res := httptest.NewRecorder()
	router.ServeHTTP(res, httptest.NewRequest(http.MethodGet, "/users/self/farcaster-wallets", nil))
	var body handlers.FarcasterWalletsResponse
	_ = json.Unmarshal(res.Body.Bytes(), &body)
	return res.Code, body
}

func TestFarcasterWallets_NamesTheClientWalletLowercase(t *testing.T) {
	app := &handlers.App{FarcasterWallets: farcasterWalletsStub{
		addrs: []string{"0x73907Cd7720F87e81ef94aD8c00151c72474EddE"},
	}}
	code, body := getFarcasterWallets(t, app)
	if code != http.StatusOK || len(body.Addresses) != 1 ||
		body.Addresses[0] != "0x73907cd7720f87e81ef94ad8c00151c72474edde" {
		t.Fatalf("got %d %+v", code, body)
	}
}

func TestFarcasterWallets_EmptyWithoutTheLookup(t *testing.T) {
	code, body := getFarcasterWallets(t, &handlers.App{})
	if code != http.StatusOK || body.Addresses == nil || len(body.Addresses) != 0 {
		t.Fatalf("got %d %+v, want 200 and an empty list", code, body)
	}
}

func TestFarcasterWallets_LookupFailureIsNotAnEmptyList(t *testing.T) {
	app := &handlers.App{FarcasterWallets: farcasterWalletsStub{err: errors.New("down")}}
	if code, _ := getFarcasterWallets(t, app); code != http.StatusServiceUnavailable {
		t.Fatalf("got %d, want 503", code)
	}
}
