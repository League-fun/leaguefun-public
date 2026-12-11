package leaderboard

import (
	"slices"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// LP = points + strength*100, quantized to 4 decimals (NUMERIC(20,4)). LP
// carries no badge multiplier: that applies at the LP→XP step in
// gormstore.FinalizeLeague. LP can be negative, unlike XP. The league type
// does not change LP; custom leagues lose only XP.
func TestLPEarnedFromLeague(t *testing.T) {
	for _, tc := range []struct {
		name     string
		league   models.League
		points   float32
		strength float64
		want     float64
	}{
		{"Baseline", models.League{}, 100, 0.5, 150},
		{"PartialStrength", models.League{}, 5, 0.075, 12.5},
		{"QuantizeFourDecimals", models.League{}, 1, 0.00001, 1.001},
		{"NegativeAllowed", models.League{}, 10, -0.5, -40},
		// A multiplier would widen -5 to -7.5.
		{"NegativeNotAmplified", models.League{}, 5, -0.1, -5},
		{"CustomLeagueEarnsLP", models.League{LeagueType: "custom"}, 100, 0.5, 150},
	} {
		if got := LPEarnedFromLeague(tc.league, tc.points, tc.strength); got != tc.want {
			t.Errorf("%s: LPEarnedFromLeague(points=%v, strength=%v) = %v, want %v",
				tc.name, tc.points, tc.strength, got, tc.want)
		}
	}
}

// --- ParticipantLP tests (shared strength→LP wiring) ------------------------

// ParticipantLP must equal the composition LPEarnedFromLeague(·, CalculateScore(·)).
// Both production scorers (scheduler final + API live) route through it, so
// this guards against the two paths drifting apart.
func TestParticipantLP_MatchesComposedFormula(t *testing.T) {
	league := models.League{LeagueType: "scheduled"}
	p := newPart(1, "btc", [4]models.CoinID{"eth", "sol", "ada", "xrp"}, "")
	baseline := map[models.CoinID]models.CoinSnapshot{
		"btc": snap(100), "eth": snap(100), "sol": snap(100), "ada": snap(100), "xrp": snap(100),
	}
	comparison := map[models.CoinID]models.CoinSnapshot{
		"btc": snap(110), "eth": snap(110), "sol": snap(110), "ada": snap(110), "xrp": snap(110),
	}
	var points float32 = 3
	got := ParticipantLP(league, p, points, baseline, comparison, league.EndTime)
	want := LPEarnedFromLeague(league, points, CalculateScore(p, league.StartTime, league.EndTime, baseline, comparison))
	if !approxEqual(got, want) {
		t.Errorf("ParticipantLP = %v; want composed %v", got, want)
	}
	// Sanity: strength 0.12 (10% across the board) → LP = 3 + 0.12*100 = 15.
	if !approxEqual(got, 15) {
		t.Errorf("ParticipantLP = %v; want 15", got)
	}
}

// Custom leagues earn real LP. With baseline == comparison
// the portfolio strength is 0, so LP is exactly the match-points component.
func TestParticipantLP_CustomLeagueEarnsLP(t *testing.T) {
	league := models.League{LeagueType: "custom"}
	p := newPart(1, "btc", [4]models.CoinID{"eth", "sol", "ada", "xrp"}, "")
	snaps := map[models.CoinID]models.CoinSnapshot{
		"btc": snap(100), "eth": snap(100), "sol": snap(100), "ada": snap(100), "xrp": snap(100),
	}
	// strength = 0 (no price movement) → LP = 99 + 0*100 = 99.
	if got := ParticipantLP(league, p, 99, snaps, snaps, league.EndTime); got != 99 {
		t.Errorf("ParticipantLP custom-league = %v; want 99", got)
	}
}

// --- CompetitionRanks tests -------------------------------------------------

func TestCompetitionRanks(t *testing.T) {
	for _, tc := range []struct {
		name string
		lp   []float64
		want []int
	}{
		{"TiesShareRankNextGroupSkips", []float64{100, 100, 80, 80, 70}, []int{1, 1, 3, 3, 5}},
		{"AllDistinct", []float64{50, 40, 30, 20, 10}, []int{1, 2, 3, 4, 5}},
		{"AllTied", []float64{10, 10, 10}, []int{1, 1, 1}},
		{"Empty", []float64{}, []int{}},
		// Issue #122: ranking by match points collapsed distinct-LP players
		// to one rank.
		{"DistinctProducesDistinct_Issue122", []float64{2.0, 1.432, 0.0}, []int{1, 2, 3}},
	} {
		if got := CompetitionRanks(tc.lp); !slices.Equal(got, tc.want) {
			t.Errorf("%s: CompetitionRanks(%v) = %v, want %v", tc.name, tc.lp, got, tc.want)
		}
	}
}
