package handlers

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/pkg/card"
)

type solanaCardFake struct {
	opens   int
	address string
}

func (s *solanaCardFake) Open(_ context.Context, _, address, _, _, _ string) (card.Purchase, error) {
	s.opens++
	s.address = address
	return card.Purchase{}, nil
}
func (s *solanaCardFake) Read(context.Context, string, string) (card.Session, error) {
	return card.Session{}, errors.New("unused")
}
func (s *solanaCardFake) ClientIPHeader() string { return "" }
func (s *solanaCardFake) SolanaEnabled() bool    { return true }

func openSolanaPurchase(app *App, address string) *httptest.ResponseRecorder {
	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.POST("/card/purchases", func(c *gin.Context) { c.Set("user_id", "did:privy:solana") }, app.HandleOpenCardPurchase)
	request := httptest.NewRequest(http.MethodPost, "/card/purchases", strings.NewReader(`{"address":"`+address+`","idempotencyKey":"order-1"}`))
	request.RemoteAddr = "198.51.100.20:4000"
	response := httptest.NewRecorder()
	router.ServeHTTP(response, request)
	return response
}

func solanaCardApp(service *solanaCardFake, listed ...string) *App {
	app := &App{Card: service, CardEnabled: true, PrivyWallet: privySolanaLister{wallets: listed}}
	app.ConfigureChains(ChainConfig{Store: &fakeChainStore{}})
	return app
}

func TestOpenCardPurchaseKeepsTheSolanaAddressCase(t *testing.T) {
	service := &solanaCardFake{}
	response := openSolanaPurchase(solanaCardApp(service, solanaJoinWallet), solanaJoinWallet)
	if response.Code != http.StatusOK || service.address != solanaJoinWallet {
		t.Fatalf("status %d address %q", response.Code, service.address)
	}
}

// The signed call states that the wallet serves this player, so Privy's list
// decides, as it does for a league entry.
func TestOpenCardPurchaseRefusesASolanaWalletPrivyOmits(t *testing.T) {
	service := &solanaCardFake{}
	response := openSolanaPurchase(solanaCardApp(service), solanaJoinWallet)
	if response.Code != http.StatusForbidden || !strings.Contains(response.Body.String(), errWalletNotOwned) || service.opens != 0 {
		t.Fatalf("status %d body %s opens %d", response.Code, response.Body.String(), service.opens)
	}
}

func TestOpenCardPurchaseRefusesAnAddressOfNoFamily(t *testing.T) {
	service := &solanaCardFake{}
	for _, address := range []string{"not-a-wallet", "0x0000000000000000000000000000000000000000", strings.Repeat("1", 44)} {
		response := openSolanaPurchase(solanaCardApp(service, address), address)
		if response.Code != http.StatusBadRequest || service.opens != 0 {
			t.Errorf("%q: status %d opens %d", address, response.Code, service.opens)
		}
	}
}
