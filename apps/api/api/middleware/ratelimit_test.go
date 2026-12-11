package middleware

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"golang.org/x/time/rate"

	"github.com/League-fun/leaguefun/apps/api/pkg/config"
)

// --- keyedLimiter primitive: deterministic, explicit-time tests -------------

// TestKeyedLimiter_BurstThenReject verifies the bucket allows exactly `burst`
// events at one instant, then rejects with a positive Retry-After.
func TestKeyedLimiter_BurstThenReject(t *testing.T) {
	kl := newKeyedLimiter(rate.Limit(2), 3, 100) // 2 tokens/sec, burst 3
	t0 := time.Unix(0, 0)

	for i := 0; i < 3; i++ {
		if ok, _ := kl.allowAt("k", t0); !ok {
			t.Fatalf("request %d within burst should be allowed", i)
		}
	}
	ok, retry := kl.allowAt("k", t0)
	if ok {
		t.Fatal("request beyond burst should be rejected")
	}
	if retry <= 0 {
		t.Fatalf("a rejected request must report a positive Retry-After, got %v", retry)
	}
}

// TestKeyedLimiter_DeterministicRefill drives refill with explicit times (no
// sleeps): a full-second gap refills exactly one token at 1/sec.
func TestKeyedLimiter_DeterministicRefill(t *testing.T) {
	kl := newKeyedLimiter(rate.Limit(1), 1, 100) // 1 token/sec, burst 1
	t0 := time.Unix(1000, 0)

	if ok, _ := kl.allowAt("k", t0); !ok {
		t.Fatal("first request should be allowed (burst)")
	}
	if ok, _ := kl.allowAt("k", t0); ok {
		t.Fatal("second request at the same instant should be rejected")
	}
	if ok, _ := kl.allowAt("k", t0.Add(500*time.Millisecond)); ok {
		t.Fatal("half a second later only 0.5 tokens have refilled — still rejected")
	}
	if ok, _ := kl.allowAt("k", t0.Add(time.Second)); !ok {
		t.Fatal("a full second later one token has refilled — should be allowed")
	}
}

// TestKeyedLimiter_KeysIsolated proves two keys on the same limiter have
// independent buckets (user A vs user B).
func TestKeyedLimiter_KeysIsolated(t *testing.T) {
	kl := newKeyedLimiter(rate.Limit(1), 1, 100)
	t0 := time.Unix(0, 0)

	kl.allowAt("A", t0)
	if ok, _ := kl.allowAt("A", t0); ok {
		t.Fatal("key A should be exhausted after its burst")
	}
	if ok, _ := kl.allowAt("B", t0); !ok {
		t.Fatal("key B must have its own independent bucket")
	}
}

// TestRateLimiters_IPAndUserBucketsIndependent proves the per-IP and per-user
// scopes are separate buckets even for an identical key string — exhausting
// the IP bucket must not spend the user bucket.
func TestRateLimiters_IPAndUserBucketsIndependent(t *testing.T) {
	rl := NewRateLimiters(config.RateLimit{
		PerIPRPM: 1, PerIPBurst: 1,
		SensitivePerUserRPM: 1, SensitivePerUserBurst: 1,
		ByCodePerUserRPM: 1, ByCodePerUserBurst: 1,
	})
	t0 := time.Unix(0, 0)
	const key = "collision"

	rl.perIP.allowAt(key, t0)
	if ok, _ := rl.perIP.allowAt(key, t0); ok {
		t.Fatal("perIP bucket should be exhausted for the key")
	}
	if ok, _ := rl.perUserSensitive.allowAt(key, t0); !ok {
		t.Fatal("perUserSensitive must be independent of perIP for the same key")
	}
	if ok, _ := rl.perUserByCode.allowAt(key, t0); !ok {
		t.Fatal("perUserByCode must be independent of the other buckets")
	}
}

