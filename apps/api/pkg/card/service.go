// Package card opens Aurea card purchases that deliver USDC on Base or Solana
// to a player's own wallet. Only this server talks to Aurea: the routes are signed
// with the tenant secret, and Aurea does not open CORS to other origins
// (docs/DECISIONS.md, 2026-10-06).
package card

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/errtrack"
)

const (
	pairBase   = "usdc/base"
	pairSolana = "usdc/solana"
)

type Options struct {
	Enabled, IsTestnet bool
	// SolanaEnabled also opens purchases for Solana wallets. A purchase already
	// open stays readable without it.
	SolanaEnabled                 bool
	TenantAPIKey, TenantAPISecret string
	// ReturnURL is server-owned: Aurea accepts only registered URLs, and it is
	// part of the idempotency comparison, so a value that drifts turns a retry into a 409.
	ReturnURL string
	// ClientIPHeader names the header that carries the player's public IP.
	// Empty uses the socket peer. Set it only when the origin accepts traffic
	// from the proxy that writes this header and from nothing else.
	ClientIPHeader string
}

type Service struct {
	client  *client
	options Options
}

type Amounts struct {
	SourceCurrency    *string `json:"sourceCurrency"`
	SourceAmount      *string `json:"sourceAmount"`
	DestinationAmount *string `json:"destinationAmount"`
}

// Session is what the browser may see of a purchase.
type Session struct {
	ID            string  `json:"id"`
	Environment   string  `json:"environment"`
	Status        string  `json:"status"`
	Address       string  `json:"address"`
	Amounts       Amounts `json:"amounts"`
	TransactionID *string `json:"transactionId"`
	FailureCode   *string `json:"failureCode"`
}

// Widget mounts the payment provider's widget. Aurea's guide hands both values
// to the browser; the client secret exposes the wallet address, so it never
// goes into a URL or a log (docs/DECISIONS.md, 2026-10-07).
type Widget struct {
	ClientSecret   string `json:"clientSecret"`
	PublishableKey string `json:"publishableKey"`
}

type Purchase struct {
	Session   Session `json:"session"`
	HostedURL string  `json:"hostedUrl"`
	// Nil when the provider's widget opens only in Aurea's hosted page.
	Widget *Widget `json:"widget"`
}

func New(options Options) (*Service, error) {
	if len(options.TenantAPIKey) < 32 || len(options.TenantAPISecret) < errtrack.MinSecretLength || options.ReturnURL == "" {
		return nil, errors.New("card: tenant key, tenant secret and return URL are required")
	}
	return &Service{options: options, client: &client{
		baseURL: "https://api.aureahub.com", apiKey: options.TenantAPIKey, secret: options.TenantAPISecret,
		used: map[string]int64{},
		http: &http.Client{Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }},
	}}, nil
}

func (s *Service) ClientIPHeader() string { return s.options.ClientIPHeader }

func (s *Service) SolanaEnabled() bool { return s.options.SolanaEnabled }

var externalIDPattern = regexp.MustCompile(`^[A-Za-z0-9._:@-]{1,100}$`)

// ExternalID names the player at Aurea. A Privy DID fits Aurea's charset as it
// is; anything else is hashed so the id stays stable and valid.
func ExternalID(did string) string {
	if externalIDPattern.MatchString(did) {
		return did
	}
	sum := sha256.Sum256([]byte(did))
	return "sha256:" + hex.EncodeToString(sum[:])
}

type openRequest struct {
	Pair           string `json:"pair"`
	SourceCurrency string `json:"sourceCurrency"`
	// Aurea leaves customerIp out of the idempotency comparison, so a retry
	// from another network still matches (guide "Card Onramp for Your Own
	// Wallets", "Idempotency").
	CustomerIP string `json:"customerIp"`
	IsTestnet  bool   `json:"isTestnet"`
	Address    string `json:"address"`
	ReturnURL  string `json:"returnUrl"`
	Locale     string `json:"locale"`
	Theme      string `json:"theme"`
}

