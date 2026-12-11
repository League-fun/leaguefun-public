// Package errtrack is the API and scheduler's error-tracking wrapper around
// github.com/getsentry/sentry-go.
//
// # Dormancy contract
//
// An empty DSN makes Init return false without calling sentry.Init. The hub
// keeps the SDK's shared no-op client: no transport, no background goroutine,
// no DNS lookup, no network. Every other exported function is a no-op in that
// state, and NewSlogHandler returns the handler it was given rather than a
// wrapper, so no branch is left on the logging path. Both binaries call Init
// unconditionally at boot, with no behavior change until an operator sets a DSN.
//
// # Configuration
//
// The DSN is config.yaml's `sentry_dsn` and `environment` comes from APP_ENV.
//
// `release` is the commit SHA that the image build links in (release.go). An
// unstamped build passes an empty Release, and sentry-go then applies its own
// default: SENTRY_RELEASE or GITHUB_SHA from the environment, then the
// toolchain's `vcs.revision`, then `git describe`. Each of those is a real
// build identity or empty. The runtime image has none of them.
//
// # Scrubbing
//
// Everything funnels through Scrub (scrub.go), wired into both BeforeSend and
// BeforeSendTransaction: sentry-go routes error events to the first and
// transactions to the second, so a tracing build needs both for "no path around
// the scrubber" to hold. That file's header carries the redaction rules and the
// list of what is kept.
package errtrack

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	sentry "github.com/getsentry/sentry-go"
)

const (
	// sampleRate keeps every error event. This is a low-volume backend, not a
	// high-QPS consumer app; a sample would just mean missing the one report
	// that mattered.
	sampleRate = 1.0
	// tracesSampleRate is non-zero because the owner wants traces on the
	// backend (docs/DECISIONS.md): "which call is slow" and "where did this
	// request spend its time" are questions errors structurally cannot answer.
	//
	// 20% of requests, not all of them. sentrygin opens a transaction per
	// request either way; the rate decides how many are SENT. A fifth is enough
	// to see a latency distribution and a change in it, and leaves four fifths
	// of the outbound bandwidth and span quota unspent.
	//
	// A sampled trace here joins the browser's trace when the request carried
	// `sentry-trace` — which is why those headers are on the API's CORS
	// allow-list. One trace, browser through Go, is the entire point.
	tracesSampleRate = 0.2
	// maxBreadcrumbs must be NEGATIVE to actually disable breadcrumbs. sentry-go's
	// Hub.AddBreadcrumb reads 0 as "unset" and substitutes its own default of 100.
	// Nothing here adds breadcrumbs, so this is defence-in-depth — and Scrub
	// redacts any that a future integration starts producing regardless.
	maxBreadcrumbs = -1
)

var (
	mu      sync.RWMutex
	enabled bool
)

func setEnabled(v bool) {
	mu.Lock()
	enabled = v
	mu.Unlock()
}

// Options carries everything Init needs. Passed explicitly rather than read
// from the environment inside this package, so the secrets contract stays owned
// by pkg/config and this package has exactly one way to be configured.
type Options struct {
	// DSN is secrets.yaml's `sentry_dsn`. Empty means dormant — the whole
	// point of this package's contract.
	DSN string
	// Environment tags events; sourced from APP_ENV. Empty becomes "unset",
	// which is honest and greppable rather than silently defaulting to
	// something like "production".
	Environment string
	// Service names the binary ("api", "scheduler") and lands in ServerName.
	Service string
}

// Init wires up error tracking and reports whether it is now enabled.
//
// Dormancy contract (see package doc): an empty DSN returns false without ever
// calling sentry.Init.
//
// A malformed DSN is logged at Warn and leaves tracking dormant rather than
// propagating the error. Observability must never be the thing that stops the
// service booting — a typo'd DSN costs visibility, and taking down a backend
// that is moving real money to punish that is strictly the worse outcome.
func Init(opts Options) bool {
	if strings.TrimSpace(opts.DSN) == "" {
		setEnabled(false)
		return false
	}

	env := opts.Environment
	if env == "" {
		env = "unset"
	}

	// The DSN embeds a write-only ingest key. Register it so it can never
	// echo back out inside an event about the very config that carries it.
	RegisterSecrets(opts.DSN)

	err := sentry.Init(clientOptions(opts.DSN, env, opts.Service))
	if err != nil {
		slog.Warn("errtrack: sentry.Init failed; error tracking stays disabled",
			"service", opts.Service, "err", err)
		setEnabled(false)
		return false
	}

	setEnabled(true)
	return true
}

