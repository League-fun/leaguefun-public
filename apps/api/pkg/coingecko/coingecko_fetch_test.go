package coingecko

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// stubTransport serves canned responses / errors in sequence and records the
// "ids" query parameter of every request it sees, so tests can assert both the
// retry behavior and how a batch was paged.
type stubTransport struct {
	mu       sync.Mutex
	calls    []string // the ids param of each request, in order
	reqs     []*http.Request
	respond  func(attempt int) (*http.Response, error)
	attempts int
}

func (s *stubTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	s.mu.Lock()
	n := s.attempts
	s.attempts++
	s.calls = append(s.calls, req.URL.Query().Get("ids"))
	s.reqs = append(s.reqs, req)
	s.mu.Unlock()
	return s.respond(n)
}

// firstReq returns the first request the stub saw, or nil.
func (s *stubTransport) firstReq() *http.Request {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.reqs) == 0 {
		return nil
	}
	return s.reqs[0]
}

func (s *stubTransport) callCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.attempts
}

func (s *stubTransport) idsSeen() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.calls...)
}

// newJSONResponse builds a 200 response carrying the given coins.
func newJSONResponse(coins []Coin) *http.Response {
	body, _ := json.Marshal(coins)
	return &http.Response{
		StatusCode: http.StatusOK,
		Body:       io_nopCloser(string(body)),
		Header:     http.Header{"Content-Type": []string{"application/json"}},
	}
}

func io_nopCloser(s string) *nopCloser { return &nopCloser{Reader: strings.NewReader(s)} }

type nopCloser struct{ *strings.Reader }

func (nopCloser) Close() error { return nil }

// withStub swaps the package httpClient's transport and shrinks the retry
// backoff for the duration of the test.
func withStub(t *testing.T, s *stubTransport) {
	t.Helper()
	origClient := httpClient
	origWait := transportRetryWait
	origRateWait := rateLimitDefaultWait
	httpClient = &http.Client{Transport: s, Timeout: httpTimeout}
	transportRetryWait = time.Millisecond
	rateLimitDefaultWait = time.Millisecond
	t.Cleanup(func() {
		httpClient = origClient
		transportRetryWait = origWait
		rateLimitDefaultWait = origRateWait
	})
}

func TestFetchCoinsRetriesTransportErrorThenSucceeds(t *testing.T) {
	want := []Coin{{Id: "bitcoin", Symbol: "btc", Market_cap: 1}}
	stub := &stubTransport{
		respond: func(attempt int) (*http.Response, error) {
			if attempt == 0 {
				// Mirrors the production failure: a stalled connection surfacing
				// as a context-deadline error from http.Client.Do.
				return nil, errors.New("context deadline exceeded (Client.Timeout exceeded while awaiting headers)")
			}
			return newJSONResponse(want), nil
		},
	}
	withStub(t, stub)

	c := &Client{apiKey: "test"}
	q := url.Values{}
	q.Add("ids", "bitcoin")
	got, err := c.fetchCoins(q)
	if err != nil {
		t.Fatalf("expected the transient timeout to be retried, got error: %v", err)
	}
	if len(got) != 1 || got[0].Id != "bitcoin" {
		t.Fatalf("unexpected coins: %+v", got)
	}
	if stub.callCount() != 2 {
		t.Errorf("expected 2 attempts (1 failure + 1 success), got %d", stub.callCount())
	}
}

func TestFetchCoinsGivesUpAfterTransportRetryBudget(t *testing.T) {
	stub := &stubTransport{
		respond: func(int) (*http.Response, error) {
			return nil, errors.New("context deadline exceeded")
		},
	}
	withStub(t, stub)

	c := &Client{apiKey: "test"}
	q := url.Values{}
	q.Add("ids", "bitcoin")
	_, err := c.fetchCoins(q)
	if err == nil {
		t.Fatal("expected an error once the retry budget was exhausted")
	}
	// Budget is bounded: initial attempt + maxTransportRetries, never a hot loop.
	wantCalls := maxTransportRetries + 1
	if stub.callCount() != wantCalls {
		t.Errorf("expected %d attempts, got %d", wantCalls, stub.callCount())
	}
	if !strings.Contains(err.Error(), "after") {
		t.Errorf("error should report the attempt count, got: %v", err)
	}
}

