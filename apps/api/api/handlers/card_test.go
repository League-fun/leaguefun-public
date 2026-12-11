package handlers_test

import (
	"bytes"
	"context"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/api/handlers"
	"github.com/League-fun/leaguefun/apps/api/api/middleware"
	"github.com/League-fun/leaguefun/apps/api/pkg/card"
	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/errtrack"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/walletmembership"
	sentry "github.com/getsentry/sentry-go"
	"github.com/gin-gonic/gin"
)

const (
	cardWallet  = "0x2f8C1e4d6B3A9E0F7C5D2B1A8E6f4c3d0b9A7E51"
	cardSession = "1a9f1da0-40b0-4b90-b33c-ddf9d31922d1"
)

type fakeCard struct {
	err                  error
	header               string
	opens, reads         int
	did, address, ip, id string
	key, currency        string
}

func (s *fakeCard) Open(_ context.Context, did, address, ip, currency, key string) (card.Purchase, error) {
	s.opens++
	s.did, s.address, s.ip, s.currency, s.key = did, address, ip, currency, key
	return card.Purchase{Session: card.Session{ID: cardSession, Status: "initialized", Address: address}, HostedURL: "https://api.aureahub.com/v1/ramp/card/hosted#token"}, s.err
}
func (s *fakeCard) Read(_ context.Context, did, id string) (card.Session, error) {
	s.reads++
	s.did, s.id = did, id
	return card.Session{ID: id, Status: "requires_payment"}, s.err
}
func (s *fakeCard) ClientIPHeader() string { return s.header }
func (s *fakeCard) SolanaEnabled() bool    { return false }

type ownedWallets struct{ owned bool }

func (o ownedWallets) IsOwned(context.Context, models.UserID, string) (bool, walletmembership.Source) {
	return o.owned, walletmembership.SourceCache
}
func (o ownedWallets) ResolveSet(context.Context, models.UserID) ([]string, walletmembership.Source, error) {
	return nil, walletmembership.SourceCache, nil
}
func (o ownedWallets) Invalidate(models.UserID) {}

func cardRouter(app *handlers.App) *gin.Engine {
	gin.SetMode(gin.TestMode)
	router := gin.New()
	auth := func(c *gin.Context) { c.Set("user_id", "did:privy:real") }
	router.POST("/card/purchases", auth, app.HandleOpenCardPurchase)
	router.GET("/card/purchases/:id", auth, app.HandleGetCardPurchase)
	return router
}

func openPurchase(router *gin.Engine, body string, header map[string]string) *httptest.ResponseRecorder {
	request := httptest.NewRequest("POST", "/card/purchases", strings.NewReader(body))
	request.RemoteAddr = "198.51.100.20:4000"
	for key, value := range header {
		request.Header.Set(key, value)
	}
	response := httptest.NewRecorder()
	router.ServeHTTP(response, request)
	return response
}

const validPurchase = `{"address":"0x2f8c1e4d6b3a9e0f7c5d2b1a8e6f4c3d0b9a7e51","idempotencyKey":"order-1","userId":"attacker"}`

func TestCardConfigReportsCapabilityOnly(t *testing.T) {
	service := &fakeCard{}
	app := &handlers.App{Card: service, CardEnabled: true, CardIsTestnet: true}
	router := gin.New()
	router.GET("/card/config", app.HandleCardConfig)
	response := httptest.NewRecorder()
	router.ServeHTTP(response, httptest.NewRequest("GET", "/card/config", nil))
	if response.Code != 200 || response.Body.String() != `{"enabled":true,"isTestnet":true,"solana":false}` || service.opens+service.reads != 0 || response.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("response %d %s", response.Code, response.Body.String())
	}
}

func TestCardRoutesRequireRealAuthMiddleware(t *testing.T) {
	gin.SetMode(gin.TestMode)
	service := &fakeCard{}
	app := &handlers.App{Card: service, CardEnabled: true, WalletMembership: ownedWallets{owned: true}}
	manager := middleware.New(nil, config.Privy{}, nil, nil)
	router := gin.New()
	router.POST("/card/purchases", manager.Authenticated(), app.HandleOpenCardPurchase)
	router.GET("/card/purchases/:id", manager.Authenticated(), app.HandleGetCardPurchase)
	for _, authorization := range []string{"", "Bearer invalid", "Basic fake"} {
		for _, request := range []*http.Request{httptest.NewRequest("POST", "/card/purchases", strings.NewReader(validPurchase)), httptest.NewRequest("GET", "/card/purchases/"+cardSession, nil)} {
			request.Header.Set("Authorization", authorization)
			response := httptest.NewRecorder()
			router.ServeHTTP(response, request)
			if response.Code != http.StatusUnauthorized || service.opens+service.reads != 0 {
				t.Fatalf("unauthenticated %s answered %d", request.Method, response.Code)
			}
		}
	}
}

