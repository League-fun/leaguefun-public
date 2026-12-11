package main

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/coingecko"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
	"github.com/google/uuid"
)

// fakePrices is a priceSource that quotes every requested coin at one price.
type fakePrices struct {
	calls [][]models.CoinID
	err   error
	// onFetch runs inside the fetch, so a test can move the clock across it.
	onFetch func()
}

func (p *fakePrices) GetCoinsByIDs(ids []models.CoinID) ([]coingecko.Coin, error) {
	p.calls = append(p.calls, ids)
	if p.onFetch != nil {
		p.onFetch()
	}
	if p.err != nil {
		return nil, p.err
	}
	out := make([]coingecko.Coin, 0, len(ids))
	for _, id := range ids {
		out = append(out, coingecko.Coin{Id: id, Current_price: 97})
	}
	return out, nil
}

// boundaryFixture is a league whose round 1 is pending with the given
// match_time and whose end_time is two rounds later.
func boundaryFixture(matchTime time.Time) (models.League, *resolveFakeStore) {
	start := matchTime.Add(-MatchmakingInterval)
	league := models.League{
		ID:             uuid.New(),
		StartTime:      start,
		EndTime:        start.Add(3 * MatchmakingInterval),
		SupportedCoins: pgarray.StringArray{"btc", "eth", "bnb", "sol", "xrp"},
	}
	players := pgarray.StringArray{"eth", "bnb", "sol", "xrp"}
	matchID := uuid.New()
	f := &resolveFakeStore{
		leagues: []models.League{league},
		participants: []models.LeagueParticipant{
			{LeagueID: league.ID, UserID: "a", Captain: "btc", Players: players},
			{LeagueID: league.ID, UserID: "b", Captain: "eth", Players: players},
		},
		pending: models.Match{ID: matchID, LeagueID: league.ID, RoundNumber: 1, MatchTime: matchTime},
		mps: []models.MatchParticipant{
			{MatchID: matchID, UserID: "a", LeagueID: league.ID, RoundNumber: 1, Captain: "btc", Players: players},
			{MatchID: matchID, UserID: "b", LeagueID: league.ID, RoundNumber: 1, Captain: "eth", Players: players},
		},
	}
	return league, f
}

func fixedClock(t time.Time) func() time.Time { return func() time.Time { return t } }

// A round must not resolve, and so not push, before its match_time. The old
// 5-minute early window resolved a 12:00 round at 11:57.
func TestResolveRound_WaitsForMatchTimePlusSettle(t *testing.T) {
	cases := []struct {
		name     string
		offset   time.Duration // match_time relative to now
		resolved bool
	}{
		{"three minutes before match_time", 3 * time.Minute, false},
		{"one minute after match_time", -time.Minute, false},
		{"after the settle", -(boundarySettle + 30*time.Second), true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			league, f := boundaryFixture(time.Now().Add(tc.offset))
			if err := resolveRound(context.Background(), f, league); err != nil {
				t.Fatalf("resolveRound: %v", err)
			}
			if got := len(f.snapshotTargets) > 0; got != tc.resolved {
				t.Errorf("resolved = %v; want %v", got, tc.resolved)
			}
			if got := len(f.notifications) > 0; got != tc.resolved {
				t.Errorf("notified = %v; want %v", got, tc.resolved)
			}
		})
	}
}

func TestBoundaryPass_PinsThePriceAtMatchTime(t *testing.T) {
	matchTime := time.Now().Add(-30 * time.Second)
	league, f := boundaryFixture(matchTime)
	src := &fakePrices{}

	runBoundaryPass(context.Background(), f, src, fixedClock(matchTime.Add(30*time.Second)))

	if len(src.calls) != 1 || len(src.calls[0]) != len(league.SupportedCoins) {
		t.Fatalf("price fetches = %v; want one fetch of the league's %d coins", src.calls, len(league.SupportedCoins))
	}
	if len(f.pinned) != len(league.SupportedCoins) {
		t.Fatalf("pinned %d rows; want %d", len(f.pinned), len(league.SupportedCoins))
	}
	for _, row := range f.pinned {
		if !row.Time.Equal(matchTime) {
			t.Errorf("pin for %s stamped %s; want match_time %s", row.CoinID, row.Time, matchTime)
		}
	}
	if len(f.snapshotTargets) != 0 {
		t.Error("the round resolved before its settle")
	}
}

func TestBoundaryPass_ResolvesAfterTheSettleOnTheMatchTimePrice(t *testing.T) {
	now := time.Now()
	matchTime := now.Add(-(boundarySettle + 30*time.Second))
	_, f := boundaryFixture(matchTime)
	src := &fakePrices{}

	runBoundaryPass(context.Background(), f, src, fixedClock(now))

	if len(src.calls) != 0 {
		t.Errorf("fetched prices %v after the pin window closed", src.calls)
	}
	if len(f.snapshotTargets) != 2 || !f.snapshotTargets[1].Equal(matchTime) {
		t.Fatalf("snapshot targets = %v; want the round scored at match_time %s", f.snapshotTargets, matchTime)
	}
}

