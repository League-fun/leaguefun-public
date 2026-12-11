package errtrack

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	sentry "github.com/getsentry/sentry-go"
)

// sentry-go spells the transaction event type this way; naming it once keeps
// the literal out of the assertion below.
const transactionType = "transaction"

// recordingTransport stands in for the network. Every enabled-path test asserts
// against what it captured, so no test in this package ever needs a DSN, a
// sink, or an outbound socket.
type recordingTransport struct {
	mu     sync.Mutex
	events []*sentry.Event
}

func (t *recordingTransport) Configure(sentry.ClientOptions) {}
func (t *recordingTransport) SendEvent(e *sentry.Event) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.events = append(t.events, e)
}
func (t *recordingTransport) Flush(time.Duration) bool { return true }
func (t *recordingTransport) FlushWithContext(context.Context) bool {
	return true
}
func (t *recordingTransport) Close() {}

func (t *recordingTransport) captured() []*sentry.Event {
	t.mu.Lock()
	defer t.mu.Unlock()
	out := make([]*sentry.Event, len(t.events))
	copy(out, t.events)
	return out
}

func enableRecording(t *testing.T) *recordingTransport {
	t.Helper()
	tr := &recordingTransport{}
	teardown, err := EnableForTest(tr)
	if err != nil {
		t.Fatalf("EnableForTest: %v", err)
	}
	t.Cleanup(teardown)
	t.Cleanup(resetSecretsForTest)
	return tr
}

// ---------------------------------------------------------------------------
// Dormancy — the non-negotiable half of the contract.
// ---------------------------------------------------------------------------

func TestInit_EmptyDSNStaysDormant(t *testing.T) {
	for _, dsn := range []string{"", "   ", "\n\t"} {
		t.Run("dsn="+strings.TrimSpace(dsn)+"(blank)", func(t *testing.T) {
			if Init(Options{DSN: dsn, Environment: "test", Service: "api"}) {
				t.Fatal("Init reported enabled for a blank DSN")
			}
			if Enabled() {
				t.Fatal("Enabled() is true after a blank-DSN Init")
			}
		})
	}
}

// TestInit_EmptyDSNNeverTouchesTheSentryClient is the machine-checkable form of
// the dormancy claim. "Does not initialise" is not a promise about behaviour we
// observe indirectly — it means sentry.Init was never called, so the hub keeps
// the SDK's no-op client and the process holds no transport and no background
// worker goroutine, and can therefore make no outbound request.
//
// The hub always holds a non-nil client, so the check is IsEnabled, not a nil
// comparison. sentry.Init with an empty DSN binds an enabled client, so this
// fails if Init stops short-circuiting. EnableForTest leaves its client bound,
// which is why the test unbinds first: it must hold in any test order.
func TestInit_EmptyDSNNeverTouchesTheSentryClient(t *testing.T) {
	sentry.CurrentHub().BindClient(nil)

	if Init(Options{DSN: "", Environment: "production", Service: "api"}) {
		t.Fatal("Init reported enabled for an empty DSN")
	}

	if sentry.CurrentHub().Client().IsEnabled() {
		t.Error("Init with an empty DSN bound an enabled Sentry client; " +
			"the dormancy contract says sentry.Init is never called at all")
	}
}

// TestDormant_EveryEntryPointIsANoOp is the guarantee api/main.go and
// scheduler/main.go rely on when they call Init unconditionally: with no DSN,
// nothing here does anything at all. A panic or a hang in any of these is the
// failure mode that would make error tracking unsafe to leave wired in.
func TestDormant_EveryEntryPointIsANoOp(t *testing.T) {
	setEnabled(false)

	CaptureError(errNoSuchThing)
	CaptureError(nil)
	CaptureMessage(context.Background(), "should not be sent", map[string]string{"a": "b"})
	Flush(time.Second)

	// No panic in flight: RecoverRepanic must return quietly.
	func() {
		defer RecoverRepanic()
	}()
}

// TestNewSlogHandler_DormantReturnsTheHandlerItself pins the "no measurable
// startup cost" clause. Dormant, the logging path is not merely cheap — it is
// byte-identical to a build with this package absent: no wrapper, so no extra
// frame, no allocation, not even an Enabled() check per record.
func TestNewSlogHandler_DormantReturnsTheHandlerItself(t *testing.T) {
	setEnabled(false)

	base := slog.NewJSONHandler(&bytes.Buffer{}, nil)
	if got := NewSlogHandler(base); got != slog.Handler(base) {
		t.Errorf("dormant NewSlogHandler must return the SAME handler, got %T", got)
	}
}

