package distribution

import (
	"reflect"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// board returns n rows ranked 1..n, which is all the ladder functions read.
func board(n int) []models.LeagueLeaderboard {
	rows := make([]models.LeagueLeaderboard, n)
	for i := range rows {
		rows[i].Rank = i + 1
	}
	return rows
}

// The zero value resolves to the historical shape, for LEAGUE ROWS ONLY: every
// league minted before these columns existed carries 0, and those leagues must
// keep paying what they opened with.
//
// It is not an operator affordance. A schedule states its own shape and the
// admin form refuses one that does not (owner, 2026-09-11).
func TestLadder_ZeroValueIsTheDefault(t *testing.T) {
	if got := (Ladder{}).Normalized(); !reflect.DeepEqual(got, DefaultLadder()) {
		t.Errorf("zero ladder normalized to %+v, want %+v", got, DefaultLadder())
	}
}

// The default ladder must reproduce the constants exactly, or every league on
// the platform silently changes shape the day the columns ship.
func TestWinnerCutoffFor_DefaultMatchesTheHistoricalRule(t *testing.T) {
	for n := 1; n <= 200; n++ {
		rows := board(n)
		want := (3*n + 9) / 10 // ceil(0.30 * N), the rule before the ladder
		if got := WinnerCutoffFor(rows, DefaultLadder()); got != want {
			t.Fatalf("n=%d: cutoff = %d, want %d", n, got, want)
		}
		if got := WinnerCutoff(rows); got != want {
			t.Fatalf("n=%d: the unparameterised cutoff = %d, want %d", n, got, want)
		}
	}
}

func TestWinnerCutoffFor_AShorterLadderPaysFewer(t *testing.T) {
	rows := board(50)
	tenth := Ladder{WinnerShareBps: 1000, AlphaBps: DefaultAlphaBps}
	if got := WinnerCutoffFor(rows, tenth); got != 5 {
		t.Errorf("top 10%% of 50 = %d winners, want 5", got)
	}
	everyone := Ladder{WinnerShareBps: 10000, AlphaBps: DefaultAlphaBps}
	if got := WinnerCutoffFor(rows, everyone); got != 50 {
		t.Errorf("a 100%% share of 50 = %d winners, want 50", got)
	}
}

// Any positive share pays somebody. A share so small it rounds to no winners
// would strand the whole pool.
func TestWinnerCutoffFor_NeverPaysNobody(t *testing.T) {
	for _, share := range []int{1, 10, 100} {
		if got := WinnerCutoffFor(board(3), Ladder{WinnerShareBps: share}); got < 1 {
			t.Errorf("share=%d bps produced %d winners", share, got)
		}
	}
}

// Tie expansion is the rule at any share: a tie group is never split.
func TestWinnerCutoffFor_ExpandsThroughATieAtTheBoundary(t *testing.T) {
	// Top 20% of 10 is 2, but ranks 2..4 tie, so all three are paid.
	rows := []models.LeagueLeaderboard{
		{Rank: 1}, {Rank: 2}, {Rank: 2}, {Rank: 2}, {Rank: 5},
		{Rank: 6}, {Rank: 7}, {Rank: 8}, {Rank: 9}, {Rank: 10},
	}
	if got := WinnerCutoffFor(rows, Ladder{WinnerShareBps: 2000}); got != 4 {
		t.Errorf("cutoff = %d, want 4 — the tie at the boundary was split", got)
	}
}

// The invariants ComputePowerLawBps panics on must hold under any ladder, not
// only the default: the sum is the whole pool, losers get nothing, winners get
// something.
func TestComputePowerLawBpsFor_HoldsItsInvariantsAtEveryShape(t *testing.T) {
	for _, ladder := range []Ladder{
		DefaultLadder(),
		{WinnerShareBps: 1000, AlphaBps: 12000}, // steep, top 10% — a short format
		{WinnerShareBps: 5000, AlphaBps: 2000},  // flat, half the table
		{WinnerShareBps: 10000, AlphaBps: DefaultAlphaBps},
		{}, // the default again, by the zero value
	} {
		for _, n := range []int{1, 2, 7, 10, 33, 100} {
			rows := board(n)
			bps := ComputePowerLawBpsFor(rows, ladder)

			sum := 0
			for _, b := range bps {
				sum += b
			}
			if sum != 10000 {
				t.Errorf("%+v n=%d: sum = %d, want 10000", ladder, n, sum)
			}
			w := WinnerCutoffFor(rows, ladder)
			for i, b := range bps {
				if i < w && b <= 0 {
					t.Errorf("%+v n=%d: winner %d got %d bps", ladder, n, i, b)
				}
				if i >= w && b != 0 {
					t.Errorf("%+v n=%d: loser %d got %d bps", ladder, n, i, b)
				}
			}
		}
	}
}

// A steeper alpha has to actually pay rank 1 more. Without this the exponent
// could be read and discarded and every test above would still pass.
func TestComputePowerLawBpsFor_AlphaChangesTheShape(t *testing.T) {
	rows := board(40)
	flat := ComputePowerLawBpsFor(rows, Ladder{WinnerShareBps: 5000, AlphaBps: 1000})
	steep := ComputePowerLawBpsFor(rows, Ladder{WinnerShareBps: 5000, AlphaBps: 20000})

	if steep[0] <= flat[0] {
		t.Errorf("rank 1 got %d bps at alpha 2.0 and %d at alpha 0.1; steeper must pay more",
			steep[0], flat[0])
	}
	last := WinnerCutoffFor(rows, Ladder{WinnerShareBps: 5000}) - 1
	if steep[last] >= flat[last] {
		t.Errorf("the last winner got %d bps at alpha 2.0 and %d at alpha 0.1; steeper must pay less",
			steep[last], flat[last])
	}
}

// Clamping, not rejecting: this runs at payout time with the money already on
// chain, so a nonsense row must still produce a payable ladder.
func TestLadder_ClampsRatherThanBreaking(t *testing.T) {
	wild := Ladder{WinnerShareBps: 999999, AlphaBps: 999999}.Normalized()
	if wild.WinnerShareBps != 10000 {
		t.Errorf("share clamped to %d, want 10000", wild.WinnerShareBps)
	}
	if wild.AlphaBps != MaxAlphaBps {
		t.Errorf("alpha clamped to %d, want %d", wild.AlphaBps, MaxAlphaBps)
	}
	if got := (Ladder{WinnerShareBps: 1}).Normalized().WinnerShareBps; got != MinWinnerShareBps {
		t.Errorf("a 1bp share normalized to %d, want %d", got, MinWinnerShareBps)
	}

	bps := ComputePowerLawBpsFor(board(10), Ladder{WinnerShareBps: -5, AlphaBps: -5})
	sum := 0
	for _, b := range bps {
		sum += b
	}
	if sum != 10000 {
		t.Errorf("a negative ladder produced %d bps, want the default's 10000", sum)
	}
}

func TestFixedSplitWinnerCutoffAndShares(t *testing.T) {
	shape := Ladder{FixedSplitBps: []int{5000, 3000, 2000}}
	rows := []models.LeagueLeaderboard{{Rank: 1}, {Rank: 2}, {Rank: 3}, {Rank: 3}, {Rank: 3}}
	if got := WinnerCutoffFor(rows, shape); got != 5 {
		t.Fatalf("cutoff = %d, want 5", got)
	}
	bps := ComputeBpsFor([]models.LeagueLeaderboard{{Rank: 1}, {Rank: 1}, {Rank: 3}}, shape)
	want := []int{4000, 4000, 2000}
	for i := range want {
		if bps[i] != want[i] {
			t.Fatalf("bps[%d] = %d, want %d", i, bps[i], want[i])
		}
	}
	crossing := ComputeBpsFor(rows, shape)
	for i, expected := range []int{5002, 3000, 666, 666, 666} {
		if crossing[i] != expected {
			t.Fatalf("crossing bps[%d] = %d, want %d", i, crossing[i], expected)
		}
	}
}

func TestLadderNormalizesEveryStoredFixedSplitToAPayableShape(t *testing.T) {
	cases := []struct {
		name string
		in   []int
		want []int
	}{
		{"one zero", []int{0}, []int{10000}},
		{"tiny tail", []int{10000, 1, 1}, []int{9800, 100, 100}},
		{"increasing", []int{2000, 3000}, []int{5000, 5000}},
		{"bad sum", []int{5000, 3000, 1000}, []int{5564, 3333, 1103}},
		{"four places", []int{4000, 3000, 2000, 1000}, []int{4000, 3000, 2000, 1000}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := (Ladder{FixedSplitBps: tc.in}).Normalized().FixedSplitBps
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("normalized = %v, want %v", got, tc.want)
			}
			sum := 0
			for i, share := range got {
				if share < 100 || (i > 0 && share > got[i-1]) {
					t.Fatalf("normalized = %v, want non-increasing shares of at least 100", got)
				}
				sum += share
			}
			if sum != 10000 {
				t.Fatalf("normalized sum = %d, want 10000", sum)
			}
		})
	}
	tooLong := make([]int, MaxFixedPlaces+1)
	for i := range tooLong {
		tooLong[i] = MinWinnerShareBps
	}
	if got := (Ladder{FixedSplitBps: tooLong}).Normalized().FixedSplitBps; len(got) != MaxFixedPlaces {
		t.Fatalf("normalized %d places, want %d", len(got), MaxFixedPlaces)
	}
}