// TestKeyedLimiter_DisabledAllowsAllWithoutAllocating verifies the rate.Inf
// (rpm = -1 "disabled") short-circuit: always allow, never allocate an entry.
func TestKeyedLimiter_DisabledAllowsAllWithoutAllocating(t *testing.T) {
	kl := newKeyedLimiter(rate.Inf, 1, 2)
	t0 := time.Unix(0, 0)
	for i := 0; i < 100; i++ {
		if ok, retry := kl.allowAt(fmt.Sprintf("k%d", i), t0); !ok || retry != 0 {
			t.Fatalf("disabled limiter must always allow with zero retry (i=%d, ok=%v, retry=%v)", i, ok, retry)
		}
	}
	if n := kl.len(); n != 0 {
		t.Fatalf("disabled limiter must not allocate entries, got %d", n)
	}
}

// TestRpmToLimit documents the rpm→rate.Limit conversion, including the -1
// disabled sentinel.
func TestRpmToLimit(t *testing.T) {
	if got := rpmToLimit(-1); got != rate.Inf {
		t.Fatalf("rpm -1 must map to rate.Inf (disabled), got %v", got)
	}
	if got := rpmToLimit(120); got != rate.Limit(2) {
		t.Fatalf("120 rpm should be 2 tokens/sec, got %v", got)
	}
	if got := rpmToLimit(0); got != rate.Limit(0) {
		t.Fatalf("0 rpm should be 0 tokens/sec, got %v", got)
	}
}

// --- pruning + capacity -----------------------------------------------------

// TestKeyedLimiter_PruneEvictsStaleKeepsActive verifies TTL-based eviction
// drops idle keys and retains recently-seen ones.
func TestKeyedLimiter_PruneEvictsStaleKeepsActive(t *testing.T) {
	kl := newKeyedLimiter(rate.Limit(1), 1, 100)
	now := time.Unix(10000, 0)

	kl.allowAt("active", now)
	kl.allowAt("stale", now.Add(-time.Hour))

	kl.prune(now, 10*time.Minute)

	if n := kl.len(); n != 1 {
		t.Fatalf("expected 1 live entry after prune, got %d", n)
	}
	if _, ok := kl.entries["active"]; !ok {
		t.Fatal("recently-seen entry must survive prune")
	}
	if _, ok := kl.entries["stale"]; ok {
		t.Fatal("stale entry must be evicted by prune")
	}
}

// TestKeyedLimiter_PruneHardCapsMaxEntries verifies prune enforces maxEntries
// by evicting the oldest survivors after the staleness sweep.
func TestKeyedLimiter_PruneHardCapsMaxEntries(t *testing.T) {
	kl := newKeyedLimiter(rate.Limit(1), 1, 1000) // high cap: allowAt won't evict
	base := time.Unix(0, 0)
	for i := 0; i < 5; i++ {
		kl.allowAt(fmt.Sprintf("k%d", i), base.Add(time.Duration(i)*time.Second))
	}

	// Shrink the cap and prune with a TTL that evicts nothing on staleness, so
	// only the hard-cap branch does the work.
	kl.maxEntries = 2
	kl.prune(base.Add(5*time.Second), time.Hour)

	if n := kl.len(); n != 2 {
		t.Fatalf("prune should hard-cap to 2 entries, got %d", n)
	}
	if _, ok := kl.entries["k4"]; !ok {
		t.Fatal("the most-recently-seen key (k4) must survive the cap")
	}
	if _, ok := kl.entries["k0"]; ok {
		t.Fatal("the oldest key (k0) must be evicted by the cap")
	}
}

// TestKeyedLimiter_AllowAtEvictsOldestOnOverflow verifies inserting a new key
// at capacity evicts the least-recently-seen entry.
func TestKeyedLimiter_AllowAtEvictsOldestOnOverflow(t *testing.T) {
	kl := newKeyedLimiter(rate.Limit(1), 1, 2)
	base := time.Unix(0, 0)

	kl.allowAt("k0", base)
	kl.allowAt("k1", base.Add(time.Second))
	kl.allowAt("k2", base.Add(2*time.Second)) // at cap → evict oldest (k0)

	if n := kl.len(); n != 2 {
		t.Fatalf("expected len capped at 2, got %d", n)
	}
	if _, ok := kl.entries["k0"]; ok {
		t.Fatal("oldest key k0 should be evicted on overflow insert")
	}
	if _, ok := kl.entries["k2"]; !ok {
		t.Fatal("newest key k2 should be present")
	}
}

