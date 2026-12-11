package main

import (
	"context"
	"math/big"
	"os"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/google/uuid"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
)

// A referral balance stays on the wallet that earned it, and the profile wallet
// can change later. A claim from a wallet that only user_chain_wallets binds to
// the user is recorded against that user. A wallet with two owners names no
// one. Uses TEST_MIRROR_DSN.
func TestReferralClaimFromAnotherOwnedWalletIsRecorded_Integration(t *testing.T) {
	dsn := os.Getenv("TEST_MIRROR_DSN")
	if dsn == "" {
		t.Skip("set TEST_MIRROR_DSN (a cmd/migrate-migrated Postgres) to run the referral claim wallet test")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	db := st.(interface{ Gorm() *gorm.DB }).Gorm()
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	previous := baseDeploymentID
	baseDeploymentID = nil
	t.Cleanup(func() { baseDeploymentID = previous })

	seed := uuid.New()
	earlier := common.BytesToAddress(append(seed[:], 1, 2, 3, 4))
	shared := common.BytesToAddress(append(seed[:], 5, 6, 7, 8))
	t.Cleanup(func() {
		db.Exec("DELETE FROM user_chain_wallets WHERE address_bytes IN ?", [][]byte{earlier.Bytes(), shared.Bytes()})
	})
	own := func(user models.UserID, wallet common.Address) {
		t.Helper()
		if err := db.Create(&models.UserChainWallet{
			UserID: user, Family: uint8(chainidentity.FamilyEVM), AddressBytes: wallet.Bytes(), Provenance: "legacy",
			FirstObservedAt: time.Now().UTC(),
		}).Error; err != nil {
			t.Fatal(err)
		}
	}
	referrer := models.UserID("did:privy:claim-wallet-" + uuid.NewString())
	other := models.UserID("did:privy:claim-other-" + uuid.NewString())
	for _, user := range []models.UserID{referrer, other} {
		if _, err := st.User().Create(ctx, user, "cw-"+uuid.NewString()[:8], nil); err != nil {
			t.Fatal(err)
		}
	}
	profile := lower(common.BytesToAddress(append(seed[:], 9, 9, 9, 9)).Hex())
	if err := db.Model(&models.User{}).Where("privy_user_id = ?", referrer).Update("wallet_address", profile).Error; err != nil {
		t.Fatal(err)
	}
	own(referrer, earlier)
	own(referrer, shared)
	own(other, shared)

	claimed := func(user models.UserID) int64 {
		t.Helper()
		row, err := st.User().GetByPrivyID(ctx, user)
		if err != nil {
			t.Fatal(err)
		}
		return row.ReferralEarningsClaimed
	}
	if err := handleReferralClaimed(ctx, st, newReferralClaimedEvent(earlier, big.NewInt(25_000), common.BytesToHash(append(seed[:], 1)), 0)); err != nil {
		t.Fatal(err)
	}
	if got := claimed(referrer); got != 25_000 {
		t.Fatalf("claimed = %d after a claim from another owned wallet, want 25000", got)
	}
	if err := handleReferralClaimed(ctx, st, newReferralClaimedEvent(shared, big.NewInt(7_000), common.BytesToHash(append(seed[:], 2)), 0)); err != nil {
		t.Fatal(err)
	}
	if claimed(referrer) != 25_000 || claimed(other) != 0 {
		t.Fatalf("a claim from a wallet with two owners was recorded: %d and %d", claimed(referrer), claimed(other))
	}
}
