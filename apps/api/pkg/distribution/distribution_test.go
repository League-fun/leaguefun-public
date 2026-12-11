package distribution

import (
	"io"
	"math"
	"os"
	"slices"
	"strings"
	"testing"
	"testing/quick"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// Property: for any participant count, the power-law split is a valid bps
// distribution — every entry non-negative and the total exactly 10000. This
// fuzzes the internal invariant guards (sum==10000, losers==0, winner floors)
// across counts the hand-written regression tests don't enumerate. A regression
// that breaks the split for some n surfaces here instead of in production
// distribution math.
func TestComputePowerLawBps_ValidDistribution_Property(t *testing.T) {
	f := func(nRaw uint8) bool {
		n := int(nRaw)%200 + 1 // 1..200 distinct-rank participants
		rows := make([]models.LeagueLeaderboard, n)
		for i := range rows {
			rows[i] = models.LeagueLeaderboard{Rank: i + 1}
		}
		bps := ComputePowerLawBps(rows) // panics internally if an invariant breaks
		if len(bps) != n {
			return false
		}
		sum := 0
		for _, b := range bps {
			if b < 0 {
				return false
			}
			sum += b
		}
		return sum == 10000
	}
	if err := quick.Check(f, &quick.Config{MaxCount: 1000}); err != nil {
		t.Error(err)
	}
}

// boardFromRanks builds a minimal []models.LeagueLeaderboard slice carrying only
// the Rank field — sufficient for ComputePowerLawBps which only reads Rank.
func boardFromRanks(ranks []int) []models.LeagueLeaderboard {
	rows := make([]models.LeagueLeaderboard, len(ranks))
	for i, r := range ranks {
		rows[i] = models.LeagueLeaderboard{Rank: r}
	}
	return rows
}

func sumBps(bps []int) int {
	s := 0
	for _, v := range bps {
		s += v
	}
	return s
}

func assertEqualBps(t *testing.T, got, want []int) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("len mismatch: got %d want %d (got=%v want=%v)", len(got), len(want), got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("idx %d: got %d want %d (got=%v want=%v)", i, got[i], want[i], got, want)
		}
	}
}

// captureStdout runs fn while os.Stdout is redirected to a pipe, returning whatever
// fn wrote to stdout. Used to assert the absence of WARN logs in cases where the
// all-winners path (w==n) must not emit noise, and to keep test output clean in
// loops that pass through N=1.
func captureStdout(t *testing.T, fn func()) string {
	t.Helper()
	old := os.Stdout
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatalf("os.Pipe failed: %v", err)
	}
	os.Stdout = w
	done := make(chan string)
	go func() {
		var buf strings.Builder
		_, _ = io.Copy(&buf, r)
		done <- buf.String()
	}()
	fn()
	w.Close()
	os.Stdout = old
	return <-done
}

// --- FloorBps ---

func TestFloorBps(t *testing.T) {
	for _, tc := range []struct{ n, want int }{
		{1, 10527}, {2, 5264}, {5, 2106}, {10, 1053},
		{20, 527}, {30, 351}, {50, 211}, {100, 106},
	} {
		if got := FloorBps(tc.n); got != tc.want {
			t.Errorf("FloorBps(%d): got %d want %d", tc.n, got, tc.want)
		}
	}
}

func TestFloorBpsForTakesTheFee(t *testing.T) {
	if got := FloorBpsFor(10, 0); got != 1000 {
		t.Fatalf("FloorBpsFor(10, 0) = %d, want 1000", got)
	}
	if got := FloorBpsFor(10, OwnerFeeBps); got != FloorBps(10) {
		t.Fatalf("FloorBpsFor(10, OwnerFeeBps) = %d, want FloorBps(10) = %d", got, FloorBps(10))
	}
}

// --- TestComputePowerLawBps_* ---

func TestComputePowerLawBps_Empty(t *testing.T) {
	defer func() {
		if r := recover(); r != nil {
			t.Fatalf("ComputePowerLawBps panicked on empty input: %v", r)
		}
	}()
	bps := ComputePowerLawBps(boardFromRanks([]int{}))
	if len(bps) != 0 {
		t.Errorf("expected empty output, got %v", bps)
	}
}

// Boards where every participant wins (W == N), or where one winner takes the
// whole pool. Both are normal operation, so neither may log a WARN.
func TestComputePowerLawBps_SmallBoards(t *testing.T) {
	for _, tc := range []struct {
		name  string
		ranks []int
		want  []int
	}{
		{"N1", []int{1}, []int{10000}},
		{"N2_TwoRows", []int{1, 2}, []int{10000, 0}},
		{"AllTied_N2", []int{1, 1}, []int{5000, 5000}},
		{"AllTied_N5", []int{1, 1, 1, 1, 1}, []int{2000, 2000, 2000, 2000, 2000}},
	} {
		var got []int
		out := captureStdout(t, func() { got = ComputePowerLawBps(boardFromRanks(tc.ranks)) })
		if !slices.Equal(got, tc.want) {
			t.Errorf("%s: got %v want %v", tc.name, got, tc.want)
		}
		if strings.Contains(out, "WARN") {
			t.Errorf("%s: must NOT emit a WARN, got %q", tc.name, out)
		}
	}
}

