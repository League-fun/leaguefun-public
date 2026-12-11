package leaderboard

import (
	"math"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// LPEarnedFromLeague computes the LP a player earned from a single league.
//
// LP = float64(totalPoints) + strength*100, quantized to 4 decimal places
// (1 bps = 0.0001) so the in-memory value matches the precision of the
// NUMERIC(20, 4) database column on league_leaderboards.lp_earned.
//
// The badge LP→XP multiplier is NOT applied here. LP is the pure, signed
// per-league scalar (match points + portfolio strength); the multiplier
// applies ONLY at the LP→XP conversion (XP = max(LP,0) * multiplier) in
// gormstore.FinalizeLeague. Baking it into LP would amplify negative LP.
//
// Inputs:
//   - league: unread by the formula. LP is computed identically for every
//     league type; the "no reward from custom leagues" rule lives at the
//     LP→XP step, and the badge multiplier is the caller's.
//   - totalPoints: sum of match points across the league for one player
//     (from MatchRepo.GetUserTotalPoints).
//   - strength: end-of-league portfolio strength (unitless decimal, e.g.
//     0.125 = +12.5%) produced by calculateScore(participation,
//     baselineSnaps, endSnaps) in scheduler/matchmaker.go. The function
//     multiplies by 100 internally so strength lands in percent units
//     alongside totalPoints.
//
// LP can be negative: a player whose portfolio loses value
// beyond their match points contribution finishes the league with negative
// lp_earned. The lifetime accumulator users.xp ("XP" in product
// terms — "you can never lose XP") is monotonically non-decreasing: the
// per-league contribution is clamped at zero AND multiplied by the badge
// multiplier inside gormstore.FinalizeLeague before being added to users.xp.
// The NUMERIC(20, 4) columns have no CHECK constraint, so the league row itself
// stores the signed value; only the accumulator step clamps and multiplies.
//
// This function is the only place that converts per-league points into LP.
// No other code path may bypass it.
func LPEarnedFromLeague(league models.League, totalPoints float32, strength float64) float64 {
	// LP is league-type-agnostic: custom leagues earn LP and rank by it like
	// scheduled leagues. The "no reward from custom leagues" rule is about XP,
	// enforced at the LP→XP step in gormstore.FinalizeLeague.
	raw := float64(totalPoints) + strength*100
	// Quantize to 4 decimal places (1 bps = 0.0001) matching NUMERIC(20, 4).
	return math.Round(raw*10000) / 10000
}

// ParticipantLP computes one participant's PURE per-league LP from the baseline
// and comparison coin-snapshot maps:
//
//	strength = CalculateScore(p, league.StartTime, asOf, baseline, comparison)
//	LP       = LPEarnedFromLeague(league, totalPoints, strength)
//
// It is the single source of the strength→LP wiring shared by the two production
// scorers, which differ ONLY in the `comparison` snapshot source:
//
//   - scheduler final scoring (buildLeagueLeaderboard) → end-of-league snapshots
//     (CoinSnapshot.GetClosestAtOrBefore at league.EndTime)
//   - API live leaderboard (HandleLeaderboard)         → current snapshots
//     (CoinSnapshot.GetLatestByCoins)
//
// Centralizing it removes drift between the two scorers. LP is "pure" — the
// badge LP→XP multiplier is applied downstream at finalization, never here.
//
// Snapshot fetching stays at each call site: the comparison source differs and
// the store/context differ; the coin set is already shared via CollectCoinIDs.
func ParticipantLP(
	league models.League,
	p models.LeagueParticipant,
	totalPoints float32,
	baseline, comparison map[models.CoinID]models.CoinSnapshot,
	asOf time.Time,
) float64 {
	strength := CalculateScore(p, league.StartTime, asOf, baseline, comparison)
	return LPEarnedFromLeague(league, totalPoints, strength)
}

// CompetitionRanks assigns standard competition ranks (1, 2, 2, 4, …) to a slice
// of scores that is ALREADY SORTED DESCENDING. Tied scores share a rank; the next
// distinct score jumps to the 1-based index of its first member. Empty input
// returns an empty (non-nil) slice.
//
//	[100, 100, 80, 80, 70] → [1, 1, 3, 3, 5]
//
// This is the SINGLE source of the competition-ranking algorithm: the
// scheduler's final leaderboard (rankByLP) and the API live leaderboard both
// call it, so they cannot drift.
func CompetitionRanks(sortedDesc []float64) []int {
	ranks := make([]int, len(sortedDesc))
	for i := range sortedDesc {
		if i > 0 && sortedDesc[i] == sortedDesc[i-1] {
			ranks[i] = ranks[i-1] // tie shares the prior rank
		} else {
			ranks[i] = i + 1 // first element, or a new distinct (lower) score
		}
	}
	return ranks
}