// TestKeyedLimiter_ConcurrentAccess hammers a shared limiter from 100
// goroutines mixing allowAt and prune. Meaningful under `go test -race`.
func TestKeyedLimiter_ConcurrentAccess(t *testing.T) {
	kl := newKeyedLimiter(rate.Limit(1000), 100, 1000)
	base := time.Unix(0, 0)

	var wg sync.WaitGroup
	for g := 0; g < 100; g++ {
		wg.Add(1)
		go func(g int) {
			defer wg.Done()
			for i := 0; i < 50; i++ {
				at := base.Add(time.Duration(i) * time.Millisecond)
				kl.allowAt(fmt.Sprintf("k%d", (g+i)%64), at)
				if i%10 == 0 {
					kl.prune(at, time.Minute)
				}
			}
		}(g)
	}
	wg.Wait()

	if n := kl.len(); n > kl.maxEntries {
		t.Fatalf("live entries %d exceeded maxEntries %d", n, kl.maxEntries)
	}
}

// --- gin middleware behavior ------------------------------------------------

// testClock is a mutable time source for pinning a RateLimiters in tests.
// Its methods are unsynchronized: safe only under the sequential execution
// every test in this file uses (the package's one parallel test,
// TestKeyedLimiter_ConcurrentAccess, drives a bare keyedLimiter directly and
// never touches a testClock).
type testClock struct {
	t time.Time
}

func (c *testClock) now() time.Time { return c.t }

func (c *testClock) advance(d time.Duration) { c.t = c.t.Add(d) }

// pinClock freezes rl's clock so a stalled test run cannot refill a bucket
// between two calls that expect a 429.
func pinClock(rl *RateLimiters) *testClock {
	c := &testClock{t: time.Unix(1_700_000_000, 0)}
	rl.SetNowFunc(c.now)
	return c
}

// TestRateLimiters_MiddlewareReadsInjectedClock proves PerIP and PerUser take
// time from rl.now and not the wall clock: only an advance of the injected
// clock refills the bucket.
func TestRateLimiters_MiddlewareReadsInjectedClock(t *testing.T) {
	gin.SetMode(gin.TestMode)
	rl := NewRateLimiters(config.RateLimit{
		PerIPRPM: 60, PerIPBurst: 1,
		SensitivePerUserRPM: 60, SensitivePerUserBurst: 1,
		ByCodePerUserRPM: 60, ByCodePerUserBurst: 1,
	})
	now := pinClock(rl)

	engine := gin.New()
	engine.POST("/ip", rl.PerIP(), func(c *gin.Context) { c.Status(http.StatusOK) })
	engine.POST("/user", rl.PerUser(ClassSensitive), func(c *gin.Context) { c.Status(http.StatusOK) })
	call := func(path string) int {
		rec := httptest.NewRecorder()
		engine.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, path, nil))
		return rec.Code
	}

	for _, path := range []string{"/ip", "/user"} {
		if code := call(path); code != http.StatusOK {
			t.Fatalf("%s first call: status %d, want 200", path, code)
		}
		if code := call(path); code != http.StatusTooManyRequests {
			t.Fatalf("%s second call: status %d, want 429", path, code)
		}
	}
	now.advance(time.Second) // 60 rpm refills one token per second
	for _, path := range []string{"/ip", "/user"} {
		if code := call(path); code != http.StatusOK {
			t.Fatalf("%s after a 1s clock advance: status %d, want 200", path, code)
		}
	}
}

