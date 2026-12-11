package coingecko

import (
	"net/http"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// TestNewClientDefaultsToPlanHost pins the production path: with no override,
// each tier keeps its own host AND its own key header. This is the pairing
// Client.baseURL's comment protects — a paid key on the public host (or the
// reverse) 400s every /coins/markets call, which blanks every coin symbol and
// kills price snapshots at once.
func TestNewClientDefaultsToPlanHost(t *testing.T) {
	cases := []struct {
		plan       Plan
		wantURL    string
		wantHeader string
	}{
		{PlanDemo, "https://api.coingecko.com/api/v3", "x-cg-demo-api-key"},
		{PlanPro, "https://pro-api.coingecko.com/api/v3", "x-cg-pro-api-key"},
	}
	for _, tc := range cases {
		t.Run(string(tc.plan), func(t *testing.T) {
			c := NewClient("key", tc.plan)
			if c.baseURL != tc.wantURL {
				t.Errorf("baseURL = %q, want %q", c.baseURL, tc.wantURL)
			}
			if c.keyHeader != tc.wantHeader {
				t.Errorf("keyHeader = %q, want %q", c.keyHeader, tc.wantHeader)
			}
		})
	}
}

// TestNewClientWithBaseURLEmptyOverrideIsProductionBehavior is the guarantee
// that matters for a live deploy: the override existing changes nothing unless
// it is set. An empty string must be byte-identical to NewClient.
func TestNewClientWithBaseURLEmptyOverrideIsProductionBehavior(t *testing.T) {
	for _, plan := range []Plan{PlanDemo, PlanPro} {
		plain := NewClient("key", plan)
		overridden := NewClientWithBaseURL("key", plan, "")
		if plain.baseURL != overridden.baseURL || plain.keyHeader != overridden.keyHeader {
			t.Errorf("plan %s: empty override changed the endpoint: (%q,%q) vs (%q,%q)",
				plan, plain.baseURL, plain.keyHeader, overridden.baseURL, overridden.keyHeader)
		}
	}
}

// TestNewClientWithBaseURLOverridesHostNotHeader covers the dev-stub path: the
// host is replaced, a trailing slash is tolerated (the value is hand-written
// in config.yaml), and the key header still comes from the Plan — overriding
// it too would reopen the tier-mismatch failure for no benefit, since a stub
// ignores the header anyway.
func TestNewClientWithBaseURLOverridesHostNotHeader(t *testing.T) {
	cases := []struct {
		name     string
		override string
		want     string
	}{
		{"plain", "http://127.0.0.1:8081/coingecko", "http://127.0.0.1:8081/coingecko"},
		{"trailing slash", "http://127.0.0.1:8081/coingecko/", "http://127.0.0.1:8081/coingecko"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			c := NewClientWithBaseURL("key", PlanDemo, tc.override)
			if c.baseURL != tc.want {
				t.Errorf("baseURL = %q, want %q", c.baseURL, tc.want)
			}
			if c.keyHeader != "x-cg-demo-api-key" {
				t.Errorf("keyHeader = %q, want the plan's header x-cg-demo-api-key", c.keyHeader)
			}
		})
	}
}

// TestOverriddenClientRequestsTheStubHost proves the override actually reaches
// the wire rather than merely sitting in the struct: a real fetch must go to
// the stub's /coins/markets, never to api.coingecko.com.
func TestOverriddenClientRequestsTheStubHost(t *testing.T) {
	stub := &stubTransport{
		respond: func(int) (*http.Response, error) {
			return newJSONResponse([]Coin{{Id: "bitcoin", Symbol: "btc", Market_cap: 1}}), nil
		},
	}
	withStub(t, stub)

	c := NewClientWithBaseURL("key", PlanDemo, "http://127.0.0.1:8081/coingecko")
	if _, err := c.GetCoinsByIDs([]models.CoinID{"bitcoin"}); err != nil {
		t.Fatalf("GetCoinsByIDs: %v", err)
	}

	req := stub.firstReq()
	if req == nil {
		t.Fatal("no request was made")
	}
	if got, want := req.URL.String(), "http://127.0.0.1:8081/coingecko/coins/markets?ids=bitcoin&per_page=1&vs_currency=usd"; got != want {
		t.Errorf("request URL = %q, want %q", got, want)
	}
}
