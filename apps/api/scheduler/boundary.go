package main

import (
	"context"
	"sort"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// A scoring boundary is a league's start_time, a round's match_time or a
// league's end_time. Scoring reads the newest snapshot at or before the
// boundary, and the snapshot tick writes one only every 10 minutes, so without
// a pin a boundary scores on a price up to 10 minutes old.
// docs/DECISIONS.md, 2026-10-19.
const (
	// boundaryPinWindow is how late a price may arrive and still be stored as
	// the boundary price. It stays under boundarySettle, so a pin always lands
	// before any caller can score its boundary.
	boundaryPinWindow = 90 * time.Second
	// boundarySettle is how long after its match_time a round waits before it
	// resolves, and a league after its end_time before its leaderboard builds.
	boundarySettle = 2 * time.Minute
	// boundaryResolveWindow is how long after the settle the boundary runner
	// resolves a round itself. An older round is left to the snapshot tick and
	// the completion drain, which is what the e2e suite drives against.
	boundaryResolveWindow = 2 * time.Minute
)

// runBoundaryTick is the 1-minute runner: it stores the price at each
// boundary that has just passed, then resolves each round whose settle has
// just passed, so the result and its push follow match_time by minutes.
func runBoundaryTick(s store.Store, src priceSource) {
	runBoundaryPass(context.Background(), s, src, time.Now)
}

func runBoundaryPass(ctx context.Context, s store.Store, src priceSource, now func() time.Time) {
	t := now()
	floor := t.Add(-(boundarySettle + boundaryResolveWindow))
	// nil skips the visibility predicate: internal caller.
	leagues, err := s.League().List(ctx, store.LeagueFilter{EndAfter: &floor}, nil)
	if err != nil {
		logf("Boundary: error listing leagues: %v\n", err)
		return
	}

	pins := map[time.Time]map[models.CoinID]struct{}{}
	addPin := func(at time.Time, coins []models.CoinID) {
		if d := t.Sub(at); d < 0 || d >= boundaryPinWindow {
			return
		}
		if pins[at] == nil {
			pins[at] = map[models.CoinID]struct{}{}
		}
		for _, c := range coins {
			pins[at][c] = struct{}{}
		}
	}

	var due []models.League
	for _, league := range leagues {
		if t.Before(league.StartTime) {
			continue
		}
		addPin(league.StartTime, league.SupportedCoins)
		addPin(league.EndTime, league.SupportedCoins)

		pending, err := nextPendingRoundNumber(ctx, s, league)
		if err != nil {
			logf("Boundary [%s]: pending round lookup: %v\n", league.ID, err)
			continue
		}
		if pending == 0 {
			continue
		}
		matchTime := roundMatchTime(league, pending)
		addPin(matchTime, league.SupportedCoins)
		if d := t.Sub(matchTime); d >= boundarySettle && d < boundarySettle+boundaryResolveWindow {
			due = append(due, league)
		}
	}

	// One fetch per boundary instant: a wave's leagues share their times.
	for at, set := range pins {
		coins := make([]models.CoinID, 0, len(set))
		for c := range set {
			coins = append(coins, c)
		}
		sort.Slice(coins, func(i, j int) bool { return coins[i] < coins[j] })
		pinBoundary(ctx, s, src, at, coins, now)
	}

	for _, league := range due {
		if err := resolveRound(ctx, s, league); err != nil {
			logf("Boundary [%s]: resolveRound failed: %v\n", league.ID, err)
		}
	}
}

// pinBoundary stores the current price of each coin stamped AT the boundary,
// which is the row GetClosestAtOrBefore(boundary) then returns. The first pin
// for an instant wins. A failed pin leaves the boundary on the last 10-minute
// snapshot before it.
func pinBoundary(ctx context.Context, s store.Store, src priceSource, at time.Time, coins []models.CoinID, now func() time.Time) {
	quotes, err := src.GetCoinsByIDs(coins)
	if err != nil {
		logErrorf("Boundary %s: price fetch failed, scoring falls back to the last snapshot: %v\n", at.Format(time.RFC3339), err)
		return
	}
	if late := now().Sub(at); late >= boundaryPinWindow {
		logErrorf("Boundary %s: prices arrived %s late, not stored as the boundary price\n", at.Format(time.RFC3339), late)
		return
	}

	rows := make([]models.CoinSnapshot, 0, len(quotes))
	for _, q := range quotes {
		rows = append(rows, models.CoinSnapshot{Time: at, CoinID: models.CoinID(q.Id), CoinValue: q.Current_price})
	}
	rows = positivePrices(rows)
	if len(rows) == 0 {
		return
	}
	if err := s.CoinSnapshot().CreateBulkIfAbsent(ctx, rows); err != nil {
		logErrorf("Boundary %s: storing prices: %v\n", at.Format(time.RFC3339), err)
		return
	}
	logf("Boundary %s: pinned %d coin prices\n", at.Format(time.RFC3339), len(rows))
}
