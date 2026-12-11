package adminauth

import (
	"sync"
	"time"
)

// Limiter is a simple in-memory token bucket keyed by an arbitrary string —
// the auth handlers key it by "(client IP, email)" — protecting the
// credential-guessing surfaces (/admin/auth/login and the TOTP code
// endpoints). Each key gets `burst` tokens refilled at `rate` per interval;
// an empty bucket means 429.
//
// NOTE: this limiter is PER-INSTANCE. State lives in process memory, so with
// N api replicas an attacker gets N× the budget, and a restart resets it.
// That is an accepted trade-off for a <=5-operator admin surface: the budget
// (5/min) is far below any online-guessing threshold even multiplied by a
// realistic replica count, and it keeps the module free of Redis/DB coupling.
type Limiter struct {
	mu      sync.Mutex
	buckets map[string]*bucket
	burst   float64
	// refillPerSec is the token refill rate (burst per interval / interval seconds).
	refillPerSec float64
	now          func() time.Time // test seam
}

type bucket struct {
	tokens float64
	last   time.Time
}

// NewLimiter builds a Limiter allowing `burst` requests immediately and
// refilling that budget evenly over `interval` (e.g. 5 per minute).
func NewLimiter(burst int, interval time.Duration) *Limiter {
	return &Limiter{
		buckets:      make(map[string]*bucket),
		burst:        float64(burst),
		refillPerSec: float64(burst) / interval.Seconds(),
		now:          time.Now,
	}
}

// Allow consumes one token for key, reporting false (rate limited) when the
// bucket is empty. It also opportunistically prunes full, stale buckets so the
// map cannot grow without bound under scanning.
func (l *Limiter) Allow(key string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()

	now := l.now()

	// Opportunistic prune: drop buckets that have fully refilled (they are
	// indistinguishable from absent ones). Bounded by map size, and the map
	// only holds keys seen within the last full-refill window.
	if len(l.buckets) > 1024 {
		for k, b := range l.buckets {
			if b.tokens+now.Sub(b.last).Seconds()*l.refillPerSec >= l.burst {
				delete(l.buckets, k)
			}
		}
	}

	b, ok := l.buckets[key]
	if !ok {
		b = &bucket{tokens: l.burst, last: now}
		l.buckets[key] = b
	} else {
		b.tokens += now.Sub(b.last).Seconds() * l.refillPerSec
		if b.tokens > l.burst {
			b.tokens = l.burst
		}
		b.last = now
	}

	if b.tokens < 1 {
		return false
	}
	b.tokens--
	return true
}

// SetNowFunc overrides the limiter's clock for tests.
func (l *Limiter) SetNowFunc(now func() time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.now = now
}
