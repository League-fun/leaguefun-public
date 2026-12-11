package distribution

import (
	"fmt"
	"math"
	"sort"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// OwnerFeeBps mirrors Gateway.sol's hardcoded 5% owner fee (OWNER_FEE_BPS) on
// applyLeague. Pool gets 95% of every deposit; bps sum to 10000 representing
// 100% of pool. Named to match the contract + pkg/referral.OwnerFeeBps (the two
// constants are intentionally NOT collapsed — pkg/referral is stdlib-only, D-04).
// FloorBps uses it to compute the Gateway's entry-fee minimum.
const OwnerFeeBps = 500

// Alpha is the power-law exponent for the prize-distribution shape. 0.65 was
// chosen from a visual review of distribution shapes: top-heavy enough to
// feel competitive, flat enough that mid-table winners still receive a
// meaningful share above their entry fee.
//
// The default, not the only value. A league carries its own shape in a
// Ladder (ladder.go), which is the per-league distribution this comment
// always named as the right home; alpha is still not threaded through call
// sites as a bare float.
const Alpha = 0.65

// FloorBps returns ceil(10000 / ((10000 - OwnerFeeBps) * n / 10000)) — the minimum
// bps any winner must receive so their gross USDT payout is at least the entry fee.
//
// Derivation: a winner's USDT payout is
//
//	bps[i]/10000 * pool = bps[i]/10000 * 0.95 * N * fee.
//
// For payout >= fee, bps[i] >= 10000 / (0.95 * N).
//
// Concrete: n=10 -> 1053 ; n=20 -> 527 ; n=30 -> 351.
func FloorBps(n int) int {
	return FloorBpsFor(n, OwnerFeeBps)
}

// FloorBpsFor is FloorBps for a pool whose entries paid feeBps (below 10000)
// as a fee. A chain other than the Gateway takes its own fee.
func FloorBpsFor(n, feeBps int) int {
	num := 10000 * 10000
	den := (10000 - feeBps) * n
	return (num + den - 1) / den // ceil division
}

// ComputePowerLawBps converts a rank-ordered leaderboard into bps using the
// power-law model with alpha=0.65.
//
// Inputs:
//
//	rows — leaderboard sorted by Rank ASC. Caller is responsible for the sort.
//
// Output:
//
//	[]int of length len(rows), bps[i] = basis-point payout for rows[i].
//
// Invariants (panic on violation — programmer error):
//   - sum(bps) == 10000 exactly
//   - bps[idx] == 0 for every loser (idx >= W where W is the tie-expanded cutoff)
//   - bps[idx] >= FloorBps(n) for every winner (idx < W) when use_floor=true
//
// Algorithm:
//
//  1. Winner cutoff W = ceil(0.30 * N), then expanded forward through any tie
//     group that straddles W so a tie group is never split.
//
//  2. min_bps = FloorBps(N). use_floor = (W * min_bps <= 10000).
//
//     The floor is dropped (use_floor=false) whenever W * FloorBps(N) > 10000 —
//     i.e. when tie expansion grows the winner set large enough (W > ~0.95N, in
//     the limit W == N where all participants tie) that the per-winner floor is
//     structurally unachievable. In that case W * FloorBps(N) ≈ 10526 > 10000,
//     so the floor constraint is structurally unachievable (each winner would need
//     ≥ entry fee, but the pool is only 95% of total entries). This is an expected
//     outcome for leagues where no matches were played or all participants scored
//     identically; the power-law path with full tie smoothing produces an equal
//     split of the pool across all participants, which is the correct result.
//     No warning is emitted — this is normal operation, not an error.
//
//  3. Power-law weights for r in 1..W: w(r) = 1 / r^Alpha.
//
//  4. bps_float assignment:
//     - if use_floor: bps_float[r-1] = min_bps + excess * w(r) / sumW,
//     where excess = 10000 - W * min_bps.
//     - else:         bps_float[r-1] = 10000 * w(r) / sumW.
//     For r in W+1..N (losers), bps_float = 0.
//
//  5. Tie smoothing inside [0, W): each contiguous group sharing the same
//     Rank gets the mean of its members' bps_float values.
//
//  6. Floor to int: bps_int[k] = floor(smoothed[k]). residual = 10000 - sum.
//
//  7. Hamilton's largest-remainder allocation distributes the residual:
//     - Build one record per tie group inside [0, W): (start, end, k, frac)
//     where frac = smoothed[start] - bps_int[start].
//     - Sort groups by descending frac; ties broken by ascending start.
//     - Walk groups; each takes min(remaining, k) +1 increments. A partial
//     group's +1 lands on its LAST `take` members.
//
// Hamilton's largest-remainder rather than dumping the residual on rank 1:
// it is the textbook fair rounding (no bias against any single rank), it
// matches the validated shape, and "absorb on rank 1" would visibly skew
// rank 1 upward. Both sum to 10000 exactly.
// TestComputePowerLawBps_HamiltonResidualSpread_N10 pins this in.
func ComputePowerLawBps(rows []models.LeagueLeaderboard) []int {
	return ComputePowerLawBpsFor(rows, DefaultLadder())
}

func ComputeBpsFor(rows []models.LeagueLeaderboard, shape Ladder) []int {
	shape = shape.Normalized()
	if len(shape.FixedSplitBps) > 0 {
		return computeFixedBps(rows, shape)
	}
	return ComputePowerLawBpsFor(rows, shape)
}

type FixedGroup struct {
	Start, End          int
	Weight, TotalWeight int
}

// A boundary tie stays whole and shares every paid place that it crosses.
func FixedGroups(rows []models.LeagueLeaderboard, shape Ladder) []FixedGroup {
	split := shape.Normalized().FixedSplitBps
	paidPlaces := min(len(rows), len(split))
	if paidPlaces == 0 {
		return nil
	}
	total := 0
	for _, value := range split[:paidPlaces] {
		total += value
	}
	groups := make([]FixedGroup, 0, paidPlaces)
	for start := 0; start < paidPlaces; {
		end := start + 1
		for end < len(rows) && rows[end].Rank == rows[start].Rank {
			end++
		}
		weight := 0
		for position := start; position < min(end, paidPlaces); position++ {
			weight += split[position]
		}
		groups = append(groups, FixedGroup{Start: start, End: end, Weight: weight, TotalWeight: total})
		start = end
	}
	return groups
}

func computeFixedBps(rows []models.LeagueLeaderboard, shape Ladder) []int {
	bps := make([]int, len(rows))
	groups := FixedGroups(rows, shape)
	used := 0
	for _, group := range groups {
		value := group.Weight * 10000 / (group.TotalWeight * (group.End - group.Start))
		for i := group.Start; i < group.End; i++ {
			bps[i] = value
		}
		used += value * (group.End - group.Start)
	}
	residual := 10000 - used
	for residual > 0 {
		best := -1
		for i, group := range groups {
			size := group.End - group.Start
			if size <= residual && (best < 0 || size < groups[best].End-groups[best].Start) {
				best = i
			}
		}
		if best < 0 {
			break
		}
		group := groups[best]
		for i := group.Start; i < group.End; i++ {
			bps[i]++
		}
		residual -= group.End - group.Start
	}
	return bps
}

// ComputePowerLawBpsFor is ComputePowerLawBps under one league's own ladder:
// its winner share and its exponent instead of the platform defaults. Every
// invariant above holds unchanged — the ladder moves W and the steepness, not
// the algorithm.
func ComputePowerLawBpsFor(rows []models.LeagueLeaderboard, ladder Ladder) []int {
	ladder = ladder.Normalized()
	n := len(rows)
	if n == 0 {
		return []int{}
	}
	bps := make([]int, n)

	// Step 1: winner cutoff — delegated to WinnerCutoff (single source of truth, D-15).
	w := WinnerCutoffFor(rows, ladder)
	if n > 0 && (w < 1 || w > n) {
		panic(fmt.Sprintf("ComputePowerLawBpsFor: computed w=%d out of [1,%d] (programmer error)", w, n))
	}

	// Step 2: floor decision. useFloor is false only when W == N (tie-expanded to all
	// participants winning). See the doc comment on step 2 above for the mathematical
	// reasoning. No WARN is emitted: this is an expected outcome, not an error.
	minBps := FloorBps(n)
	useFloor := w*minBps <= 10000

	// Step 3: power-law weights for ranks 1..W.
	weights := make([]float64, w)
	sumW := 0.0
	for r := 1; r <= w; r++ {
		weights[r-1] = PowerLawWeight(r, ladder)
		sumW += weights[r-1]
	}

	// Step 4: bps_float assignment for winners; losers stay implicit zeros.
	bpsFloat := make([]float64, n)
	if useFloor {
		excess := 10000 - w*minBps
		for r := 1; r <= w; r++ {
			bpsFloat[r-1] = float64(minBps) + float64(excess)*weights[r-1]/sumW
		}
	} else {
		for r := 1; r <= w; r++ {
			bpsFloat[r-1] = 10000.0 * weights[r-1] / sumW
		}
	}

	// Step 5: tie smoothing inside [0, W). Each contiguous tie group gets the
	// mean of its members' bps_float values. The smoothed values live in a
	// separate slice so the Hamilton fractional-part computation reads from
	// `smoothed`.
	smoothed := make([]float64, n)
	copy(smoothed, bpsFloat)
	{
		i := 0
		for i < w {
			j := i
			for j < w && rows[j].Rank == rows[i].Rank {
				j++
			}
			// Mean of bpsFloat[i:j].
			groupSum := 0.0
			for p := i; p < j; p++ {
				groupSum += bpsFloat[p]
			}
			mean := groupSum / float64(j-i)
			for p := i; p < j; p++ {
				smoothed[p] = mean
			}
			i = j
		}
	}

	// Step 6: integer floor + residual.
	bpsInt := make([]int, n)
	for k := 0; k < n; k++ {
		bpsInt[k] = int(math.Floor(smoothed[k]))
	}
	residual := 10000
	for _, v := range bpsInt {
		residual -= v
	}

	// Step 7: Hamilton's largest-remainder allocation across tie groups.
	type group struct {
		start int
		end   int
		k     int
		frac  float64
	}
	groups := []group{}
	{
		i := 0
		for i < w {
			j := i
			for j < w && rows[j].Rank == rows[i].Rank {
				j++
			}
			groups = append(groups, group{
				start: i,
				end:   j,
				k:     j - i,
				frac:  smoothed[i] - float64(bpsInt[i]),
			})
			i = j
		}
	}
	// Sort by frac DESC, then start ASC. SliceStable + the explicit secondary
	// key gives deterministic ordering.
	sort.SliceStable(groups, func(a, b int) bool {
		if groups[a].frac != groups[b].frac {
			return groups[a].frac > groups[b].frac
		}
		return groups[a].start < groups[b].start
	})
	if residual > 0 {
		remaining := residual
		for _, g := range groups {
			if remaining <= 0 {
				break
			}
			take := g.k
			if remaining < take {
				take = remaining
			}
			// Partial group's +1 lands on its LAST `take` members.
			for q := g.end - take; q < g.end; q++ {
				bpsInt[q]++
			}
			remaining -= take
		}
	} else if residual < 0 {
		// Float rounding pushed the floored sum slightly above 10000. Reclaim the
		// (1-2 bps) excess from the top winner — always the largest share and far
		// bigger than the deficit — so bps sums to exactly 10000 rather than
		// tripping the sum!=10000 assertion below.
		bpsInt[0] += residual
	}

	copy(bps, bpsInt)

	// Defensive checks (programmer-error panics).
	sum := 0
	for _, v := range bps {
		sum += v
	}
	if sum != 10000 {
		panic(fmt.Sprintf("ComputePowerLawBpsFor: sum=%d != 10000 for n=%d w=%d (programmer error)", sum, n, w))
	}
	for idx := w; idx < n; idx++ {
		if bps[idx] != 0 {
			panic(fmt.Sprintf("ComputePowerLawBpsFor: loser bps[%d]=%d not zero for n=%d w=%d (programmer error)", idx, bps[idx], n, w))
		}
	}
	if useFloor {
		for idx := 0; idx < w; idx++ {
			if bps[idx] < minBps {
				panic(fmt.Sprintf("ComputePowerLawBpsFor: winner bps[%d]=%d below floor=%d for n=%d (programmer error)", idx, bps[idx], minBps, n))
			}
		}
	}
	return bps
}
