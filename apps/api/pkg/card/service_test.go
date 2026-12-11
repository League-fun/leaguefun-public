package card

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

const (
	testKey     = "kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk"
	testSecret  = "tenant-secret-for-signing"
	testDID     = "did:privy:cm0player"
	testWallet  = "0x2f8C1e4d6B3A9E0F7C5D2B1A8E6f4c3d0b9A7E51"
	testSolana  = "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY"
	testSession = "1a9f1da0-40b0-4b90-b33c-ddf9d31922d1"
	testLink    = "https://api.aureahub.com/v1/ramp/card/hosted#UF5gTU_QTII1iZrx9S6LoMtntQydBcASR6xG8AzhE90"
	testSecret2 = "cos_test000001_secret_standin1"
	testPK      = "pk_test_fixture"
)

// provider is an Aurea stand-in that checks what the docs require of a signed call.
type provider struct {
	t      *testing.T
	mu     sync.Mutex
	seen   map[string]bool
	calls  int
	bodies []map[string]any
	keys   []string
	answer func(w http.ResponseWriter, r *http.Request)
}

func (p *provider) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.calls++
	raw, _ := io.ReadAll(r.Body)
	timestamp := r.Header.Get("x-timestamp")
	unix, err := strconv.ParseInt(timestamp, 10, 64)
	digest := sha256.Sum256(raw)
	mac := hmac.New(sha256.New, []byte(testSecret))
	_, _ = fmt.Fprintf(mac, "%s\n%s\n%s\n%x", r.Method, r.RequestURI, timestamp, digest)
	signature := r.Header.Get("x-signature")
	if err != nil || abs(time.Now().Unix()-unix) > 300 || r.Header.Get("x-tenant-api-key") != testKey ||
		!hmac.Equal([]byte(signature), []byte(hex.EncodeToString(mac.Sum(nil)))) || p.seen[signature] {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	p.seen[signature] = true
	if r.Header.Get("Authorization") != "" {
		p.t.Error("a user token reached the provider")
	}
	if len(raw) > 0 {
		var body map[string]any
		_ = json.Unmarshal(raw, &body)
		p.bodies = append(p.bodies, body)
	}
	p.keys = append(p.keys, r.Header.Get("Idempotency-Key"))
	p.answer(w, r)
}

func abs(v int64) int64 {
	if v < 0 {
		return -v
	}
	return v
}

func providerSessionJSON(overrides map[string]any) map[string]any {
	session := map[string]any{
		"id": testSession, "environment": "sandbox", "status": "initialized", "providerStatus": "initialized",
		"pair":          map[string]any{"name": "usdc/base", "currency": "usdc", "network": "base", "family": "evm"},
		"destination":   map[string]any{"kind": "tenant_wallet", "address": testWallet},
		"customer":      map[string]any{"externalId": testDID},
		"amounts":       map[string]any{"sourceCurrency": "usd", "sourceAmount": "50.00", "destinationAmount": nil},
		"transactionId": nil, "failureCode": nil,
	}
	for key, value := range overrides {
		session[key] = value
	}
	return session
}

func created(overrides map[string]any, link string) func(http.ResponseWriter, *http.Request) {
	return createdWith(overrides, link, testSecret2, testPK)
}

// createdWith answers a session with the given widget pair; nil sends JSON null.
func createdWith(overrides map[string]any, link string, clientSecret, publishableKey any) func(http.ResponseWriter, *http.Request) {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"session": providerSessionJSON(overrides), "clientSecret": clientSecret, "publishableKey": publishableKey,
			"hostedLink": map[string]any{"url": link, "expiresAt": time.Now().Add(30 * time.Minute).UTC().Format(time.RFC3339)},
		})
	}
}

