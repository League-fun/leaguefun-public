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

// TestCreateBulkIfAbsent_Integration pins the boundary-price contract against
// a real Postgres: the first row stored for a (time, coin_id) wins, and a
// scoring read at exactly that time returns it.
//
// Skipped unless TEST_COIN_DSN (or TEST_WALLET_DSN) points at a migrated
// database. Rows carry a run-scoped coin id prefix and are deleted at the end.
func TestCreateBulkIfAbsent_Integration(t *testing.T) {
	dsn := os.Getenv("TEST_COIN_DSN")
	if dsn == "" {
		dsn = os.Getenv("TEST_WALLET_DSN")
	}
	if dsn == "" {
		t.Skip("set TEST_COIN_DSN or TEST_WALLET_DSN to run the boundary pin store test")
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

	coin := models.CoinID(fmt.Sprintf("boundary-pin-%d", time.Now().UnixNano()))
	t.Cleanup(func() {
		db.Exec("DELETE FROM coin_snapshots WHERE coin_id = ?", coin)
	})

	boundary := time.Now().UTC().Truncate(time.Second)
	repo := st.CoinSnapshot()
	if err := repo.CreateBulk(ctx, []models.CoinSnapshot{{Time: boundary.Add(-7 * time.Minute), CoinID: coin, CoinValue: 100}}); err != nil {
		t.Fatalf("seed the 10-minute snapshot: %v", err)
	}
	if err := repo.CreateBulkIfAbsent(ctx, []models.CoinSnapshot{{Time: boundary, CoinID: coin, CoinValue: 97}}); err != nil {
		t.Fatalf("first pin: %v", err)
	}
	if err := repo.CreateBulkIfAbsent(ctx, []models.CoinSnapshot{{Time: boundary, CoinID: coin, CoinValue: 50}}); err != nil {
		t.Fatalf("a second pin for the same instant must not error: %v", err)
	}

	got, err := repo.GetClosestAtOrBefore(ctx, []models.CoinID{coin}, boundary)
	if err != nil {
		t.Fatalf("GetClosestAtOrBefore: %v", err)
	}
	if v := got[coin].CoinValue; v != 97 {
		t.Errorf("scoring read at the boundary = %v; want the first pin, 97", v)
	}
}
