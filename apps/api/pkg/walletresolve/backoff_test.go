package walletresolve

import (
	"testing"
	"time"
)

func TestNextAttemptDue(t *testing.T) {
	base := time.Date(2026, 7, 31, 0, 0, 0, 0, time.UTC)

	cases := []struct {
		name     string
		attempts int
		want     time.Duration
	}{
		{"attempts 0 -> immediate", 0, 0},
		{"attempts 1 -> 15m", 1, 15 * time.Minute},
		{"attempts 2 -> 30m", 2, 30 * time.Minute},
		{"attempts 3 -> 1h", 3, 1 * time.Hour},
		{"attempts 7 -> 16h", 7, 16 * time.Hour},
		{"attempts 8 -> cap 24h (15m*2^7=32h>24h)", 8, 24 * time.Hour},
		{"attempts 40 -> cap 24h, no overflow", 40, 24 * time.Hour},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := NextAttemptDue(base, tc.attempts)
			want := base.Add(tc.want)
			if !got.Equal(want) {
				t.Errorf("NextAttemptDue(base, %d) = %v, want %v", tc.attempts, got, want)
			}
		})
	}

	// No attempts value ever returns "never" — always resolves to a concrete
	// time, never a zero/sentinel value signalling permanent give-up.
	for _, attempts := range []int{0, 1, 5, 63, 64, 1000} {
		got := NextAttemptDue(base, attempts)
		if got.IsZero() {
			t.Errorf("NextAttemptDue(base, %d) returned zero time — no path should ever give up permanently", attempts)
		}
	}
}

func TestIsDue(t *testing.T) {
	now := time.Date(2026, 7, 31, 12, 0, 0, 0, time.UTC)
	tenMinutesAgo := now.Add(-10 * time.Minute)
	twentyMinutesAgo := now.Add(-20 * time.Minute)
	twentyFiveHoursAgo := now.Add(-25 * time.Hour)

	cases := []struct {
		name          string
		attempts      int
		lastAttemptAt *time.Time
		want          bool
	}{
		{"never attempted -> due", 0, nil, true},
		{"1 attempt, 10m ago (<15m) -> not due", 1, &tenMinutesAgo, false},
		{"1 attempt, 20m ago (>15m) -> due", 1, &twentyMinutesAgo, true},
		{"40 attempts, 25h ago (>24h cap) -> due", 40, &twentyFiveHoursAgo, true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := IsDue(tc.attempts, tc.lastAttemptAt, now)
			if got != tc.want {
				t.Errorf("IsDue(%d, %v, now) = %v, want %v", tc.attempts, tc.lastAttemptAt, got, tc.want)
			}
		})
	}
}
