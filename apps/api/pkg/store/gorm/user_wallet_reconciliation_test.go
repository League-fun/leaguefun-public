package gormstore_test

import (
	"context"
	"os"
	"reflect"
	"strings"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
	"github.com/google/uuid"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

func TestWalletBindingReconciliation_Integration(t *testing.T) {
	dsn := os.Getenv("TEST_WALLET_DSN")
	if dsn == "" {
		t.Skip("set TEST_WALLET_DSN to run the wallet-reconciliation store test")
	}

	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	rawDB, err := gorm.Open(postgres.Open(dsn), &gorm.Config{})
	if err != nil {
		t.Fatalf("gorm.Open: %v", err)
	}

	ctx := context.Background()
	runID := strings.ReplaceAll(uuid.NewString(), "-", "")
	prefix := "did:privy:wallet-cas-" + runID
	ids := []models.UserID{prefix + "-a", prefix + "-b", prefix + "-c"}
	t.Cleanup(func() {
		if err := rawDB.WithContext(ctx).Where("privy_user_id IN ?", ids).Delete(&models.User{}).Error; err != nil {
			t.Logf("cleanup wallet-reconciliation users: %v", err)
		}
	})

	for i, id := range ids {
		if _, err := st.User().Create(ctx, id, "wallet-cas-"+runID[:8]+string(rune('a'+i)), nil); err != nil {
			t.Fatalf("create user %s: %v", id, err)
		}
	}

	// Legacy rows can contain checksummed addresses. The compare guard is exact.
	mixedOld := "0xABCDEF12" + runID[:32]
	if err := rawDB.WithContext(ctx).Model(&models.User{}).
		Where("privy_user_id = ?", ids[0]).
		Update("wallet_address", mixedOld).Error; err != nil {
		t.Fatalf("bind mixed-case wallet: %v", err)
	}
	if err := st.User().SetWalletAddress(ctx, ids[1], "0xb0000000"+runID[:32]); err != nil {
		t.Fatalf("bind second wallet: %v", err)
	}
	if err := st.User().SetWalletAddress(ctx, ids[2], "0xc0000000"+runID[:32]); err != nil {
		t.Fatalf("bind third wallet: %v", err)
	}

	all, err := st.User().ListWalletBindings(ctx, 1_000_000, 0)
	if err != nil {
		t.Fatalf("ListWalletBindings(all): %v", err)
	}
	start := -1
	for i, row := range all {
		if row.PrivyUserID == ids[0] {
			start = i
			break
		}
	}
	if start < 0 {
		t.Fatalf("first scratch user is missing from ListWalletBindings")
	}

	pageIDs := func(rows []store.WalletBinding) []models.UserID {
		out := make([]models.UserID, len(rows))
		for i, row := range rows {
			out[i] = row.PrivyUserID
		}
		return out
	}
	pageOneBefore, err := st.User().ListWalletBindings(ctx, 2, start)
	if err != nil {
		t.Fatalf("ListWalletBindings(page one): %v", err)
	}
	pageTwoBefore, err := st.User().ListWalletBindings(ctx, 1, start+2)
	if err != nil {
		t.Fatalf("ListWalletBindings(page two): %v", err)
	}
	if got := pageIDs(pageOneBefore); !reflect.DeepEqual(got, ids[:2]) {
		t.Fatalf("page one IDs = %v, want %v", got, ids[:2])
	}
	if got := pageIDs(pageTwoBefore); !reflect.DeepEqual(got, ids[2:]) {
		t.Fatalf("page two IDs = %v, want %v", got, ids[2:])
	}

	newWallet := "0xd0000000" + runID[:32]
	swapped, err := st.User().CompareAndSwapWalletAddress(ctx, ids[0], strings.ToLower(mixedOld), newWallet)
	if err != nil {
		t.Fatalf("CompareAndSwapWalletAddress(lowercase old): %v", err)
	}
	if swapped {
		t.Fatal("lowercase old value matched a mixed-case stored address")
	}
	unchanged, err := st.User().GetByPrivyID(ctx, ids[0])
	if err != nil {
		t.Fatalf("GetByPrivyID after refused swap: %v", err)
	}
	if unchanged.WalletAddress == nil || *unchanged.WalletAddress != mixedOld {
		t.Fatalf("wallet after refused swap = %v, want %s", unchanged.WalletAddress, mixedOld)
	}

	swapped, err = st.User().CompareAndSwapWalletAddress(ctx, ids[0], mixedOld, newWallet)
	if err != nil {
		t.Fatalf("CompareAndSwapWalletAddress(exact old): %v", err)
	}
	if !swapped {
		t.Fatal("exact old value did not swap")
	}
	swapped, err = st.User().CompareAndSwapWalletAddress(ctx, ids[0], mixedOld, newWallet)
	if err != nil {
		t.Fatalf("CompareAndSwapWalletAddress(stale old): %v", err)
	}
	if swapped {
		t.Fatal("stale old value swapped twice")
	}

	pageOneAfter, err := st.User().ListWalletBindings(ctx, 2, start)
	if err != nil {
		t.Fatalf("ListWalletBindings(page one after swap): %v", err)
	}
	pageTwoAfter, err := st.User().ListWalletBindings(ctx, 1, start+2)
	if err != nil {
		t.Fatalf("ListWalletBindings(page two after swap): %v", err)
	}
	if got, want := pageIDs(pageOneAfter), pageIDs(pageOneBefore); !reflect.DeepEqual(got, want) {
		t.Fatalf("page one IDs changed after swap: got %v, want %v", got, want)
	}
	if got, want := pageIDs(pageTwoAfter), pageIDs(pageTwoBefore); !reflect.DeepEqual(got, want) {
		t.Fatalf("page two IDs changed after swap: got %v, want %v", got, want)
	}
	if pageOneAfter[0].WalletAddress == nil || *pageOneAfter[0].WalletAddress != newWallet {
		t.Fatalf("wallet after exact swap = %v, want %s", pageOneAfter[0].WalletAddress, newWallet)
	}
}
