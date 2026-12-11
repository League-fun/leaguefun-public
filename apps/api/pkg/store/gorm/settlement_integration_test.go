package gormstore_test

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
)

// A list is replaced until it is published, and only published, unclaimed
// leaves are owed.
func TestSettlementLists_Integration(t *testing.T) {
	dsn := os.Getenv("TEST_MIRROR_DSN")
	if dsn == "" {
		t.Skip("set TEST_MIRROR_DSN (a cmd/migrate-migrated Postgres) to run the settlement list test")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatal(err)
	}
	db, err := gorm.Open(postgres.Open(dsn), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	now := time.Now().UTC()
	code := uuid.New()
	entryCode := fmt.Sprintf("SE%c%c%02d", 'A'+code[0]%26, 'A'+code[1]%26, code[2]%100)
	merkle := models.SettlementModeMerkle
	league, err := st.League().Create(ctx, models.League{
		Name: "settle-" + uuid.NewString()[:8], LeagueType: "custom", EntryCode: &entryCode, SupportedCoins: []models.CoinID{"bitcoin"},
		EnrollmentStart: now, EnrollmentEnd: now.Add(time.Hour), StartTime: now.Add(time.Hour), EndTime: now.Add(2 * time.Hour),
		DeploymentID: reviewedLocalDeployment, SettlementMode: &merkle,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		db.Exec("DELETE FROM settlement_leaves WHERE league_id = ?", league.ID)
		db.Exec("DELETE FROM settlement_lists WHERE league_id = ?", league.ID)
		db.Delete(&models.League{}, "id = ?", league.ID)
	})
	repo := st.Settlement()
	account := "0x" + uuid.NewString()[:8] + "00000000000000000000000000000000"
	list := func(root byte, total string) models.SettlementList {
		return models.SettlementList{LeagueID: league.ID, Kind: models.SettlementKindRefund, Root: bytes.Repeat([]byte{root}, 32),
			Total: total, ListHash: bytes.Repeat([]byte{9}, 32)}
	}
	leaves := []models.SettlementLeaf{
		{LeagueID: league.ID, LeafIndex: 0, Account: account, Amount: "5"},
		{LeagueID: league.ID, LeafIndex: 1, Account: "0xother", Amount: "7"},
	}

	if err := repo.MarkCancelled(ctx, league.ID, now); err != nil {
		t.Fatal(err)
	}
	if pending, err := repo.CancelledUnpublished(ctx, reviewedLocalDeployment); err != nil || !containsLeague(pending, league.ID) {
		t.Fatalf("cancelled and unpublished = %v, %v", pending, err)
	}
	if err := repo.SaveList(ctx, list(1, "12"), leaves); err != nil {
		t.Fatal(err)
	}
	if err := repo.SaveList(ctx, list(2, "12"), leaves); err != nil {
		t.Fatal(err)
	}
	if owed, err := repo.UnclaimedLeaves(ctx, []string{account}); err != nil || len(owed) != 0 {
		t.Fatalf("an unpublished list owes %v, %v", owed, err)
	}
	if paid, err := repo.PublishedLeaves(ctx, []string{account}); err != nil || len(paid) != 0 {
		t.Fatalf("an unpublished list pays %v, %v", paid, err)
	}
	if matched, err := repo.MarkPublished(ctx, league.ID, models.SettlementKindRefund, bytes.Repeat([]byte{1}, 32), "12", bytes.Repeat([]byte{9}, 32), "0xpub", now); err != nil || matched {
		t.Fatalf("a replaced root matched: %v, %v", matched, err)
	}
	if matched, err := repo.MarkPublished(ctx, league.ID, models.SettlementKindRefund, bytes.Repeat([]byte{2}, 32), "13", bytes.Repeat([]byte{9}, 32), "0xpub", now); err != nil || matched {
		t.Fatalf("a wrong total matched: %v, %v", matched, err)
	}
	if matched, err := repo.MarkPublished(ctx, league.ID, models.SettlementKindPrize, bytes.Repeat([]byte{2}, 32), "12", bytes.Repeat([]byte{9}, 32), "0xpub", now); err != nil || matched {
		t.Fatalf("a wrong kind matched: %v, %v", matched, err)
	}
	if matched, err := repo.MarkPublished(ctx, league.ID, models.SettlementKindRefund, bytes.Repeat([]byte{2}, 32), "12", bytes.Repeat([]byte{8}, 32), "0xpub", now); err != nil || matched {
		t.Fatalf("a wrong list hash matched: %v, %v", matched, err)
	}
	if matched, err := repo.MarkPublished(ctx, league.ID, models.SettlementKindRefund, bytes.Repeat([]byte{2}, 32), "12", bytes.Repeat([]byte{9}, 32), "0xpub", now); err != nil || !matched {
		t.Fatalf("the stored root did not match: %v, %v", matched, err)
	}
	if err := repo.SaveList(ctx, list(3, "12"), nil); err != nil {
		t.Fatal(err)
	}
	if stored, err := repo.GetList(ctx, league.ID); err != nil || stored.Root[0] != 2 || stored.PublishTx == nil {
		t.Fatalf("a published list was replaced: %+v, %v", stored, err)
	}
	if pending, err := repo.CancelledUnpublished(ctx, reviewedLocalDeployment); err != nil || containsLeague(pending, league.ID) {
		t.Fatalf("a published league is still listed: %v, %v", pending, err)
	}
	owed, err := repo.UnclaimedLeaves(ctx, []string{account})
	if err != nil || len(owed) != 1 || owed[0].LeafIndex != 0 {
		t.Fatalf("owed = %+v, %v", owed, err)
	}
	if matched, err := repo.MarkClaimed(ctx, league.ID, 0, "0xclaim", now); err != nil || !matched {
		t.Fatalf("claim = %v, %v", matched, err)
	}
	if owed, err := repo.UnclaimedLeaves(ctx, []string{account}); err != nil || len(owed) != 0 {
		t.Fatalf("a claimed leaf is still owed: %+v, %v", owed, err)
	}
	paid, err := repo.PublishedLeaves(ctx, []string{account})
	if err != nil || len(paid) != 1 || paid[0].ClaimTx == nil {
		t.Fatalf("a claimed leaf left the history: %+v, %v", paid, err)
	}
}

func containsLeague(leagues []models.League, id models.LeagueID) bool {
	for _, league := range leagues {
		if league.ID == id {
			return true
		}
	}
	return false
}
