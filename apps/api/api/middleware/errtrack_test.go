package middleware

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	sentry "github.com/getsentry/sentry-go"
	sentrygin "github.com/getsentry/sentry-go/gin"
	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/pkg/errtrack"
)

// recordingTransport stands in for the network, so these tests need no DSN and
// make no outbound connection.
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
func (t *recordingTransport) Flush(time.Duration) bool              { return true }
func (t *recordingTransport) FlushWithContext(context.Context) bool { return true }
func (t *recordingTransport) Close()                                {}
func (t *recordingTransport) captured() []*sentry.Event {
	t.mu.Lock()
	defer t.mu.Unlock()
	out := make([]*sentry.Event, len(t.events))
	copy(out, t.events)
	return out
}

// runTracked drives one request through the middleware stack api/main.go builds
// (sentrygin, then ErrorsMiddleware) with error tracking enabled against a
// recording transport, and returns whatever reached "the network".
func runTracked(t *testing.T, method, route, target string, handler gin.HandlerFunc) ([]*sentry.Event, *httptest.ResponseRecorder) {
	t.Helper()
	gin.SetMode(gin.TestMode)

	tr := &recordingTransport{}
	teardown, err := errtrack.EnableForTest(tr)
	if err != nil {
		t.Fatalf("EnableForTest: %v", err)
	}
	t.Cleanup(teardown)

	engine := gin.New()
	// gin.Recovery() stands in for gin.Default()'s outermost recovery, which is
	// what turns sentrygin's re-panic back into a 500 in production.
	engine.Use(gin.Recovery())
	engine.Use(sentrygin.New(sentrygin.Options{Repanic: true}))
	engine.Use(ErrorsMiddleware())
	engine.Handle(method, route, handler)

	rec := httptest.NewRecorder()
	engine.ServeHTTP(rec, httptest.NewRequest(method, target, nil))

	errtrack.Flush(2 * time.Second)
	return tr.captured(), rec
}

// TestErrorTracking_500IsCaptured is the positive case: a genuine server fault
// produces exactly one event, tagged so an operator can find the request in the
// (unredacted) structured logs.
func TestErrorTracking_500IsCaptured(t *testing.T) {
	events, rec := runTracked(t, http.MethodPost, "/leagues/:league_id/join",
		"/leagues/3f2b1c8e-9d4a-4e6f-8a1b-2c3d4e5f6a7b/join",
		func(c *gin.Context) { _ = c.Error(errors.New("voucher sign failed")) })

	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500, got %d", rec.Code)
	}
	if len(events) != 1 {
		t.Fatalf("expected exactly 1 captured event, got %d", len(events))
	}

	got := events[0]
	if got.Tags["status"] != "500" {
		t.Errorf("status tag = %q, want 500", got.Tags["status"])
	}
	if got.Tags["method"] != http.MethodPost {
		t.Errorf("method tag = %q, want POST", got.Tags["method"])
	}
	if got.Tags["request_id"] == "" {
		t.Error("request_id tag missing — without it an event cannot be joined against the logs")
	}
}

// TestErrorTracking_TagsCarryTheRouteTemplateNotTheRawPath: tags bypass the
// redaction table by design, so the path tag must be the gin route template. A
// raw path would put a league UUID (or an entry code) into an unscrubbed field
// AND scatter one Sentry issue per id instead of grouping by endpoint.
func TestErrorTracking_TagsCarryTheRouteTemplateNotTheRawPath(t *testing.T) {
	events, _ := runTracked(t, http.MethodGet, "/leagues/by-code/:code",
		"/leagues/by-code/PHX9QT",
		func(c *gin.Context) { _ = c.Error(errors.New("boom")) })

	if len(events) != 1 {
		t.Fatalf("expected 1 event, got %d", len(events))
	}
	if got := events[0].Tags["path"]; got != "/leagues/by-code/:code" {
		t.Errorf("path tag = %q, want the route template", got)
	}
	for _, tag := range events[0].Tags {
		if tag == "PHX9QT" {
			t.Error("raw entry code leaked into a tag")
		}
	}
}

