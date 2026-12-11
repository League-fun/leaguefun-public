// Package walletresolve owns the entire wallet-resolution policy for all three
// call sites that need it (D-01): the registration handler's inline best-effort
// fetch, the auth middleware's lazy re-resolution on the user's next
// authenticated request, and the scheduler's hourly backfill tick. Centralizing
// the policy here means the three call sites share identical backoff arithmetic
// and identical bucket semantics instead of three copies quietly drifting apart.
//
// Every write this package performs goes through store.UserRepo.
// SetWalletAddressIfNull and nothing else — the WHERE wallet_address IS NULL
// guard enforces fill-only in SQL, so a user whose wallet already holds funds
// can never be displaced. SetWalletAddress must never appear in this package.
//
// A Privy failure never changes an HTTP status — every entry point here is
// best-effort by contract.
//
// The only thing ever persisted or logged about a failure is a Bucket, never a
// raw error — a Privy error response body can carry the
// user's DID, so this package never calls err.Error() on a Privy-originated
// error and never logs one.
package walletresolve

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/League-fun/leaguefun/apps/api/pkg/wallet"
)

const (
	// PoolWorkers bounds concurrent detached resolutions — and therefore
	// concurrent Privy calls — so a registration burst or a Privy stall cannot
	// grow goroutines without bound against the API process.
	//
	// Sized against throughput, not just the concurrency bound: a worker holds
	// its slot for the WHOLE RegistrationRetrySchedule (~12s, mostly sleeping
	// between attempts), so the pool drains at PoolWorkers/12s. At 8 that is
	// ~0.67 jobs/s, which the Deno suite's ~170 back-to-back registrations
	// outrun — jobs then sit queued long enough that a freshly registered user
	// still shows attempts==1 many seconds later. 32 gives ~2.7 jobs/s, which
	// absorbs that burst. The workers are idle timers, not busy loops, so the
	// extra 24 goroutines cost essentially nothing; the Privy-concurrency bound
	// this constant exists to enforce is still a hard 32.
	//
	// Production registration volume is nowhere near this, and a dropped job is
	// harmless by design (see QueueCapacity) — this is about not manufacturing
	// a backlog under synthetic load.
	PoolWorkers = 32
	// QueueCapacity bounds the backlog. A non-blocking send means a full queue
	// DROPS the job and records nothing (D-03). Dropping is free: no single path
	// here is load-bearing alone — the hourly scheduler backfill catches anything
	// the other two paths miss.
	QueueCapacity = 256
	// DetachedTimeout bounds one whole detached job (D-24). Worst case is 3
	// attempts x the privy client's 10s httpTimeout plus 1+3+8s of backoff = 42s,
	// so 60s covers it with margin.
	DetachedTimeout = 60 * time.Second
)

// RegistrationRetrySchedule is ~1s -> 3s -> 8s, three attempts, ~12s total.
// Privy's documented embedded-wallet provisioning window is 0-3s, so a schedule
// ending at ~12s covers it with real margin at zero user-visible cost.
var RegistrationRetrySchedule = []time.Duration{1 * time.Second, 3 * time.Second, 8 * time.Second}

// job is one unit of detached work queued on the worker pool.
type job struct {
	userID models.UserID
	delays []time.Duration // nil = single immediate attempt
}

// Core is the shared wallet-resolution policy engine. Construct with New.
// resolver may be nil (privy unconfigured) — every Core method is
// nil-receiver-safe as well, mirroring the nil-safe optional-dependency idiom
// used elsewhere in this codebase (handlers.App.PrivyWallet).
type Core struct {
	store    store.Store
	resolver privy.WalletResolver // may be nil — D-16's privy_unconfigured state
	jobs     chan job
	wg       sync.WaitGroup
	stopOnce sync.Once
	now      func() time.Time // test seam; defaults to time.Now
}

// New builds a Core. s must be non-nil. r (the Privy resolver) may be nil,
// which puts every ResolveNow call on the privy_unconfigured path without
// panicking.
func New(s store.Store, r privy.WalletResolver) *Core {
	return &Core{store: s, resolver: r, jobs: make(chan job, QueueCapacity), now: time.Now}
}

// Start spawns the fixed PoolWorkers-sized worker pool that drains c.jobs. Call
// once at API boot. Nil-receiver-safe no-op.
func (c *Core) Start() {
	if c == nil {
		return
	}
	for i := 0; i < PoolWorkers; i++ {
		c.wg.Add(1)
		go func() {
			defer c.wg.Done()
			for j := range c.jobs {
				c.runJob(j)
			}
		}()
	}
}

// Stop closes the job queue and waits for every in-flight worker to drain.
// Safe to call multiple times (stopOnce) and nil-receiver-safe.
func (c *Core) Stop() {
	if c == nil {
		return
	}
	c.stopOnce.Do(func() {
		close(c.jobs)
	})
	c.wg.Wait()
}

