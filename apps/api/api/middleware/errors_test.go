package middleware

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/pkg/errtrack"
)

// runWithError drives a request through ErrorsMiddleware where the handler
// records the given error, and returns the HTTP recorder plus the captured
// JSON log line emitted to stderr.
func runWithError(t *testing.T, recordedErr error) (*httptest.ResponseRecorder, map[string]any) {
	t.Helper()
	gin.SetMode(gin.TestMode)

	// ErrorsMiddleware logs to os.Stderr; redirect it via an OS pipe so we can
	// assert on the emitted level (Warn vs Error).
	origStderr := os.Stderr
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatalf("os.Pipe: %v", err)
	}
	os.Stderr = w
	defer func() { os.Stderr = origStderr }()

	engine := gin.New()
	engine.Use(ErrorsMiddleware())
	engine.GET("/leagues", func(c *gin.Context) { _ = c.Error(recordedErr) })

	req := httptest.NewRequest(http.MethodGet, "/leagues", nil)
	rec := httptest.NewRecorder()
	engine.ServeHTTP(rec, req)

	_ = w.Close()
	os.Stderr = origStderr

	var logLine map[string]any
	scanner := bufio.NewScanner(r)
	if scanner.Scan() {
		if jerr := json.Unmarshal(scanner.Bytes(), &logLine); jerr != nil {
			t.Fatalf("log line not JSON: %v (%q)", jerr, scanner.Text())
		}
	}
	return rec, logLine
}

func TestErrorsMiddleware_ContextCanceledIsNot500(t *testing.T) {
	rec, logLine := runWithError(t, context.Canceled)

	if rec.Code != statusClientClosedRequest {
		t.Fatalf("expected status %d for context.Canceled, got %d", statusClientClosedRequest, rec.Code)
	}
	if rec.Code == http.StatusInternalServerError {
		t.Fatalf("context.Canceled must not map to 500")
	}

	var body map[string]string
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("response body not JSON: %v (%s)", err, rec.Body.String())
	}
	if !strings.Contains(strings.ToLower(body["error"]), "client closed") {
		t.Fatalf("expected client-closed message, got %q", body["error"])
	}

	if lvl, _ := logLine["level"].(string); lvl != "WARN" {
		t.Fatalf("expected WARN-level log for context.Canceled, got %q (line: %v)", lvl, logLine)
	}
}

func TestErrorsMiddleware_DeadlineExceededIs504(t *testing.T) {
	rec, logLine := runWithError(t, context.DeadlineExceeded)

	if rec.Code != http.StatusGatewayTimeout {
		t.Fatalf("expected status %d for context.DeadlineExceeded, got %d", http.StatusGatewayTimeout, rec.Code)
	}
	if lvl, _ := logLine["level"].(string); lvl != "WARN" {
		t.Fatalf("expected WARN-level log for context.DeadlineExceeded, got %q", lvl)
	}
}

func TestErrorsMiddleware_GenericErrorStill500(t *testing.T) {
	rec, logLine := runWithError(t, errors.New("boom"))

	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("expected status 500 for generic error, got %d", rec.Code)
	}
	if lvl, _ := logLine["level"].(string); lvl != "ERROR" {
		t.Fatalf("expected ERROR-level log for generic error, got %q", lvl)
	}
}

// TestErrorsMiddleware_WrappedContextCanceled ensures errors.Is unwrapping
// works (e.g. a handler that wraps the cancellation with fmt.Errorf).
func TestErrorsMiddleware_WrappedContextCanceled(t *testing.T) {
	wrapped := errors.Join(errors.New("query failed"), context.Canceled)
	rec, _ := runWithError(t, wrapped)
	if rec.Code != statusClientClosedRequest {
		t.Fatalf("expected wrapped context.Canceled to map to %d, got %d", statusClientClosedRequest, rec.Code)
	}
}