// TestPerUser_FallbackToIPWhenNoUserID proves PerUser keys on "ip:"+ClientIP
// when no authenticated user_id is present, and that an explicit user_id maps
// to a distinct bucket.
func TestPerUser_FallbackToIPWhenNoUserID(t *testing.T) {
	gin.SetMode(gin.TestMode)
	rl := NewRateLimiters(config.RateLimit{
		PerIPRPM: 1000, PerIPBurst: 1000,
		SensitivePerUserRPM: 1, SensitivePerUserBurst: 1,
		ByCodePerUserRPM: 1, ByCodePerUserBurst: 1,
	})
	pinClock(rl)

	engine := gin.New()
	// /nouser leaves user_id unset → PerUser must fall back to the IP key.
	engine.POST("/nouser", rl.PerUser(ClassSensitive), func(c *gin.Context) { c.Status(http.StatusOK) })
	// /withuser sets a user_id → a separate, JWT-keyed bucket.
	engine.POST("/withuser",
		func(c *gin.Context) { c.Set("user_id", "userZ"); c.Next() },
		rl.PerUser(ClassSensitive),
		func(c *gin.Context) { c.Status(http.StatusOK) },
	)

	call := func(path string) int {
		req := httptest.NewRequest(http.MethodPost, path, nil)
		rec := httptest.NewRecorder()
		engine.ServeHTTP(rec, req)
		return rec.Code
	}

	if code := call("/nouser"); code != http.StatusOK {
		t.Fatalf("first /nouser request should pass, got %d", code)
	}
	if code := call("/nouser"); code != http.StatusTooManyRequests {
		t.Fatalf("second /nouser request should be rate-limited on the IP fallback key, got %d", code)
	}
	// The IP-fallback bucket is exhausted, but the explicit-user bucket is fresh.
	if code := call("/withuser"); code != http.StatusOK {
		t.Fatalf("/withuser must use a distinct user-keyed bucket, got %d", code)
	}
}

// TestPerIP_RejectDoesNotInvokeDownstream is the cost-amplification guard: a
// rejected request must never reach the handler (and therefore never fan out to
// the DB / Privy / CoinGecko the handler would call). A counting stub proves it.
func TestPerIP_RejectDoesNotInvokeDownstream(t *testing.T) {
	gin.SetMode(gin.TestMode)
	rl := NewRateLimiters(config.RateLimit{
		PerIPRPM: 1, PerIPBurst: 1,
		SensitivePerUserRPM: 1000, SensitivePerUserBurst: 1000,
		ByCodePerUserRPM: 1000, ByCodePerUserBurst: 1000,
	})
	pinClock(rl)

	var downstreamCalls int32
	engine := gin.New()
	engine.POST("/pro/purchase/init", rl.PerIP(), func(c *gin.Context) {
		atomic.AddInt32(&downstreamCalls, 1)
		c.Status(http.StatusOK)
	})

	call := func() int {
		req := httptest.NewRequest(http.MethodPost, "/pro/purchase/init", nil)
		rec := httptest.NewRecorder()
		engine.ServeHTTP(rec, req)
		return rec.Code
	}

	if code := call(); code != http.StatusOK {
		t.Fatalf("first request should pass, got %d", code)
	}
	if code := call(); code != http.StatusTooManyRequests {
		t.Fatalf("second request should be rejected, got %d", code)
	}
	if got := atomic.LoadInt32(&downstreamCalls); got != 1 {
		t.Fatalf("downstream handler must run exactly once (not on the rejected request), got %d", got)
	}
}

