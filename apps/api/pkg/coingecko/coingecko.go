package coingecko

import (
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

type Coin struct {
	Id     models.CoinID `json:"id"`
	Symbol string        `json:"symbol"`
	// Image is CoinGecko's own logo URL for the coin, carried so the API can
	// hand the frontend a logo for a coin its curated local icon set has never
	// heard of (a new listing renders as a tinted ticker circle otherwise).
	// It is METADATA, not a price: it travels with Symbol through the coin-meta
	// cache below and never near the snapshot pipeline.
	Image         string  `json:"image"`
	Current_price float64 `json:"current_price"`
	Market_cap    float64 `json:"market_cap"`
}

// ValidationResult contains the result of coin ID validation
type ValidationResult struct {
	Valid    []string
	Invalid  []string
	AllValid bool
}

// topCoinsCacheEntry holds top-N membership as ids only: caching the full
// quotes would make this a second, 10-minute-stale price source.
type topCoinsCacheEntry struct {
	ids       []models.CoinID
	expiresAt time.Time
}

// CoinMeta is the non-price half of a /coins/markets row: everything a display
// surface needs about a coin's IDENTITY. Both fields are empty strings on a
// lookup failure — never absent, never null — so a caller has exactly one thing
// to check.
type CoinMeta struct {
	// Symbol is the lowercase ticker CoinGecko reports ("btc").
	Symbol string
	// Image is CoinGecko's logo URL.
	Image string
}

type coinMetaCacheEntry struct {
	meta CoinMeta
	// unknown marks an id CoinGecko answered without, such as a renamed or
	// delisted coin. Caching the miss stops every lookup from re-requesting it.
	unknown   bool
	expiresAt time.Time
}

type cache struct {
	topCoins     map[int]topCoinsCacheEntry
	topCoinsMu   sync.RWMutex
	validCoins   map[models.CoinID]time.Time // coinID -> expiry time
	validCoinsMu sync.RWMutex
	coinMeta     map[models.CoinID]coinMetaCacheEntry
	coinMetaMu   sync.RWMutex
}

const (
	topCoinsCacheTTL   = 10 * time.Minute
	validCoinsCacheTTL = 1 * time.Hour
	// coinMetaCacheTTL covers symbol AND logo URL. Symbols are effectively
	// immutable; a logo URL can in principle be re-issued, and a day-stale one
	// costs a broken image that the frontend already falls back from — so the
	// two share one entry and one TTL rather than growing a second cache with
	// its own eviction to reason about.
	coinMetaCacheTTL = 24 * time.Hour
	// unknownCoinMetaCacheTTL is shorter so an id that CoinGecko lists again
	// recovers within the hour.
	unknownCoinMetaCacheTTL = 1 * time.Hour

	// httpTimeout bounds every CoinGecko request so a stalled connection cannot
	// wedge the snapshot cron or an API goroutine forever. With pages capped at
	// coinsPageSize only a genuinely stalled connection reaches it; a timeout
	// here aborts the snapshot tick and, via GetCoinMetaCached, blanks every coin
	// symbol.
	httpTimeout = 30 * time.Second
	// coinsPageSize caps how many ids go into one /coins/markets request.
	// CoinGecko allows 250, but a 200-id page is slow enough to time out and
	// takes the whole batch with it; smaller pages stay inside httpTimeout and
	// let one slow page retry alone.
	coinsPageSize = 50
	// rate-limit (429) retry policy.
	maxRateLimitRetries = 2
	maxRetryAfter       = 5 * time.Second
	// Transport-error retry policy. A 429 is a deliberate server verdict; a
	// timeout or reset connection is usually transient, so it gets its own
	// budget with a fixed backoff instead of failing the caller on first error.
	maxTransportRetries = 2
)

// Retry backoffs. Vars rather than consts purely so retry tests don't sleep.
var (
	// transportRetryWait is the fixed backoff between transport-error retries.
	transportRetryWait = 2 * time.Second
	// rateLimitDefaultWait is the 429 backoff used when the response carries no
	// usable Retry-After header.
	rateLimitDefaultWait = 2 * time.Second
)

// httpClient is shared across CoinGecko calls and carries a timeout — unlike
// http.DefaultClient, which has none.
var httpClient = &http.Client{Timeout: httpTimeout}

// retryAfter parses the Retry-After header (delta-seconds form) and returns a
// bounded delay, defaulting to 2s when absent/unparseable.
func retryAfter(res *http.Response) time.Duration {
	d := rateLimitDefaultWait
	if v := res.Header.Get("Retry-After"); v != "" {
		if secs, err := strconv.Atoi(strings.TrimSpace(v)); err == nil && secs > 0 {
			d = time.Duration(secs) * time.Second
		}
	}
	if d > maxRetryAfter {
		d = maxRetryAfter
	}
	return d
}

// Plan selects which CoinGecko API tier the client talks to. The tiers are
// NOT interchangeable: a key is bound to one host AND one auth header, and
// presenting it to the other tier fails (verified against the live API — a
// paid key on the public host and a demo key on the pro host both return
// 400/401, never data). Worse, both key kinds are "CG-"-prefixed and the same
// length, so the tier cannot be sniffed from the credential — it has to be
// configured, which is what config.yaml's `coingecko.plan` is for.
//
// Getting this pairing wrong is expensive rather than obvious: every
// /coins/markets call 400s, which blanks every coin symbol via
// GetCoinMetaCached and simultaneously kills price snapshots — the same
// user-visible failure described on httpTimeout above. Hence the mapping
// lives here as one indivisible host+header pair rather than as two
// separately-configured strings.
type Plan string

const (
	PlanDemo Plan = "demo"
	PlanPro  Plan = "pro"
)

// endpoint returns the base URL and API-key header name for the plan. Unknown
// values resolve to the demo tier — the free one — but they cannot arrive here
// in practice: ParsePlan rejects them at boot.
func (p Plan) endpoint() (baseURL, keyHeader string) {
	if p == PlanPro {
		return "https://pro-api.coingecko.com/api/v3", "x-cg-pro-api-key"
	}
	return "https://api.coingecko.com/api/v3", "x-cg-demo-api-key"
}

// ParsePlan validates a configured plan string. Empty (key absent from
// config.yaml) defaults to PlanDemo: the free tier, and the behavior every
// config predating this key already had. Anything else is a typo that would
// otherwise silently degrade to demo, so it's an error the caller turns into a
// boot panic.
func ParsePlan(s string) (Plan, error) {
	switch p := Plan(strings.ToLower(strings.TrimSpace(s))); p {
	case "":
		return PlanDemo, nil
	case PlanDemo, PlanPro:
		return p, nil
	default:
		return "", fmt.Errorf("invalid coingecko plan %q — want %q or %q", s, PlanDemo, PlanPro)
	}
}

// ErrEmptyTopCoins is returned by GetTopCoins/GetTopCoinsCached when CoinGecko
// answers 200 OK with zero coins. Treated exactly like a fetch error by every
// caller: a league must never be created with an empty supported_coins list.
var ErrEmptyTopCoins = errors.New("coingecko returned an empty top-coins list")

type Client struct {
	apiKey string
	// baseURL and keyHeader are derived together from the Plan at construction
	// so a request can never carry one tier's host with the other's header.
	// NewClientWithBaseURL may replace baseURL with a local stub — see its doc
	// for why that does not reopen the mismatch this pairing exists to prevent.
	baseURL   string
	keyHeader string
	cache     *cache
}

// NewClient builds a client for the real CoinGecko service on the given tier.
func NewClient(apiKey string, plan Plan) *Client {
	return NewClientWithBaseURL(apiKey, plan, "")
}

// NewClientWithBaseURL is NewClient with an optional host override, and exists
// for exactly one caller: the local e2e stack, which points every CoinGecko
// call at a canned fixture so the suite is hermetic.
//
// The suite needs it because dev/e2e.sh reboots the stack per run and the
// top-coins cache is in-memory, so every run re-fetches cold; keyless,
// back-to-back runs exhaust the demo tier's rate limit and a 429 becomes a
// 503 from league create. A gate that fails on somebody else's rate limiter
// is a gate people learn to disbelieve.
//
// An empty override keeps the plan's own host, so production behavior is
// unchanged by construction. A non-empty one is dev-only and cannot reach
// production: config.yaml's dev.coingecko_base_url is listed in
// forbiddenDevMockFlags, so LoadAPI/LoadScheduler PANIC if it is set while the
// resolved mode is production (pkg/config/appenv.go).
//
// keyHeader still comes from the Plan and is deliberately NOT overridable. The
// host+header pairing exists so a real key can never be presented to the wrong
// TIER's host; an override points at a stub that ignores the header entirely,
// so there is no tier to mismatch. Splitting the header out as its own knob
// would reopen exactly the failure the pairing prevents, for no gain.
func NewClientWithBaseURL(apiKey string, plan Plan, baseURLOverride string) *Client {
	baseURL, keyHeader := plan.endpoint()
	if baseURLOverride != "" {
		// Callers write the override by hand in config.yaml, so tolerate a
		// trailing slash rather than emitting "…/coingecko//coins/markets".
		baseURL = strings.TrimRight(baseURLOverride, "/")
	}
	return &Client{
		apiKey:    apiKey,
		baseURL:   baseURL,
		keyHeader: keyHeader,
		cache: &cache{
			topCoins:   make(map[int]topCoinsCacheEntry),
			validCoins: make(map[models.CoinID]time.Time),
			coinMeta:   make(map[models.CoinID]coinMetaCacheEntry),
		},
	}
}

// GetTopCoinIDs fetches the ids of the top `howMany` coins by market cap from
// CoinGecko (uncached).
//
// It deliberately returns IDS ONLY, not Coin structs: both consumers
// (the scheduler's wave create and the custom-league auto mode) need top-N
// MEMBERSHIP, and returning the full quote let a 10-minute-stale price sit in
// the top-coins cache as a latent second price source. Prices reach callers
// exclusively through GetCoinsByIDs → the scheduler's snapshot pipeline →
// coin_snapshots; everything else reads coin_snapshots.
func (c *Client) GetTopCoinIDs(howMany int) ([]models.CoinID, error) {
	var out []models.CoinID

	for i := 0; i < howMany; i += 250 {
		q := url.Values{}
		q.Add("vs_currency", "usd")
		q.Add("per_page", "250")
		q.Add("page", strconv.Itoa(i/250+1))

		coins, err := c.fetchCoins(q)
		if err != nil {
			return nil, err
		}

		for _, coin := range coins {
			out = append(out, coin.Id)
		}

		// Source exhausted: a short page means there are no more coins, so stop
		// instead of requesting empty pages up to howMany.
		if len(coins) < 250 {
			break
		}
	}

	// An empty top-N is CoinGecko degraded, never a real answer —
	// the top-200 by market cap cannot be empty. Both consumers (custom-league
	// create and the scheduler's wave create) would persist the empty list as
	// supported_coins and mint a league whose join-time coin check rejects
	// every coin: a 201 create followed by a permanently unjoinable league.
	// Fail here, once, so no caller can forget the len check; the cached
	// variant then also never caches an empty answer.
	if len(out) == 0 {
		return nil, ErrEmptyTopCoins
	}
	if len(out) < howMany {
		return out, nil
	}
	return out[:howMany], nil
}

// GetTopCoinIDsCached fetches the ids of the top `howMany` coins by market cap
// from CoinGecko (cached). Ids only — see GetTopCoinIDs for why the top-coins
// cache holds no prices.
func (c *Client) GetTopCoinIDsCached(howMany int) ([]models.CoinID, error) {
	c.cache.topCoinsMu.RLock()
	if entry, ok := c.cache.topCoins[howMany]; ok && time.Now().Before(entry.expiresAt) {
		c.cache.topCoinsMu.RUnlock()
		return entry.ids, nil
	}
	c.cache.topCoinsMu.RUnlock()

	ids, err := c.GetTopCoinIDs(howMany)
	if err != nil {
		return nil, err
	}

	c.cache.topCoinsMu.Lock()
	c.cache.topCoins[howMany] = topCoinsCacheEntry{
		ids:       ids,
		expiresAt: time.Now().Add(topCoinsCacheTTL),
	}
	c.cache.topCoinsMu.Unlock()

	return ids, nil
}

// GetCoinsByIDs fetches specific coins by their IDs from CoinGecko (uncached).
//
// This is the ONLY method that hands market prices to a caller. Its
// sole production price consumer is the scheduler's snapshot pipeline
// (scheduler/snapshots.go), which persists them into coin_snapshots — the one
// table every price read in the system comes from. The in-package callers
// (ValidateCoins, GetCoinMetaCached) use only existence and symbols. Do not add
// a new price consumer here; read coin_snapshots instead, so a price
// discrepancy keeps exactly one possible source.
func (c *Client) GetCoinsByIDs(coinIds []models.CoinID) ([]Coin, error) {
	var out []Coin

	for i := 0; i < len(coinIds); i += coinsPageSize {
		end := i + coinsPageSize
		if end > len(coinIds) {
			end = len(coinIds)
		}
		targetIds := coinIds[i:end]

		q := url.Values{}
		q.Add("vs_currency", "usd")
		q.Add("per_page", strconv.Itoa(len(targetIds)))
		q.Add("ids", strings.Join(targetIds, ","))

		coins, err := c.fetchCoins(q)
		if err != nil {
			return nil, err
		}

		out = append(out, coins...)
	}

	sort.Slice(out, func(i int, j int) bool {
		return out[i].Market_cap > out[j].Market_cap
	})

	return out, nil
}

func (c *Client) fetchCoins(params url.Values) ([]Coin, error) {
	// Separate budgets: a 429 and a timeout are different failures and one must
	// not consume the other's retries.
	var rateLimitRetries, transportRetries int
	for {
		req, err := http.NewRequest(http.MethodGet, c.baseURL+"/coins/markets", nil)
		if err != nil {
			return nil, fmt.Errorf("failed to create request: %w", err)
		}
		req.URL.RawQuery = params.Encode()
		req.Header.Set(c.keyHeader, c.apiKey)

		res, err := httpClient.Do(req)
		if err != nil {
			// Transport failures are usually transient; failing the caller on the
			// first one would let one slow response take out the whole snapshot
			// tick and blank every coin symbol.
			if transportRetries < maxTransportRetries {
				transportRetries++
				time.Sleep(transportRetryWait)
				continue
			}
			return nil, fmt.Errorf("failed to fetch coins from CoinGecko after %d attempts: %w", transportRetries+1, err)
		}

		// 429: honor Retry-After with a bounded backoff for a few attempts so a
		// single rate-limited page doesn't fail the whole snapshot batch.
		if res.StatusCode == http.StatusTooManyRequests {
			wait := retryAfter(res)
			res.Body.Close()
			if rateLimitRetries >= maxRateLimitRetries {
				return nil, fmt.Errorf("CoinGecko rate-limited (429) after %d retries", rateLimitRetries)
			}
			rateLimitRetries++
			time.Sleep(wait)
			continue
		}

		if res.StatusCode != http.StatusOK {
			res.Body.Close()
			return nil, fmt.Errorf("CoinGecko API returned status %d: %s", res.StatusCode, res.Status)
		}

		var coins []Coin
		err = json.NewDecoder(res.Body).Decode(&coins)
		res.Body.Close()
		if err != nil {
			return nil, fmt.Errorf("failed to decode response: %w", err)
		}
		return coins, nil
	}
}

// ValidateCoins checks if all provided coin IDs exist in CoinGecko (uncached)
func (c *Client) ValidateCoins(coinIDs []models.CoinID) (*ValidationResult, error) {
	if len(coinIDs) == 0 {
		return &ValidationResult{
			Valid:    []string{},
			Invalid:  []string{},
			AllValid: true,
		}, nil
	}

	coins, err := c.GetCoinsByIDs(coinIDs)
	if err != nil {
		return nil, err
	}

	validMap := make(map[models.CoinID]bool)
	for _, coin := range coins {
		validMap[coin.Id] = true
	}

	var valid []string
	var invalid []string

	for _, id := range coinIDs {
		if validMap[id] {
			valid = append(valid, id)
		} else {
			invalid = append(invalid, id)
		}
	}

	return &ValidationResult{
		Valid:    valid,
		Invalid:  invalid,
		AllValid: len(invalid) == 0,
	}, nil
}

// ValidateCoinsCached checks if all provided coin IDs exist in CoinGecko (cached)
func (c *Client) ValidateCoinsCached(coinIDs []models.CoinID) (*ValidationResult, error) {
	if len(coinIDs) == 0 {
		return &ValidationResult{
			Valid:    []string{},
			Invalid:  []string{},
			AllValid: true,
		}, nil
	}

	now := time.Now()
	var needsValidation []models.CoinID
	var cachedValid []string

	c.cache.validCoinsMu.RLock()
	for _, id := range coinIDs {
		if expiry, ok := c.cache.validCoins[id]; ok && now.Before(expiry) {
			cachedValid = append(cachedValid, id)
		} else {
			needsValidation = append(needsValidation, id)
		}
	}
	c.cache.validCoinsMu.RUnlock()

	if len(needsValidation) == 0 {
		return &ValidationResult{
			Valid:    cachedValid,
			Invalid:  []string{},
			AllValid: true,
		}, nil
	}

	// Fetch uncached validation for missing ones
	result, err := c.ValidateCoins(needsValidation)
	if err != nil {
		return nil, err
	}

	// Cache new valid coins
	if len(result.Valid) > 0 {
		c.cache.validCoinsMu.Lock()
		expiry := now.Add(validCoinsCacheTTL)
		for _, id := range result.Valid {
			c.cache.validCoins[id] = expiry
		}
		c.cache.validCoinsMu.Unlock()
	}

	return &ValidationResult{
		Valid:    append(cachedValid, result.Valid...),
		Invalid:  result.Invalid,
		AllValid: result.AllValid,
	}, nil
}

// GetCoinMetaCached returns a map of CoinGecko id -> CoinMeta (ticker symbol and
// logo URL, e.g. "bitcoin" -> {"btc", "https://…/bitcoin.png"}) for the given
// coin IDs. Metadata is cached with a long TTL; any IDs missing from the cache
// are fetched in one CoinGecko round-trip.
//
// On CoinGecko failure, returns whatever was available from the cache plus a non-nil error —
// callers should degrade gracefully rather than fail the whole request.
//
// One cache for symbol and logo: a second cache over the same /coins/markets
// row is a second answer to "what is this coin called" waiting to disagree
// with the first.
func (c *Client) GetCoinMetaCached(coinIDs []models.CoinID) (map[models.CoinID]CoinMeta, error) {
	out := make(map[models.CoinID]CoinMeta, len(coinIDs))
	if len(coinIDs) == 0 {
		return out, nil
	}

	now := time.Now()
	var missing []models.CoinID

	c.cache.coinMetaMu.RLock()
	for _, id := range coinIDs {
		if entry, ok := c.cache.coinMeta[id]; ok && now.Before(entry.expiresAt) {
			if !entry.unknown {
				out[id] = entry.meta
			}
		} else {
			missing = append(missing, id)
		}
	}
	c.cache.coinMetaMu.RUnlock()

	if len(missing) == 0 {
		return out, nil
	}

	coins, err := c.GetCoinsByIDs(missing)
	if err != nil {
		return out, err
	}

	expiry := now.Add(coinMetaCacheTTL)
	var unknown []models.CoinID
	c.cache.coinMetaMu.Lock()
	for _, coin := range coins {
		meta := CoinMeta{Symbol: coin.Symbol, Image: coin.Image}
		c.cache.coinMeta[coin.Id] = coinMetaCacheEntry{meta: meta, expiresAt: expiry}
		out[coin.Id] = meta
	}
	// Only a successful answer marks an id unknown. A 429 or a timeout stays a
	// miss, so a CoinGecko blip cannot blank a symbol for the TTL.
	for _, id := range missing {
		if _, ok := out[id]; ok {
			continue
		}
		// A concurrent lookup may have stored the coin since this one read the
		// cache. One answer that omits it must not blank a live entry.
		if entry, ok := c.cache.coinMeta[id]; ok && !entry.unknown && now.Before(entry.expiresAt) {
			out[id] = entry.meta
			continue
		}
		c.cache.coinMeta[id] = coinMetaCacheEntry{unknown: true, expiresAt: now.Add(unknownCoinMetaCacheTTL)}
		unknown = append(unknown, id)
	}
	c.cache.coinMetaMu.Unlock()

	if len(unknown) > 0 {
		slog.Warn("CoinGecko returned no metadata for these coin ids; serving them without ticker or logo",
			"ids", unknown)
	}

	return out, nil
}