func fixture(t *testing.T, answer func(http.ResponseWriter, *http.Request)) (*Service, *provider) {
	t.Helper()
	p := &provider{t: t, seen: map[string]bool{}, answer: answer}
	server := httptest.NewServer(p)
	t.Cleanup(server.Close)
	svc, err := New(Options{Enabled: true, IsTestnet: true, SolanaEnabled: true, TenantAPIKey: testKey, TenantAPISecret: testSecret, ReturnURL: "https://test.league.fun/wallet"})
	if err != nil {
		t.Fatal(err)
	}
	svc.client.baseURL = server.URL
	return svc, p
}

func TestOpenSignsAndForwardsThePurchaseAndWidget(t *testing.T) {
	svc, p := fixture(t, created(nil, testLink))
	purchase, err := svc.Open(context.Background(), testDID, testWallet, "203.0.113.7", "usd", "order-1")
	if err != nil {
		t.Fatal(err)
	}
	if purchase.HostedURL != testLink || purchase.Session.ID != testSession || purchase.Session.Address != testWallet {
		t.Fatalf("purchase %+v", purchase)
	}
	want := map[string]any{"pair": "usdc/base", "sourceCurrency": "usd", "customerIp": "203.0.113.7", "isTestnet": true, "address": testWallet, "returnUrl": "https://test.league.fun/wallet", "locale": "en", "theme": "dark"}
	if fmt.Sprint(p.bodies[0]) != fmt.Sprint(want) || p.keys[0] != "order-1" {
		t.Fatalf("body %v key %q", p.bodies[0], p.keys[0])
	}
	if purchase.Widget == nil || *purchase.Widget != (Widget{ClientSecret: testSecret2, PublishableKey: testPK}) {
		t.Fatalf("widget %+v", purchase.Widget)
	}
	raw, _ := json.Marshal(purchase)
	if strings.Contains(string(raw), testSecret) || strings.Contains(string(raw), testKey) {
		t.Fatalf("tenant credential in %s", raw)
	}
}

func TestOpenSendsTheEuroCurrency(t *testing.T) {
	svc, p := fixture(t, created(nil, testLink))
	if _, err := svc.Open(context.Background(), testDID, testWallet, "203.0.113.7", "eur", "order-1"); err != nil {
		t.Fatal(err)
	}
	if p.bodies[0]["sourceCurrency"] != "eur" {
		t.Fatalf("body %v", p.bodies[0])
	}
}

func TestOpenRefusesAnUnknownCurrencyBeforeTheProvider(t *testing.T) {
	for _, currency := range []string{"", "EUR", "gbp"} {
		svc, p := fixture(t, created(nil, testLink))
		_, err := svc.Open(context.Background(), testDID, testWallet, "203.0.113.7", currency, "order-1")
		if code(err) != CodeProvider || p.calls != 0 {
			t.Fatalf("currency %q: err %v, calls %d", currency, err, p.calls)
		}
	}
}

// A replay from another country carries the other currency; Aurea holds the first request.
func TestOpenReplaysAKeyOpenedInTheOtherCurrency(t *testing.T) {
	var p *provider
	svc, p := fixture(t, func(w http.ResponseWriter, r *http.Request) {
		if p.bodies[len(p.bodies)-1]["sourceCurrency"] != "eur" {
			w.WriteHeader(http.StatusConflict)
			_ = json.NewEncoder(w).Encode(map[string]any{"details": map[string]any{"code": "IDEMPOTENCY_KEY_REUSED"}})
			return
		}
		created(nil, testLink)(w, r)
	})
	purchase, err := svc.Open(context.Background(), testDID, testWallet, "203.0.113.7", "usd", "order-1")
	if err != nil || purchase.Session.ID != testSession {
		t.Fatalf("purchase %+v err %v", purchase, err)
	}
	if p.calls != 2 || p.bodies[0]["sourceCurrency"] != "usd" || p.bodies[1]["sourceCurrency"] != "eur" || p.keys[1] != "order-1" {
		t.Fatalf("calls %d bodies %v keys %v", p.calls, p.bodies, p.keys)
	}
}

