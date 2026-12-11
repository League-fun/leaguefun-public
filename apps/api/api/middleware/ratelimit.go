package middleware

import (
	"context"
	"log/slog"
	"math"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
	"golang.org/x/time/rate"

	"github.com/League-fun/leaguefun/apps/api/pkg/config"
)

// Rate-limit tuning that is NOT operator-configurable. These bound
// memory and staleness of the in-memory keyed limiters; the request rates
// themselves live in config.RateLimit.
const (
	// maxLimiterEntries hard-caps the number of live buckets per limiter so a
	// spray of distinct keys (spoof-resistant IPs, or JWT-derived user ids)
	// cannot grow the map without bound. On overflow the oldest (least-recently
	// seen) entry is evicted. 100k tiny structs is a few MB — cheap insurance.
	maxLimiterEntries = 100_000

	// limiterEntryTTL is how long an idle bucket is retained before StartPruning
	// evicts it. A bucket at rest is indistinguishable from a fresh one (it has
	// refilled to burst), so dropping it loses no enforcement — it just reclaims
	// the map slot.
	limiterEntryTTL = 10 * time.Minute

	// pruneInterval is how often the background pruner sweeps stale entries.
	pruneInterval = 1 * time.Minute
)

// Per-user limiter classes selected by PerUser(class). Distinct buckets so the
// tighter by-code enumeration budget cannot be spent (or refilled) by ordinary
// sensitive-route traffic and vice-versa.
const (
	ClassSensitive = "sensitive"
	ClassByCode    = "bycode"
)

// limiterEntry is one keyed token bucket plus the wall-clock time it was last
// touched, used by prune to evict idle keys.
type limiterEntry struct {
	limiter  *rate.Limiter
	lastSeen time.Time
}

// keyedLimiter is a mutex-guarded map of per-key token buckets sharing one
// (limit, burst) shape. It is the reusable primitive behind every RateLimiters
// bucket. All bucket state lives in-process — correct here because exactly one
// API container runs per server, so there is no cross-instance state to share.
type keyedLimiter struct {
	mu         sync.Mutex
	entries    map[string]*limiterEntry
	limit      rate.Limit
	burst      int
	maxEntries int
}

func newKeyedLimiter(limit rate.Limit, burst, maxEntries int) *keyedLimiter {
	return &keyedLimiter{
		entries: make(map[string]*limiterEntry),
		limit:   limit,
		// A finite rate with a zero burst rejects forever (self-DoS); clamp to
		// at least 1 so a misconfigured burst degrades to "strict" not "closed".
		burst:      max(burst, 1),
		maxEntries: maxEntries,
	}
}

// allowAt reports whether the event for key is permitted at time t, consuming a
// token if so. On rejection it returns a positive retryAfter: the limiter
// refills continuously at limit tokens/sec, so a fresh token is at most
// 1/limit seconds away — a conservative, deterministic Retry-After.
//
// t is passed explicitly (rather than reading time.Now internally) so tests can
// drive refill deterministically without sleeping.
func (k *keyedLimiter) allowAt(key string, t time.Time) (ok bool, retryAfter time.Duration) {
	// A disabled limiter (rate.Inf, from an rpm of -1) allows everything and,
	// crucially, allocates nothing — no map growth for a turned-off limiter.
	if k.limit == rate.Inf {
		return true, 0
	}

	k.mu.Lock()
	defer k.mu.Unlock()

	e, exists := k.entries[key]
	if !exists {
		if k.maxEntries > 0 && len(k.entries) >= k.maxEntries {
			k.evictOldestLocked()
		}
		e = &limiterEntry{limiter: rate.NewLimiter(k.limit, k.burst)}
		k.entries[key] = e
	}
	e.lastSeen = t

	if e.limiter.AllowN(t, 1) {
		return true, 0
	}

	retry := time.Second
	if k.limit > 0 {
		retry = time.Duration(float64(time.Second) / float64(k.limit))
	}
	return false, retry
}

// prune evicts entries idle for longer than ttl, then hard-caps the map to
// maxEntries by evicting the oldest survivors. Called on a ticker by
// StartPruning; tests call it directly with explicit times.
func (k *keyedLimiter) prune(now time.Time, ttl time.Duration) {
	k.mu.Lock()
	defer k.mu.Unlock()

	for key, e := range k.entries {
		if now.Sub(e.lastSeen) > ttl {
			delete(k.entries, key)
		}
	}
	if k.maxEntries > 0 {
		for len(k.entries) > k.maxEntries {
			k.evictOldestLocked()
		}
	}
}

// evictOldestLocked removes the least-recently-seen entry. Caller must hold mu.
func (k *keyedLimiter) evictOldestLocked() {
	var oldestKey string
	var oldestSeen time.Time
	first := true
	for key, e := range k.entries {
		if first || e.lastSeen.Before(oldestSeen) {
			oldestKey, oldestSeen, first = key, e.lastSeen, false
		}
	}
	if !first {
		delete(k.entries, oldestKey)
	}
}

// len reports the live entry count (test helper; also handy for metrics later).
func (k *keyedLimiter) len() int {
	k.mu.Lock()
	defer k.mu.Unlock()
	return len(k.entries)
}