func TestOpenCardPurchaseUsesAuthenticatedIdentityAndOwnedWallet(t *testing.T) {
	service := &fakeCard{}
	router := cardRouter(&handlers.App{Card: service, CardEnabled: true, WalletMembership: ownedWallets{owned: true}})
	response := openPurchase(router, validPurchase, nil)
	if response.Code != 200 || service.did != "did:privy:real" || service.address != cardWallet || service.ip != "198.51.100.20" || service.key != "order-1" {
		t.Fatalf("response %d %s; service %+v", response.Code, response.Body.String(), service)
	}
	if response.Header().Get("Cache-Control") != "no-store" || !strings.Contains(response.Body.String(), `"hostedUrl"`) {
		t.Fatal(response.Body.String())
	}
}

func TestOpenCardPurchasePicksTheCurrencyFromTheCountry(t *testing.T) {
	for country, want := range map[string]string{"DE": "eur", "BG": "eur", "MC": "eur", "GB": "usd", "US": "usd", "XX": "usd", "": "usd"} {
		service := &fakeCard{}
		router := cardRouter(&handlers.App{Card: service, CardEnabled: true, WalletMembership: ownedWallets{owned: true}})
		header := map[string]string{}
		if country != "" {
			header[card.CountryHeader] = country
		}
		if response := openPurchase(router, validPurchase, header); response.Code != 200 || service.currency != want {
			t.Errorf("country %q: status %d currency %q, want %q", country, response.Code, service.currency, want)
		}
	}
}

func TestOpenCardPurchaseRefusesBeforeTheProvider(t *testing.T) {
	for name, tc := range map[string]struct {
		app    handlers.App
		body   string
		header map[string]string
		status int
		error  string
	}{
		"disabled":         {handlers.App{CardEnabled: false, WalletMembership: ownedWallets{owned: true}}, validPurchase, nil, 503, card.CodeUnavailable},
		"zero address":     {handlers.App{CardEnabled: true, WalletMembership: ownedWallets{owned: true}}, `{"address":"0x0000000000000000000000000000000000000000","idempotencyKey":"k"}`, nil, 400, "invalid_request"},
		"bad key":          {handlers.App{CardEnabled: true, WalletMembership: ownedWallets{owned: true}}, `{"address":"` + cardWallet + `","idempotencyKey":"has space"}`, nil, 400, "invalid_request"},
		"foreign wallet":   {handlers.App{CardEnabled: true, WalletMembership: ownedWallets{owned: false}}, validPurchase, nil, 403, "wallet_not_owned"},
		"private peer":     {handlers.App{CardEnabled: true, WalletMembership: ownedWallets{owned: true}}, validPurchase, map[string]string{"X-Peer": "private"}, 503, card.CodeCustomerIP},
		"header missing":   {handlers.App{CardEnabled: true, WalletMembership: ownedWallets{owned: true}}, validPurchase, map[string]string{"X-Configured": "CF-Connecting-IP"}, 503, card.CodeCustomerIP},
		"header malformed": {handlers.App{CardEnabled: true, WalletMembership: ownedWallets{owned: true}}, validPurchase, map[string]string{"X-Configured": "CF-Connecting-IP", "CF-Connecting-IP": "203.0.113.7, 198.51.100.1"}, 503, card.CodeCustomerIP},
	} {
		t.Run(name, func(t *testing.T) {
			service := &fakeCard{header: tc.header["X-Configured"]}
			app := tc.app
			app.Card = service
			gin.SetMode(gin.TestMode)
			router := gin.New()
			router.POST("/card/purchases", func(c *gin.Context) {
				c.Set("user_id", "did:privy:real")
				if tc.header["X-Peer"] == "private" {
					c.Request.RemoteAddr = "172.17.0.1:4000"
				}
			}, app.HandleOpenCardPurchase)
			response := openPurchase(router, tc.body, tc.header)
			if response.Code != tc.status || !strings.Contains(response.Body.String(), `"`+tc.error+`"`) || service.opens != 0 {
				t.Fatalf("response %d %s opens=%d", response.Code, response.Body.String(), service.opens)
			}
		})
	}
}