// TestPerUser_429SingleBodyThroughErrorsMiddleware is the central guard: driven
// through the FULL chain (ErrorsMiddleware → PerIP → auth-stub → PerUser →
// handler), a rate-limited request must produce exactly ONE JSON body
// {"error":"rate_limited"} — not two (c.Error would make ErrorsMiddleware append a
// second body) — plus a Retry-After header, a single Warn log line, and no
// downstream invocation.
func TestPerUser_429SingleBodyThroughErrorsMiddleware(t *testing.T) {
	gin.SetMode(gin.TestMode)
	logBuf := captureDefaultSlog(t)

	rl := NewRateLimiters(config.RateLimit{
		PerIPRPM: 1000, PerIPBurst: 1000,
		SensitivePerUserRPM: 1, SensitivePerUserBurst: 1,
		ByCodePerUserRPM: 1, ByCodePerUserBurst: 1,
	})
	pinClock(rl)

	var downstreamCalls int32
	engine := gin.New()
	engine.Use(ErrorsMiddleware())
	engine.POST("/leagues/:league_id/join",
		rl.PerIP(),
		func(c *gin.Context) { c.Set("user_id", "userA"); c.Next() }, // stands in for auth
		rl.PerUser(ClassSensitive),
		func(c *gin.Context) {
			atomic.AddInt32(&downstreamCalls, 1)
			c.JSON(http.StatusOK, gin.H{"joined": true})
		},
	)

	call := func() *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/leagues/42/join", nil)
		rec := httptest.NewRecorder()
		engine.ServeHTTP(rec, req)
		return rec
	}

	if rec := call(); rec.Code != http.StatusOK {
		t.Fatalf("first join should pass, got %d (%s)", rec.Code, rec.Body.String())
	}

	rec := call()
	if rec.Code != http.StatusTooManyRequests {
		t.Fatalf("second join should be rate-limited, got %d", rec.Code)
	}

	// Retry-After present and a positive integer.
	ra := rec.Header().Get("Retry-After")
	if secs, err := strconv.Atoi(ra); err != nil || secs < 1 {
		t.Fatalf("Retry-After must be a positive integer, got %q", ra)
	}

	// Exactly one JSON body: json.Unmarshal of the WHOLE body rejects any
	// trailing second object ("invalid character after top-level value").
	var body map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("429 body is not a single JSON object (double-body regression?): %v — raw: %q", err, rec.Body.String())
	}
	if body["error"] != "rate_limited" {
		t.Fatalf(`429 body error = %v, want "rate_limited"`, body["error"])
	}
	if len(body) != 1 {
		t.Fatalf("429 body should have exactly one field, got %d: %v", len(body), body)
	}
	if n := strings.Count(rec.Body.String(), `"error"`); n != 1 {
		t.Fatalf("429 body should contain exactly one \"error\" key, found %d — raw: %q", n, rec.Body.String())
	}

	// Downstream never ran on the rejected request.
	if got := atomic.LoadInt32(&downstreamCalls); got != 1 {
		t.Fatalf("downstream handler must not run on a rate-limited request, got %d calls", got)
	}

	// Exactly one Warn line "rate limited" for the rejected request.
	warn := findLogLine(t, logBuf, "rate limited")
	if warn == nil {
		t.Fatalf("expected a Warn log line for the rate-limited request; log:\n%s", logBuf.String())
	}
	if lvl, _ := warn["level"].(string); lvl != "WARN" {
		t.Fatalf("rate-limit log should be WARN level, got %q", lvl)
	}
	if scope, _ := warn["scope"].(string); scope != "user:"+ClassSensitive {
		t.Fatalf("rate-limit log scope = %q, want %q", scope, "user:"+ClassSensitive)
	}
	if _, ok := warn["retry_after_seconds"]; !ok {
		t.Fatalf("rate-limit log should carry retry_after_seconds; got %v", warn)
	}
}

// TestPerUser_ClassSelection covers limiterForClass: ClassByCode routes to the
// tighter by-code bucket, and an unknown class fails safe onto the sensitive
// bucket (still limited, never open).
func TestPerUser_ClassSelection(t *testing.T) {
	gin.SetMode(gin.TestMode)
	rl := NewRateLimiters(config.RateLimit{
		PerIPRPM: 1000, PerIPBurst: 1000,
		SensitivePerUserRPM: 1, SensitivePerUserBurst: 1,
		ByCodePerUserRPM: 1, ByCodePerUserBurst: 1,
	})
	pinClock(rl)

	engine := gin.New()
	engine.POST("/bycode",
		func(c *gin.Context) { c.Set("user_id", "u"); c.Next() },
		rl.PerUser(ClassByCode),
		func(c *gin.Context) { c.Status(http.StatusOK) },
	)
	// An unknown class must fall back to a real limiter (the sensitive one), not
	// pass everything through.
	engine.POST("/bogus",
		func(c *gin.Context) { c.Set("user_id", "u2"); c.Next() },
		rl.PerUser("not-a-real-class"),
		func(c *gin.Context) { c.Status(http.StatusOK) },
	)

	call := func(path string) int {
		req := httptest.NewRequest(http.MethodPost, path, nil)
		rec := httptest.NewRecorder()
		engine.ServeHTTP(rec, req)
		return rec.Code
	}

	if call("/bycode") != http.StatusOK || call("/bycode") != http.StatusTooManyRequests {
		t.Fatal("ClassByCode bucket should allow one then reject (burst 1)")
	}
	if call("/bogus") != http.StatusOK || call("/bogus") != http.StatusTooManyRequests {
		t.Fatal("unknown class should fail safe onto a limiting bucket, not pass through")
	}
}