func TestRecoverRepanic_AlwaysRepanicsIncludingWhenDormant(t *testing.T) {
	for _, dormant := range []bool{true, false} {
		name := "enabled"
		if dormant {
			name = "dormant"
		}
		t.Run(name, func(t *testing.T) {
			if dormant {
				setEnabled(false)
			} else {
				enableRecording(t)
			}

			var recovered any
			func() {
				defer func() { recovered = recover() }()
				func() {
					defer RecoverRepanic()
					panic("boom")
				}()
			}()

			// Crash/restart semantics must be identical with and without error
			// tracking. This function reports; it never swallows.
			if recovered != "boom" {
				t.Errorf("original panic value not re-raised: %v", recovered)
			}
		})
	}
}

// ---------------------------------------------------------------------------
// Enabled path.
// ---------------------------------------------------------------------------

func TestCaptureMessage_SendsThroughScrub(t *testing.T) {
	tr := enableRecording(t)
	RegisterSecrets(sampleSignerKey)

	CaptureMessage(context.Background(),
		"voucher sign failed for "+sampleDID+" using "+sampleSignerKey+" (admin "+sampleAdminEmail+")",
		map[string]string{"request_id": sampleLeagueUUID, "path": "/leagues/:league_id/join"})
	Flush(2 * time.Second)

	events := tr.captured()
	if len(events) != 1 {
		t.Fatalf("expected 1 captured event, got %d", len(events))
	}
	got := events[0]

	// BeforeSend ran: secrets gone, debugging value intact.
	mustNotContain(t, got.Message, sampleSignerKey, sampleAdminEmail)
	mustContain(t, got.Message, sampleDID)
	if got.Tags["request_id"] != sampleLeagueUUID {
		t.Errorf("request_id tag mangled: %q", got.Tags["request_id"])
	}
}

func TestCaptureError_SendsThroughScrub(t *testing.T) {
	tr := enableRecording(t)

	CaptureError(errNoSuchThing)
	Flush(2 * time.Second)

	if len(tr.captured()) != 1 {
		t.Fatalf("expected 1 captured event, got %d", len(tr.captured()))
	}
}

func TestSlogHandler_ForwardsOnlyErrorLevel(t *testing.T) {
	tr := enableRecording(t)

	var buf bytes.Buffer
	logger := slog.New(NewSlogHandler(slog.NewJSONHandler(&buf, nil)))

	logger.Info("tick done", "duration_ms", 12)
	logger.Warn("client closed request")
	logger.Error("heartbeat upsert failed", "err", "connection refused")
	Flush(2 * time.Second)

	events := tr.captured()
	if len(events) != 1 {
		t.Fatalf("only Error-level records should reach Sentry, got %d events", len(events))
	}
	mustContain(t, events[0].Message, "heartbeat upsert failed", "connection refused")
	if events[0].Level != sentry.LevelError {
		t.Errorf("an Error record arrived at level %q, want error", events[0].Level)
	}

	// The wrapped handler still sees every record, unchanged — the wrapper is
	// additive, never a filter.
	for _, want := range []string{"tick done", "client closed request", "heartbeat upsert failed"} {
		if !strings.Contains(buf.String(), want) {
			t.Errorf("wrapped handler lost %q", want)
		}
	}
	// And it is still valid JSON, i.e. the wrapper did not corrupt the format
	// api/middleware.LogHandlerOptions establishes.
	for _, line := range strings.Split(strings.TrimSpace(buf.String()), "\n") {
		var m map[string]any
		if err := json.Unmarshal([]byte(line), &m); err != nil {
			t.Errorf("log line is not JSON: %v (%q)", err, line)
		}
	}
}

