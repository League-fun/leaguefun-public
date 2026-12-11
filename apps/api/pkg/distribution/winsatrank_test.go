package distribution

import (
	"math/rand/v2"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// The Reward Hub counts wins from each row's rank and the league's size, not
// from every row. On competition ranks with ties, it must agree with the
// cutoff that FinalizeLeague and the payout use.
func TestWinsAtRankMatchesWinnerCutoff(t *testing.T) {
	r := rand.New(rand.NewPCG(1, 2))
	ladders := []Ladder{
		DefaultLadder(),
		{WinnerShareBps: 1000},
		{WinnerShareBps: 10000},
		{FixedSplitBps: []int{5000, 3000, 2000}},
		{FixedSplitBps: []int{10000}},
	}
	for range 2000 {
		n := 1 + r.IntN(40)
		rows := make([]models.LeagueLeaderboard, n)
		// Competition ranks: a tie shares the rank of its first row.
		for i := range rows {
			rows[i].Rank = i + 1
			if i > 0 && r.IntN(3) == 0 {
				rows[i].Rank = rows[i-1].Rank
			}
		}
		for _, ladder := range ladders {
			w := WinnerCutoffFor(rows, ladder)
			for _, row := range rows {
				if got, want := WinsAtRank(row.Rank, n, ladder), IsLeagueWin(row.Rank, w); got != want {
					t.Fatalf("ranks %v, ladder %+v: rank %d wins = %v, cutoff says %v", ranks(rows), ladder, row.Rank, got, want)
				}
			}
		}
	}
	if WinsAtRank(1, 0, DefaultLadder()) || WinsAtRank(0, 5, DefaultLadder()) {
		t.Fatal("an empty league or rank 0 must not win")
	}
}

func ranks(rows []models.LeagueLeaderboard) []int {
	out := make([]int, len(rows))
	for i, row := range rows {
		out[i] = row.Rank
	}
	return out
}