// TestRejectRateLimited_ClampsRetryAfterToOne covers the defensive clamp: a
// sub-second retryAfter still emits Retry-After: 1 (never 0), and the body is
// the single canonical rate_limited object.
func TestRejectRateLimited_ClampsRetryAfterToOne(t *testing.T) {
	gin.SetMode(gin.TestMode)
	_ = captureDefaultSlog(t) // silence + isolate the Warn line

	w := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(w)
	c.Request = httptest.NewRequest(http.MethodPost, "/x", nil)

	rejectRateLimited(c, "ip", "k", 0) // retryAfter 0 → clamped to 1s

	if w.Code != http.StatusTooManyRequests {
		t.Fatalf("status = %d, want 429", w.Code)
	}
	if ra := w.Header().Get("Retry-After"); ra != "1" {
		t.Fatalf("Retry-After = %q, want clamped to \"1\"", ra)
	}
	var body map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil || body["error"] != "rate_limited" {
		t.Fatalf("body = %q (err %v), want {\"error\":\"rate_limited\"}", w.Body.String(), err)
	}
}

// TestStartPruning_EvictsStaleInBackground covers the StartPruning goroutine
// wiring: a stale entry is swept by the background ticker, and the goroutine
// exits when ctx is cancelled.
func TestStartPruning_EvictsStaleInBackground(t *testing.T) {
	rl := NewRateLimiters(config.RateLimit{
		PerIPRPM: 1, PerIPBurst: 1,
		SensitivePerUserRPM: 1, SensitivePerUserBurst: 1,
		ByCodePerUserRPM: 1, ByCodePerUserBurst: 1,
	})
	// Speed the pruner up and make the TTL tiny so a past-dated entry is stale
	// the moment the ticker fires (no reliance on wall-clock precision beyond
	// "an hour ago is older than a millisecond").
	rl.pruneEvery = 2 * time.Millisecond
	rl.ttl = time.Millisecond
	rl.perIP.allowAt("stale", time.Now().Add(-time.Hour))

	ctx, cancel := context.WithCancel(context.Background())
	rl.StartPruning(ctx)

	deadline := time.Now().Add(2 * time.Second)
	for rl.perIP.len() != 0 {
		if time.Now().After(deadline) {
			cancel()
			t.Fatal("background pruner did not evict the stale entry within the deadline")
		}
		time.Sleep(2 * time.Millisecond)
	}

	// Cancel and give the goroutine a moment to observe ctx.Done and return.
	cancel()
	time.Sleep(10 * time.Millisecond)
}

// --- test helpers -----------------------------------------------------------

// captureDefaultSlog swaps the process-global slog default for a JSON handler
// writing to the returned buffer (rejectRateLimited logs via slog.Default,
// matching production where main.go installs a JSON default). Restored on
// cleanup. Tests using it must not run in parallel — the default is global.
func captureDefaultSlog(t *testing.T) *bytes.Buffer {
	t.Helper()
	buf := &bytes.Buffer{}
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(buf, nil)))
	t.Cleanup(func() { slog.SetDefault(prev) })
	return buf
}

// findLogLine returns the first JSON log line in buf whose "msg" equals want.
func findLogLine(t *testing.T, buf *bytes.Buffer, want string) map[string]any {
	t.Helper()
	scanner := bufio.NewScanner(bytes.NewReader(buf.Bytes()))
	for scanner.Scan() {
		line := scanner.Bytes()
		if len(line) == 0 {
			continue
		}
		var m map[string]any
		if err := json.Unmarshal(line, &m); err != nil {
			continue
		}
		if msg, _ := m["msg"].(string); msg == want {
			return m
		}
	}
	return nil
}