// TestErrorTracking_ClientDrivenStatusesAreNotCaptured pins the noise rule.
// 499 and 504 are already logged at Warn because they mean the CLIENT went away
// or timed out; they are not server faults and must not become events. 504 is
// the sharp case: it is a 5xx, so a naive "capture 5xx" check would report it.
func TestErrorTracking_ClientDrivenStatusesAreNotCaptured(t *testing.T) {
	cases := []struct {
		name       string
		err        error
		wantStatus int
	}{
		{"499 client closed request", context.Canceled, statusClientClosedRequest},
		{"504 gateway timeout", context.DeadlineExceeded, http.StatusGatewayTimeout},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			events, rec := runTracked(t, http.MethodGet, "/leagues", "/leagues",
				func(c *gin.Context) { _ = c.Error(tc.err) })

			if rec.Code != tc.wantStatus {
				t.Fatalf("status = %d, want %d", rec.Code, tc.wantStatus)
			}
			if len(events) != 0 {
				t.Errorf("expected no Sentry event for a %d, got %d", tc.wantStatus, len(events))
			}
		})
	}
}

// TestErrorTracking_4xxIsNotCaptured: user errors are answered directly with
// c.JSON and never recorded via c.Error, so they never reach the capture branch
// at all. Asserted rather than assumed, because a handler that starts calling
// c.Error on a validation failure would otherwise quietly flood the project.
func TestErrorTracking_4xxIsNotCaptured(t *testing.T) {
	events, rec := runTracked(t, http.MethodPost, "/auth/register", "/auth/register",
		func(c *gin.Context) { c.JSON(http.StatusBadRequest, gin.H{"error": "invalid referral code"}) })

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", rec.Code)
	}
	if len(events) != 0 {
		t.Errorf("a 4xx must never become a Sentry event, got %d", len(events))
	}
}

// TestErrorTracking_CapturedMessageIsScrubbed proves the BeforeSend hook is
// actually on the path an HTTP error takes — not just unit-tested in isolation.
func TestErrorTracking_CapturedMessageIsScrubbed(t *testing.T) {
	const jwt = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJkaWQ6cHJpdnk6eHgifQ.c2lnbmF0dXJl"

	events, _ := runTracked(t, http.MethodGet, "/users/self", "/users/self",
		func(c *gin.Context) {
			_ = c.Error(errors.New("privy verify failed for Bearer " + jwt + " (ops@league.fun)"))
		})

	if len(events) != 1 {
		t.Fatalf("expected 1 event, got %d", len(events))
	}
	msg := events[0].Message
	for _, secret := range []string{jwt, "ops@league.fun"} {
		if strings.Contains(msg, secret) {
			t.Errorf("captured message leaked %q: %s", secret, msg)
		}
	}
}

// TestErrorTracking_PanicIsCapturedAndStillReturns500 covers the other half of
// requirement "capture panics and 5xx". sentrygin reports the panic and
// re-raises it, so gin's own Recovery — not this integration — is still what
// produces the response.
func TestErrorTracking_PanicIsCapturedAndStillReturns500(t *testing.T) {
	// Both panic shapes real handlers produce. sentry-go renders an error
	// panic as an Exception and a string panic as a Message, so the assertion
	// is deliberately form-agnostic — what matters is that the panic text
	// arrives at all.
	cases := []struct {
		name  string
		panic any
	}{
		{"string panic", "handler exploded"},
		{"error panic", errors.New("handler exploded")},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			events, rec := runTracked(t, http.MethodGet, "/leagues", "/leagues",
				func(_ *gin.Context) { panic(tc.panic) })

			if rec.Code != http.StatusInternalServerError {
				t.Fatalf("a panicking handler must still yield 500, got %d", rec.Code)
			}
			if len(events) != 1 {
				t.Fatalf("expected the panic to be captured once, got %d events", len(events))
			}

			got := events[0].Message
			for _, ex := range events[0].Exception {
				got += " " + ex.Value
			}
			if !strings.Contains(got, "handler exploded") {
				t.Errorf("panic text missing from the captured event: %q", got)
			}
		})
	}
}

// TestErrorTracking_DormantCapturesNothing is the dormancy proof at the HTTP
// layer: with no DSN the exact same 500 produces no event and no network call.
func TestErrorTracking_DormantCapturesNothing(t *testing.T) {
	if errtrack.Enabled() {
		t.Fatal("test precondition: error tracking should be dormant here")
	}

	gin.SetMode(gin.TestMode)
	engine := gin.New()
	engine.Use(ErrorsMiddleware())
	engine.GET("/leagues", func(c *gin.Context) { _ = c.Error(errors.New("boom")) })

	rec := httptest.NewRecorder()
	engine.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/leagues", nil))

	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want 500 — behaviour must be identical when dormant", rec.Code)
	}
}
