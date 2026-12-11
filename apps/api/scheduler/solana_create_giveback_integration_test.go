package main

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanaprogram"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
)

// A player's Solana create that never landed drew no rent, so its release gives
// the daily create back. A league with no creator counted none and gives none
// back, and the count never goes below zero.
// Uses TEST_MIRROR_DSN.
func TestSolanaCreateReleaseGivesBackThePlayersDailyCreate_Integration(t *testing.T) {
	dsn := os.Getenv("TEST_MIRROR_DSN")
	if dsn == "" {
		t.Skip("set TEST_MIRROR_DSN (a cmd/migrate-migrated Postgres) to run the Solana create give-back test")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	db := st.(interface{ Gorm() *gorm.DB }).Gorm()
	user := models.UserID("did:privy:create-giveback-" + uuid.NewString())
	createdAt := time.Date(2026, 11, 10, 23, 50, 0, 0, time.UTC)
	t.Cleanup(func() { db.Exec("DELETE FROM solana_league_creates WHERE user_id = ?", string(user)) })
	if err := db.Exec("INSERT INTO solana_league_creates (user_id, day, creates) VALUES (?, ?, 3)", string(user), "2026-11-10").Error; err != nil {
		t.Fatal(err)
	}
	chain := &solanaChain{store: st, db: db, deployment: solanaprogram.Deployment{}}
	creates := func() int {
		var n int
		if err := db.Raw("SELECT creates FROM solana_league_creates WHERE user_id = ? AND day = ?", string(user), "2026-11-10").Scan(&n).Error; err != nil {
			t.Fatal(err)
		}
		return n
	}

	release := func(creator *models.UserID) {
		t.Helper()
		row := models.PendingLeague{ID: models.LeagueID(uuid.New()), Name: "giveback-" + uuid.NewString(), CreatorUserID: creator, CreatedAt: createdAt}
		if err := chain.releaseCreate(ctx, row); err != nil {
			t.Fatal(err)
		}
	}
	release(&user)
	if got := creates(); got != 2 {
		t.Fatalf("creates after a player's release = %d, want 2", got)
	}
	release(nil)
	if got := creates(); got != 2 {
		t.Fatalf("creates after a release with no creator = %d, want 2", got)
	}
	release(&user)
	release(&user)
	release(&user)
	if got := creates(); got != 0 {
		t.Fatalf("creates after more releases than takes = %d, want 0", got)
	}
}