func TestCardClientIPHeaderIsTrustedOnlyWhenConfigured(t *testing.T) {
	spoofed := map[string]string{"CF-Connecting-IP": "203.0.113.7"}
	service := &fakeCard{}
	openPurchase(cardRouter(&handlers.App{Card: service, CardEnabled: true, WalletMembership: ownedWallets{owned: true}}), validPurchase, spoofed)
	if service.ip != "198.51.100.20" {
		t.Fatalf("unconfigured header trusted: %s", service.ip)
	}
	service = &fakeCard{header: "CF-Connecting-IP"}
	openPurchase(cardRouter(&handlers.App{Card: service, CardEnabled: true, WalletMembership: ownedWallets{owned: true}}), validPurchase, spoofed)
	if service.ip != "203.0.113.7" {
		t.Fatalf("configured header ignored: %s", service.ip)
	}
}

type cardFaultTransport struct {
	mu     sync.Mutex
	events []*sentry.Event
}

func (t *cardFaultTransport) Configure(sentry.ClientOptions) {}
func (t *cardFaultTransport) SendEvent(e *sentry.Event) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.events = append(t.events, e)
}
func (t *cardFaultTransport) Flush(time.Duration) bool              { return true }
func (t *cardFaultTransport) FlushWithContext(context.Context) bool { return true }
func (t *cardFaultTransport) Close()                                {}

func TestCardConfigurationFaultsAreReportedOncePerMinute(t *testing.T) {
	transport := &cardFaultTransport{}
	teardown, err := errtrack.EnableForTest(transport)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(teardown)
	handlers.ResetCardFaultThrottleForTest()
	t.Cleanup(handlers.ResetCardFaultThrottleForTest)
	for _, code := range []string{card.CodeSignature, card.CodeSignature, card.CodeReturnURL, card.CodeOff, card.CodeProvider} {
		service := &fakeCard{err: &card.Error{Code: code, Reason: "R"}}
		cardRouter(&handlers.App{Card: service}).ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/card/purchases/"+cardSession, nil))
	}
	service := &fakeCard{header: "CF-Connecting-IP"}
	openPurchase(cardRouter(&handlers.App{Card: service, CardEnabled: true, WalletMembership: ownedWallets{owned: true}}), validPurchase, nil)
	var got []string
	for _, event := range transport.events {
		got = append(got, event.Message+"|"+strings.Join(event.Fingerprint, "/")+"|"+event.Tags["code"]+"/"+event.Tags["reason"])
	}
	want := []string{
		"card purchases refused: card_signature|card/card_signature|card_signature/R",
		"card purchases refused: card_return_url|card/card_return_url|card_return_url/R",
		"card purchases refused: card_customer_ip|card/card_customer_ip|card_customer_ip/header",
	}
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("events:\n%s", strings.Join(got, "\n"))
	}
}

func TestCardFailuresAnswerFixedCodesAndLogNoProviderText(t *testing.T) {
	var output bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&output, nil)))
	t.Cleanup(func() { slog.SetDefault(previous) })
	for _, tc := range []struct {
		code   string
		status int
	}{
		{card.CodeOff, 503}, {card.CodePairUnavailable, 403}, {card.CodeCustomerUnsupported, 403},
		{card.CodeNotFound, 404}, {card.CodeConflict, 409}, {card.CodeBusy, 429}, {card.CodeProvider, 502},
		{card.CodeSignature, 503}, {card.CodeReturnURL, 503}, {card.CodeCustomerIP, 503},
	} {
		service := &fakeCard{err: &card.Error{Code: tc.code, Reason: "CARD_ONRAMP_X"}}
		response := httptest.NewRecorder()
		cardRouter(&handlers.App{Card: service}).ServeHTTP(response, httptest.NewRequest("GET", "/card/purchases/"+cardSession, nil))
		if response.Code != tc.status || response.Body.String() != `{"error":"`+tc.code+`"}` || service.did != "did:privy:real" {
			t.Fatalf("%s: %d %s", tc.code, response.Code, response.Body.String())
		}
	}
	service := &fakeCard{err: context.DeadlineExceeded}
	response := httptest.NewRecorder()
	cardRouter(&handlers.App{Card: service}).ServeHTTP(response, httptest.NewRequest("GET", "/card/purchases/"+cardSession, nil))
	if response.Code != 502 || strings.Contains(output.String(), "deadline") {
		t.Fatalf("unexpected error leaked: %d %s", response.Code, output.String())
	}
}
