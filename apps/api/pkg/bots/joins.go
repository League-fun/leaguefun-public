package bots

import (
	"math"
	"math/rand/v2"
	"time"
)

const (
	// joinLeadIn keeps the first bot join a moment after the operator saves.
	joinLeadIn = 30 * time.Second
	// joinTailGuard keeps the last bot join clear of the enrollment end, so a
	// slow scheduler pass still lands it inside the window.
	joinTailGuard = 3 * time.Minute
)

// JoinTimes spreads n bot joins over the open part of an enrollment window.
// Real players join in a burst after a league opens, a steady trickle, and a
// rush before it closes, so the draw mixes the three: 30% early, 50% even,
// 20% late. A window too short to spread makes every join due at once, so
// the next tick writes it before the enrollment closes.
func JoinTimes(rng *rand.Rand, n int, now, enrollmentStart, enrollmentEnd time.Time) []time.Time {
	start := now
	if enrollmentStart.After(start) {
		start = enrollmentStart
	}
	start = start.Add(joinLeadIn)
	end := enrollmentEnd.Add(-joinTailGuard)
	out := make([]time.Time, n)
	window := end.Sub(start)
	if window <= 0 {
		for i := range out {
			out[i] = start.Add(-joinLeadIn)
		}
		return out
	}
	for i := range out {
		var frac float64
		switch x := rng.Float64(); {
		case x < 0.3:
			frac = math.Min(1, rng.ExpFloat64()*0.12)
		case x < 0.8:
			frac = rng.Float64()
		default:
			frac = 1 - math.Min(1, rng.ExpFloat64()*0.08)
		}
		out[i] = start.Add(time.Duration(frac * float64(window)))
	}
	return out
}
