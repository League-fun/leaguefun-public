package gormstore

import (
	"math"
	"testing"
	"time"
)

func TestCapExponent(t *testing.T) {
	cases := []struct {
		name          string
		base, ceiling time.Duration
		want          int
	}{
		{"production 15m and 24h", 15 * time.Minute, 24 * time.Hour, 7},
		// 15m·2^6 is exactly 16h: the smallest n that reaches the ceiling is 6.
		// A `<=` in the loop would return 7 here and nowhere else in this table.
		{"ceiling an exact power of two", 15 * time.Minute, 16 * time.Hour, 6},
		{"base equals ceiling", time.Hour, time.Hour, 0},
		{"base above ceiling", 2 * time.Hour, time.Hour, 0},
		{"zero base", 0, time.Hour, 0},
		{"negative base", -time.Minute, time.Hour, 0},
		{"huge ceiling stops at the shift bound", time.Nanosecond, math.MaxInt64, 62},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := capExponent(c.base, c.ceiling); got != c.want {
				t.Errorf("capExponent(%v, %v) = %d, want %d", c.base, c.ceiling, got, c.want)
			}
		})
	}
}