func TestOpenReportsAConflictThatNoCurrencyExplains(t *testing.T) {
	svc, p := fixture(t, func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusConflict)
		_ = json.NewEncoder(w).Encode(map[string]any{"details": map[string]any{"code": "IDEMPOTENCY_KEY_REUSED"}})
	})
	_, err := svc.Open(context.Background(), testDID, testWallet, "203.0.113.7", "eur", "order-1")
	if code(err) != CodeConflict || p.calls != 2 {
		t.Fatalf("err %v calls %d", err, p.calls)
	}
}

func TestHostedOnlySessionHasNoWidget(t *testing.T) {
	svc, _ := fixture(t, createdWith(nil, testLink, nil, nil))
	purchase, err := svc.Open(context.Background(), testDID, testWallet, "203.0.113.7", "usd", "order-1")
	if err != nil || purchase.Widget != nil || purchase.HostedURL != testLink {
		t.Fatalf("purchase %+v err %v", purchase, err)
	}
	raw, _ := json.Marshal(purchase)
	if !strings.Contains(string(raw), `"widget":null`) {
		t.Fatalf("answer %s", raw)
	}
}

func TestUnexpectedWidgetsFailClosed(t *testing.T) {
	for name, pair := range map[string][2]any{
		"secret without key":  {testSecret2, nil},
		"key without secret":  {nil, testPK},
		"live key on sandbox": {testSecret2, "pk_live_fixture"},
		"malformed secret":    {"cos_test000001", testPK},
		"secret not a string": {42, testPK},
	} {
		t.Run(name, func(t *testing.T) {
			svc, _ := fixture(t, createdWith(nil, testLink, pair[0], pair[1]))
			_, err := svc.Open(context.Background(), testDID, testWallet, "203.0.113.7", "usd", "order-1")
			var failure *Error
			if !errors.As(err, &failure) || failure.Code != CodeProvider {
				t.Fatalf("err %v", err)
			}
		})
	}
}

func TestRetriesInOneSecondEachCarryAFreshSignature(t *testing.T) {
	svc, p := fixture(t, func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"session": providerSessionJSON(nil)})
	})
	for i := 0; i < 3; i++ {
		if _, err := svc.Read(context.Background(), testDID, testSession); err != nil {
			t.Fatalf("read %d: %v", i, err)
		}
	}
	if p.calls != 3 || len(p.seen) != 3 {
		t.Fatalf("calls=%d signatures=%d", p.calls, len(p.seen))
	}
}

func TestReadIsScopedToThePlayer(t *testing.T) {
	svc, p := fixture(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/v1/ramp/card/customers/"+testDID+"/sessions/"+testSession {
			t.Errorf("unexpected %s %s", r.Method, r.URL.Path)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"session": providerSessionJSON(map[string]any{"status": "fulfillment_complete"}), "clientSecret": "cos_secret"})
	})
	session, err := svc.Read(context.Background(), testDID, testSession)
	if err != nil || session.Status != "fulfillment_complete" {
		t.Fatalf("session %+v err %v", session, err)
	}
	if _, err := svc.Read(context.Background(), testDID, strings.ToUpper(testSession)); err != nil || p.calls != 2 {
		t.Fatalf("upper-case id: %v calls=%d", err, p.calls)
	}
	if _, err := svc.Read(context.Background(), testDID, "../other"); code(err) != CodeNotFound || p.calls != 2 {
		t.Fatalf("malformed id reached the provider: %v calls=%d", err, p.calls)
	}
}

func TestFailureCodeCarriesOnlyACode(t *testing.T) {
	for raw, want := range map[string]string{"CARD_DECLINED": "CARD_DECLINED", "Your card ending 4242 was declined": ""} {
		svc, _ := fixture(t, func(w http.ResponseWriter, _ *http.Request) {
			_ = json.NewEncoder(w).Encode(map[string]any{"session": providerSessionJSON(map[string]any{"status": "rejected", "failureCode": raw})})
		})
		session, err := svc.Read(context.Background(), testDID, testSession)
		got := ""
		if session.FailureCode != nil {
			got = *session.FailureCode
		}
		if err != nil || got != want {
			t.Fatalf("%q: got %q err %v", raw, got, err)
		}
	}
}

