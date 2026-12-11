package main

import (
	"fmt"
	"log"
	"log/slog"
	"os"
	"strings"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/errtrack"
)

// logLocation is the time zone for scheduler log timestamps, read once from
// LOG_TZ (default "Europe/Rome") to match api/middleware/errors.go. It affects
// display only: scheduling math, database writes and voucher deadlines stay on
// UTC, because nothing here touches time.Local.
var logLocation = loadLogLocation()

func loadLogLocation() *time.Location {
	name := os.Getenv("LOG_TZ")
	if name == "" {
		name = "Europe/Rome"
	}
	loc, err := time.LoadLocation(name)
	if err != nil {
		// Missing tzdata or a bad name must not panic a headless process.
		return time.UTC
	}
	return loc
}

// logHandlerOptions renders the slog time attribute in logLocation as RFC3339
// with an explicit offset, leaving every other attribute untouched. It copies
// api/middleware.LogHandlerOptions so the scheduler and the API emit compatible
// JSON log lines. Importing that package instead would pull gin, uuid and
// net/http into a headless cron process.
func logHandlerOptions() *slog.HandlerOptions {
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

// initLogging installs a process-wide slog JSON default matching the API's
// formatting. main calls it before any logf or logln fires.
func initLogging() {
	log.SetOutput(errtrack.RedactingWriter(os.Stderr))
	slog.SetDefault(slog.New(slog.NewJSONHandler(errtrack.RedactingWriter(os.Stderr), logHandlerOptions())))
}

// enableErrorForwarding re-installs the process-wide logger with pkg/errtrack's
// handler around the same JSON handler, so Error records also reach error
// tracking. That covers every logf, logln and logErrorf call site, which is why
// the scheduler needs no per-call-site instrumentation.
//
// main calls it only when a DSN is configured. It is separate from initLogging
// because initLogging must run before config loading, so a boot failure is still
// structured, while the DSN exists only afterwards. A dormant process keeps the
// unwrapped handler rather than a wrapper that checks a flag on every record.
func enableErrorForwarding() {
	slog.SetDefault(slog.New(errtrack.NewSlogHandler(
		slog.NewJSONHandler(errtrack.RedactingWriter(os.Stderr), logHandlerOptions()),
	)))
}

// logf formats a printf-style message and emits it as one slog Info record. A
// trailing newline is trimmed, because slog adds its own line break and a
// literal \n inside a JSON string field is noise.
func logf(format string, args ...any) {
	slog.Info(formatMsg(format, args...))
}

// logln emits args as one slog Info record. It calls fmt.Sprint directly rather
// than formatMsg, so vet's printf checker does not treat it as printf-style.
func logln(args ...any) {
	slog.Info(strings.TrimRight(fmt.Sprint(args...), "\n"))
}

// logErrorf mirrors logf at Error level. The WARN- and ERROR-prefixed lines use
// it so an operator can filter on level instead of grepping message text; the
// caller's own prefix is kept. The exception is a WARN that reports to Sentry
// with its own fingerprint (logCoverageWarnings, the stranded claimable line):
// it logs at Info, because the Error forwarder would add a second event.
func logErrorf(format string, args ...any) {
	slog.Error(formatMsg(format, args...))
}

// formatMsg renders format and args with Sprintf when a format string is given
// and Sprint otherwise, then trims a trailing newline for slog's "msg" field.
func formatMsg(format string, args ...any) string {
	var msg string
	if format == "" {
		msg = fmt.Sprint(args...)
	} else {
		msg = fmt.Sprintf(format, args...)
	}
	return strings.TrimRight(msg, "\n")
}
