package distribution

import "testing"

func TestWinnerCutoff(t *testing.T) {
	n30 := make([]int, 30)
	for i := range n30 {
		n30[i] = i + 1
	}
	for _, tc := range []struct {
		name  string
		ranks []int
		want  int
	}{
		{"N0", []int{}, 0},
		{"N1", []int{1}, 1},
		{"N2", []int{1, 2}, 1},
		{"N3", []int{1, 2, 3}, 1},
		{"N4_Distinct", []int{1, 2, 3, 4}, 2},
		{"N10_Distinct", []int{1, 2, 3, 4, 5, 6, 7, 8, 9, 10}, 3},
		{"N30_Distinct", n30, 9},
		// ceil(0.3*N) lands inside a tie; the cutoff expands to the end of it.
		{"TieAtBoundary_N4", []int{1, 2, 2, 4}, 3},
		{"TieAtBoundary_N10_ExpandToFour", []int{1, 2, 3, 3, 5, 6, 7, 8, 9, 10}, 4},
		{"TieRunOverflow", []int{1, 2, 3, 3, 3, 6, 7, 8, 9, 10}, 5},
	} {
		if got := WinnerCutoff(boardFromRanks(tc.ranks)); got != tc.want {
			t.Errorf("%s: WinnerCutoff(%v) = %d, want %d", tc.name, tc.ranks, got, tc.want)
		}
	}
}

func TestIsLeagueWin_BoundaryAndBeyond(t *testing.T) {
	if !IsLeagueWin(3, 3) {
		t.Error("IsLeagueWin(3,3) should be true (boundary winner)")
	}
	if IsLeagueWin(4, 3) {
		t.Error("IsLeagueWin(4,3) should be false (one past cutoff)")
	}
	if !IsLeagueWin(1, 1) {
		t.Error("IsLeagueWin(1,1) should be true (sole winner)")
	}
	if IsLeagueWin(2, 1) {
		t.Error("IsLeagueWin(2,1) should be false")
	}
}
