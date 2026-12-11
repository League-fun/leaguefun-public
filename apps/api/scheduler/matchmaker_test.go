package main

import (
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// --- nextRoundForLeague tests (bound future-round generation) ---

// boolPtr is a local helper because models.Match.IsAutomaticWin is *bool.
func boolPtr(b bool) *bool { return &b }

// testLeague builds a League whose schedule fits exactly two rounds
// regardless of MatchmakingInterval. Round 1 match_time is start+1*interval,
// round 2 is start+2*interval (== EndTime). Round 3 would be start+3*interval,
// past EndTime, and must be refused.
func testLeague() models.League {
	start := time.Date(2026, 5, 12, 0, 0, 0, 0, time.UTC)
	return models.League{
		StartTime: start,
		EndTime:   start.Add(2 * MatchmakingInterval),
	}
}

// 0 means "generate nothing now": the next round would start after EndTime.
func TestNextRoundForLeague(t *testing.T) {
	league := testLeague()
	round := func(n int) *models.Match {
		return &models.Match{
			RoundNumber: n,
			MatchTime:   league.StartTime.Add(time.Duration(n) * MatchmakingInterval),
		}
	}
	short := models.League{StartTime: league.StartTime, EndTime: league.StartTime.Add(MatchmakingInterval - time.Hour)}
	for _, tc := range []struct {
		name   string
		latest *models.Match
		league models.League
		want   int
	}{
		{"NoMatches_ReturnsOne", nil, league, 1},
		// Round 2's match time equals EndTime exactly, and that still fits.
		{"ReturnsNext_FinalRoundFitsAtEndTime", round(1), league, 2},
		{"NextWouldExceedEndTime_ReturnsZero", round(2), league, 0},
		{"LeagueWindowTooShortForRoundOne", nil, short, 0},
	} {
		if got := nextRoundForLeague(tc.latest, tc.league); got != tc.want {
			t.Errorf("%s: nextRoundForLeague = %d, want %d", tc.name, got, tc.want)
		}
	}
}

// --- lowestScorerIndex tests (bye goes to the lowest scorer) ---

func parts(ids ...string) []models.LeagueParticipant {
	out := make([]models.LeagueParticipant, len(ids))
	for i, id := range ids {
		out[i] = models.LeagueParticipant{UserID: id}
	}
	return out
}

func TestLowestScorerIndex_PicksUniqueLowest(t *testing.T) {
	p := parts("a", "b", "c")
	totals := map[models.UserID]float32{"a": 2.0, "b": 0.5, "c": 1.0}
	// "b" (index 1) has the strictly lowest total; the random tiebreak path is
	// never taken, so the result is deterministic.
	for trial := 0; trial < 100; trial++ {
		if got := lowestScorerIndex(p, totals); got != 1 {
			t.Fatalf("lowestScorerIndex = %d; want 1 (b is the unique lowest)", got)
		}
	}
}

func TestLowestScorerIndex_AbsentParticipantTreatedAsZero(t *testing.T) {
	p := parts("a", "b", "c")
	// "c" is absent from totals → treated as 0, the strict minimum.
	totals := map[models.UserID]float32{"a": 1.0, "b": 2.0}
	for trial := 0; trial < 100; trial++ {
		if got := lowestScorerIndex(p, totals); got != 2 {
			t.Fatalf("lowestScorerIndex = %d; want 2 (absent c == 0 is lowest)", got)
		}
	}
}

func TestLowestScorerIndex_AllTiedReturnsEveryIndexEventually(t *testing.T) {
	// Round-1 case: everyone at 0. The tiebreak must be uniformly random, so
	// over many trials every index should be selected at least once.
	p := parts("a", "b", "c", "d", "e")
	totals := map[models.UserID]float32{} // all absent → all 0
	seen := make(map[int]bool)
	for trial := 0; trial < 1000; trial++ {
		idx := lowestScorerIndex(p, totals)
		if idx < 0 || idx >= len(p) {
			t.Fatalf("lowestScorerIndex returned out-of-range index %d", idx)
		}
		seen[idx] = true
	}
	for i := range p {
		if !seen[i] {
			t.Errorf("index %d never selected across 1000 trials; tiebreak not uniformly random", i)
		}
	}
}

func TestLowestScorerIndex_TieAtMinRestrictedToTiedLowest(t *testing.T) {
	// "a","c","e" tie at the minimum (0); "b","d" are higher. Only the tied
	// indices {0,2,4} may ever be returned, and all three should appear.
	p := parts("a", "b", "c", "d", "e")
	totals := map[models.UserID]float32{"a": 0.0, "b": 3.0, "c": 0.0, "d": 1.0, "e": 0.0}
	tied := map[int]bool{0: true, 2: true, 4: true}
	seen := make(map[int]bool)
	for trial := 0; trial < 1000; trial++ {
		idx := lowestScorerIndex(p, totals)
		if !tied[idx] {
			t.Fatalf("lowestScorerIndex = %d; want one of the tied-lowest {0,2,4}", idx)
		}
		seen[idx] = true
	}
	for i := range tied {
		if !seen[i] {
			t.Errorf("tied-lowest index %d never selected across 1000 trials", i)
		}
	}
}

// --- matchPoints tests ---
//
// matchPoints decides who gains league points each round, so a regression here
// silently corrupts every leaderboard. These pin win / draw / loss and the
// exact-tie boundary directly.
func TestMatchPoints(t *testing.T) {
	cases := []struct {
		name           string
		aScore, bScore float64
		wantA, wantB   float32
	}{
		{"a wins", 12.5, 4.0, 1.0, 0.0},
		{"b wins", 4.0, 12.5, 0.0, 1.0},
		{"exact draw", 7.25, 7.25, 0.5, 0.5},
		{"draw at zero", 0.0, 0.0, 0.5, 0.5},
		{"both negative, a higher", -1.0, -5.0, 1.0, 0.0},
		{"both negative, b higher", -5.0, -1.0, 0.0, 1.0},
		{"a wins by a hair", 1.0000001, 1.0, 1.0, 0.0},
		{"not a draw — tiny delta is a loss for b", 1.0, 0.9999999, 1.0, 0.0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			gotA, gotB := matchPoints(tc.aScore, tc.bScore)
			if gotA != tc.wantA || gotB != tc.wantB {
				t.Errorf("matchPoints(%v, %v) = (%v, %v); want (%v, %v)",
					tc.aScore, tc.bScore, gotA, gotB, tc.wantA, tc.wantB)
			}
		})
	}
}