// runWithErrorAfterResponseStarted mirrors runWithError, except the handler
// reproduces exactly what gin's own Context.Render does when its write to the
// client fails: WriteHeaderNow (flips c.Writer.Written()), record the error,
// then Abort — the same sequence, in the same order, so the middleware sees
// what it would see from a real broken-pipe write, not an approximation of
// it. Since the response has already started, the recorder's own status is
// whatever was sent BEFORE the failure (200 here) and cannot retroactively
// become 499; the log line is what carries the middleware's actual verdict.
func runWithErrorAfterResponseStarted(t *testing.T, recordedErr error) map[string]any {
	t.Helper()
	gin.SetMode(gin.TestMode)

	origStderr := os.Stderr
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatalf("os.Pipe: %v", err)
	}
	os.Stderr = w
	defer func() { os.Stderr = origStderr }()

	engine := gin.New()
	engine.Use(ErrorsMiddleware())
	engine.GET("/leagues", func(c *gin.Context) {
		c.Status(http.StatusOK)
		c.Writer.WriteHeaderNow()
		_ = c.Error(recordedErr)
		c.Abort()
	})

	req := httptest.NewRequest(http.MethodGet, "/leagues", nil)
	rec := httptest.NewRecorder()
	engine.ServeHTTP(rec, req)

	_ = w.Close()
	os.Stderr = origStderr

	var logLine map[string]any
	scanner := bufio.NewScanner(r)
	if scanner.Scan() {
		if jerr := json.Unmarshal(scanner.Bytes(), &logLine); jerr != nil {
			t.Fatalf("log line not JSON: %v (%q)", jerr, scanner.Text())
		}
	}
	return logLine
}

// A client that disconnects mid-response fails gin's write of the body, not
// the request's context: gin.Context.Render pushes that write error into
// c.Errors directly, ahead of the context ever observing the disconnect. It
// must map the same way context.Canceled does, or a closed tab reports as a
// false server fault.
func TestErrorsMiddleware_BrokenPipeAfterResponseStartedIsNot500(t *testing.T) {
	netErr := &net.OpError{
		Op:  "write",
		Net: "tcp",
		Err: &os.SyscallError{Syscall: "write", Err: syscall.EPIPE},
	}
	logLine := runWithErrorAfterResponseStarted(t, netErr)

	if lvl, _ := logLine["level"].(string); lvl != "WARN" {
		t.Fatalf("expected WARN-level log for a broken pipe, got %q (line: %v)", lvl, logLine)
	}
	if status, _ := logLine["status"].(float64); int(status) != statusClientClosedRequest {
		t.Fatalf("expected logged status %d for a broken pipe, got %v", statusClientClosedRequest, logLine["status"])
	}
}

func TestErrorsMiddleware_ConnectionResetAfterResponseStartedIsNot500(t *testing.T) {
	netErr := &net.OpError{
		Op:  "write",
		Net: "tcp",
		Err: &os.SyscallError{Syscall: "write", Err: syscall.ECONNRESET},
	}
	logLine := runWithErrorAfterResponseStarted(t, netErr)

	if status, _ := logLine["status"].(float64); int(status) != statusClientClosedRequest {
		t.Fatalf("expected logged status %d for a connection reset, got %v", statusClientClosedRequest, logLine["status"])
	}
}

// gin gives every c.Error call the same generic type, so a broken-pipe/reset
// errno alone cannot tell "our write to the client failed" apart from, say, a
// database connection a handler lost before ever writing a response. Only
// c.Writer.Written() does — and this is the case where it is false. It must
// still count as a genuine 500, or a real outage goes unreported as quietly
// as the bug this middleware exists to fix.
func TestErrorsMiddleware_BrokenPipeBeforeResponseStartedStill500(t *testing.T) {
	netErr := &net.OpError{
		Op:  "read",
		Net: "tcp",
		Err: &os.SyscallError{Syscall: "read", Err: syscall.ECONNRESET},
	}
	rec, logLine := runWithError(t, netErr)

	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("expected status 500 for a connection reset with no response started, got %d", rec.Code)
	}
	if lvl, _ := logLine["level"].(string); lvl != "ERROR" {
		t.Fatalf("expected ERROR-level log for a connection reset with no response started, got %q", lvl)
	}
}

