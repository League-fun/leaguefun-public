package gormstore_test

import (
	"context"
	"errors"
	"math/big"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
)

// A PRO purchase is scoped to the deployment that takes its payment: a wallet
// holds one open purchase per deployment, and confirmation, replay lookup and
// the (deployment, tx) key all name the deployment. Uses TEST_MIRROR_DSN.
func TestProPurchaseIsScopedToItsDeployment_Integration(t *testing.T) {
	dsn := os.Getenv("TEST_MIRROR_DSN")
	if dsn == "" {
		t.Skip("set TEST_MIRROR_DSN (a cmd/migrate-migrated Postgres) to run the PRO purchase scope test")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	registrar := st.(interface {
		RegisterChainDeployment(context.Context, chainidentity.Registration) error
		Gorm() *gorm.DB
	})
	deployment := func(tag byte) string {
		t.Helper()
		proxy := uuid.New()
		registration, err := chainidentity.EVMRegistration(big.NewInt(84532), append(proxy[:], tag, 2, 3, 4))
		if err != nil {
			t.Fatal(err)
		}
		if err := registrar.RegisterChainDeployment(ctx, registration); err != nil {
			t.Fatal(err)
		}
		return string(registration.Identity.ID)
	}
	first, second := deployment(1), deployment(2)

	user := models.UserID("did:privy:pro-scope-" + uuid.NewString())
	if _, err := st.User().Create(ctx, user, "pro-"+uuid.NewString()[:8], nil); err != nil {
		t.Fatal(err)
	}
	wallet := "0x" + strings.ReplaceAll(uuid.NewString(), "-", "") + "00000000"
	t.Cleanup(func() {
		registrar.Gorm().Exec("DELETE FROM pro_purchases WHERE user_id = ?", string(user))
		registrar.Gorm().Exec("DELETE FROM pending_pro_purchases WHERE user_id = ?", string(user))
	})

	for _, id := range []string{first, second} {
		if _, err := st.ProPurchase().CreatePending(ctx, models.PendingProPurchase{DeploymentID: id, UserID: user, WalletAddress: wallet, Amount: "100"}); err != nil {
			t.Fatalf("open purchase on %s: %v", id, err)
		}
	}
	if _, err := st.ProPurchase().CreatePending(ctx, models.PendingProPurchase{DeploymentID: first, UserID: user, WalletAddress: strings.ToUpper(wallet), Amount: "100"}); !errors.Is(err, store.ErrProPurchasePendingExists) {
		t.Fatalf("a second open purchase for the wallet on one deployment = %v, want ErrProPurchasePendingExists", err)
	}
	if pending, err := st.ProPurchase().GetPendingByWallet(ctx, second, wallet); err != nil || pending.DeploymentID != second {
		t.Fatalf("open purchase on the second deployment = %+v, %v", pending, err)
	}

	tx := "0x" + strings.Repeat("ab", 32)
	confirmed, owner, err := st.ProPurchase().ConfirmFromPending(ctx, first, wallet, tx, "100", 7, time.Now())
	if err != nil || owner != user || confirmed.DeploymentID != first {
		t.Fatalf("confirm on the first deployment = %+v, %s, %v", confirmed, owner, err)
	}
	if _, err := st.ProPurchase().GetByTxHash(ctx, second, tx); !st.IsErrNotFound(err) {
		t.Fatalf("the first deployment's purchase was found on the second: %v", err)
	}
	if _, err := st.ProPurchase().GetPendingByWallet(ctx, second, wallet); err != nil {
		t.Fatalf("confirming on the first deployment consumed the second's open purchase: %v", err)
	}
	replayed, _, err := st.ProPurchase().ConfirmFromPending(ctx, second, wallet, tx, "100", 7, time.Now())
	if err != nil || replayed.DeploymentID != second || replayed.ID == confirmed.ID {
		t.Fatalf("the same transaction hash on the second deployment = %+v, %v", replayed, err)
	}
	if found, err := st.ProPurchase().GetByTxHash(ctx, first, tx); err != nil || found.ID != confirmed.ID {
		t.Fatalf("replay lookup on the first deployment = %+v, %v", found, err)
	}
}