func TestComputePowerLawBps_LosersAreZero(t *testing.T) {
	_ = captureStdout(t, func() {
		for n := 1; n <= 200; n++ {
			ranks := make([]int, n)
			for i := 0; i < n; i++ {
				ranks[i] = i + 1
			}
			// Distinct ranks → no tie expansion → W = ceil(0.3*N).
			w := int(math.Ceil(0.30 * float64(n)))
			bps := ComputePowerLawBps(boardFromRanks(ranks))
			if len(bps) != n || sumBps(bps) != 10000 {
				t.Errorf("n=%d: len=%d sum=%d (want %d, 10000)", n, len(bps), sumBps(bps), n)
			}
			for idx := w; idx < n; idx++ {
				if bps[idx] != 0 {
					t.Errorf("n=%d idx=%d: loser bps=%d (want 0)", n, idx, bps[idx])
				}
			}
		}
	})
}

func TestComputePowerLawBps_FloorEnforced(t *testing.T) {
	// For N >= 3 with distinct ranks, every winner bps >= FloorBps(N).
	// N=1 hits the all-winners path (excluded). N=2 has W=1 so the only winner gets
	// 10000 which is >= FloorBps(2)=5264, but the test exempts it for
	// symmetry with N=1 — both edges are tested by their own dedicated
	// cases (TestComputePowerLawBps_N1 / _N2_TwoRows).
	for n := 3; n <= 200; n++ {
		ranks := make([]int, n)
		for i := 0; i < n; i++ {
			ranks[i] = i + 1
		}
		w := int(math.Ceil(0.30 * float64(n)))
		bps := ComputePowerLawBps(boardFromRanks(ranks))
		floor := FloorBps(n)
		for idx := 0; idx < w; idx++ {
			if bps[idx] < floor {
				t.Errorf("n=%d idx=%d: winner bps=%d below floor=%d", n, idx, bps[idx], floor)
			}
		}
	}
}

func TestComputePowerLawBps_MonotonicNonIncreasing_DistinctRanks(t *testing.T) {
	// Power-law with distinct ranks is strictly monotonic non-increasing
	// across winners, then drops to 0 for losers. We validate the full
	// slice: bps[i] >= bps[i+1] for every adjacent pair (winner→winner,
	// winner→loser, loser→loser all satisfy this).
	for n := 2; n <= 200; n++ {
		ranks := make([]int, n)
		for i := 0; i < n; i++ {
			ranks[i] = i + 1
		}
		bps := ComputePowerLawBps(boardFromRanks(ranks))
		for idx := 0; idx < n-1; idx++ {
			if bps[idx] < bps[idx+1] {
				t.Errorf("n=%d idx=%d: bps[%d]=%d < bps[%d]=%d (must be non-increasing)", n, idx, idx, bps[idx], idx+1, bps[idx+1])
			}
		}
	}
}

func TestComputePowerLawBps_TopHeavy_N100(t *testing.T) {
	// Sanity: rank-1 bps must exceed rank-30 bps (last winner) by a wide
	// margin. With alpha=0.65 the shape is top-heavy, not flat.
	ranks := make([]int, 100)
	for i := 0; i < 100; i++ {
		ranks[i] = i + 1
	}
	bps := ComputePowerLawBps(boardFromRanks(ranks))
	if !(bps[0] > bps[29]) {
		t.Errorf("expected bps[0]=%d > bps[29]=%d (top-heavy)", bps[0], bps[29])
	}
	// Concrete sanity: bps[0]=1061, bps[29]=211.
	// (Pinning these exactly so a future "let's flatten the curve" change
	// gets caught.)
	if bps[0] != 1061 {
		t.Errorf("N=100 bps[0]: got %d want 1061 (Python golden)", bps[0])
	}
	if bps[29] != 211 {
		t.Errorf("N=100 bps[29]: got %d want 211 (Python golden)", bps[29])
	}
}

func TestComputePowerLawBps_TieSmoothing_Simple(t *testing.T) {
	// Ranks [1,2,2,4] with N=4: W0=ceil(0.3*4)=2, but tie at idx 2 straddles
	// → W extends to 3. The two tied positions (idx 1, 2) must receive equal
	// bps after smoothing. Golden: [3621, 3189, 3190, 0]
	// (Hamilton +1 lands on the LAST member of the partial tie group when
	// only one residual unit remains for a 2-member group).
	bps := ComputePowerLawBps(boardFromRanks([]int{1, 2, 2, 4}))
	if got := sumBps(bps); got != 10000 {
		t.Errorf("sum got %d want 10000 (bps=%v)", got, bps)
	}
	// Loser must be zero.
	if bps[3] != 0 {
		t.Errorf("idx 3 (loser): got %d want 0", bps[3])
	}
	// Tie-mate equality post-smoothing+Hamilton: the two tied positions must
	// differ by AT MOST 1 (Hamilton's partial-group rule places a single +1
	// on the tail — semantically a tie still, just integer-rounded).
	diff := bps[1] - bps[2]
	if diff > 1 || diff < -1 {
		t.Errorf("tie group [idx 1, idx 2] should differ by <= 1, got bps[1]=%d bps[2]=%d", bps[1], bps[2])
	}
	// Python golden:
	assertEqualBps(t, bps, []int{3621, 3189, 3190, 0})
}

// Golden N=10, distinct ranks, alpha=0.65, pinned against the Python
// prototype. Hamilton's residual spread gives its +1s to ranks 2 and 3 (the
// largest fractions), not to rank 1. An implementation that puts the whole
// residual on rank 1 fails this test.
func TestComputePowerLawBps_HamiltonResidualSpread_N10(t *testing.T) {
	bps := ComputePowerLawBps(boardFromRanks([]int{1, 2, 3, 4, 5, 6, 7, 8, 9, 10}))
	assertEqualBps(t, bps, []int{4269, 3103, 2628, 0, 0, 0, 0, 0, 0, 0})
}