// runWithTwoErrors drives a request where the handler records both given
// errors, in that order, after starting the response — so a disconnect-shaped
// second error is exactly what gin's own Context.Render would add on top of a
// bug the handler already recorded.
func runWithTwoErrors(t *testing.T, first, second error) (*httptest.ResponseRecorder, map[string]any) {
	t.Helper()
	gin.SetMode(gin.TestMode)

	origStderr := os.Stderr
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatalf("os.Pipe: %v", err)
	}
	os.Stderr = w
	defer func() { os.Stderr = origStderr }()

	engine := gin.New()
	engine.Use(ErrorsMiddleware())
	engine.GET("/leagues", func(c *gin.Context) {
		_ = c.Error(first)
		c.Status(http.StatusInternalServerError)
		c.Writer.WriteHeaderNow()
		_ = c.Error(second)
		c.Abort()
	})

	req := httptest.NewRequest(http.MethodGet, "/leagues", nil)
	rec := httptest.NewRecorder()
	engine.ServeHTTP(rec, req)

	_ = w.Close()
	os.Stderr = origStderr

	var logLine map[string]any
	scanner := bufio.NewScanner(r)
	if scanner.Scan() {
		if jerr := json.Unmarshal(scanner.Bytes(), &logLine); jerr != nil {
			t.Fatalf("log line not JSON: %v (%q)", jerr, scanner.Text())
		}
	}
	return rec, logLine
}

// A handler can hit a real bug AND then fail to write the error response to a
// client that is already gone — c.Errors then holds both. A disconnect-shaped
// error anywhere in that list must never mask the fault beside it: the fault
// must still reach Sentry, in either order.
func TestErrorsMiddleware_RealFaultBesideBrokenPipeStays500_FaultFirst(t *testing.T) {
	realBug := errors.New("nil pointer in prize calculation")
	brokenPipe := &net.OpError{
		Op:  "write",
		Net: "tcp",
		Err: &os.SyscallError{Syscall: "write", Err: syscall.EPIPE},
	}
	_, logLine := runWithTwoErrors(t, realBug, brokenPipe)

	if lvl, _ := logLine["level"].(string); lvl != "ERROR" {
		t.Fatalf("a real fault beside a broken pipe must stay ERROR, got %q (line: %v)", lvl, logLine)
	}
	if status, _ := logLine["status"].(float64); int(status) != http.StatusInternalServerError {
		t.Fatalf("a real fault beside a broken pipe must stay 500, got %v", logLine["status"])
	}
}

// A store, RPC or Privy client call can fail with a connection reset that
// unwraps to the same errno as a broken response write — but wrapped in the
// %w chains those call sites actually use (fmt.Errorf("query: %w", …)), not
// a bare *net.OpError. errors.Is must still see through that, and — with no
// response ever attempted — the request must stay a genuine fault.
func TestErrorsMiddleware_WrappedConnectionResetBeforeResponseStartedStill500(t *testing.T) {
	readReset := &net.OpError{
		Op:  "read",
		Net: "tcp",
		Err: &os.SyscallError{Syscall: "read", Err: syscall.ECONNRESET},
	}
	wrapped := fmt.Errorf("query snapshot: %w", readReset)
	rec, logLine := runWithError(t, wrapped)

	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("expected status 500 for a wrapped connection reset with no response started, got %d", rec.Code)
	}
	if lvl, _ := logLine["level"].(string); lvl != "ERROR" {
		t.Fatalf("expected ERROR-level log for a wrapped connection reset with no response started, got %q", lvl)
	}
}

// admin_sponsor_league.go's exact shape: the money already moved, so the
// handler still answers 200 even when the audit row fails to write — it
// records that failure with c.Error and never aborts. If the audit failure
// happens to be a raw connection reset, c.Writer.Written() alone would call
// this a client disconnect (the 200 flips it true) even though the client
// got its answer and a real fault is what actually happened. Requiring
// c.IsAborted() too is what keeps this a genuine 500: gin never aborts a
// request that goes on to answer normally.
func TestErrorsMiddleware_ConnectionResetBesideASuccessfulWriteStays500(t *testing.T) {
	gin.SetMode(gin.TestMode)
	origStderr := os.Stderr
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatalf("os.Pipe: %v", err)
	}
	os.Stderr = w
	defer func() { os.Stderr = origStderr }()

	auditErr := &net.OpError{
		Op:  "write",
		Net: "tcp",
		Err: &os.SyscallError{Syscall: "write", Err: syscall.ECONNRESET},
	}

	engine := gin.New()
	engine.Use(ErrorsMiddleware())
	engine.POST("/admin/leagues/x/sponsor", func(c *gin.Context) {
		_ = c.Error(fmt.Errorf("league x sponsored on chain but the audit row was not written: %w", auditErr))
		c.JSON(http.StatusOK, gin.H{"league_id": "x", "amount_cents": 2500})
	})

	req := httptest.NewRequest(http.MethodPost, "/admin/leagues/x/sponsor", nil)
	rec := httptest.NewRecorder()
	engine.ServeHTTP(rec, req)
	_ = w.Close()
	os.Stderr = origStderr

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 — the handler had already answered", rec.Code)
	}

	var logLine map[string]any
	scanner := bufio.NewScanner(r)
	if scanner.Scan() {
		if jerr := json.Unmarshal(scanner.Bytes(), &logLine); jerr != nil {
			t.Fatalf("log line not JSON: %v (%q)", jerr, scanner.Text())
		}
	}
	if lvl, _ := logLine["level"].(string); lvl != "ERROR" {
		t.Fatalf("a connection reset beside a successful write must stay ERROR, got %q (line: %v)", lvl, logLine)
	}
	if status, _ := logLine["status"].(float64); int(status) != http.StatusInternalServerError {
		t.Fatalf("a connection reset beside a successful write must stay 500, got %v", logLine["status"])
	}
}

