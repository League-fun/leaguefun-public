package main

// The one price-ingestion pipeline.
//
// Coin prices enter the system here and nowhere else: a priceSource fetch feeds
// storeCoinSnapshots, the sole writer of coin_snapshots. Everything that needs a
// price — scoring in leaderboard.go, match resolution in matchmaker.go, the
// API's team views and its price endpoint — reads coin_snapshots, so a price
// discrepancy has exactly one possible source. Do not fetch or persist market
// prices anywhere else.
//
// Dual-source redundancy for settlement is not built here. A second provider
// plugs in behind the priceSource seam below, for example a fan-in that
// cross-checks two providers, and nothing downstream of storeCoinSnapshots
// changes.

import (
	"context"
	"fmt"
	"runtime/debug"
	"slices"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/coingecko"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// priceSource is the single seam through which market prices enter the system.
// *coingecko.Client is the only production implementation. A second provider
// implements this interface; never add a second fetch path around it.
type priceSource interface {
	GetCoinsByIDs(coinIds []models.CoinID) ([]coingecko.Coin, error)
}

// storeCoinSnapshots is the only writer of coin_snapshots. The provider fetch
// below and the dev-only injection (POST /snapshots/mock) both route through it,
// so the non-positive guard cannot apply to one entry point and not the other: a
// persisted 0 scores a -100% gain against a 0 baseline, while a missing snapshot
// contributes a neutral 0 through coinGain's base==0 guard. A row with a
// non-positive value is logged and skipped, never written. Returns the number of
// rows stored.
func storeCoinSnapshots(ctx context.Context, s store.Store, rows []models.CoinSnapshot) (int, error) {
	valid := positivePrices(rows)
	if len(valid) == 0 {
		return 0, nil
	}
	if err := s.CoinSnapshot().CreateBulk(ctx, valid); err != nil {
		return 0, fmt.Errorf("saving coin snapshots: %w", err)
	}
	return len(valid), nil
}

// positivePrices drops rows with a non-positive price, which no coin can have.
func positivePrices(rows []models.CoinSnapshot) []models.CoinSnapshot {
	valid := make([]models.CoinSnapshot, 0, len(rows))
	for _, r := range rows {
		if r.CoinValue <= 0 {
			logf("Snapshot: skipping coin %s with non-positive price %v\n", r.CoinID, r.CoinValue)
			continue
		}
		valid = append(valid, r)
	}
	return valid
}

// snapshotCoinPrices is the fetch half of the pipeline: pull current quotes for
// coinIDs from the priceSource, stamp them at time.Now(), and store them through
// storeCoinSnapshots. Both entry points — the 10-minute active-leagues tick and the
// dev single-league endpoint — route through here, so the requested-but-missing
// diagnostic and the non-positive guard apply to each. Returns the number of
// snapshot rows stored.
func snapshotCoinPrices(s store.Store, src priceSource, coinIDs []models.CoinID) (int, error) {
	now := time.Now()

	coins, err := src.GetCoinsByIDs(coinIDs)
	if err != nil {
		return 0, fmt.Errorf("fetching coin prices for snapshot: %w", err)
	}

	// A missing snapshot is neutral for scoring, so a delisted or renamed coin
	// id would otherwise stop scoring in silence.
	returned := make(map[models.CoinID]struct{}, len(coins))
	for _, c := range coins {
		returned[models.CoinID(c.Id)] = struct{}{}
	}
	for _, id := range coinIDs {
		if _, ok := returned[id]; !ok {
			logf("Snapshot: requested coin %s was not returned by the price source\n", id)
		}
	}

	rows := make([]models.CoinSnapshot, 0, len(coins))
	for _, c := range coins {
		rows = append(rows, models.CoinSnapshot{
			Time:      now,
			CoinID:    models.CoinID(c.Id),
			CoinValue: c.Current_price,
		})
	}

	return storeCoinSnapshots(context.Background(), s, rows)
}

// coinsToSnapshot is the deduplicated union of every league's supported coins
// and the top coins, sorted so the fetch order is stable.
func coinsToSnapshot(leagues []models.League, top []models.CoinID) []models.CoinID {
	unique := make(map[models.CoinID]struct{}, len(top))
	for _, league := range leagues {
		for _, coin := range league.SupportedCoins {
			unique[coin] = struct{}{}
		}
	}
	for _, coin := range top {
		unique[coin] = struct{}{}
	}
	ids := make([]models.CoinID, 0, len(unique))
	for coin := range unique {
		ids = append(ids, coin)
	}
	slices.Sort(ids)
	return ids
}

// snapshotLeague snapshots one league's supported coins, for the dev endpoint
// POST /snapshots/run/:league_id. The production tick uses snapshotActiveLeagues.
func snapshotLeague(s store.Store, src priceSource, league models.League) error {
	n, err := snapshotCoinPrices(s, src, league.SupportedCoins)
	if err != nil {
		return err
	}
	logf("Snapshotted %d coins\n", n)
	return nil
}

// snapshotActiveLeagues is the production 10-minute tick: one deduplicated
// fetch covering every active league's coins and the current top coins, then a
// synchronous matchmaking pass.
//
// topCoins is the pool a new league draws from. Snapshotting it before any
// league lists a coin gives that coin a 24h baseline on the day it enters a
// pool, so the price endpoint can report its 24h change.
func snapshotActiveLeagues(s store.Store, src priceSource, topCoins func() ([]models.CoinID, error)) {
	active := true
	// Internal caller: nil skips the visibility predicate.
	leagues, err := s.League().List(context.Background(), store.LeagueFilter{
		Active: &active,
	}, nil)

	if err != nil {
		logf("Error fetching active leagues for snapshot: %v\n", err)
		return
	}

	// A failed top-coins read costs only the warm-up rows. The league coins,
	// which scoring reads, are still snapshotted.
	top, err := topCoins()
	if err != nil {
		logf("Snapshot: top coins unavailable, snapshotting league coins only: %v\n", err)
	}

	coinIds := coinsToSnapshot(leagues, top)
	if len(coinIds) == 0 {
		return
	}

	n, err := snapshotCoinPrices(s, src, coinIds)
	if err != nil {
		logf("Error snapshotting coin prices: %v\n", err)
		return
	}
	if n == 0 {
		logf("Snapshot: no valid coin prices to store this tick\n")
		return
	}

	logf("Snapshotted %d coins for %d active leagues\n", n, len(leagues))

	// Matchmaking runs synchronously so two passes can never overlap. The
	// scheduler calls snapshotActiveLeagues behind a non-blocking overlap guard
	// (main.go), so this blocks no other tick. Recover, because a matchmaking
	// panic must not take down the snapshot goroutine.
	func() {
		defer func() {
			if r := recover(); r != nil {
				logf("Recovered from panic in matchmaking code: %v\n", r)
				logln(string(debug.Stack()))
			}
		}()

		matchmakeAll(s)
	}()
}