// clientOptions is the ONE place this package describes a Sentry client.
//
// Init and EnableForTest both go through it so the test seam cannot drift from
// production — the specific drift that matters being a hook wired in one and
// not the other, which makes every enabled-path test a test of something that
// does not ship.
func clientOptions(dsn, environment, service string) sentry.ClientOptions {
	return sentry.ClientOptions{
		Dsn:              dsn,
		Environment:      environment,
		Release:          release,
		ServerName:       service,
		SendDefaultPII:   false,
		EnableTracing:    tracesSampleRate > 0,
		TracesSampleRate: tracesSampleRate,
		SampleRate:       sampleRate,
		MaxBreadcrumbs:   maxBreadcrumbs,
		BeforeSend:       Scrub,
		// Transactions do NOT go through BeforeSend — sentry-go routes them to
		// BeforeSendTransaction instead. Without this, turning tracing on opened
		// a path around the scrubber: a sampled GET /leagues/by-code/ABC123
		// would ship the raw entry code in the transaction's Request.URL, with
		// headers intact, while scrub.go went on claiming to be "the single
		// choke point every outbound event passes through". Same function, so
		// there is one set of redaction rules rather than two that can drift.
		BeforeSendTransaction: Scrub,
	}
}

// Enabled reports whether error tracking is active.
func Enabled() bool {
	mu.RLock()
	defer mu.RUnlock()
	return enabled
}

// EnableForTest wires a real Sentry client against the supplied transport
// (typically an in-test recorder) and marks tracking enabled, still routing
// every event through the real Scrub. Returns a teardown that restores
// dormancy.
//
// Exported so OTHER packages' tests — api/middleware's, above all — can
// exercise the enabled path end to end without a DSN, a network call, or
// reaching into this package's unexported state. Production always goes through
// Init, which exposes no transport override.
func EnableForTest(transport sentry.Transport) (teardown func(), err error) {
	// Built from the SAME function production uses, then narrowed. A seam that
	// hand-rolled its own ClientOptions could wire fewer hooks than Init and
	// every enabled-path test would exercise a config that exists nowhere —
	// passing happily while production leaked. That is not hypothetical: the
	// transaction-scrubbing test below was written against a seam missing
	// BeforeSendTransaction and could not see the hole it was written to catch.
	opts := clientOptions("https://key@localhost/1", "test", "test")
	opts.Transport = transport
	// Spans would be noise in an event recorder, and no test asserts on them.
	opts.EnableTracing = false
	opts.TracesSampleRate = 0
	err = sentry.Init(opts)
	if err != nil {
		return func() {}, err
	}
	setEnabled(true)
	return func() { setEnabled(false) }, nil
}

// CaptureError reports err. Nil-safe, so a fallible call's error return can be
// passed straight through. A no-op — no network, no allocation — when dormant.
func CaptureError(err error) {
	if err == nil || !Enabled() {
		return
	}
	sentry.CaptureException(err)
}

// CaptureMessage reports msg tagged with tags, on the hub bound to ctx when
// there is one (sentrygin puts a per-request hub on the request context, which
// is what keeps concurrent requests from cross-contaminating each other's
// scope) and on the current hub otherwise. A no-op when dormant.
//
// msg and tags alike are scrubbed by BeforeSend. Tags are nonetheless expected
// to be safe BY CONSTRUCTION — method, route template, status, request_id, all
// chosen at the call site precisely because they carry no user data. The
// scrubber is the backstop, not the plan: a tag is a low-cardinality label, so a
// call site that puts a wallet, an id, or free text there is a bug regardless of
// whether the scrubber happens to catch it.
func CaptureMessage(ctx context.Context, msg string, tags map[string]string) {
	captureMessage(ctx, msg, sentry.LevelInfo, nil, tags)
}

// CaptureMessageWithFingerprint is CaptureMessage plus an explicit Sentry
// grouping key. Sentry's default grouping hashes the message text itself, so
// a message that embeds something that changes on its own schedule — a date,
// a trailing count — mints a new issue every time that part changes, even
// though the underlying condition never went away. fingerprint names the
// condition, not this occurrence of it, and must stay stable across calls
// that are the same underlying problem recurring.
func CaptureMessageWithFingerprint(ctx context.Context, msg string, fingerprint []string, tags map[string]string) {
	captureMessage(ctx, msg, sentry.LevelInfo, fingerprint, tags)
}

// Throttle sends a warning at most once per Every for each fingerprint. A
// periodic check that finds a lasting condition, such as an enrollment
// overlap, otherwise sends the same fact on every run.
type Throttle struct {
	Every time.Duration

	mu   sync.Mutex
	sent map[string]time.Time
}

// Warn is CaptureMessageWithFingerprint at warning level, throttled. The
// throttle key is the fingerprint, so it names the condition.
func (t *Throttle) Warn(ctx context.Context, msg string, fingerprint []string, tags map[string]string) {
	if !Enabled() || !t.claim(strings.Join(fingerprint, "\x00")) {
		return
	}
	captureMessage(ctx, msg, sentry.LevelWarning, fingerprint, tags)
}

