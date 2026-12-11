package middleware

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/errtrack"
)

// statusClientClosedRequest is the non-standard 499 code (nginx convention)
// returned when the client cancels the request before the handler completes.
// Such cancellations are not server faults and must not be logged as errors.
const statusClientClosedRequest = 499

// logLocation is the time zone for log timestamps, read once at package init
// from LOG_TZ and defaulting to "Europe/Rome". It affects log display only:
// scheduling, DB writes and voucher deadlines stay on UTC because nothing here
// touches time.Local.
var logLocation = loadLogLocation()

func loadLogLocation() *time.Location {
	name := os.Getenv("LOG_TZ")
	if name == "" {
		name = "Europe/Rome"
	}
	loc, err := time.LoadLocation(name)
	if err != nil {
		// Missing tzdata or a bad name degrades to UTC rather than panicking.
		return time.UTC
	}
	return loc
}

// LogHandlerOptions renders the slog time attribute in logLocation as RFC3339
// with an explicit offset and leaves every other attribute untouched. It is
// exported so the api binary can build a process-wide slog default that matches
// this middleware's JSON formatting.
func LogHandlerOptions() *slog.HandlerOptions {
	return &slog.HandlerOptions{
		ReplaceAttr: func(groups []string, a slog.Attr) slog.Attr {
			if len(groups) == 0 && a.Key == slog.TimeKey {
				if t, ok := a.Value.Any().(time.Time); ok {
					a.Value = slog.StringValue(t.In(logLocation).Format(time.RFC3339))
				}
			}
			return a
		},
	}
}

// adminAuthPrefix is the route group whose bodies carry admin passwords and
// TOTP codes. The middleware never logs those bodies.
const adminAuthPrefix = "/admin/auth/"

// pushSubscribeRoute carries a Web Push endpoint and its keys. The read-only
// observer reads the API log, and it must not read push_subscriptions
// (docs/DECISIONS.md 2026-11-10 #2).
const pushSubscribeRoute = "/notifications/push/subscribe"

// MaxRequestBodyBytes is the largest request body the API reads. Every body
// is JSON. The largest legitimate one is a league create or an admin schedule
// that carries a coin list, which is tens of kilobytes. 1 MiB leaves a wide
// margin and keeps the memory one unauthenticated request can hold small.
const MaxRequestBodyBytes = 1 << 20

// rejectLargeBody answers 413 and asks the server to close the connection. A
// kept connection makes the server read the rest of the refused body first.
func rejectLargeBody(c *gin.Context) {
	c.Header("Connection", "close")
	c.AbortWithStatusJSON(http.StatusRequestEntityTooLarge, gin.H{"error": "Request body is too large."})
}

