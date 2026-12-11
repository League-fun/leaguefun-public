package walletmembership

import (
	"sync"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

const (
	// CacheTTL bounds how stale an authorization answer may be. Minutes, not
	// hours: wallet sets change rarely, but a newly provisioned wallet must
	// become usable without an operator.
	CacheTTL = 5 * time.Minute
	// CacheMaxSize is the hard capacity bound. The CoinGecko cache this shape is
	// copied from needs no bound because its keys (coin IDs) come from a
	// backend-controlled universe. THIS cache's key is a Privy DID, and a Privy
	// signup is cheap — an unbounded map keyed on it is a memory DoS an attacker
	// can drive with N registrations.
	CacheMaxSize = 10_000
	// RecheckFloor is how old a cached set must be before an address it lacks
	// re-checks Privy. A wallet created after the set was cached waits this
	// long at most; a burst of unknown addresses costs one fetch per floor.
	RecheckFloor = 20 * time.Second
)

// entry is one cached DID -> wallet-set answer.
type entry struct {
	wallets   []string
	expiresAt time.Time
}

// cache is a bounded, TTL'd, race-free map[models.UserID][]string. Only
// SUCCESSFUL Privy fetches populate it (membership.go never calls set on a
// negative/failed result): never cache a negative.
//
// Eviction: when set would grow the map past CacheMaxSize, the entry with the
// earliest expiresAt is evicted first. This is an O(n) scan over a map capped
// at CacheMaxSize entries, which is fine for a rare event — no linked-list LRU,
// no new dependency: this cache's whole job is bounding memory, not maximizing
// hit rate.
type cache struct {
	mu  sync.RWMutex
	m   map[models.UserID]entry
	now func() time.Time // test seam; defaults to time.Now
}

func newCache() *cache {
	return &cache{
		m:   make(map[models.UserID]entry),
		now: time.Now,
	}
}

// get returns a COPY of the cached wallet set for did, and whether it was
// found and not yet expired (lazy expiry — an expired entry is reported as a
// miss but is not proactively deleted here; set()'s eviction and future
// overwrites reclaim the space).
func (c *cache) get(did models.UserID) ([]string, bool) {
	set, _, ok := c.getAged(did)
	return set, ok
}

// getAged is get plus how long ago the set was stored.
func (c *cache) getAged(did models.UserID) ([]string, time.Duration, bool) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	e, ok := c.m[did]
	now := c.now()
	if !ok || now.After(e.expiresAt) {
		return nil, 0, false
	}
	out := make([]string, len(e.wallets))
	copy(out, e.wallets)
	return out, CacheTTL - e.expiresAt.Sub(now), true
}

// set stores wallets for did with a fresh CacheTTL expiry, evicting the
// earliest-to-expire entry first if the map is already at CacheMaxSize. Stores
// a defensive copy of wallets so the caller cannot mutate cached state after
// the call returns.
func (c *cache) set(did models.UserID, wallets []string) {
	stored := make([]string, len(wallets))
	copy(stored, wallets)

	c.mu.Lock()
	defer c.mu.Unlock()

	if _, exists := c.m[did]; !exists && len(c.m) >= CacheMaxSize {
		c.evictOldestLocked()
	}

	c.m[did] = entry{wallets: stored, expiresAt: c.now().Add(CacheTTL)}
}

// evictOldestLocked removes the entry with the earliest expiresAt. Caller must
// hold c.mu for writing. No-op on an empty map.
func (c *cache) evictOldestLocked() {
	var oldestKey models.UserID
	var oldestAt time.Time
	first := true
	for k, e := range c.m {
		if first || e.expiresAt.Before(oldestAt) {
			oldestKey = k
			oldestAt = e.expiresAt
			first = false
		}
	}
	if !first {
		delete(c.m, oldestKey)
	}
}

// invalidate removes did from the cache. No-op if did is not present.
func (c *cache) invalidate(did models.UserID) {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.m, did)
}
