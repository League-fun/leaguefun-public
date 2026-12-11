package coingecko

import (
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// timeFarFuture is an expiry no test run can reach, for pre-warming the cache.
func timeFarFuture() time.Time { return time.Now().Add(time.Hour) }

// The coin-META path: ticker symbol and logo URL, the two things a display
// surface needs about a coin's identity. Both are served to the frontend as
// `supported_coins[].symbol` / `.image`, and both degrade to "" rather than
// failing a league response — which is why the empty-on-failure behavior is
// tested as carefully as the happy path.

const btcLogo = "https://coin-images.coingecko.com/coins/images/1/large/bitcoin.png"

// TestFetchCoinsDecodesTheImageURL: the field has to be on the struct, or the
// logo is dropped at the JSON boundary and every downstream test still passes
// against an empty string.
func TestFetchCoinsDecodesTheImageURL(t *testing.T) {
	stub := &stubTransport{
		respond: func(int) (*http.Response, error) {
			// Written as raw JSON rather than through newJSONResponse: this test's
			// subject is the decode, so marshalling our own struct would prove
			// only that it round-trips itself.
			return &http.Response{
				StatusCode: http.StatusOK,
				Body: io_nopCloser(`[{"id":"bitcoin","symbol":"btc",` +
					`"image":"` + btcLogo + `","current_price":64000,"market_cap":1}]`),
				Header: http.Header{"Content-Type": []string{"application/json"}},
			}, nil
		},
	}
	withStub(t, stub)

	coins, err := (&Client{apiKey: "test"}).GetCoinsByIDs([]models.CoinID{"bitcoin"})
	if err != nil {
		t.Fatalf("GetCoinsByIDs: %v", err)
	}
	if len(coins) != 1 {
		t.Fatalf("got %d coins, want 1", len(coins))
	}
	if coins[0].Image != btcLogo {
		t.Errorf("Image = %q, want %q", coins[0].Image, btcLogo)
	}
}

// TestGetCoinMetaCachedReturnsSymbolAndImage is the contract
// enrichSupportedCoins depends on.
func TestGetCoinMetaCachedReturnsSymbolAndImage(t *testing.T) {
	stub := &stubTransport{
		respond: func(int) (*http.Response, error) {
			return newJSONResponse([]Coin{
				{Id: "bitcoin", Symbol: "btc", Image: btcLogo, Market_cap: 2},
				// A coin CoinGecko knows but has no artwork for: the symbol is
				// usable, the logo is not, and the frontend falls back per-field.
				{Id: "pons", Symbol: "pons", Image: "", Market_cap: 1},
			}), nil
		},
	}
	withStub(t, stub)

	meta, err := NewClient("test", PlanDemo).
		GetCoinMetaCached([]models.CoinID{"bitcoin", "pons"})
	if err != nil {
		t.Fatalf("GetCoinMetaCached: %v", err)
	}
	if meta["bitcoin"] != (CoinMeta{Symbol: "btc", Image: btcLogo}) {
		t.Errorf("bitcoin = %+v, want btc + the logo URL", meta["bitcoin"])
	}
	if meta["pons"] != (CoinMeta{Symbol: "pons", Image: ""}) {
		t.Errorf("pons = %+v, want the symbol with an empty image", meta["pons"])
	}
}

// TestGetCoinMetaCachedServesTheSecondCallFromCache: one round trip per coin
// per TTL. HandleGetLeagues primes this cache for every coin in every listed
// league precisely so the per-league enrichment below is free.
func TestGetCoinMetaCachedServesTheSecondCallFromCache(t *testing.T) {
	stub := &stubTransport{
		respond: func(int) (*http.Response, error) {
			return newJSONResponse([]Coin{
				{Id: "bitcoin", Symbol: "btc", Image: btcLogo, Market_cap: 1},
			}), nil
		},
	}
	withStub(t, stub)

	c := NewClient("test", PlanDemo)
	if _, err := c.GetCoinMetaCached([]models.CoinID{"bitcoin"}); err != nil {
		t.Fatalf("first call: %v", err)
	}
	meta, err := c.GetCoinMetaCached([]models.CoinID{"bitcoin"})
	if err != nil {
		t.Fatalf("second call: %v", err)
	}
	// The cached entry must carry the IMAGE too — a cache that stored only the
	// symbol would serve a blank logo for 24 hours after the first request, and
	// look correct on a cold process.
	if meta["bitcoin"].Image != btcLogo {
		t.Errorf("cached image = %q, want %q", meta["bitcoin"].Image, btcLogo)
	}
	if stub.callCount() != 1 {
		t.Errorf("made %d requests, want 1 — the second call must come from cache", stub.callCount())
	}
}

// TestGetCoinMetaCachedFetchesOnlyTheMissingIDs: a partially warm cache must
// not re-request what it already holds.
func TestGetCoinMetaCachedFetchesOnlyTheMissingIDs(t *testing.T) {
	stub := &stubTransport{
		respond: func(int) (*http.Response, error) {
			return newJSONResponse([]Coin{
				{Id: "ethereum", Symbol: "eth", Image: "https://x/eth.png", Market_cap: 1},
			}), nil
		},
	}
	withStub(t, stub)

	c := NewClient("test", PlanDemo)
	c.cache.coinMeta["bitcoin"] = coinMetaCacheEntry{
		meta:      CoinMeta{Symbol: "btc", Image: btcLogo},
		expiresAt: timeFarFuture(),
	}

	meta, err := c.GetCoinMetaCached([]models.CoinID{"bitcoin", "ethereum"})
	if err != nil {
		t.Fatalf("GetCoinMetaCached: %v", err)
	}
	if meta["bitcoin"].Image != btcLogo || meta["ethereum"].Symbol != "eth" {
		t.Errorf("meta = %+v, want the cached bitcoin plus a fetched ethereum", meta)
	}
	if ids := stub.idsSeen(); len(ids) != 1 || ids[0] != "ethereum" {
		t.Errorf("requested ids = %v, want only the missing one", ids)
	}
}

// TestGetCoinMetaCachedDegradesRatherThanFailing: on a CoinGecko failure the
// caller gets whatever the cache held PLUS the error, so a league response can
// still be served with the ids it already has. Discarding this error is what
// made a cold cache plus a slow CoinGecko look like a league-phase bug.
func TestGetCoinMetaCachedDegradesRatherThanFailing(t *testing.T) {
	stub := &stubTransport{
		respond: func(int) (*http.Response, error) {
			return nil, errors.New("context deadline exceeded")
		},
	}
	withStub(t, stub)

	c := NewClient("test", PlanDemo)
	c.cache.coinMeta["bitcoin"] = coinMetaCacheEntry{
		meta:      CoinMeta{Symbol: "btc", Image: btcLogo},
		expiresAt: timeFarFuture(),
	}

	meta, err := c.GetCoinMetaCached([]models.CoinID{"bitcoin", "ethereum"})
	if err == nil {
		t.Fatal("want a non-nil error so the handler can log the degradation")
	}
	if meta["bitcoin"].Symbol != "btc" {
		t.Errorf("the cached entry must still be returned, got %+v", meta)
	}
	if _, ok := meta["ethereum"]; ok {
		t.Error("an unresolved coin must be ABSENT, so the caller writes empty strings for it")
	}
}

// TestGetCoinMetaCachedEmptyInputMakesNoRequest guards the primer call in
// HandleGetLeagues: an empty league list must not produce a CoinGecko round
// trip.
func TestGetCoinMetaCachedEmptyInputMakesNoRequest(t *testing.T) {
	stub := &stubTransport{
		respond: func(int) (*http.Response, error) {
			return newJSONResponse(nil), nil
		},
	}
	withStub(t, stub)

	meta, err := NewClient("test", PlanDemo).GetCoinMetaCached(nil)
	if err != nil {
		t.Fatalf("GetCoinMetaCached(nil): %v", err)
	}
	if len(meta) != 0 {
		t.Errorf("meta = %+v, want empty", meta)
	}
	if stub.callCount() != 0 {
		t.Errorf("made %d requests for an empty id list, want 0", stub.callCount())
	}
}

// TestCoinMetaRequestsCarryTheTierHeader: the meta path funnels through
// fetchCoins like everything else, so it must present the plan's own key
// header. A demo key on the pro host (or vice versa) 400s, which blanks every
// symbol AND every logo at once.
func TestCoinMetaRequestsCarryTheTierHeader(t *testing.T) {
	stub := &stubTransport{
		respond: func(int) (*http.Response, error) {
			return newJSONResponse([]Coin{{Id: "bitcoin", Symbol: "btc"}}), nil
		},
	}
	withStub(t, stub)

	c := NewClient("CG-demo-key", PlanDemo)
	if _, err := c.GetCoinMetaCached([]models.CoinID{"bitcoin"}); err != nil {
		t.Fatalf("GetCoinMetaCached: %v", err)
	}
	req := stub.firstReq()
	if req == nil {
		t.Fatal("no request was made")
	}
	if got := req.Header.Get("x-cg-demo-api-key"); got != "CG-demo-key" {
		t.Errorf("demo key header = %q, want the configured key", got)
	}
	if !strings.HasSuffix(req.URL.Path, "/coins/markets") {
		t.Errorf("path = %q, want /coins/markets", req.URL.Path)
	}
}

// TestGetCoinMetaCachedCachesAnUnknownID: an id CoinGecko answers without, such
// as a renamed coin, must not cost a round trip on every lookup. GET /leagues
// enriches each league in turn, so an uncached miss is one request per league.
func TestGetCoinMetaCachedCachesAnUnknownID(t *testing.T) {
	stub := &stubTransport{
		respond: func(int) (*http.Response, error) {
			return newJSONResponse([]Coin{
				{Id: "bitcoin", Symbol: "btc", Image: btcLogo, Market_cap: 1},
			}), nil
		},
	}
	withStub(t, stub)

	c := NewClient("test", PlanDemo)
	for i := 0; i < 2; i++ {
		meta, err := c.GetCoinMetaCached([]models.CoinID{"bitcoin", "mantra-dao"})
		if err != nil {
			t.Fatalf("call %d: %v", i, err)
		}
		if _, ok := meta["mantra-dao"]; ok {
			t.Errorf("call %d: an unknown coin must be absent, got %+v", i, meta["mantra-dao"])
		}
	}
	if stub.callCount() != 1 {
		t.Errorf("made %d requests, want 1 — the unknown id must come from cache", stub.callCount())
	}
}

// TestGetCoinMetaCachedDoesNotCacheAFailure: only a successful answer marks an
// id unknown. A failed request must stay a miss, or a CoinGecko blip blanks the
// symbol until the entry expires.
func TestGetCoinMetaCachedDoesNotCacheAFailure(t *testing.T) {
	stub := &stubTransport{
		respond: func(n int) (*http.Response, error) {
			if n <= maxTransportRetries {
				return nil, errors.New("context deadline exceeded")
			}
			return newJSONResponse([]Coin{
				{Id: "bitcoin", Symbol: "btc", Image: btcLogo, Market_cap: 1},
			}), nil
		},
	}
	withStub(t, stub)

	c := NewClient("test", PlanDemo)
	if _, err := c.GetCoinMetaCached([]models.CoinID{"bitcoin"}); err == nil {
		t.Fatal("first call: want the transport error")
	}
	meta, err := c.GetCoinMetaCached([]models.CoinID{"bitcoin"})
	if err != nil {
		t.Fatalf("second call: %v", err)
	}
	if meta["bitcoin"].Symbol != "btc" {
		t.Errorf("second call must re-request and resolve, got %+v", meta)
	}
}

// TestGetCoinMetaCachedKeepsALiveEntryAnAnswerOmits: two lookups can miss the
// same coin together. If the first stores it and the second's answer omits it,
// the second must keep the stored entry rather than mark the coin unknown.
func TestGetCoinMetaCachedKeepsALiveEntryAnAnswerOmits(t *testing.T) {
	c := NewClient("test", PlanDemo)
	stub := &stubTransport{
		respond: func(int) (*http.Response, error) {
			// The concurrent lookup lands while this request is in flight.
			c.cache.coinMetaMu.Lock()
			c.cache.coinMeta["bitcoin"] = coinMetaCacheEntry{
				meta:      CoinMeta{Symbol: "btc", Image: btcLogo},
				expiresAt: timeFarFuture(),
			}
			c.cache.coinMetaMu.Unlock()
			return newJSONResponse(nil), nil
		},
	}
	withStub(t, stub)

	meta, err := c.GetCoinMetaCached([]models.CoinID{"bitcoin"})
	if err != nil {
		t.Fatalf("GetCoinMetaCached: %v", err)
	}
	if meta["bitcoin"].Symbol != "btc" {
		t.Errorf("meta = %+v, want the stored bitcoin entry", meta)
	}
	if entry := c.cache.coinMeta["bitcoin"]; entry.unknown {
		t.Error("the live entry was overwritten as unknown")
	}
}
