package gormstore_test

import (
	"context"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
)

// The daily cap holds under concurrent creates, counts per user and per UTC
// day, and a refused take counts nothing. Uses TEST_MIRROR_DSN.
func TestTakeSolanaLeagueCreateCapsEachUserPerDay_Integration(t *testing.T) {
	dsn := os.Getenv("TEST_MIRROR_DSN")
	if dsn == "" {
		t.Skip("set TEST_MIRROR_DSN (a cmd/migrate-migrated Postgres) to run the Solana create cap test")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	chain := st.(interface {
		Gorm() *gorm.DB
		TakeSolanaLeagueCreate(context.Context, models.UserID, time.Time, int) (bool, error)
		ReleaseSolanaLeagueCreate(context.Context, models.UserID, time.Time) error
	})
	user, other := models.UserID("did:privy:create-cap-"+uuid.NewString()), models.UserID("did:privy:create-cap-"+uuid.NewString())
	t.Cleanup(func() {
		chain.Gorm().Exec("DELETE FROM solana_league_creates WHERE user_id IN (?, ?)", string(user), string(other))
	})
	day := time.Date(2026, 11, 9, 23, 30, 0, 0, time.UTC)

	var taken sync.WaitGroup
	results := make(chan bool, 8)
	for range 8 {
		taken.Go(func() {
			ok, err := chain.TakeSolanaLeagueCreate(ctx, user, day, 3)
			if err != nil {
				t.Error(err)
			}
			results <- ok
		})
	}
	taken.Wait()
	close(results)
	granted := 0
	for ok := range results {
		if ok {
			granted++
		}
	}
	if granted != 3 {
		t.Fatalf("8 concurrent takes granted %d, want 3", granted)
	}
	var creates int
	chain.Gorm().Raw("SELECT creates FROM solana_league_creates WHERE user_id = ?", string(user)).Scan(&creates)
	if creates != 3 {
		t.Fatalf("stored creates = %d, want 3: a refused take counted", creates)
	}
	if err := chain.ReleaseSolanaLeagueCreate(ctx, user, day); err != nil {
		t.Fatal(err)
	}
	if ok, err := chain.TakeSolanaLeagueCreate(ctx, user, day, 3); err != nil || !ok {
		t.Fatalf("a take after a give-back = %v, %v", ok, err)
	}
	for range 4 {
		if err := chain.ReleaseSolanaLeagueCreate(ctx, other, day); err != nil {
			t.Fatal(err)
		}
	}
	if ok, err := chain.TakeSolanaLeagueCreate(ctx, other, day, 3); err != nil || !ok {
		t.Fatalf("another user's first take = %v, %v", ok, err)
	}
	if ok, err := chain.TakeSolanaLeagueCreate(ctx, user, day.Add(time.Hour), 3); err != nil || !ok {
		t.Fatalf("the next UTC day's first take = %v, %v", ok, err)
	}
}
