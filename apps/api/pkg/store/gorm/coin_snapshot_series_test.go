package gormstore_test

import (
	"context"
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

// TestGetHourlySeriesSince_Integration exercises the draft screen's trend line
// against a REAL Postgres.
//
// It needs one because the whole method IS the SQL: DISTINCT ON over
// date_trunc('hour', time), ordered so the LAST row in each hour wins. No fake
// can answer whether Postgres accepts that expression in both the select list
// and the ORDER BY, and a method that returned every tick instead of one per
// hour would look correct in every unit test and draw a six-times denser line.
//
// Skipped unless TEST_COIN_DSN (or TEST_WALLET_DSN, which ci-local already
// sets) points at a migrated database. Self-contained: every row carries a
// run-scoped coin id prefix and is deleted at the end, so it is safe against a
// shared database.
func TestGetHourlySeriesSince_Integration(t *testing.T) {
	dsn := os.Getenv("TEST_COIN_DSN")
	if dsn == "" {
		dsn = os.Getenv("TEST_WALLET_DSN")
	}
	if dsn == "" {
		t.Skip("set TEST_COIN_DSN or TEST_WALLET_DSN to run the coin-series store test")
	}

	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	db, err := gorm.Open(postgres.Open(dsn), &gorm.Config{})
	if err != nil {
		t.Fatalf("gorm.Open: %v", err)
	}
	ctx := context.Background()

	prefix := fmt.Sprintf("hourly-series-%d", time.Now().UnixNano())
	coin := func(n int) models.CoinID {
		return models.CoinID(fmt.Sprintf("%s-%d", prefix, n))
	}
	t.Cleanup(func() {
		db.Exec("DELETE FROM coin_snapshots WHERE coin_id LIKE ?", prefix+"%")
	})

	// Anchored on a whole hour so "which hour is this row in" is stated by the
	// fixture rather than by the wall clock at test time.
	base := time.Now().UTC().Truncate(time.Hour)
	rows := []models.CoinSnapshot{
		// Hour -3: three ticks. The 10-minute cadence in miniature, and the
		// case the downsample exists for — the 15.0 close is what must survive.
		{Time: base.Add(-3 * time.Hour), CoinID: coin(1), CoinValue: 11},
		{Time: base.Add(-3*time.Hour + 20*time.Minute), CoinID: coin(1), CoinValue: 13},
		{Time: base.Add(-3*time.Hour + 50*time.Minute), CoinID: coin(1), CoinValue: 15},
		// Hour -2: one tick.
		{Time: base.Add(-2 * time.Hour), CoinID: coin(1), CoinValue: 20},
		// Hour -1: one tick, out of insert order, so a missing sort shows up.
		{Time: base.Add(-1 * time.Hour), CoinID: coin(1), CoinValue: 30},
		// A second coin, so the per-coin grouping is not a single-row accident.
		{Time: base.Add(-2 * time.Hour), CoinID: coin(2), CoinValue: 5},
		{Time: base.Add(-1 * time.Hour), CoinID: coin(2), CoinValue: 6},
		// Outside the window on purpose: the cutoff has to exclude it.
		{Time: base.Add(-9 * time.Hour), CoinID: coin(1), CoinValue: 99},
	}
	if err := st.CoinSnapshot().CreateBulk(ctx, rows); err != nil {
		t.Fatalf("CreateBulk: %v", err)
	}

	got, err := st.CoinSnapshot().GetHourlySeriesSince(
		ctx,
		[]models.CoinID{coin(1), coin(2), coin(3)},
		base.Add(-4*time.Hour),
	)
	if err != nil {
		t.Fatalf("GetHourlySeriesSince: %v", err)
	}

	values := func(id models.CoinID) []float64 {
		out := make([]float64, 0, len(got[id]))
		for _, snap := range got[id] {
			out = append(out, snap.CoinValue)
		}
		return out
	}

	// One point per hour, the hour's CLOSE, oldest first.
	if want := []float64{15, 20, 30}; !equalFloats(values(coin(1)), want) {
		t.Errorf("coin 1 series = %v, want %v", values(coin(1)), want)
	}
	if want := []float64{5, 6}; !equalFloats(values(coin(2)), want) {
		t.Errorf("coin 2 series = %v, want %v", values(coin(2)), want)
	}
	// A coin with no rows in the window is ABSENT, not an empty slice: the
	// handler branches on length, and an empty entry would mean "asked and
	// answered nothing" where nothing was ever stored.
	if _, present := got[coin(3)]; present {
		t.Errorf("a coin with no snapshots must be absent from the map, got %v", got[coin(3)])
	}
}

func equalFloats(got, want []float64) bool {
	if len(got) != len(want) {
		return false
	}
	for i := range got {
		if got[i] != want[i] {
			return false
		}
	}
	return true
}