// ResolveNow performs exactly one resolution attempt against Privy and persists
// the outcome. It is BEST-EFFORT by contract: the returned error is for logging
// only and MUST NEVER be turned into an HTTP status by a caller.
// The wallet write goes through store.UserRepo.SetWalletAddressIfNull and nothing
// else — the WHERE wallet_address IS NULL guard enforces fill-only in SQL rather
// than by caller discipline, so a user whose wallet already holds funds can never
// be displaced. SetWalletAddress must never appear in this file.
func (c *Core) ResolveNow(ctx context.Context, privyUserID models.UserID) (Bucket, error) {
	if c == nil {
		return BucketUnconfigured, nil
	}
	if c.resolver == nil {
		// No Privy config wired (scheduler boot without credentials, or a
		// dev build with no App{Secret,ID}). Visible in the operator surface
		// without a panic.
		c.record(ctx, privyUserID, BucketUnconfigured)
		return BucketUnconfigured, nil
	}

	addr, err := c.resolver.GetEmbeddedWallet(ctx, privyUserID)
	b := Classify(err)
	if err == nil && addr == "" {
		// Defensive: a resolver returning ("", nil) is not a documented
		// WalletResolver contract, but treat it the same as "no wallet found"
		// rather than mis-recording a bogus success.
		b = BucketNoEmbeddedWallet
	}

	if b == BucketResolved {
		if writeErr := c.store.User().SetWalletAddressIfNull(ctx, privyUserID, wallet.Normalize(addr)); writeErr != nil {
			// The Privy fetch succeeded but our own store write failed. This is
			// OUR error, not a Privy error, so logging it is fine (only
			// Privy-originated error text is restricted). Record the attempt as
			// privy_unreachable — conservative: an operator sees "not yet
			// resolved" and the backoff retries it, rather than us silently
			// pretending success while the column never actually got written.
			slog.Warn("walletresolve: SetWalletAddressIfNull failed", "user", privyUserID, "bucket", BucketUnreachable, "err", writeErr)
			c.record(ctx, privyUserID, BucketUnreachable)
			return BucketUnreachable, err
		}
	}

	c.record(ctx, privyUserID, b)
	return b, err
}

// record persists the outcome of one resolution attempt via
// RecordWalletResolutionAttempt, logging-and-swallowing any store error so a
// bookkeeping failure never surfaces as a caller-visible error (this method's
// only job is best-effort attempt-state tracking).
func (c *Core) record(ctx context.Context, privyUserID models.UserID, b Bucket) {
	var bucketPtr *string
	if b != BucketResolved {
		s := string(b)
		bucketPtr = &s
	}
	if err := c.store.User().RecordWalletResolutionAttempt(ctx, privyUserID, c.now().UTC(), bucketPtr); err != nil {
		slog.Warn("walletresolve: RecordWalletResolutionAttempt failed", "user", privyUserID, "bucket", b, "err", err)
	}
}

// ResolveDetached queues ONE resolution attempt on the bounded worker pool. It
// deliberately takes NO context parameter: c.Request.Context() is cancelled the
// instant Gin writes the response, so a job that inherited it would have Done()
// fire immediately and every Privy request would fail fast with a
// context-cancelled error — which the classifier would then record as
// privy_unreachable, producing a fully-populated-looking bucket count that is
// silently wrong. There is no context argument for a caller to get wrong.
// Non-blocking: a full queue drops the job and records nothing (D-03/D-23).
func (c *Core) ResolveDetached(privyUserID models.UserID) {
	c.enqueue(job{userID: privyUserID})
}

// ResolveDetachedWithRetries queues a detached job that retries up to
// len(delays) times, waiting delays[i] before attempt i+1, stopping as soon as
// one attempt returns BucketResolved. Same detached-context and non-blocking-
// queue properties as ResolveDetached.
func (c *Core) ResolveDetachedWithRetries(privyUserID models.UserID, delays []time.Duration) {
	c.enqueue(job{userID: privyUserID, delays: delays})
}

// enqueue is the single non-blocking entry point onto c.jobs. Nil-receiver-safe.
func (c *Core) enqueue(j job) {
	if c == nil {
		return
	}
	select {
	case c.jobs <- j:
	default:
		// Queue full: skip, record nothing. The hourly scheduler backfill
		// is the backstop for anything dropped here.
		slog.Warn("walletresolve: detached queue full, dropping job", "user", j.userID)
	}
}

// runJob executes one detached job. This is the ONLY place a detached root
// context is constructed in this package: fresh, bounded, and NEVER derived
// from a request context. See the package doc.
func (c *Core) runJob(j job) {
	ctx, cancel := context.WithTimeout(context.Background(), DetachedTimeout)
	defer cancel()

	if len(j.delays) == 0 {
		_, _ = c.ResolveNow(ctx, j.userID)
		return
	}
	for _, d := range j.delays {
		select {
		case <-time.After(d):
		case <-ctx.Done():
			return
		}
		if b, _ := c.ResolveNow(ctx, j.userID); b == BucketResolved {
			return
		}
	}
}
