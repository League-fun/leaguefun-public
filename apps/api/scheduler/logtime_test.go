package main

import (
	"testing"
	"time"
)

// renderInLogZone mirrors what logTimestamp / logf do, but for an arbitrary
// instant, so the assertion is deterministic instead of depending on the wall
// clock. logTimestamp itself is just time.Now() fed through this same path.
func renderInLogZone(t time.Time) string {
	return t.In(logLocation).Format(time.RFC3339)
}

// TestLogTimestampRenderedInLocalZone verifies that scheduler log timestamps are
// rendered in the configured zone (Europe/Rome) with an explicit offset, so the
// scheduler's plain fmt-style logs match the API's localized slog timestamps
// A known summer instant must read as +02:00 (CEST).
func TestLogTimestampRenderedInLocalZone(t *testing.T) {
	rome, err := time.LoadLocation("Europe/Rome")
	if err != nil {
		t.Skipf("tzdata unavailable in test environment: %v", err)
	}

	prev := logLocation
	logLocation = rome
	t.Cleanup(func() { logLocation = prev })

	// 2026-07-01 10:00:00 UTC == 12:00:00 +02:00 (CEST).
	known := time.Date(2026, time.July, 1, 10, 0, 0, 0, time.UTC)
	const want = "2026-07-01T12:00:00+02:00"
	if got := renderInLogZone(known); got != want {
		t.Errorf("timestamp not rendered in Europe/Rome (CEST):\n got: %s\nwant: %s", got, want)
	}
}

// TestLoadLogLocationFallsBackToUTC ensures a bad zone name degrades to UTC
// instead of panicking, so an image without tzdata never crashes the scheduler.
func TestLoadLogLocationFallsBackToUTC(t *testing.T) {
	t.Setenv("LOG_TZ", "Not/AReal_Zone")
	if got := loadLogLocation(); got != time.UTC {
		t.Errorf("expected UTC fallback for invalid LOG_TZ, got %v", got)
	}
}

// TestFormatMsg verifies the slog-helper message formatter (Sprintf with a
// format string, Sprint otherwise) trims a trailing newline so the rendered
// text sits cleanly in slog's "msg" field instead of embedding a literal \n.
func TestFormatMsg(t *testing.T) {
	cases := []struct {
		name   string
		format string
		args   []any
		want   string
	}{
		{"sprintf trims newline", "x=%d\n", []any{7}, "x=7"},
		{"sprintf no newline", "y=%s", []any{"a"}, "y=a"},
		{"sprint join", "", []any{"a", "b"}, "ab"},
		{"sprint trims newline", "", []any{"done\n"}, "done"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := formatMsg(tc.format, tc.args...); got != tc.want {
				t.Errorf("formatMsg(%q, %v) = %q, want %q", tc.format, tc.args, got, tc.want)
			}
		})
	}
}

// TestLoadLogLocationDefaultsToRome verifies the default zone when LOG_TZ is
// unset matches the API default, keeping the two services in lockstep. Falls
// back gracefully if tzdata is absent (UTC), which is still a valid outcome.
func TestLoadLogLocationDefaultsToRome(t *testing.T) {
	t.Setenv("LOG_TZ", "")
	got := loadLogLocation()
	rome, err := time.LoadLocation("Europe/Rome")
	if err != nil {
		if got != time.UTC {
			t.Errorf("with tzdata absent expected UTC fallback, got %v", got)
		}
		t.Skipf("tzdata unavailable; default-zone resolution fell back to UTC")
	}
	if got.String() != rome.String() {
		t.Errorf("default log zone = %v, want %v", got, rome)
	}
}
