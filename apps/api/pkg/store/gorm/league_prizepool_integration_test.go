package gormstore_test

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
)

// reviewedLocalDeployment is the local-evm row post_migrate.sql writes on every
// migrated database, so a test league can name a registered deployment.
const reviewedLocalDeployment = "lfd1_a315a38eef516559ab7e4d28f3bb9bcbc79d16d0b15e38f837bf1fb88c353b96"

// SetPrizePool writes only over the value the reconcile read, so a
// CreditPrizePool that commits between the read and the write survives.
// dev/ci-local.sh sets TEST_LEAGUE_DSN to its freshly migrated database.
func TestSetPrizePool_WritesOnlyOverTheValueItRead_Integration(t *testing.T) {
	dsn := os.Getenv("TEST_LEAGUE_DSN")
	if dsn == "" {
		t.Skip("set TEST_LEAGUE_DSN (a cmd/migrate-migrated Postgres) to run the prize pool store test")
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

	now := time.Now()
	entryCode := "POOL12"
	league, err := st.League().Create(ctx, models.League{
		Name:            "pool-" + uuid.NewString()[:8],
		LeagueType:      "custom",
		EntryCode:       &entryCode,
		SupportedCoins:  []models.CoinID{"bitcoin"},
		EnrollmentStart: now,
		EnrollmentEnd:   now.Add(time.Hour),
		StartTime:       now.Add(time.Hour),
		EndTime:         now.Add(2 * time.Hour),
		DeploymentID:    reviewedLocalDeployment,
	})
	if err != nil {
		t.Fatalf("create league: %v", err)
	}
	t.Cleanup(func() { db.Delete(&models.League{}, "id = ?", league.ID) })

	pool := func() string {
		t.Helper()
		got, err := st.League().GetByID(ctx, league.ID, nil)
		if err != nil {
			t.Fatalf("GetByID: %v", err)
		}
		return got.PrizePool
	}

	if err := st.League().CreditPrizePool(ctx, league.ID, "4750000"); err != nil {
		t.Fatalf("CreditPrizePool: %v", err)
	}

	set, err := st.League().SetPrizePool(ctx, league.ID, "0", "9500000")
	if err != nil {
		t.Fatalf("SetPrizePool over a stale read: %v", err)
	}
	if set || pool() != "4750000" {
		t.Fatalf("SetPrizePool over a stale read: set=%v pool=%s, want false and 4750000", set, pool())
	}

	set, err = st.League().SetPrizePool(ctx, league.ID, "4750000", "9500000")
	if err != nil {
		t.Fatalf("SetPrizePool over the current value: %v", err)
	}
	if !set || pool() != "9500000" {
		t.Fatalf("SetPrizePool over the current value: set=%v pool=%s, want true and 9500000", set, pool())
	}
}
