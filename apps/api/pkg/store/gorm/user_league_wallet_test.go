package gormstore_test

import (
	"context"
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/google/uuid"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
)

func randomWallet() string {
	hex := strings.ReplaceAll(uuid.NewString(), "-", "") + strings.ReplaceAll(uuid.NewString(), "-", "")
	return "0x" + hex[:40]
}

// TestLeagueWallet_Integration covers the fill-only setter and the claim
// lookup order. Skipped unless TEST_WALLET_DSN names a migrated Postgres.
func TestLeagueWallet_Integration(t *testing.T) {
	dsn := os.Getenv("TEST_WALLET_DSN")
	if dsn == "" {
		t.Skip("set TEST_WALLET_DSN (a cmd/migrate-migrated Postgres) to run the league wallet test")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	ctx := context.Background()

	create := func(prefix string) models.UserID {
		id := models.UserID("did:privy:" + prefix + "-" + uuid.NewString())
		if _, err := st.User().Create(ctx, id, prefix+"-"+uuid.NewString()[:8], nil); err != nil {
			t.Fatalf("create %s: %v", prefix, err)
		}
		return id
	}

	t.Run("SetLeagueWalletAddressIfNull is fill-only", func(t *testing.T) {
		id := create("lw-fill")
		first, second := randomWallet(), randomWallet()
		if err := st.User().SetLeagueWalletAddressIfNull(ctx, id, first); err != nil {
			t.Fatal(err)
		}
		if err := st.User().SetLeagueWalletAddressIfNull(ctx, id, second); err != nil {
			t.Fatal(err)
		}
		u, err := st.User().GetByPrivyID(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		if u.LeagueWalletAddress == nil || *u.LeagueWalletAddress != first {
			t.Fatalf("league_wallet_address = %v, want %s", u.LeagueWalletAddress, first)
		}
		if u.WalletAddress != nil {
			t.Fatalf("wallet_address = %s, want NULL (the setter must not touch it)", *u.WalletAddress)
		}
	})

	t.Run("one League.fun wallet names one user", func(t *testing.T) {
		addr := randomWallet()
		first, second := create("lw-first"), create("lw-second")
		if err := st.User().SetLeagueWalletAddressIfNull(ctx, first, addr); err != nil {
			t.Fatal(err)
		}
		err := st.User().SetLeagueWalletAddressIfNull(ctx, second, strings.ToUpper(addr[:6])+addr[6:])
		if !store.IsUniqueViolation(err) {
			t.Fatalf("err = %v, want a unique violation", err)
		}
	})

	t.Run("GetByReferralWallet prefers the league wallet", func(t *testing.T) {
		shared := randomWallet()
		// The older user holds the address as wallet_address. The newer user
		// holds it as league_wallet_address and must still win.
		older := create("lw-older")
		newer := create("lw-newer")
		if err := st.User().SetWalletAddress(ctx, older, shared); err != nil {
			t.Fatal(err)
		}
		if err := st.User().SetLeagueWalletAddressIfNull(ctx, newer, shared); err != nil {
			t.Fatal(err)
		}
		got, err := st.User().GetByReferralWallet(ctx, strings.ToUpper(shared[:6])+shared[6:])
		if err != nil {
			t.Fatal(err)
		}
		if got.PrivyUserID != newer {
			t.Fatalf("GetByReferralWallet = %s, want the league wallet holder %s", got.PrivyUserID, newer)
		}
	})

	t.Run("GetByReferralWallet falls back to wallet_address", func(t *testing.T) {
		addr := randomWallet()
		id := create("lw-old")
		if err := st.User().SetWalletAddress(ctx, id, addr); err != nil {
			t.Fatal(err)
		}
		got, err := st.User().GetByReferralWallet(ctx, addr)
		if err != nil {
			t.Fatal(err)
		}
		if got.PrivyUserID != id {
			t.Fatalf("GetByReferralWallet = %s, want %s", got.PrivyUserID, id)
		}
	})

	t.Run("GetByReferralWallet misses with ErrRecordNotFound", func(t *testing.T) {
		_, err := st.User().GetByReferralWallet(ctx, randomWallet())
		if !errors.Is(err, gorm.ErrRecordNotFound) {
			t.Fatalf("err = %v, want gorm.ErrRecordNotFound", err)
		}
	})
}