// An overdue round is the snapshot tick's and the e2e suite's, so the runner
// neither fetches nor resolves it.
func TestBoundaryPass_LeavesAnOverdueRoundAlone(t *testing.T) {
	now := time.Now()
	_, f := boundaryFixture(now.Add(-10 * time.Minute))
	src := &fakePrices{}

	runBoundaryPass(context.Background(), f, src, fixedClock(now))

	if len(src.calls) != 0 || len(f.pinned) != 0 || len(f.snapshotTargets) != 0 {
		t.Errorf("fetches=%d pins=%d resolves=%d; want none", len(src.calls), len(f.pinned), len(f.snapshotTargets))
	}
}

func TestBoundaryPass_PinsThePriceAtEndTime(t *testing.T) {
	now := time.Now()
	league, f := boundaryFixture(now.Add(-time.Hour))
	league.EndTime = now.Add(-20 * time.Second)
	f.leagues = []models.League{league}
	f.pendingRoundSeq = []int{0} // every round resolved

	runBoundaryPass(context.Background(), f, &fakePrices{}, fixedClock(now))

	if len(f.pinned) != len(league.SupportedCoins) {
		t.Fatalf("pinned %d rows; want %d", len(f.pinned), len(league.SupportedCoins))
	}
	for _, row := range f.pinned {
		if !row.Time.Equal(league.EndTime) {
			t.Errorf("pin for %s stamped %s; want end_time %s", row.CoinID, row.Time, league.EndTime)
		}
	}
}

// Every team's performance is measured from the start_time price, so a stale
// baseline moves every score.
func TestBoundaryPass_PinsThePriceAtStartTime(t *testing.T) {
	now := time.Now()
	league, f := boundaryFixture(now.Add(MatchmakingInterval - 20*time.Second))

	runBoundaryPass(context.Background(), f, &fakePrices{}, fixedClock(now))

	if len(f.pinned) != len(league.SupportedCoins) {
		t.Fatalf("pinned %d rows; want %d", len(f.pinned), len(league.SupportedCoins))
	}
	for _, row := range f.pinned {
		if !row.Time.Equal(league.StartTime) {
			t.Errorf("pin for %s stamped %s; want start_time %s", row.CoinID, row.Time, league.StartTime)
		}
	}
}

// A quote that arrives after the pin window is a later price, not the
// boundary price, so it is dropped.
func TestBoundaryPass_DropsALateQuote(t *testing.T) {
	matchTime := time.Now().Add(-30 * time.Second)
	_, f := boundaryFixture(matchTime)
	clock := matchTime.Add(30 * time.Second)
	src := &fakePrices{onFetch: func() { clock = matchTime.Add(boundaryPinWindow) }}

	runBoundaryPass(context.Background(), f, src, func() time.Time { return clock })

	if len(src.calls) != 1 {
		t.Fatalf("price fetches = %d; want 1", len(src.calls))
	}
	if len(f.pinned) != 0 {
		t.Errorf("stored %d rows from a quote that arrived at the window's end", len(f.pinned))
	}
}

func TestBoundaryPass_FailedFetchStoresNothing(t *testing.T) {
	matchTime := time.Now().Add(-30 * time.Second)
	_, f := boundaryFixture(matchTime)

	runBoundaryPass(context.Background(), f, &fakePrices{err: errors.New("429")}, fixedClock(matchTime.Add(30*time.Second)))

	if len(f.pinned) != 0 {
		t.Errorf("stored %d rows after a failed fetch", len(f.pinned))
	}
}

// The completion tick reads the end_time price, so it must wait for the
// end_time pin. A drain lookup would mean it went on to score the league.
func TestBuildLeaderboards_WaitsForTheEndTimeSettle(t *testing.T) {
	league, f := boundaryFixture(time.Now().Add(-time.Hour))
	league.EndTime = time.Now().Add(-time.Minute)
	f.leagues = []models.League{league}
	f.pendingRoundSeq = []int{1}

	buildLeaderboards(f, nil, nil)

	if f.pendingRoundIdx != 0 {
		t.Errorf("drained %d times before end_time + boundarySettle", f.pendingRoundIdx)
	}
}

// The window that a pin may land in must close before any caller can score
// the boundary, or a resolve could read the stale snapshot and a pin land after.
func TestBoundaryPinWindowClosesBeforeTheSettle(t *testing.T) {
	if boundaryPinWindow >= boundarySettle {
		t.Fatalf("boundaryPinWindow %s must be shorter than boundarySettle %s", boundaryPinWindow, boundarySettle)
	}
}