func code(err error) string {
	var failure *Error
	if errors.As(err, &failure) {
		return failure.Code
	}
	return ""
}

func TestProviderRefusalsBecomeFixedCodes(t *testing.T) {
	for _, tc := range []struct {
		status int
		code   string
		want   string
	}{
		{403, "CARD_ONRAMP_OFF", CodeOff},
		{403, "CARD_ONRAMP_TENANT_WALLETS_OFF", CodeOff},
		{400, "CARD_ONRAMP_PAIR_UNAVAILABLE", CodePairUnavailable},
		{400, "CARD_ONRAMP_PAIR_NOT_SOLD_IN_CURRENCY", CodePairUnavailable},
		{403, "CARD_ONRAMP_CUSTOMER_UNSUPPORTED", CodeCustomerUnsupported},
		{400, "CARD_ONRAMP_CUSTOMER_IP_INVALID", CodeCustomerIP},
		{400, "RETURN_URL_NOT_ALLOWED", CodeReturnURL},
		{400, "CARD_ONRAMP_CUSTOMER_ID_INVALID", CodeUnavailable},
		{401, "", CodeSignature},
		{401, "RETURN_URL_NOT_ALLOWED", CodeReturnURL},
		{404, "CARD_ONRAMP_SESSION_NOT_FOUND", CodeNotFound},
		{409, "IDEMPOTENCY_KEY_REUSED", CodeConflict},
		{429, "", CodeBusy},
		{500, "", CodeProvider},
		{400, "lower case is not a code", CodeProvider},
	} {
		t.Run(tc.code+strconv.Itoa(tc.status), func(t *testing.T) {
			svc, _ := fixture(t, func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(tc.status)
				_ = json.NewEncoder(w).Encode(map[string]any{"message": "provider text with secret-detail", "details": map[string]any{"code": tc.code}})
			})
			_, err := svc.Open(context.Background(), testDID, testWallet, "203.0.113.7", "usd", "order-1")
			if code(err) != tc.want || strings.Contains(err.Error(), "secret-detail") || strings.Contains(err.Error(), "lower case") {
				t.Fatalf("err %v, want %s", err, tc.want)
			}
		})
	}
}

func TestUnexpectedSessionsFailClosed(t *testing.T) {
	for name, tc := range map[string]struct {
		overrides map[string]any
		link      string
	}{
		"other player":   {map[string]any{"customer": map[string]any{"externalId": "did:privy:other"}}, testLink},
		"other wallet":   {map[string]any{"destination": map[string]any{"address": "0x000000000000000000000000000000000000dEaD"}}, testLink},
		"live session":   {map[string]any{"environment": "production"}, testLink},
		"aurea wallet":   {map[string]any{"destination": map[string]any{"kind": "aurea_wallet", "address": testWallet}}, testLink},
		"other pair":     {map[string]any{"pair": map[string]any{"name": "eth/base"}}, testLink},
		"foreign link":   {nil, "https://evil.example/v1/ramp/card/hosted#UF5gTU_QTII1iZrx9S6LoMtntQydBcASR6xG8AzhE90"},
		"malformed id":   {map[string]any{"id": "cos_test000001"}, testLink},
		"strange status": {map[string]any{"status": "<script>"}, testLink},
	} {
		t.Run(name, func(t *testing.T) {
			svc, _ := fixture(t, created(tc.overrides, tc.link))
			if _, err := svc.Open(context.Background(), testDID, testWallet, "203.0.113.7", "usd", "order-1"); code(err) != CodeProvider {
				t.Fatalf("err %v", err)
			}
		})
	}
}

func TestRedirectsAreNotFollowed(t *testing.T) {
	svc, p := fixture(t, func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/elsewhere", http.StatusFound)
	})
	if _, err := svc.Read(context.Background(), testDID, testSession); code(err) != CodeProvider || p.calls != 1 {
		t.Fatalf("err %v calls %d", err, p.calls)
	}
}