// Open names the wallet on every purchase rather than attesting a default
// wallet: a wallet is a session attribute, not the player's identity.
func (s *Service) Open(ctx context.Context, did, address, customerIP, sourceCurrency, idempotencyKey string) (Purchase, error) {
	if sourceCurrency != "eur" && sourceCurrency != "usd" {
		return Purchase{}, providerFailure("currency")
	}
	if pairFor(address) == pairSolana && !s.SolanaEnabled() {
		return Purchase{}, &Error{Code: CodePairUnavailable, Reason: "solana_off"}
	}
	externalID := ExternalID(did)
	res, err := s.open(ctx, externalID, address, customerIP, sourceCurrency, idempotencyKey)
	// The currency follows the request's country, so a replay from another
	// country differs from the request Aurea holds for this key. The other
	// currency is the only field that can differ, so it finds that request.
	var refused *Error
	if errors.As(err, &refused) && refused.Reason == "IDEMPOTENCY_KEY_REUSED" {
		res, err = s.open(ctx, externalID, address, customerIP, otherCurrency(sourceCurrency), idempotencyKey)
	}
	if err != nil {
		return Purchase{}, err
	}
	var answer struct {
		Session    providerSession `json:"session"`
		HostedLink struct {
			URL       string    `json:"url"`
			ExpiresAt time.Time `json:"expiresAt"`
		} `json:"hostedLink"`
		ClientSecret   *string `json:"clientSecret"`
		PublishableKey *string `json:"publishableKey"`
	}
	if json.Unmarshal(res.body, &answer) != nil {
		return Purchase{}, providerFailure("decode")
	}
	session, err := s.session(answer.Session, externalID)
	if err != nil {
		return Purchase{}, err
	}
	if !sameAddress(session.Address, address) {
		return Purchase{}, providerFailure("address")
	}
	if !hostedURLPattern.MatchString(answer.HostedLink.URL) || !answer.HostedLink.ExpiresAt.After(time.Now()) {
		return Purchase{}, providerFailure("hosted_link")
	}
	widget, err := s.widget(answer.ClientSecret, answer.PublishableKey)
	if err != nil {
		return Purchase{}, err
	}
	return Purchase{Session: session, HostedURL: answer.HostedLink.URL, Widget: widget}, nil
}

// widget refuses a pair with one half missing, and a key from the other
// environment, which would mount a live widget on test or a test one on prod.
func (s *Service) widget(clientSecret, publishableKey *string) (*Widget, error) {
	if clientSecret == nil && publishableKey == nil {
		return nil, nil
	}
	prefix := "pk_live_"
	if s.options.IsTestnet {
		prefix = "pk_test_"
	}
	if clientSecret == nil || publishableKey == nil || !clientSecretPattern.MatchString(*clientSecret) ||
		!strings.HasPrefix(*publishableKey, prefix) || !publishableKeyPattern.MatchString(*publishableKey) {
		return nil, providerFailure("widget")
	}
	return &Widget{ClientSecret: *clientSecret, PublishableKey: *publishableKey}, nil
}

func (s *Service) open(ctx context.Context, externalID, address, customerIP, sourceCurrency, idempotencyKey string) (response, error) {
	body, err := json.Marshal(openRequest{Pair: pairFor(address), SourceCurrency: sourceCurrency, CustomerIP: customerIP, IsTestnet: s.options.IsTestnet, Address: address, ReturnURL: s.options.ReturnURL, Locale: "en", Theme: "dark"})
	if err != nil {
		return response{}, providerFailure("encode")
	}
	res, err := s.client.do(ctx, http.MethodPost, "/v1/ramp/card/customers/"+externalID+"/sessions", body, http.Header{"Idempotency-Key": {idempotencyKey}})
	if err != nil {
		return response{}, err
	}
	if res.status != http.StatusOK && res.status != http.StatusCreated {
		return response{}, refusal(res)
	}
	return res, nil
}

