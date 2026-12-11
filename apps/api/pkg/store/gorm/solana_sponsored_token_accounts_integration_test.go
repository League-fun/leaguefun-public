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

// The sponsor offers each wallet's token account create to one league at a
// time, a landed create is never offered again, and an ended offer frees the
// wallet (docs/DECISIONS.md, 2026-11-09). Uses TEST_MIRROR_DSN.
func TestTakeSolanaTokenAccountCreateOffersEachWalletOnce_Integration(t *testing.T) {
	dsn := os.Getenv("TEST_MIRROR_DSN")
	if dsn == "" {
		t.Skip("set TEST_MIRROR_DSN (a cmd/migrate-migrated Postgres) to run the Solana token account record test")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	chain := st.(interface {
		Gorm() *gorm.DB
		TakeSolanaTokenAccountCreate(context.Context, string, string, models.LeagueID, time.Time, time.Time) (bool, bool, error)
	})
	deployment, wallet := "lfd1_record-"+uuid.NewString(), "wallet-"+uuid.NewString()
	t.Cleanup(func() {
		chain.Gorm().Exec("DELETE FROM solana_sponsored_token_accounts WHERE deployment_id = ?", deployment)
	})
	now := time.Now().UTC().Truncate(time.Second)
	take := func(league models.LeagueID, until, freeBefore time.Time) (bool, bool) {
		t.Helper()
		taken, landed, err := chain.TakeSolanaTokenAccountCreate(ctx, deployment, wallet, league, until, freeBefore)
		if err != nil {
			t.Fatal(err)
		}
		return taken, landed
	}

	// Eight leagues ask at once; one gets the offer.
	leagues := make([]models.LeagueID, 8)
	var asked sync.WaitGroup
	results := make(chan models.LeagueID, len(leagues))
	for i := range leagues {
		leagues[i] = models.LeagueID(uuid.New())
		asked.Go(func() {
			taken, _, err := chain.TakeSolanaTokenAccountCreate(ctx, deployment, wallet, leagues[i], now.Add(5*time.Minute), now)
			if err != nil {
				t.Error(err)
			}
			if taken {
				results <- leagues[i]
			}
		})
	}
	asked.Wait()
	close(results)
	var winner models.LeagueID
	granted := 0
	for league := range results {
		winner = league
		granted++
	}
	if granted != 1 {
		t.Fatalf("8 concurrent takes granted %d, want 1", granted)
	}

	if taken, _ := take(winner, now.Add(5*time.Minute), now); !taken {
		t.Fatal("the same league's replay was refused")
	}
	other := models.LeagueID(uuid.New())
	if taken, landed := take(other, now.Add(10*time.Minute), now); taken || landed {
		t.Fatalf("another league took a live offer: taken=%t landed=%t", taken, landed)
	}
	// Past the offer and its margin, the wallet is free again.
	if taken, _ := take(other, now.Add(20*time.Minute), now.Add(6*time.Minute)); !taken {
		t.Fatal("an ended offer kept the wallet")
	}
	if err := chain.Gorm().Exec("UPDATE solana_sponsored_token_accounts SET landed = TRUE WHERE deployment_id = ?", deployment).Error; err != nil {
		t.Fatal(err)
	}
	for _, league := range []models.LeagueID{other, models.LeagueID(uuid.New())} {
		if taken, landed := take(league, now.Add(time.Hour), now.Add(time.Hour)); taken || !landed {
			t.Fatalf("a landed create was offered again: taken=%t landed=%t", taken, landed)
		}
	}
}