func ErrorsMiddleware() gin.HandlerFunc {
	logger := slog.New(slog.NewJSONHandler(errtrack.RedactingWriter(os.Stderr), LogHandlerOptions()))

	return func(c *gin.Context) {
		// label the request/response with a uuid
		requestID := uuid.New().String()
		c.Header("X-Request-ID", requestID)

		// The body is a stream, and a failed request must log it. So the body
		// is read here and given back to the handler. This read runs before
		// authentication and before the rate limit, so MaxRequestBodyBytes
		// bounds it. A declared length over the limit is refused with no read.
		var body []byte
		if c.Request.Body != nil {
			if c.Request.ContentLength > MaxRequestBodyBytes {
				rejectLargeBody(c)
				return
			}
			var err error
			body, err = io.ReadAll(http.MaxBytesReader(c.Writer, c.Request.Body, MaxRequestBodyBytes))
			var tooLarge *http.MaxBytesError
			if errors.As(err, &tooLarge) {
				rejectLargeBody(c)
				return
			}
			c.Request.Body = io.NopCloser(bytes.NewBuffer(body))
		}

		// handle the request
		c.Next()

		// we only act on requests that recorded an error
		if len(c.Errors) == 0 {
			return
		}

		// Distinguish client-driven cancellations from genuine server faults.
		// A canceled context means the client went away before we finished
		// (499); a deadline exceeded means the request timed out (504); a
		// broken pipe or connection reset means the client went away WHILE we
		// were writing the response body — gin's Context.Render pushes that
		// write error into c.Errors directly, ahead of the context ever
		// observing the disconnect, so it reaches here as a raw *net.OpError
		// rather than context.Canceled. None of the three is a server
		// outage, so log them at Warn rather than Error to avoid masking
		// real 500s in the logs.
		//
		// gin's own Context.Error gives every caller the same generic
		// ErrorTypePrivate, so a broken-pipe/reset errno alone cannot tell
		// "our write to the client failed" apart from, say, a database or
		// RPC connection reset a handler surfaced through c.Error — that one
		// must still count as a fault even if the request goes on to answer
		// normally (admin_sponsor_league.go: the money already moved, so it
		// still answers 200 when the audit row fails to write; that failure
		// must not silently disappear because its error happens to be a raw
		// ECONNRESET). c.Writer.Written() alone is not enough to rule that
		// case out, because writing the 200 also flips it true. gin's
		// Context.Render calls c.Abort() in the SAME breath it records the
		// write failure — the only place in this codebase a response is
		// aborted rather than completed — so requiring c.IsAborted() too is
		// what actually pins this to "the write to the client itself failed"
		// rather than "a response happened to get sent this request". A
		// canceled context carries no such ambiguity — pgx surfaces a
		// canceled query as context.Canceled itself, not a raw errno — so it
		// is checked unconditionally.
		//
		// A request can record more than one error (a handler that hits a
		// real bug and then fails to write the error response to a client
		// already gone). Classification therefore requires EVERY recorded
		// error to be client-driven, not just one: a single disconnect-shaped
		// error must never mask a genuine fault sitting beside it in the
		// list, in either order.
		status := http.StatusInternalServerError
		clientError := "An internal server error occurred."
		level := slog.LevelError
		responseStarted := c.Writer.Written() && c.IsAborted()
		allClientDriven, anyCanceled, anyDeadline := true, false, false
		for _, e := range c.Errors {
			isBrokenClientWrite := responseStarted &&
				(errors.Is(e.Err, syscall.EPIPE) || errors.Is(e.Err, syscall.ECONNRESET))
			switch {
			case errors.Is(e.Err, context.Canceled) || isBrokenClientWrite:
				anyCanceled = true
			case errors.Is(e.Err, context.DeadlineExceeded):
				anyDeadline = true
			default:
				allClientDriven = false
			}
		}
		if allClientDriven {
			switch {
			case anyCanceled:
				status = statusClientClosedRequest
				clientError = "Client closed request."
				level = slog.LevelWarn
			case anyDeadline:
				status = http.StatusGatewayTimeout
				clientError = "Request timed out."
				level = slog.LevelWarn
			}
		}

		// Cap the logged body so a large payload can't bloat the logs (and to
		// limit exposure of wallet/token-adjacent fields in error logs).
		const maxLoggedBody = 2048
		loggedBody := string(body)
		if route := routeTemplate(c); strings.HasPrefix(route, adminAuthPrefix) || route == pushSubscribeRoute {
			loggedBody = "(omitted)"
		} else if len(loggedBody) > maxLoggedBody {
			loggedBody = loggedBody[:maxLoggedBody] + "…(truncated)"
		}

		logger.Log(c.Request.Context(), level, "request failed",
			"status", status,
			"method", c.Request.Method,
			"path", c.Request.URL.String(),
			"request_id", requestID,
			"remote_ip", c.ClientIP(),
			"errors", c.Errors.Errors(),
			"body", loggedBody)

		// Report genuine server faults only. The two conditions are stated
		// separately because they encode two different rules:
		//
		//   - status >= 500 keeps 4xx out. A 4xx is the user doing something
		//     wrong, not the server breaking; routed to Sentry it would bury
		//     every real 500 under validation noise. (No 4xx reaches this
		//     branch today — handlers answer those with c.JSON directly rather
		//     than c.Error — so this is a guard against a future handler that
		//     starts recording one.)
		//   - level == Error keeps 499 and 504 out. Both are already logged at
		//     Warn precisely because they are client-driven (the caller went
		//     away; the caller's deadline elapsed) rather than server faults.
		//     The log level IS the existing judgement about what counts as a
		//     fault, so error tracking reuses it instead of inventing a second,
		//     drifting definition. 504 in particular is a 5xx that must NOT
		//     become an event.
		//
		// The request body is deliberately not attached — it stays log-only,
		// above, where it can hold entry codes, amounts and picks. The message
		// itself still goes through errtrack.Scrub, so anything embedded in the
		// error text is redacted before it leaves the process.
		if status >= http.StatusInternalServerError && level == slog.LevelError {
			errtrack.CaptureMessage(
				c.Request.Context(),
				fmt.Sprintf("request failed: %s %s -> %d: %s",
					c.Request.Method, routeTemplate(c), status, strings.Join(c.Errors.Errors(), "; ")),
				map[string]string{
					"method":     c.Request.Method,
					"path":       routeTemplate(c),
					"status":     strconv.Itoa(status),
					"request_id": requestID,
				},
			)
		}

		// A handler that already answered keeps its answer.
		//
		// c.Error RECORDS a fault; it does not decide the response. A handler
		// may legitimately do both — the admin sponsorship answers 200 once the
		// transfer has mined even if the audit insert then fails, because there
		// is no idempotency key and a non-2xx tells the operator to click again,
		// which sends a second transfer. Writing here anyway appended a second
		// JSON object to a body that was already sent, so the client received
		// `{...}{"error":...}` — not valid JSON, and the status stayed 2xx
		// because the header had gone. The caller then saw a parse failure on a
		// successful request, or a success with no parsed body.
		//
		// The log line and the Sentry event above already ran, which is the
		// whole point of recording the error.
		if c.Writer.Written() {
			c.Abort()
			return
		}

		c.AbortWithStatusJSON(status, gin.H{
			"error": clientError,
		})
	}
}

// routeTemplate returns gin's matched route pattern (e.g.
// "/leagues/:league_id/join") rather than the raw request path. Sent as a tag
// — which by design bypasses the redaction table — it must carry no data: the
// template cannot embed a league id, an entry code, or a query string the way
// c.Request.URL.String() (used in the log line above) can, and it groups events
// by endpoint instead of scattering one issue per id. Falls back to the raw
// path in the rare case no route matched.
func routeTemplate(c *gin.Context) string {
	if p := c.FullPath(); p != "" {
		return p
	}
	return c.Request.URL.Path
}