func TestErrorsMiddleware_RealFaultBesideBrokenPipeStays500_BrokenPipeFirst(t *testing.T) {
	brokenPipe := &net.OpError{
		Op:  "write",
		Net: "tcp",
		Err: &os.SyscallError{Syscall: "write", Err: syscall.EPIPE},
	}
	realBug := errors.New("nil pointer in prize calculation")
	_, logLine := runWithTwoErrors(t, brokenPipe, realBug)

	if lvl, _ := logLine["level"].(string); lvl != "ERROR" {
		t.Fatalf("a real fault beside a broken pipe must stay ERROR, got %q (line: %v)", lvl, logLine)
	}
	if status, _ := logLine["status"].(float64); int(status) != http.StatusInternalServerError {
		t.Fatalf("a real fault beside a broken pipe must stay 500, got %v", logLine["status"])
	}
}

// TestLogTimestampRenderedInLocalZone verifies that the slog handler renders the
// time attribute in the configured zone (Europe/Rome) with an explicit offset,
// so a maintainer in CEST does not read UTC logs as "2h behind".
func TestLogTimestampRenderedInLocalZone(t *testing.T) {
	rome, err := time.LoadLocation("Europe/Rome")
	if err != nil {
		t.Skipf("tzdata unavailable in test environment: %v", err)
	}

	// Force the package-level location to Rome for a deterministic assertion,
	// independent of LOG_TZ in the environment.
	prev := logLocation
	logLocation = rome
	t.Cleanup(func() { logLocation = prev })

	var buf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&buf, LogHandlerOptions()))

	// A known summer instant: 2026-07-01 10:00:00 UTC == 12:00:00 +02:00 (CEST).
	known := time.Date(2026, time.July, 1, 10, 0, 0, 0, time.UTC)
	rec := slog.NewRecord(known, slog.LevelError, "request failed", 0)
	if err := logger.Handler().Handle(t.Context(), rec); err != nil {
		t.Fatalf("handler.Handle failed: %v", err)
	}

	var out map[string]any
	if err := json.Unmarshal(buf.Bytes(), &out); err != nil {
		t.Fatalf("log output is not valid JSON: %v\noutput: %s", err, buf.String())
	}

	tsRaw, ok := out[slog.TimeKey]
	if !ok {
		t.Fatalf("log output missing %q field: %s", slog.TimeKey, buf.String())
	}
	ts, ok := tsRaw.(string)
	if !ok {
		t.Fatalf("expected %q to be a string, got %T", slog.TimeKey, tsRaw)
	}

	const want = "2026-07-01T12:00:00+02:00"
	if ts != want {
		t.Errorf("timestamp not rendered in Europe/Rome (CEST):\n got: %s\nwant: %s", ts, want)
	}
}

// TestLoadLogLocationFallsBackToUTC ensures a bad zone name degrades to UTC
// instead of panicking, so a missing tzdata image never crashes the API.
func TestLoadLogLocationFallsBackToUTC(t *testing.T) {
	t.Setenv("LOG_TZ", "Not/AReal_Zone")
	if got := loadLogLocation(); got != time.UTC {
		t.Errorf("expected UTC fallback for invalid LOG_TZ, got %v", got)
	}
}