func TestFetchCoinsRateLimitBudgetIsSeparateFromTransportBudget(t *testing.T) {
	// One transport error followed by 429s must still get the full 429 budget —
	// the two failure modes must not share a counter.
	stub := &stubTransport{
		respond: func(attempt int) (*http.Response, error) {
			if attempt == 0 {
				return nil, errors.New("context deadline exceeded")
			}
			return &http.Response{
				StatusCode: http.StatusTooManyRequests,
				Body:       io_nopCloser(""),
				Header:     http.Header{"Retry-After": []string{"0"}},
			}, nil
		},
	}
	withStub(t, stub)

	c := &Client{apiKey: "test"}
	q := url.Values{}
	q.Add("ids", "bitcoin")
	_, err := c.fetchCoins(q)
	if err == nil {
		t.Fatal("expected a rate-limit error")
	}
	// 1 transport failure + (maxRateLimitRetries + 1) rate-limited attempts.
	wantCalls := 1 + maxRateLimitRetries + 1
	if stub.callCount() != wantCalls {
		t.Errorf("expected %d attempts (transport budget must not consume the 429 budget), got %d",
			wantCalls, stub.callCount())
	}
}

func TestGetCoinsByIDsPagesBelowCoinGeckoLimit(t *testing.T) {
	// Paging at exactly 250 makes a ~200-coin league one oversized request
	// that times out. Pages must be coinsPageSize.
	const total = 120
	ids := make([]models.CoinID, 0, total)
	for i := 0; i < total; i++ {
		ids = append(ids, models.CoinID(fmt.Sprintf("coin-%d", i)))
	}

	stub := &stubTransport{
		respond: func(int) (*http.Response, error) {
			return newJSONResponse([]Coin{{Id: "bitcoin", Symbol: "btc"}}), nil
		},
	}
	withStub(t, stub)

	c := &Client{apiKey: "test"}
	if _, err := c.GetCoinsByIDs(ids); err != nil {
		t.Fatalf("GetCoinsByIDs: %v", err)
	}

	wantPages := (total + coinsPageSize - 1) / coinsPageSize
	if stub.callCount() != wantPages {
		t.Errorf("expected %d pages for %d ids at page size %d, got %d requests",
			wantPages, total, coinsPageSize, stub.callCount())
	}

	// No page may exceed coinsPageSize, and every id must appear exactly once.
	seen := map[string]int{}
	for _, idsParam := range stub.idsSeen() {
		parts := strings.Split(idsParam, ",")
		if len(parts) > coinsPageSize {
			t.Errorf("page carried %d ids, exceeding coinsPageSize=%d", len(parts), coinsPageSize)
		}
		for _, p := range parts {
			seen[p]++
		}
	}
	if len(seen) != total {
		t.Errorf("expected %d distinct ids across pages, got %d", total, len(seen))
	}
	for id, n := range seen {
		if n != 1 {
			t.Errorf("id %s appeared %d times across pages, want exactly 1", id, n)
		}
	}
}

// --- empty top-N guard -------------------------------------------------------

// TestGetTopCoinIDsEmptyIsAnError: CoinGecko answering 200 OK with zero coins
// must surface as ErrEmptyTopCoins, not a nil-error empty slice. A caller that
// trusts (nil, nil) persists supported_coins = {} and mints a league whose
// join-time coin check rejects every coin — created 201, permanently
// unjoinable.
func TestGetTopCoinIDsEmptyIsAnError(t *testing.T) {
	stub := &stubTransport{
		respond: func(int) (*http.Response, error) {
			return newJSONResponse([]Coin{}), nil
		},
	}
	withStub(t, stub)

	c := NewClient("test", PlanDemo)
	got, err := c.GetTopCoinIDs(200)
	if !errors.Is(err, ErrEmptyTopCoins) {
		t.Fatalf("err = %v, want ErrEmptyTopCoins (got %d coins)", err, len(got))
	}
}

// TestGetTopCoinIDsCachedNeverCachesEmpty: the cached variant must not memoize
// the degraded answer — after one empty response, a later good response must
// come back (the empty result was an error, so nothing was stored under the
// TTL and the next call re-fetches).
func TestGetTopCoinIDsCachedNeverCachesEmpty(t *testing.T) {
	// The wire shape stays the full CoinGecko quote; the client returns ids only
	// (the top-coins path is membership metadata, never a price source).
	fresh := []Coin{{Id: "bitcoin", Symbol: "btc", Market_cap: 1}}
	stub := &stubTransport{
		respond: func(attempt int) (*http.Response, error) {
			if attempt == 0 {
				return newJSONResponse([]Coin{}), nil
			}
			return newJSONResponse(fresh), nil
		},
	}
	withStub(t, stub)

	c := NewClient("test", PlanDemo)
	if _, err := c.GetTopCoinIDsCached(200); !errors.Is(err, ErrEmptyTopCoins) {
		t.Fatalf("first call: err = %v, want ErrEmptyTopCoins", err)
	}
	got, err := c.GetTopCoinIDsCached(200)
	if err != nil {
		t.Fatalf("second call: unexpected error %v — the empty answer was cached", err)
	}
	if len(got) != 1 || got[0] != "bitcoin" {
		t.Fatalf("second call: got %+v, want the fresh top-id list", got)
	}
}
