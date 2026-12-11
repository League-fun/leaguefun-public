package gormstore_test

import (
	"context"
	"fmt"
	"math/rand"
	"os"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
	"github.com/google/uuid"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

// referencePredicate is the row-by-row form of the CoinSnapshotRepo
// DeleteUnreferenced contract. The store deletes through the gaps between
// windows instead, so this test holds the two to the same rows.
const referencePredicate = `
	SELECT cs.coin_id, cs.time FROM coin_snapshots cs
	WHERE cs.coin_id LIKE ? AND cs.time < ?
	  AND NOT EXISTS (
	      SELECT 1 FROM leagues l
	      WHERE cs.coin_id = ANY(l.supported_coins)
	        AND cs.time >= l.start_time - (?::interval)
	        AND cs.time <= l.end_time
	  )`

type snapshotKey struct {
	coin string
	at   time.Time
}

// TestDeleteUnreferencedMatchesTheContract_Integration seeds windows that
// overlap, nest, touch and leave gaps, a coin in no league, rows on each window
// edge, and random windows. It fails when the store deletes a different row set
// than the contract names.
//
// Skipped unless TEST_COIN_DSN points at a migrated database. Every row sits in
// 2000, below any other test's rows, because the sweep is table-wide.
func TestDeleteUnreferencedMatchesTheContract_Integration(t *testing.T) {
	dsn := os.Getenv("TEST_COIN_DSN")
	if dsn == "" {
		t.Skip("set TEST_COIN_DSN to run the snapshot cleanup test")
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

	prefix := fmt.Sprintf("cleanup-%d", time.Now().UnixNano())
	coin := func(name string) models.CoinID { return models.CoinID(prefix + "-" + name) }
	t.Cleanup(func() {
		if err := db.Exec("DELETE FROM coin_snapshots WHERE coin_id LIKE ?", prefix+"%").Error; err != nil {
			t.Errorf("cleanup: delete fixture rows: %v", err)
		}
	})

	base := time.Date(2000, 1, 1, 0, 0, 0, 0, time.UTC)
	hour := func(h float64) time.Time { return base.Add(time.Duration(h * float64(time.Hour))) }
	const margin = 2 * time.Hour
	cutoff := hour(45)

	type window struct {
		start, end float64
		coins      []string
	}
	windows := []window{
		{10, 20, []string{"single", "overlap", "touch"}},
		{15, 30, []string{"overlap"}},
		{5, 40, []string{"nested"}},
		{10, 12, []string{"nested", "gap"}},
		// lo = 22h - margin = 20h, the end of the touch coin's first window.
		{22, 25, []string{"touch"}},
		{30, 35, []string{"gap"}},
	}
	rng := rand.New(rand.NewSource(20261208))
	for i := range 12 {
		start := rng.Float64() * 40
		windows = append(windows, window{start, start + 0.5 + rng.Float64()*8, []string{fmt.Sprintf("random-%d", i%4)}})
	}

	var rows []models.CoinSnapshot
	add := func(c models.CoinID, at time.Time) {
		rows = append(rows, models.CoinSnapshot{CoinID: c, Time: at, CoinValue: 1})
	}
	for _, name := range []string{"single", "overlap", "nested", "touch", "gap", "nowhere", "random-0", "random-1", "random-2", "random-3"} {
		for m := 0; m <= 48*60; m += 30 {
			add(coin(name), base.Add(time.Duration(m)*time.Minute))
		}
	}
	for _, w := range windows {
		coins := make([]models.CoinID, len(w.coins))
		for i, name := range w.coins {
			coins[i] = coin(name)
			lo, hi := hour(w.start).Add(-margin), hour(w.end)
			for _, at := range []time.Time{lo.Add(-time.Microsecond), lo, hi, hi.Add(time.Microsecond)} {
				add(coins[i], at)
			}
		}
		createCleanupLeague(t, db, hour(w.start), hour(w.end), coins)
	}
	if err := st.CoinSnapshot().CreateBulkIfAbsent(ctx, rows); err != nil {
		t.Fatalf("CreateBulkIfAbsent: %v", err)
	}

	marginInterval := fmt.Sprintf("%d seconds", int64(margin.Seconds()))
	want := readKeys(t, db, referencePredicate, prefix+"%", cutoff, marginInterval)
	all := readKeys(t, db, "SELECT coin_id, time FROM coin_snapshots WHERE coin_id LIKE ?", prefix+"%")
	if len(want) == 0 || len(want) == len(all) {
		t.Fatalf("the fixture must both keep and delete rows: %d of %d deletable", len(want), len(all))
	}

	deleted, err := st.CoinSnapshot().DeleteUnreferenced(ctx, cutoff, margin)
	if err != nil {
		t.Fatalf("DeleteUnreferenced: %v", err)
	}
	if deleted != int64(len(want)) {
		t.Errorf("DeleteUnreferenced reported %d rows, the contract deletes %d", deleted, len(want))
	}

	left := readKeys(t, db, "SELECT coin_id, time FROM coin_snapshots WHERE coin_id LIKE ?", prefix+"%")
	for k := range all {
		_, gone := want[k]
		_, kept := left[k]
		switch {
		case gone && kept:
			t.Errorf("kept %s at %s, which no window covers", k.coin, k.at.Format(time.RFC3339Nano))
		case !gone && !kept:
			t.Errorf("deleted %s at %s, which a window or the cutoff keeps", k.coin, k.at.Format(time.RFC3339Nano))
		}
	}
}

func createCleanupLeague(t *testing.T, db *gorm.DB, start, end time.Time, coins []models.CoinID) {
	t.Helper()
	league := models.League{
		Name: "snapshot-cleanup-" + uuid.NewString()[:8], LeagueType: "scheduled",
		EnrollmentStart: start.Add(-time.Hour), EnrollmentEnd: start,
		StartTime: start, EndTime: end, SupportedCoins: coins,
		DeploymentID: reviewedLocalDeployment,
	}
	if err := db.Create(&league).Error; err != nil {
		t.Fatalf("create league: %v", err)
	}
	t.Cleanup(func() { db.Delete(&models.League{}, "id = ?", league.ID) })
}

func readKeys(t *testing.T, db *gorm.DB, sql string, args ...any) map[snapshotKey]struct{} {
	t.Helper()
	var got []struct {
		CoinID string
		Time   time.Time
	}
	if err := db.Raw(sql, args...).Scan(&got).Error; err != nil {
		t.Fatalf("read keys: %v", err)
	}
	keys := make(map[snapshotKey]struct{}, len(got))
	for _, r := range got {
		keys[snapshotKey{r.CoinID, r.Time.UTC()}] = struct{}{}
	}
	return keys
}
