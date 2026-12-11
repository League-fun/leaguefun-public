package distribution

import (
	"math"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// Ladder is one league's prize shape: how much of the leaderboard is paid, and
// how steeply.
//
// It exists because a short-format league pays a different slice of the table
// than a 72-hour one (owner, 2026-09-11). `distribution.go` says not to thread
// Alpha through the call sites just to make it configurable, and names a
// per-league distribution as the right home — this is that home. The exported
// WinnerCutoff and ComputePowerLawBps keep their signatures and mean the
// default ladder, so a caller that has no league is unchanged.
//
// Both fields are basis points so the whole thing is integers: a database
// column, an admin form field and a JSON number with no float rounding in
// between. 0 means "the platform default", which makes the zero value the safe
// one for every row written before the columns existed.
type Ladder struct {
	// WinnerShareBps is the share of the leaderboard that gets paid, before
	// tie expansion. 3000 is the top 30%.
	WinnerShareBps int
	// AlphaBps is the power-law exponent x 10000. 6500 is alpha = 0.65.
	AlphaBps int
	// Empty selects the power-law ladder.
	FixedSplitBps []int
}

const (
	// DefaultWinnerShareBps is the top 30% the platform has always paid.
	DefaultWinnerShareBps = 3000
	// DefaultAlphaBps is Alpha as basis points.
	DefaultAlphaBps = 6500

	// MinWinnerShareBps and MaxAlphaBps are the bounds Normalized clamps to.
	// They are EXPORTED because the admin form has to refuse what this would
	// silently change: a share of 50 stored as 50, shown as "Top 1%" and paid at
	// 100 is three different numbers for one league.
	MinWinnerShareBps = 100
	// MaxAlphaBps bounds the steepness. Above ~3.0 the tail rounds to zero bps
	// and the floor stops being meaningful.
	MaxAlphaBps = 30000

	// MaxFixedPlaces is the most places a split can pay. Every place takes a
	// whole percent of at least MinWinnerShareBps and the places total 10000,
	// so this is the last split the arithmetic admits rather than a product
	// choice. packages/core's MAX_FIXED_PRIZE_PLACES is the same number for
	// the same reason.
	MaxFixedPlaces = 10000 / MinWinnerShareBps
)

// DefaultLadder is the shape every league used before the columns existed.
func DefaultLadder() Ladder {
	return Ladder{WinnerShareBps: DefaultWinnerShareBps, AlphaBps: DefaultAlphaBps}
}

// LadderOf reads a league's own shape.
//
// It lives here rather than as a League method because pkg/distribution already
// imports pkg/models, and the reverse would be a cycle. Every payout path calls
// it, so a league that carries no shape is the default rather than a zero.
func LadderOf(l models.League) Ladder {
	return Ladder{
		WinnerShareBps: l.WinnerShareBps,
		AlphaBps:       l.PayoutAlphaBps,
		FixedSplitBps:  append([]int(nil), l.FixedPrizeSplitBps...),
	}.Normalized()
}

// Normalized returns a payable shape even when stored data is malformed.
//
// It clamps rather than rejecting because this runs at payout time, where the
// league is over and the money is on chain: refusing to compute a ladder would
// strand a prize pool. The admin form is where a bad value is refused.
func (l Ladder) Normalized() Ladder {
	out := DefaultLadder()
	if l.WinnerShareBps > 0 {
		out.WinnerShareBps = min(max(l.WinnerShareBps, MinWinnerShareBps), 10000)
	}
	if l.AlphaBps > 0 {
		out.AlphaBps = min(l.AlphaBps, MaxAlphaBps)
	}
	if len(l.FixedSplitBps) > 0 {
		count := min(len(l.FixedSplitBps), MaxFixedPlaces)
		out.FixedSplitBps = make([]int, count)
		sanitized := make([]int, count)
		excess := make([]int, count)
		excessTotal := 0
		for i := range count {
			value := min(max(l.FixedSplitBps[i], MinWinnerShareBps), 10000)
			if i > 0 {
				value = min(value, sanitized[i-1])
			}
			sanitized[i] = value
			excess[i] = max(value-MinWinnerShareBps, 0)
			excessTotal += excess[i]
		}
		remaining := 10000 - count*MinWinnerShareBps
		if excessTotal == 0 {
			for i := range count {
				out.FixedSplitBps[i] = MinWinnerShareBps + remaining/count
			}
			for i := 0; i < remaining%count; i++ {
				out.FixedSplitBps[i]++
			}
		} else {
			used := 0
			for i := range count {
				out.FixedSplitBps[i] = MinWinnerShareBps + excess[i]*remaining/excessTotal
				used += out.FixedSplitBps[i]
			}
			for i := 0; i < 10000-used; i++ {
				out.FixedSplitBps[i]++
			}
		}
	}
	return out
}

func (l Ladder) Fixed() bool {
	return len(l.Normalized().FixedSplitBps) > 0
}

// alpha is the exponent as ComputePowerLawBps uses it.
func (l Ladder) alpha() float64 {
	return float64(l.AlphaBps) / 10000.0
}

// PowerLawWeight is the unnormalized curve weight 1 / rank^alpha of a 1-based
// rank under ladder, the one curve both allocation policies read. The caller
// passes a normalized ladder, because the float result must match the value
// ComputePowerLawBpsFor uses for existing leagues bit for bit.
func PowerLawWeight(rank int, ladder Ladder) float64 {
	return 1.0 / math.Pow(float64(rank), ladder.alpha())
}
