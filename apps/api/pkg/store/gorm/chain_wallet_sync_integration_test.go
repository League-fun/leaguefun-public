package gormstore_test

import (
	"context"
	"crypto/rand"
	"os"
	"sort"
	"testing"

	"github.com/google/uuid"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
)

// Privy's list moves a wallet between accounts: the listing user keeps a privy
// row, other users lose theirs, and dev rows stay. Uses TEST_MIRROR_DSN.
func TestSyncPrivyChainWalletsMovesAWallet_Integration(t *testing.T) {
	dsn := os.Getenv("TEST_MIRROR_DSN")
	if dsn == "" {
		t.Skip("set TEST_MIRROR_DSN (a cmd/migrate-migrated Postgres) to run the chain wallet sync test")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	chain := st.(interface {
		Gorm() *gorm.DB
		RecordVerifiedChainWallet(context.Context, models.UserID, uint8, []byte, string) error
		SyncPrivyChainWallets(context.Context, models.UserID, uint8, [][]byte) error
	})
	const solana = uint8(2)
	users := make([]models.UserID, 3)
	for i := range users {
		users[i] = models.UserID("did:privy:wallet-sync-" + uuid.NewString())
		if _, err := st.User().Create(ctx, users[i], "sync-"+uuid.NewString()[:8], nil); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() {
		for _, user := range users {
			chain.Gorm().Exec("DELETE FROM user_chain_wallets WHERE user_id = ?", string(user))
		}
	})
	moved, kept := make([]byte, 32), make([]byte, 32)
	_, _ = rand.Read(moved)
	_, _ = rand.Read(kept)
	owner, previous, developer := users[0], users[1], users[2]
	for _, row := range []struct {
		user       models.UserID
		address    []byte
		provenance string
	}{{previous, moved, "privy"}, {developer, moved, "dev"}, {owner, kept, "privy"}} {
		if err := chain.RecordVerifiedChainWallet(ctx, row.user, solana, row.address, row.provenance); err != nil {
			t.Fatal(err)
		}
	}

	if err := chain.SyncPrivyChainWallets(ctx, owner, solana, [][]byte{moved}); err != nil {
		t.Fatal(err)
	}
	holders := func(address []byte) []string {
		var rows []string
		chain.Gorm().Raw("SELECT user_id || ':' || provenance FROM user_chain_wallets WHERE family = ? AND address_bytes = ?", solana, address).Scan(&rows)
		sort.Strings(rows)
		return rows
	}
	want := []string{string(owner) + ":privy", string(developer) + ":dev"}
	sort.Strings(want)
	if got := holders(moved); len(got) != 2 || got[0] != want[0] || got[1] != want[1] {
		t.Fatalf("holders of the moved wallet = %v, want %v", got, want)
	}
	if got := holders(kept); len(got) != 0 {
		t.Fatalf("holders of the wallet Privy no longer lists = %v, want none", got)
	}

	if err := chain.SyncPrivyChainWallets(ctx, owner, solana, nil); err != nil {
		t.Fatal(err)
	}
	if got := holders(moved); len(got) != 1 || got[0] != string(developer)+":dev" {
		t.Fatalf("holders after an empty list = %v, want the dev row only", got)
	}
}