// Read is scoped to the player's externalId, so Aurea answers 404 for a
// session that belongs to someone else.
func (s *Service) Read(ctx context.Context, did, sessionID string) (Session, error) {
	sessionID = strings.ToLower(sessionID)
	if !sessionIDPattern.MatchString(sessionID) {
		return Session{}, &Error{Code: CodeNotFound, Reason: "session_id"}
	}
	externalID := ExternalID(did)
	res, err := s.client.do(ctx, http.MethodGet, "/v1/ramp/card/customers/"+externalID+"/sessions/"+sessionID, nil, nil)
	if err != nil {
		return Session{}, err
	}
	if res.status != http.StatusOK {
		return Session{}, refusal(res)
	}
	var answer struct {
		Session providerSession `json:"session"`
	}
	if json.Unmarshal(res.body, &answer) != nil {
		return Session{}, providerFailure("decode")
	}
	session, err := s.session(answer.Session, externalID)
	if err != nil {
		return Session{}, err
	}
	if session.ID != sessionID {
		return Session{}, providerFailure("session_id")
	}
	return session, nil
}

var (
	sessionIDPattern = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	hostedURLPattern = regexp.MustCompile(`^https://api\.aureahub\.com/v1/ramp/card/hosted#[A-Za-z0-9_-]{20,}$`)
	statusPattern    = regexp.MustCompile(`^[a-z_]{1,64}$`)
	// The payment provider's onramp session secret and publishable key.
	clientSecretPattern   = regexp.MustCompile(`^cos_[A-Za-z0-9_-]{1,128}_secret_[A-Za-z0-9_-]{1,128}$`)
	publishableKeyPattern = regexp.MustCompile(`^pk_(test|live)_[A-Za-z0-9]{1,200}$`)
	addressPattern        = regexp.MustCompile(`^0x[0-9a-fA-F]{40}$`)
	solanaAddressPattern  = regexp.MustCompile(`^[1-9A-HJ-NP-Za-km-z]{32,44}$`)
)

// pairFor sells the pair of the wallet's own chain: a league's money stays on
// its chain, so a purchase for a Solana wallet must not deliver on Base.
func pairFor(address string) string {
	if addressPattern.MatchString(address) {
		return pairBase
	}
	return pairSolana
}

// sameAddress ignores case on an EVM address only: base58 is case-sensitive.
func sameAddress(a, b string) bool {
	if addressPattern.MatchString(a) {
		return strings.EqualFold(a, b)
	}
	return a == b
}

type providerSession struct {
	ID          string `json:"id"`
	Environment string `json:"environment"`
	Status      string `json:"status"`
	Pair        struct {
		Name string `json:"name"`
	} `json:"pair"`
	Destination struct {
		Kind    string `json:"kind"`
		Address string `json:"address"`
	} `json:"destination"`
	Customer struct {
		ExternalID string `json:"externalId"`
	} `json:"customer"`
	Amounts       Amounts `json:"amounts"`
	TransactionID *string `json:"transactionId"`
	FailureCode   *string `json:"failureCode"`
}

func (s *Service) session(p providerSession, externalID string) (Session, error) {
	environment := "production"
	if s.options.IsTestnet {
		environment = "sandbox"
	}
	if !sessionIDPattern.MatchString(p.ID) || p.Environment != environment || !statusPattern.MatchString(p.Status) ||
		p.Pair.Name != pairFor(p.Destination.Address) || p.Customer.ExternalID != externalID || p.Destination.Kind != "tenant_wallet" ||
		(!addressPattern.MatchString(p.Destination.Address) && !solanaAddressPattern.MatchString(p.Destination.Address)) {
		return Session{}, providerFailure("session")
	}
	// Only a code reaches the browser, never provider text.
	if p.FailureCode != nil && !providerCode.MatchString(*p.FailureCode) {
		p.FailureCode = nil
	}
	return Session{ID: p.ID, Environment: p.Environment, Status: p.Status, Address: p.Destination.Address, Amounts: p.Amounts, TransactionID: p.TransactionID, FailureCode: p.FailureCode}, nil
}
