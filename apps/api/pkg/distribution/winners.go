package distribution

import "github.com/League-fun/leaguefun/apps/api/pkg/models"

// WinnerCutoff returns the default ladder's tie-expanded winner count.
// Payouts and profile stats must use the same rank-sorted cutoff (D-15).
func WinnerCutoff(rows []models.LeagueLeaderboard) int {
	return WinnerCutoffFor(rows, DefaultLadder())
}

// WinnerCutoffFor keeps the boundary tie whole for either prize shape.
func WinnerCutoffFor(rows []models.LeagueLeaderboard, ladder Ladder) int {
	n := len(rows)
	if n == 0 {
		return 0
	}
	normalized := ladder.Normalized()
	if len(normalized.FixedSplitBps) > 0 {
		groups := FixedGroups(rows, normalized)
		if len(groups) == 0 {
			return 0
		}
		return groups[len(groups)-1].End
	}
	share := normalized.WinnerShareBps
	// W0 = ceil(share * N), in integer math. share == 3000 is the historical
	// (3*N + 9) / 10 exactly.
	w := (share*n + 9999) / 10000
	if w < 1 {
		w = 1
	}
	// Tie expansion: advance w forward while the row at position w shares
	// rank with the row at position w-1 (inclusive-tie expansion, D-03).
	for w < n && rows[w].Rank == rows[w-1].Rank {
		w++
	}
	return w
}

// IsLeagueWin reports whether a row at the given 1-indexed rank is a
// winner for a league where WinnerCutoff returned w. Thin helper for
// readability at call sites (D-16); may be inlined by the compiler.
func IsLeagueWin(rank int, w int) bool {
	return rank <= w
}

// WinsAtRank reports whether a finisher at this rank wins a league of n
// finishers with this prize shape, without the other rows. It needs
// competition ranks (leaderboard.CompetitionRanks), which every
// league_leaderboards row carries: a tied group then starts at its rank, so
// tie expansion admits the whole group exactly when its rank is inside the
// unexpanded cutoff. TestWinsAtRankMatchesWinnerCutoff pins it to
// WinnerCutoffFor.
func WinsAtRank(rank, n int, ladder Ladder) bool {
	if n == 0 || rank < 1 {
		return false
	}
	normalized := ladder.Normalized()
	if len(normalized.FixedSplitBps) > 0 {
		return rank <= min(n, len(normalized.FixedSplitBps))
	}
	return rank <= max((normalized.WinnerShareBps*n+9999)/10000, 1)
}
