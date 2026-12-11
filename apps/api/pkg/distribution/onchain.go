package distribution

import (
	"sort"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// OnChainRows returns the leaderboard rows that settle on chain. A bot never
// joined on chain, so the Gateway knows no bot address, and a payout list
// that names one reverts or pays an address nobody holds. The real rows keep
// their order. Their ranks are recomputed among themselves, with ties kept,
// so the first real player holds rank 1.
func OnChainRows(rows []models.LeagueLeaderboard) []models.LeagueLeaderboard {
	sorted := make([]models.LeagueLeaderboard, len(rows))
	copy(sorted, rows)
	sort.SliceStable(sorted, func(a, b int) bool { return sorted[a].Rank < sorted[b].Rank })
	out := make([]models.LeagueLeaderboard, 0, len(sorted))
	prevRank, newRank := 0, 0
	for _, row := range sorted {
		if models.IsBotUserID(row.UserID) {
			continue
		}
		if len(out) == 0 || row.Rank != prevRank {
			newRank = len(out) + 1
		}
		prevRank = row.Rank
		row.Rank = newRank
		out = append(out, row)
	}
	return out
}
