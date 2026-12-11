package main

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"

	sentry "github.com/getsentry/sentry-go"

	"github.com/League-fun/leaguefun/apps/api/pkg/errtrack"
	"github.com/League-fun/leaguefun/apps/api/pkg/schedule"
)

// AnalyzeCoverage names every boundary over a 7-day horizon, so one pair of jobs
// that overlap produces one warning per fire. Measured on the local stack: over
// 400 lines in a single tick, every one of them forwarded to Sentry as an error.
// One line per distinct problem, carrying the count, is the same information.
func TestLogCoverageWarnings_CollapsesOneProblemIntoOneLine(t *testing.T) {
	base := time.Date(2026, 9, 11, 16, 0, 0, 0, time.UTC)
	var warnings []schedule.CoverageWarning
	for i := range 60 {
		at := base.Add(time.Duration(i) * time.Hour)
		warnings = append(warnings, schedule.CoverageWarning{
			Kind: "overlap", From: at, Until: at.Add(29 * time.Minute),
			Jobs: []string{"Slot A", "Slot B"},
		})
	}

	out := captureSchedulerOutput(t, func() { logCoverageWarnings(context.Background(), warnings) })

	if n := strings.Count(out, "enrollment overlap"); n != 1 {
		t.Errorf("logged %d lines for one overlapping pair, want 1", n)
	}
	if !strings.Contains(out, "and 59 more times in the next 7 days") {
		t.Errorf("the collapsed line does not say how often it repeats:\n%s", out)
	}
	// The first window, not an arbitrary one: it is where an operator looks.
	if !strings.Contains(out, "2026-09-11T16:00:00Z") {
		t.Errorf("the collapsed line does not carry the first window:\n%s", out)
	}
}

// Collapsing must not hide a second, different problem.
func TestLogCoverageWarnings_KeepsEachDistinctProblem(t *testing.T) {
	at := time.Date(2026, 9, 11, 16, 0, 0, 0, time.UTC)
	out := captureSchedulerOutput(t, func() {
		logCoverageWarnings(context.Background(), []schedule.CoverageWarning{
			{Kind: "overlap", From: at, Until: at.Add(time.Hour), Jobs: []string{"A", "B"}},
			{Kind: "gap", From: at, Until: at.Add(time.Hour), Jobs: []string{"A", "B"}},
			{Kind: "overlap", From: at, Until: at.Add(time.Hour), Jobs: []string{"B", "C"}},
			{Kind: "overlap", From: at, Until: at.Add(time.Hour), Jobs: []string{"A", "B"}},
		})
	})

	if n := strings.Count(out, "enrollment overlap"); n != 2 {
		t.Errorf("logged %d overlap lines, want 2 (A+B and B+C)", n)
	}
	if n := strings.Count(out, "enrollment gap"); n != 1 {
		t.Errorf("logged %d gap lines, want 1 — a different kind is a different problem", n)
	}
}

func TestLogCoverageWarnings_SaysNothingWhenTheScheduleIsClean(t *testing.T) {
	if out := captureSchedulerOutput(t, func() { logCoverageWarnings(context.Background(), nil) }); out != "" {
		t.Errorf("a clean schedule logged:\n%s", out)
	}
}

// recordingTransport is a minimal stand-in for the network, mirroring
// pkg/errtrack's own test transport: every assertion below is against what it
// captured, so this file needs no DSN, no sink, no outbound socket.
type recordingTransport struct {
	mu     sync.Mutex
	events []*sentry.Event
}

func (tr *recordingTransport) Configure(sentry.ClientOptions) {}
func (tr *recordingTransport) Flush(time.Duration) bool       { return true }
func (tr *recordingTransport) FlushWithContext(context.Context) bool {
	return true
}
func (tr *recordingTransport) Close() {}
func (tr *recordingTransport) SendEvent(e *sentry.Event) {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	tr.events = append(tr.events, e)
}
func (tr *recordingTransport) captured() []*sentry.Event {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	out := make([]*sentry.Event, len(tr.events))
	copy(out, tr.events)
	return out
}

// The rolling 7-day window means the first boundary and the trailing count
// both drift as real time passes, even though the same two jobs never stop
// overlapping — the day the window rolls, this call runs again with a
// different message for what is still the same condition. Grouping Sentry
// issues by fingerprint (kind + job pair), not by that drifting message text,
// is what keeps that one condition as one issue instead of minting a new one
// on every drift. The fingerprint is also the throttle key, so the second
// report of the same condition on one day sends nothing, and a different pair
// is not held back.
func TestLogCoverageWarnings_SameConditionWarnsOnceAcrossDrift(t *testing.T) {
	tr := enableDailyWarnings(t)

	day1 := time.Date(2026, 9, 13, 0, 0, 0, 0, time.UTC)
	logCoverageWarnings(context.Background(), []schedule.CoverageWarning{
		{Kind: "overlap", From: day1, Until: day1.Add(time.Hour), Jobs: []string{"Send It Season", "Moonshot League"}},
		{Kind: "overlap", From: day1.AddDate(0, 0, 1), Until: day1.AddDate(0, 0, 1).Add(time.Hour), Jobs: []string{"Send It Season", "Moonshot League"}},
	})

	day2 := day1.AddDate(0, 0, 1)
	logCoverageWarnings(context.Background(), []schedule.CoverageWarning{
		{Kind: "overlap", From: day2, Until: day2.Add(time.Hour), Jobs: []string{"Send It Season", "Moonshot League"}},
		{Kind: "overlap", From: day2, Until: day2.Add(time.Hour), Jobs: []string{"Moonshot League", "Free money"}},
	})

	errtrack.Flush(2 * time.Second)

	events := tr.captured()
	if len(events) != 2 {
		t.Fatalf("captured %d events, want 2 (one per pair)", len(events))
	}
	want := [][]string{
		{"schedule-coverage", "overlap", "Send It Season + Moonshot League"},
		{"schedule-coverage", "overlap", "Moonshot League + Free money"},
	}
	for i, e := range events {
		if !equalStrings(e.Fingerprint, want[i]) {
			t.Errorf("event %d fingerprint = %v, want %v", i, e.Fingerprint, want[i])
		}
		if e.Level != sentry.LevelWarning {
			t.Errorf("event %d level = %q, want warning", i, e.Level)
		}
	}
}

// enableDailyWarnings records Sentry events and gives the test an empty
// throttle, so a warning that an earlier test sent does not hold this one back.
func enableDailyWarnings(t *testing.T) *recordingTransport {
	t.Helper()
	tr := &recordingTransport{}
	teardown, err := errtrack.EnableForTest(tr)
	if err != nil {
		t.Fatalf("EnableForTest: %v", err)
	}
	t.Cleanup(teardown)
	saved := dailyWarnings
	dailyWarnings = &errtrack.Throttle{Every: saved.Every}
	t.Cleanup(func() { dailyWarnings = saved })
	return tr
}

func equalStrings(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}