// A handler that already answered keeps its answer, and its body stays valid
// JSON.
//
// c.Error RECORDS a fault; it does not decide the response. The admin
// sponsorship answers 200 once the transfer has mined even when the audit insert
// then fails, because there is no idempotency key and a non-2xx tells the
// operator to click again — which sends a second transfer. Appending the
// middleware's own body there produced `{...}{"error":...}`: not parseable, on a
// 2xx, so the caller saw either a parse failure on a successful request or a
// success with nothing in it.
func TestErrorsMiddleware_DoesNotAppendToAnAnsweredRequest(t *testing.T) {
	gin.SetMode(gin.TestMode)
	origStderr := os.Stderr
	_, w, err := os.Pipe()
	if err != nil {
		t.Fatalf("os.Pipe: %v", err)
	}
	os.Stderr = w
	defer func() { os.Stderr = origStderr }()

	engine := gin.New()
	engine.Use(ErrorsMiddleware())
	engine.POST("/admin/leagues/x/sponsor", func(c *gin.Context) {
		// The money moved; the audit row did not.
		_ = c.Error(errors.New("audit insert failed"))
		c.JSON(http.StatusOK, gin.H{"league_id": "x", "amount_cents": 2500})
	})

	req := httptest.NewRequest(http.MethodPost, "/admin/leagues/x/sponsor", nil)
	rec := httptest.NewRecorder()
	engine.ServeHTTP(rec, req)
	_ = w.Close()
	os.Stderr = origStderr

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 — the handler had already answered", rec.Code)
	}
	var body map[string]any
	if jerr := json.Unmarshal(rec.Body.Bytes(), &body); jerr != nil {
		t.Fatalf("body is not valid JSON (%v): %q", jerr, rec.Body.String())
	}
	if _, appended := body["error"]; appended {
		t.Errorf("the middleware overwrote the handler's answer: %q", rec.Body.String())
	}
	if body["amount_cents"] == nil {
		t.Errorf("the handler's own body did not survive: %q", rec.Body.String())
	}
}

// captureErrorLog serves one request whose handler records an error and
// returns everything ErrorsMiddleware wrote to stderr.
func captureErrorLog(t *testing.T, method, path, reqBody string) string {
	t.Helper()
	gin.SetMode(gin.TestMode)
	origStderr := os.Stderr
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatalf("os.Pipe: %v", err)
	}
	os.Stderr = w
	defer func() { os.Stderr = origStderr }()

	engine := gin.New()
	engine.Use(ErrorsMiddleware())
	engine.Handle(method, path, func(c *gin.Context) { _ = c.Error(errors.New("db down")) })
	req := httptest.NewRequest(method, path, strings.NewReader(reqBody))
	engine.ServeHTTP(httptest.NewRecorder(), req)

	_ = w.Close()
	os.Stderr = origStderr
	var out bytes.Buffer
	if _, err := out.ReadFrom(r); err != nil {
		t.Fatalf("read log: %v", err)
	}
	if out.Len() == 0 {
		t.Fatal("expected a log line")
	}
	return out.String()
}

func TestErrorsMiddleware_AdminAuthBodyIsNotLogged(t *testing.T) {
	const password = "hunter2-plaintext-password"
	out := captureErrorLog(t, http.MethodPost, "/admin/auth/login",
		`{"email":"a@example.com","password":"`+password+`"}`)
	if strings.Contains(out, password) {
		t.Fatalf("log carries the admin password: %s", out)
	}
}

func TestErrorsMiddleware_PushSubscribeBodyIsNotLogged(t *testing.T) {
	const key = "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u"
	out := captureErrorLog(t, http.MethodPost, "/notifications/push/subscribe",
		`{"endpoint":"https://push.example.com/x","keys":{"p256dh":"`+key+`","auth":"tBHItJI5svbpez7KI4CCXg"}}`)
	if strings.Contains(out, key) {
		t.Fatalf("log carries a Web Push key: %s", out)
	}
}

func TestErrorsMiddleware_LogIsRedacted(t *testing.T) {
	const secret = "registered-secret-value-0123456789"
	errtrack.RegisterSecrets(secret)
	out := captureErrorLog(t, http.MethodPost, "/leagues", `{"token":"`+secret+`"}`)
	if strings.Contains(out, secret) {
		t.Fatalf("log carries a registered secret: %s", out)
	}
	if !strings.Contains(out, "token") {
		t.Fatalf("a non-auth body should still be logged: %s", out)
	}
}