// A shutdown cancels the reporter's steps in flight, and each one logs an
// Error. A deadline is a step that ran out of time, so it still reaches Sentry.
func TestSlogHandler_SkipsCanceledContextErrors(t *testing.T) {
	tr := enableRecording(t)

	var buf bytes.Buffer
	logger := slog.New(NewSlogHandler(slog.NewJSONHandler(&buf, nil)))

	canceled := fmt.Errorf("load existing KPI days: %w", context.Canceled)
	logger.Error("reporter step failed", "step", "load_existing", "error", canceled)
	logger.Error("reporter run completed with errors", "error", errors.Join(canceled))
	logger.Error("reporter step failed", "step", "base_indexer", "error", context.DeadlineExceeded)
	Flush(2 * time.Second)

	events := tr.captured()
	if len(events) != 1 {
		t.Fatalf("got %d events, want 1 (the deadline only)", len(events))
	}
	mustContain(t, events[0].Message, "base_indexer", "deadline exceeded")
	if n := strings.Count(buf.String(), "\n"); n != 3 {
		t.Errorf("the wrapped handler wrote %d lines, want all 3", n)
	}
}

// A persistent condition sends one warning per fingerprint per window, and a
// different fingerprint is not held back.
func TestThrottle_WarnsOncePerFingerprintPerWindow(t *testing.T) {
	tr, clock := enableCheckIns(t)
	throttle := &Throttle{Every: 24 * time.Hour}
	overlap := []string{"schedule-coverage", "overlap", "A + B"}

	throttle.Warn(context.Background(), "WARN: overlap from day 1", overlap, nil)
	clock.advance(time.Minute)
	throttle.Warn(context.Background(), "WARN: overlap from day 2", overlap, nil)
	throttle.Warn(context.Background(), "WARN: gap", []string{"schedule-coverage", "gap", "A + B"}, nil)
	clock.advance(24 * time.Hour)
	throttle.Warn(context.Background(), "WARN: overlap from day 3", overlap, nil)
	Flush(2 * time.Second)

	var got []string
	for _, e := range tr.captured() {
		if e.Level != sentry.LevelWarning {
			t.Errorf("%q arrived at level %q, want warning", e.Message, e.Level)
		}
		got = append(got, e.Message)
	}
	want := []string{"WARN: overlap from day 1", "WARN: gap", "WARN: overlap from day 3"}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("sent %q, want %q", got, want)
	}
}

var errNoSuchThing = errTest("no such league")

type errTest string

func (e errTest) Error() string { return string(e) }

// TestInit_TransactionsGoThroughScrub is the regression test for the hole that
// enabling tracing opened.
//
// sentry-go routes error events to BeforeSend and TRANSACTIONS to
// BeforeSendTransaction. They are separate hooks, so wiring only the first —
// all that matters while TracesSampleRate is 0 — means every sampled
// transaction leaves unscrubbed the moment tracing is turned on. scrub.go
// calls itself "the single choke point every outbound
// event passes through ... there is no path around it", and docs/KEYS.md repeats
// that claim; this test is what keeps both true.
//
// The assertion is deliberately about the URL. A transaction's Request.URL is
// where this app's most sensitive path parameter lives — a league entry code —
// and it is the field a reader would most expect BeforeSend to have already
// handled.
func TestInit_TransactionsGoThroughScrub(t *testing.T) {
	tr := enableRecording(t)

	hub := sentry.CurrentHub()
	hub.WithScope(func(_ *sentry.Scope) {
		hub.CaptureEvent(&sentry.Event{
			Type:        transactionType,
			Transaction: "GET /leagues/by-code/:code",
			Request: &sentry.Request{
				URL:     "https://api.league.fun/leagues/by-code/ABC123?token=sekrit",
				Headers: map[string]string{"Authorization": "Bearer super-secret-jwt"},
				Cookies: "lf_admin_session=abc123",
			},
		})
	})

	got := tr.captured()
	if len(got) == 0 {
		t.Fatal("no transaction recorded — BeforeSendTransaction dropped it entirely")
	}
	ev := got[len(got)-1]
	if ev.Request == nil {
		return // structurally dropped, which is scrubbing at its strongest
	}
	if strings.Contains(ev.Request.URL, "sekrit") {
		t.Errorf("transaction URL still carries the query secret: %q", ev.Request.URL)
	}
	if ev.Request.Cookies != "" {
		t.Errorf("transaction still carries cookies: %q", ev.Request.Cookies)
	}
	if h, ok := ev.Request.Headers["Authorization"]; ok && strings.Contains(h, "super-secret-jwt") {
		t.Errorf("transaction still carries the Authorization header: %q", h)
	}
}
