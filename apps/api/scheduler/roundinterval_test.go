package main

import (
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// scheduled_jobs.round_duration_ns was written on every mint, shown in the
// admin panel and read by nobody: the matchmaker walked rounds off the global
// matchmaking_interval, so an operator could set a 1-hour cadence on a
// short-format schedule, get a 200 back, and have every round still land 12
// hours apart. These pin the column to the thing it decides.

func TestRoundInterval_ALeagueWithNoCadenceUsesTheGlobal(t *testing.T) {
	prev := MatchmakingInterval
	MatchmakingInterval = 12 * time.Hour
	t.Cleanup(func() { MatchmakingInterval = prev })

	if got := roundInterval(models.League{}); got != 12*time.Hour {
		t.Errorf("roundInterval = %s, want the global 12h", got)
	}
}

func TestRoundInterval_ALeagueWithItsOwnCadenceUsesIt(t *testing.T) {
	prev := MatchmakingInterval
	MatchmakingInterval = 12 * time.Hour
	t.Cleanup(func() { MatchmakingInterval = prev })

	league := models.League{RoundDurationNs: int64(time.Hour)}
	if got := roundInterval(league); got != time.Hour {
		t.Errorf("roundInterval = %s, want the league's own 1h", got)
	}
}

// The cadence has to reach the round times, not only the helper.
func TestNextRoundForLeague_ReadsTheLeaguesOwnCadence(t *testing.T) {
	prev := MatchmakingInterval
	MatchmakingInterval = 12 * time.Hour
	t.Cleanup(func() { MatchmakingInterval = prev })

	start := time.Date(2026, 9, 11, 0, 0, 0, 0, time.UTC)
	// A 6-hour league. At the global cadence the first round would land after
	// it ends, so the league would play no rounds at all.
	short := models.League{
		StartTime:       start,
		EndTime:         start.Add(6 * time.Hour),
		RoundDurationNs: int64(time.Hour),
	}
	if got := nextRoundForLeague(nil, short); got != 1 {
		t.Errorf("next round = %d, want 1 — a short league played nothing", got)
	}

	global := short
	global.RoundDurationNs = 0
	if got := nextRoundForLeague(nil, global); got != 0 {
		t.Errorf("next round = %d, want 0 — the global cadence overruns this league", got)
	}

	// And the last round is the last one that fits.
	last := &models.Match{RoundNumber: 5}
	if got := nextRoundForLeague(last, short); got != 6 {
		t.Errorf("next round after 5 = %d, want 6", got)
	}
	beyond := &models.Match{RoundNumber: 6}
	if got := nextRoundForLeague(beyond, short); got != 0 {
		t.Errorf("next round after 6 = %d, want 0 — round 7 lands past end_time", got)
	}
}