// countingBody is a request body of a fixed size that records how many bytes
// the server read from it. It is not a type net/http knows, so the request has
// no declared length, as with a chunked upload.
type countingBody struct {
	remaining int64
	read      int64
}

func (b *countingBody) Read(p []byte) (int, error) {
	if b.remaining == 0 {
		return 0, io.EOF
	}
	n := int64(len(p))
	if n > b.remaining {
		n = b.remaining
	}
	for i := range p[:n] {
		p[i] = 'A'
	}
	b.remaining -= n
	b.read += n
	return int(n), nil
}

func serveBody(t *testing.T, req *http.Request) (rec *httptest.ResponseRecorder, handlerSaw int) {
	t.Helper()
	gin.SetMode(gin.TestMode)
	handlerSaw = -1
	engine := gin.New()
	engine.Use(ErrorsMiddleware())
	engine.POST("/leagues", func(c *gin.Context) {
		got, err := io.ReadAll(c.Request.Body)
		if err != nil {
			t.Errorf("handler read: %v", err)
		}
		handlerSaw = len(got)
		c.Status(http.StatusNoContent)
	})
	rec = httptest.NewRecorder()
	engine.ServeHTTP(rec, req)
	return rec, handlerSaw
}

// The middleware reads the body before authentication. A body with no declared
// length must stop at the limit, and the handler must not run.
func TestErrorsMiddleware_OverLimitBodyIs413AndIsNotFullyRead(t *testing.T) {
	body := &countingBody{remaining: 32 * MaxRequestBodyBytes}
	req := httptest.NewRequest(http.MethodPost, "/leagues", body)
	if req.ContentLength != -1 {
		t.Fatalf("ContentLength = %d, want -1 (no declared length)", req.ContentLength)
	}

	rec, handlerSaw := serveBody(t, req)

	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("status = %d, want 413", rec.Code)
	}
	if handlerSaw != -1 {
		t.Fatalf("the handler ran and read %d bytes", handlerSaw)
	}
	// http.MaxBytesReader reads one byte past the limit to tell "at the limit"
	// from "over the limit". bytes.Buffer growth can ask for more in one call,
	// but MaxBytesReader caps each call at limit+1 in total.
	if body.read > MaxRequestBodyBytes+1 {
		t.Fatalf("read %d bytes of the body, want at most %d", body.read, MaxRequestBodyBytes+1)
	}
	if got := rec.Header().Get("Connection"); got != "close" {
		t.Fatalf("Connection = %q, want close", got)
	}
}

func TestErrorsMiddleware_DeclaredOverLimitBodyIs413WithNoRead(t *testing.T) {
	body := &countingBody{remaining: MaxRequestBodyBytes + 1}
	req := httptest.NewRequest(http.MethodPost, "/leagues", body)
	req.ContentLength = MaxRequestBodyBytes + 1

	rec, handlerSaw := serveBody(t, req)

	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("status = %d, want 413", rec.Code)
	}
	if handlerSaw != -1 || body.read != 0 {
		t.Fatalf("handler saw %d bytes, server read %d bytes, want no handler and no read", handlerSaw, body.read)
	}
}

// An unmatched route runs the same middleware, so it has the same limit.
func TestErrorsMiddleware_OverLimitBodyOnUnknownRouteIs413(t *testing.T) {
	body := &countingBody{remaining: 32 * MaxRequestBodyBytes}
	rec, _ := serveBody(t, httptest.NewRequest(http.MethodPost, "/no/such/route", body))
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("status = %d, want 413", rec.Code)
	}
	if body.read > MaxRequestBodyBytes+1 {
		t.Fatalf("read %d bytes of the body, want at most %d", body.read, MaxRequestBodyBytes+1)
	}
}

func TestErrorsMiddleware_BodyAtLimitReachesTheHandlerWhole(t *testing.T) {
	body := &countingBody{remaining: MaxRequestBodyBytes}
	rec, handlerSaw := serveBody(t, httptest.NewRequest(http.MethodPost, "/leagues", body))
	if rec.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", rec.Code)
	}
	if handlerSaw != MaxRequestBodyBytes {
		t.Fatalf("handler saw %d bytes, want %d", handlerSaw, MaxRequestBodyBytes)
	}
}