func TestExternalIDIsStableAndValid(t *testing.T) {
	if ExternalID(testDID) != testDID {
		t.Fatal("a Privy DID must be used as it is")
	}
	for _, did := range []string{strings.Repeat("a", 101), "did:privy:has space", "did/with/slash"} {
		id := ExternalID(did)
		if id != ExternalID(did) || !externalIDPattern.MatchString(id) || !strings.HasPrefix(id, "sha256:") {
			t.Fatalf("%q -> %q", did, id)
		}
	}
}

func TestNewRefusesIncompleteOptions(t *testing.T) {
	for _, options := range []Options{
		{TenantAPIKey: testKey, TenantAPISecret: testSecret},
		{TenantAPIKey: "short", TenantAPISecret: testSecret, ReturnURL: "https://league.fun/wallet"},
		{TenantAPIKey: testKey, TenantAPISecret: "short", ReturnURL: "https://league.fun/wallet"},
	} {
		if _, err := New(options); err == nil {
			t.Fatalf("accepted %+v", options)
		}
	}
}

func solanaSession() map[string]any {
	return map[string]any{
		"pair":        map[string]any{"name": "usdc/solana", "currency": "usdc", "network": "solana", "family": "solana"},
		"destination": map[string]any{"kind": "tenant_wallet", "address": testSolana},
	}
}

func TestOpenSellsTheSolanaPairToASolanaWallet(t *testing.T) {
	svc, provider := fixture(t, created(solanaSession(), testLink))
	purchase, err := svc.Open(context.Background(), testDID, testSolana, "203.0.113.7", "usd", "order-1")
	if err != nil {
		t.Fatal(err)
	}
	if body := provider.bodies[0]; body["pair"] != "usdc/solana" || body["address"] != testSolana {
		t.Fatalf("body %v", body)
	}
	if purchase.Session.Address != testSolana {
		t.Fatalf("session %+v", purchase.Session)
	}
}

// Base58 is case-sensitive, so an address in another case is another wallet.
// A Base pair for a Solana wallet would deliver on the wrong chain.
func TestUnexpectedSolanaSessionsFailClosed(t *testing.T) {
	base := map[string]any{"name": "usdc/base"}
	for name, overrides := range map[string]map[string]any{
		"other case":  {"destination": map[string]any{"kind": "tenant_wallet", "address": strings.ToLower(testSolana)}},
		"base pair":   {"pair": base},
		"base wallet": {"destination": map[string]any{"kind": "tenant_wallet", "address": testWallet}},
		"not base58":  {"destination": map[string]any{"kind": "tenant_wallet", "address": "0OIl" + testSolana[4:]}},
	} {
		t.Run(name, func(t *testing.T) {
			session := solanaSession()
			for key, value := range overrides {
				session[key] = value
			}
			svc, _ := fixture(t, created(session, testLink))
			if _, err := svc.Open(context.Background(), testDID, testSolana, "203.0.113.7", "usd", "order-1"); code(err) != CodeProvider {
				t.Fatalf("err %v", err)
			}
		})
	}
}

func TestReadAcceptsASolanaSession(t *testing.T) {
	svc, _ := fixture(t, func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"session": providerSessionJSON(solanaSession())})
	})
	session, err := svc.Read(context.Background(), testDID, testSession)
	if err != nil || session.Address != testSolana {
		t.Fatalf("session %+v err %v", session, err)
	}
}

func TestOpenRefusesSolanaWhileItIsOff(t *testing.T) {
	svc, provider := fixture(t, created(solanaSession(), testLink))
	svc.options.SolanaEnabled = false
	if _, err := svc.Open(context.Background(), testDID, testSolana, "203.0.113.7", "usd", "order-1"); code(err) != CodePairUnavailable {
		t.Fatalf("err %v", err)
	}
	if provider.calls != 0 {
		t.Fatalf("%d provider calls", provider.calls)
	}
}