// RateLimiters owns the three in-memory token-bucket limiters guarding the
// sensitive routes: perIP runs pre-auth keyed on the (unspoofable,
// given SetTrustedProxies) client IP; perUserSensitive and perUserByCode run
// post-auth keyed on the JWT-derived user id.
type RateLimiters struct {
	perIP            *keyedLimiter
	perUserSensitive *keyedLimiter
	perUserByCode    *keyedLimiter

	ttl        time.Duration
	pruneEvery time.Duration
	// now is the clock PerIP and PerUser read to consume tokens; SetNowFunc
	// lets a test pin it and drive refill without sleeping. StartPruning's
	// ticker and prune's staleness check deliberately keep reading the real
	// wall clock: idle-eviction measures actual elapsed time since the last
	// request, which a pinned test clock must not distort.
	now func() time.Time
}

// SetNowFunc overrides the clock PerIP and PerUser read. Tests use it to pin
// refill to an explicit instant instead of the wall clock.
func (rl *RateLimiters) SetNowFunc(now func() time.Time) {
	rl.now = now
}

// rpmToLimit converts a requests-per-minute budget into a rate.Limit
// (events/sec). A negative rpm (the -1 "disabled" sentinel) yields rate.Inf,
// which allowAt short-circuits to "always allow, allocate nothing".
func rpmToLimit(rpm int) rate.Limit {
	if rpm < 0 {
		return rate.Inf
	}
	return rate.Limit(float64(rpm) / 60.0)
}

// NewRateLimiters builds the limiter set from already-defaulted config. cfg is
// expected to have passed through LoadAPI's defaulting (config.RateLimit's
// withDefaults) — NewRateLimiters does not re-default, it just wires rpm/burst
// into buckets.
func NewRateLimiters(cfg config.RateLimit) *RateLimiters {
	return &RateLimiters{
		perIP:            newKeyedLimiter(rpmToLimit(cfg.PerIPRPM), cfg.PerIPBurst, maxLimiterEntries),
		perUserSensitive: newKeyedLimiter(rpmToLimit(cfg.SensitivePerUserRPM), cfg.SensitivePerUserBurst, maxLimiterEntries),
		perUserByCode:    newKeyedLimiter(rpmToLimit(cfg.ByCodePerUserRPM), cfg.ByCodePerUserBurst, maxLimiterEntries),
		ttl:              limiterEntryTTL,
		pruneEvery:       pruneInterval,
		now:              time.Now,
	}
}

// PerIP returns a pre-auth guard keyed on c.ClientIP(). It MUST run before the
// auth middleware so an unauthenticated flood (e.g. credential-stuffing
// /auth/register) is capped before it can reach token verification or the DB.
func (rl *RateLimiters) PerIP() gin.HandlerFunc {
	return func(c *gin.Context) {
		key := c.ClientIP()
		if ok, retry := rl.perIP.allowAt(key, rl.now()); !ok {
			rejectRateLimited(c, "ip", key, retry)
			return
		}
		c.Next()
	}
}

// PerUser returns a post-auth guard keyed on the authenticated user id
// (c.GetString("user_id"), set by the auth middleware). If the id is absent
// (auth was Optional or skipped) it falls back to "ip:"+ClientIP so the bucket
// still keys on something spoof-resistant. class selects which per-user bucket
// (ClassSensitive vs ClassByCode).
func (rl *RateLimiters) PerUser(class string) gin.HandlerFunc {
	limiter := rl.limiterForClass(class)
	scope := "user:" + class
	return func(c *gin.Context) {
		key := c.GetString("user_id")
		if key == "" {
			key = "ip:" + c.ClientIP()
		}
		if ok, retry := limiter.allowAt(key, rl.now()); !ok {
			rejectRateLimited(c, scope, key, retry)
			return
		}
		c.Next()
	}
}

func (rl *RateLimiters) limiterForClass(class string) *keyedLimiter {
	switch class {
	case ClassByCode:
		return rl.perUserByCode
	case ClassSensitive:
		return rl.perUserSensitive
	default:
		// An unknown class is a wiring bug; fail safe onto the stricter of the
		// per-user buckets rather than silently not limiting.
		return rl.perUserSensitive
	}
}

// StartPruning launches a background goroutine that sweeps stale entries from
// every bucket on a ticker until ctx is cancelled. Tests exercise prune
// directly (no goroutine, no sleeps) — this is only the production wiring.
func (rl *RateLimiters) StartPruning(ctx context.Context) {
	ticker := time.NewTicker(rl.pruneEvery)
	go func() {
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case now := <-ticker.C:
				rl.perIP.prune(now, rl.ttl)
				rl.perUserSensitive.prune(now, rl.ttl)
				rl.perUserByCode.prune(now, rl.ttl)
			}
		}
	}()
}

// rejectRateLimited writes the single canonical 429 response and aborts the chain.
// It deliberately uses AbortWithStatusJSON and NEVER c.Error: recording a gin
// error would make ErrorsMiddleware append a SECOND JSON body to the same
// response. One Retry-After header, one JSON body, one Warn line.
func rejectRateLimited(c *gin.Context, scope, key string, retryAfter time.Duration) {
	secs := int(math.Ceil(retryAfter.Seconds()))
	if secs < 1 {
		secs = 1
	}
	c.Header("Retry-After", strconv.Itoa(secs))
	slog.Warn("rate limited",
		"scope", scope,
		"key", key,
		"method", c.Request.Method,
		"path", c.FullPath(),
		"retry_after_seconds", secs,
	)
	c.AbortWithStatusJSON(http.StatusTooManyRequests, gin.H{"error": "rate_limited"})
}
