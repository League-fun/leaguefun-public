package handlers

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/getsentry/sentry-go"
	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/pkg/discord"
	"github.com/League-fun/leaguefun/apps/api/pkg/errtrack"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
)

type joinUnavailableTransport struct {
	mu     sync.Mutex
	events []*sentry.Event
}

func (t *joinUnavailableTransport) Configure(sentry.ClientOptions) {}
func (t *joinUnavailableTransport) SendEvent(e *sentry.Event) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.events = append(t.events, e)
}
func (t *joinUnavailableTransport) Flush(time.Duration) bool              { return true }
func (t *joinUnavailableTransport) FlushWithContext(context.Context) bool { return true }
func (t *joinUnavailableTransport) Close()                                {}

// captureJoinUnavailable records the default logger's lines and the Sentry
// events while the test runs.
func captureJoinUnavailable(t *testing.T) (*bytes.Buffer, *joinUnavailableTransport) {
	t.Helper()
	var logs bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logs, nil)))
	t.Cleanup(func() { slog.SetDefault(previous) })
	transport := &joinUnavailableTransport{}
	teardown, err := errtrack.EnableForTest(transport)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(teardown)
	joinUnavailableReported.Clear()
	t.Cleanup(joinUnavailableReported.Clear)
	return &logs, transport
}

// joinUnavailableLines returns the "join unavailable" log records.
func joinUnavailableLines(t *testing.T, logs *bytes.Buffer) []map[string]any {
	t.Helper()
	var lines []map[string]any
	for _, line := range strings.Split(strings.TrimSpace(logs.String()), "\n") {
		var record map[string]any
		if line == "" || json.Unmarshal([]byte(line), &record) != nil || record["msg"] != "join unavailable" {
			continue
		}
		lines = append(lines, record)
	}
	return lines
}

// joinRecordingErrors serves the harness join and fails the test when the
// handler records an error for ErrorsMiddleware, which would report the 503 a
// second time, as a 500.
func joinRecordingErrors(t *testing.T, h solanaHarness) *httptest.ResponseRecorder {
	t.Helper()
	engine := gin.New()
	engine.POST("/leagues/:league_id/join", func(c *gin.Context) {
		c.Set("user", models.User{PrivyUserID: "did:privy:solana-joiner"})
		c.Next()
		if len(c.Errors) != 0 {
			t.Errorf("the join recorded errors for the middleware: %v", c.Errors.Errors())
		}
	}, h.app.HandleJoinLeague)
	return doJoinLeague(engine, h.league.ID, joinRequestBody(t, solanaJoinWallet, membershipCaptain, membershipPlayers))
}

// A Solana RPC that refuses the token account read answers 503. The API log
// names the cause with the league and chain, and never the keyed RPC URL. A
// burst of joins reports once to Sentry.
func TestSolanaJoinUnavailableLogsTheRPCCause(t *testing.T) {
	logs, transport := captureJoinUnavailable(t)
	h := newSolanaHarness(t, time.Now().Add(time.Hour))
	const pathMarker = "rpc-path-marker-for-redaction"
	quota := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, `{"error":"Monthly capacity limit exceeded"}`, http.StatusTooManyRequests)
	}))
	t.Cleanup(quota.Close)
	rpc, err := solanatx.NewRPC(quota.URL+"/v2/"+pathMarker, nil)
	if err != nil {
		t.Fatal(err)
	}
	h.app.chains.config.SolanaRPC = rpc

	for range 2 {
		rec := joinRecordingErrors(t, h)
		if rec.Code != http.StatusServiceUnavailable || rec.Body.String() != `{"error":"`+errSolanaUnreadable.Error()+`"}` {
			t.Fatalf("join = %d %s, want 503 %q", rec.Code, rec.Body, errSolanaUnreadable)
		}
	}

	lines := joinUnavailableLines(t, logs)
	if len(lines) != 2 {
		t.Fatalf("join unavailable lines = %d, want one per request:\n%s", len(lines), logs)
	}
	line := lines[0]
	if line["level"] != "ERROR" || line["league"] != h.league.ID.String() || line["chain"] != testDevnetChain ||
		line["cause"] != causeSolanaUnreadable || !strings.Contains(line["err"].(string), "HTTP 429") {
		t.Fatalf("log line = %v, want the league, the chain and the HTTP 429 cause", line)
	}
	if strings.Contains(logs.String(), pathMarker) || strings.Contains(logs.String(), quota.URL) {
		t.Fatalf("the log carries the RPC URL or its key:\n%s", logs)
	}
	if len(transport.events) != 1 {
		t.Fatalf("Sentry events = %d, want 1 for the burst", len(transport.events))
	}
	event := transport.events[0]
	if !strings.Contains(event.Message, "HTTP 429") || strings.Contains(event.Message, pathMarker) ||
		event.Tags["cause"] != causeSolanaUnreadable || event.Tags["chain"] != testDevnetChain || event.Tags["status"] != "503" {
		t.Fatalf("Sentry event = %q %v", event.Message, event.Tags)
	}
}

// An RPC that does not answer before the client timeout is a server fault:
// the 503 logs at Error and reports, though the error wraps
// context.DeadlineExceeded.
func TestSolanaJoinUnavailableReportsAnRPCTimeout(t *testing.T) {
	logs, transport := captureJoinUnavailable(t)
	h := newSolanaHarness(t, time.Now().Add(time.Hour))
	release := make(chan struct{})
	hung := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { <-release }))
	t.Cleanup(hung.Close)
	t.Cleanup(func() { close(release) })
	rpc, err := solanatx.NewRPC(hung.URL, &http.Client{Timeout: 50 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	h.app.chains.config.SolanaRPC = rpc

	if rec := joinRecordingErrors(t, h); rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("join = %d %s, want 503", rec.Code, rec.Body)
	}
	lines := joinUnavailableLines(t, logs)
	if len(lines) != 1 || lines[0]["level"] != "ERROR" || lines[0]["cause"] != causeSolanaUnreadable {
		t.Fatalf("join unavailable lines = %v, want one Error line", lines)
	}
	if _, _, err := rpc.Accounts(context.Background(), []solanatx.PublicKey{{1}}, solanatx.Confirmed); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("the RPC timeout error %v does not wrap context.DeadlineExceeded, so the case tests nothing", err)
	}
	if len(transport.events) != 1 {
		t.Fatalf("Sentry events = %d, want 1", len(transport.events))
	}
}

// A Discord gate that cannot be checked answers 503 and logs why.
func TestSolanaJoinUnavailableLogsTheDiscordCause(t *testing.T) {
	logs, _ := captureJoinUnavailable(t)
	h := newSolanaHarness(t, time.Now().Add(time.Hour))
	guildID := "12345678901234567"
	h.league.DiscordGuildID = &guildID
	h.leagues.league.DiscordGuildID = &guildID
	resolver := &privy.MockResolver{}
	resolver.SetDiscordUserID("did:privy:solana-joiner", snowflakeAt(time.Now().Add(-365*24*time.Hour)))
	h.app.PrivyDiscord = resolver
	h.app.ConfigureDiscordEligibility(&eligibilityMembers{err: discord.ErrUnavailable}, 30)

	if rec := joinRecordingErrors(t, h); rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("join = %d %s, want 503", rec.Code, rec.Body)
	}
	lines := joinUnavailableLines(t, logs)
	if len(lines) != 1 || lines[0]["cause"] != causeDiscordUnavailable || lines[0]["chain"] != testDevnetChain ||
		!strings.Contains(lines[0]["err"].(string), discord.ErrUnavailable.Error()) {
		t.Fatalf("join unavailable lines = %v", lines)
	}
}