func (t *Throttle) claim(key string) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	at := now()
	for k, sentAt := range t.sent {
		if at.Sub(sentAt) >= t.Every {
			delete(t.sent, k)
		}
	}
	if _, ok := t.sent[key]; ok {
		return false
	}
	if t.sent == nil {
		t.sent = map[string]time.Time{}
	}
	t.sent[key] = at
	return true
}

// fingerprint is nil for the plain CaptureMessage path, which is the one
// case scope.SetFingerprint must not be called for: passing it a nil/empty
// slice does not mean "no override", it overrides grouping to one shared
// bucket, and every existing CaptureMessage caller depends on Sentry's own
// per-message default instead.
func captureMessage(ctx context.Context, msg string, level sentry.Level, fingerprint []string, tags map[string]string) {
	if !Enabled() {
		return
	}
	hub := sentry.GetHubFromContext(ctx)
	if hub == nil {
		hub = sentry.CurrentHub()
	}
	hub.WithScope(func(scope *sentry.Scope) {
		scope.SetLevel(level)
		if len(tags) > 0 {
			scope.SetTags(tags)
		}
		if fingerprint != nil {
			scope.SetFingerprint(fingerprint)
		}
		hub.CaptureMessage(msg)
	})
}

// RecoverRepanic is deferred at the top of main and inside any goroutine whose
// panic would otherwise bypass main's defers — an unrecovered goroutine panic
// takes the whole process down, so every independently launched goroutine needs
// its own copy of this defer, not just main's.
//
// It recovers, reports, flushes briefly so the event has a real chance to leave
// before the process dies, then RE-PANICS with the original value. Crash and
// restart semantics (compose's `restart: unless-stopped`) are preserved exactly.
// This function must never be the thing that turns a crash into a silent
// swallow.
//
// A no-op when no panic is in flight. When dormant it still re-panics and skips
// only the capture.
func RecoverRepanic() {
	r := recover()
	if r == nil {
		return
	}
	if Enabled() {
		var err error
		if e, ok := r.(error); ok {
			err = fmt.Errorf("panic: %w", e)
		} else {
			err = fmt.Errorf("panic: %v", r)
		}
		sentry.CaptureException(err)
		Flush(2 * time.Second)
	}
	panic(r)
}

// Flush blocks until the transport has drained or timeout elapses. A no-op when
// dormant.
func Flush(timeout time.Duration) {
	if !Enabled() {
		return
	}
	sentry.Flush(timeout)
}

// slogHandler forwards Error-level records to Sentry while passing every record
// through to the wrapped handler completely unchanged. This is how the
// scheduler gets covered: ~156 existing logf/logln/logErrorf call sites are
// instrumented with zero call-site edits.
type slogHandler struct {
	next slog.Handler
}

// NewSlogHandler wraps next so slog records at Error level or above are also
// reported. When dormant it returns next ITSELF, not a wrapper — so a
// no-DSN build pays nothing at all on the logging path: no extra frame, no
// allocation, not even an Enabled() check.
func NewSlogHandler(next slog.Handler) slog.Handler {
	if !Enabled() {
		return next
	}
	return &slogHandler{next: next}
}

func (h *slogHandler) Enabled(ctx context.Context, level slog.Level) bool {
	return h.next.Enabled(ctx, level)
}

func (h *slogHandler) Handle(ctx context.Context, r slog.Record) error {
	err := h.next.Handle(ctx, r)
	if Enabled() && r.Level >= slog.LevelError && !carriesCanceled(r) {
		var b strings.Builder
		b.WriteString(r.Message)
		r.Attrs(func(a slog.Attr) bool {
			fmt.Fprintf(&b, " %s=%v", a.Key, a.Value.Any())
			return true
		})
		captureMessage(ctx, b.String(), sentry.LevelError, nil, map[string]string{"logger": "slog"})
	}
	return err
}

// carriesCanceled reports whether an attribute of r is a canceled-context
// error. A canceled context is not a failure: a shutdown or a gone client
// stopped the work. A deadline is still a failure: the work did not finish.
func carriesCanceled(r slog.Record) bool {
	found := false
	r.Attrs(func(a slog.Attr) bool {
		if err, ok := a.Value.Any().(error); ok && errors.Is(err, context.Canceled) {
			found = true
		}
		return !found
	})
	return found
}

func (h *slogHandler) WithAttrs(attrs []slog.Attr) slog.Handler {
	return &slogHandler{next: h.next.WithAttrs(attrs)}
}

func (h *slogHandler) WithGroup(name string) slog.Handler {
	return &slogHandler{next: h.next.WithGroup(name)}
}
