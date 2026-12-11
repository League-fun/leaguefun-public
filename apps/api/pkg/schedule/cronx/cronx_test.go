package cronx

import (
	"testing"
	"time"
)

func TestParse_RejectsGarbage(t *testing.T) {
	for _, expr := range []string{"", "not a cron", "0 0", "0 0 25 * * ?"} {
		if _, err := Parse(expr, "UTC"); err == nil {
			t.Errorf("Parse(%q) = nil error, want an error", expr)
		}
	}
}

// go-quartz v0.15.2 runs two passes for a non-UTC location and one for UTC. On a
// spring-forward day a 02:00 local expression finds no valid time and returns
// ErrTriggerExpired, which would wedge the job. UTC only until a DST test exists.
func TestParse_RejectsANonUTCTimezone(t *testing.T) {
	if _, err := Parse("0 0 2 * * ?", "Europe/Rome"); err != ErrNonUTC {
		t.Fatalf("Parse error = %v, want ErrNonUTC", err)
	}
}

func TestNext_ReturnsTheFollowingFire(t *testing.T) {
	s, err := Parse("0 0 2,14 * * ?", "UTC")
	if err != nil {
		t.Fatalf("Parse: %v", err)
	}
	got, ok, err := s.Next(time.Date(2026, 9, 9, 3, 0, 0, 0, time.UTC))
	if err != nil || !ok {
		t.Fatalf("Next = (_, %v, %v), want (_, true, nil)", ok, err)
	}
	want := time.Date(2026, 9, 9, 14, 0, 0, 0, time.UTC)
	if !got.Equal(want) {
		t.Fatalf("Next = %s, want %s", got, want)
	}
}

// An expression pinned to a past year has no further fire. go-quartz answers
// with ErrTriggerExpired, a hard error. Treating that as a failure would wedge
// the job forever, so cronx reports "no fire" instead.
func TestNext_AnExhaustedExpressionIsNotAnError(t *testing.T) {
	s, err := Parse("0 0 2 1 1 ? 2020", "UTC")
	if err != nil {
		t.Fatalf("Parse: %v", err)
	}
	_, ok, err := s.Next(time.Date(2026, 9, 9, 3, 0, 0, 0, time.UTC))
	if err != nil {
		t.Fatalf("Next error = %v, want nil", err)
	}
	if ok {
		t.Fatal("Next reported a fire for an expression pinned to 2020")
	}
}