// TestMatchPoints_ConservesTotal locks the zero-sum invariant: a resolved
// head-to-head always distributes exactly 1.0 point between the two players
// (1+0 or 0.5+0.5). If a future tweak ever awarded, say, 1+1 or 0.5+0, a round
// would inject or destroy points and standings would drift.
func TestMatchPoints_ConservesTotal(t *testing.T) {
	cases := [][2]float64{{12, 4}, {4, 12}, {7.25, 7.25}, {0, 0}, {-1, -5}}
	for _, c := range cases {
		a, b := matchPoints(c[0], c[1])
		if a+b != 1.0 {
			t.Errorf("matchPoints(%v, %v) total = %v; want 1.0 (zero-sum)", c[0], c[1], a+b)
		}
	}
}

// TestByeWinPoints pins the bye award to a full win. A bye (odd-N auto-win) must be
// worth exactly the same as beating an opponent — see matchPoints' winner award —
// so parking the lowest scorer never advantages or penalizes them relative to the
// paired players.
func TestByeWinPoints(t *testing.T) {
	winnerPoints, _ := matchPoints(1.0, 0.0)
	if byeWinPoints != winnerPoints {
		t.Errorf("byeWinPoints = %v; want %v (a bye must equal a head-to-head win)", byeWinPoints, winnerPoints)
	}
}
