package main

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanaprogram"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
)

func tieBreakStore(t *testing.T) (store.Store, *gorm.DB) {
	t.Helper()
	dsn := os.Getenv("TEST_MIRROR_DSN")
	if dsn == "" {
		t.Skip("set TEST_MIRROR_DSN (a cmd/migrate-migrated Postgres) to run the Solana tie break tests")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatal(err)
	}
	db := st.(interface{ Gorm() *gorm.DB }).Gorm()
	// Every suite in ci-local shares one server and its connection limit.
	t.Cleanup(func() {
		if sqlDB, err := db.DB(); err == nil {
			_ = sqlDB.Close()
		}
	})
	return st, db
}

// Two applications at one instant carry different voucher terms, so the order
// picks the split on the credit. The row the order must reject goes in first.
func TestSolanaReferralCreditBreaksACreatedTieByID_Integration(t *testing.T) {
	st, db := tieBreakStore(t)
	ctx := context.Background()
	deployment, wallet := solanaTestDeployment(t, st, "tie-credit")
	referrer := models.UserID("did:privy:tie-referrer-" + uuid.NewString())
	referee := models.UserID("did:privy:tie-referee-" + uuid.NewString())
	if _, err := st.User().Create(ctx, referrer, "tr-"+uuid.NewString()[:8], nil); err != nil {
		t.Fatal(err)
	}
	if _, err := st.User().Create(ctx, referee, "te-"+uuid.NewString()[:8], &referrer); err != nil {
		t.Fatal(err)
	}
	code := "TIEB12"
	now := time.Now().UTC().Truncate(time.Microsecond)
	league, err := st.League().Create(ctx, models.League{
		Name: "tie-league-" + uuid.NewString()[:8], LeagueType: "custom", EntryCode: &code,
		SupportedCoins: []models.CoinID{"bitcoin"}, EnrollmentStart: now, EnrollmentEnd: now.Add(time.Hour),
		StartTime: now.Add(time.Hour), EndTime: now.Add(2 * time.Hour), DeploymentID: deployment,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		db.Exec("DELETE FROM league_applications WHERE league_id = ?", league.ID)
		db.Exec("DELETE FROM leagues WHERE id = ?", league.ID)
	})
	low, high := uuid.New(), uuid.New()
	low[0], high[0] = 0x00, 0xf0
	for _, application := range []struct {
		id  uuid.UUID
		bps uint16
	}{{low, 1000}, {high, 5000}} {
		if err := db.Create(&models.LeagueApplication{
			ID: application.id, DeploymentID: deployment, LeagueID: league.ID, WalletAddress: application.id.String(), UserID: referee,
			ApplicationID: wallet[:], VoucherExpiresAt: now, VoucherReferralBps: application.bps, CreatedAt: now,
		}).Error; err != nil {
			t.Fatal(err)
		}
	}

	chain := &solanaChain{store: st, db: db, deployment: solanaprogram.Deployment{ID: chainidentity.DeploymentID(deployment)}}
	credit, err := chain.referralCredit(ctx, league, referee, solanaprogram.Event{ReferralAmount: 100, ProtocolFee: 200})
	if err != nil {
		t.Fatal(err)
	}
	if credit == nil || credit.SplitBps != 5000 {
		t.Fatalf("credit = %+v, want the split of application %s", credit, high)
	}
}

// Two accounts that verified one wallet at one instant: the claim must debit
// the same account on every replay.
func TestSolanaReferralClaimBreaksAVerifiedTieByUser_Integration(t *testing.T) {
	st, db := tieBreakStore(t)
	ctx := context.Background()
	deployment, wallet := solanaTestDeployment(t, st, "tie-claim")
	run := uuid.NewString()
	// These two swap under en_US.utf8, so a collation change cannot move the claim.
	first := models.UserID("did:privy:tie-claim-" + run + "-a-c")
	second := models.UserID("did:privy:tie-claim-" + run + "-ab")
	verified := time.Now().UTC().Truncate(time.Microsecond)
	for _, user := range []models.UserID{second, first} {
		if _, err := st.User().Create(ctx, user, "tc-"+uuid.NewString()[:8], nil); err != nil {
			t.Fatal(err)
		}
		if err := db.Create(&models.UserChainWallet{
			UserID: user, Family: uint8(chainidentity.FamilySolana), AddressBytes: wallet[:], Provenance: "legacy",
			OwnershipVerifiedAt: &verified, FirstObservedAt: verified,
		}).Error; err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() { db.Exec("DELETE FROM user_chain_wallets WHERE address_bytes = ?", wallet[:]) })

	var signature solanatx.Signature
	copy(signature[:], wallet[:])
	signature[3] ^= 0x44
	event := solanaprogram.Event{Name: "ReferralClaimed", Signature: signature, Slot: 1, Ordinal: 1, Account: wallet, Amount: 1_000}
	marker := eventMarker(event.Slot, event.Signature.String(), uint(event.Ordinal), "SolanaReferralClaimed")
	var claims []models.ReferralClaim
	// The unique index on the wallet leads with user_id, so an index scan hides
	// a missing tie break.
	err := st.WithTx(ctx, func(tx store.Store) error {
		txdb := tx.(interface{ Gorm() *gorm.DB }).Gorm()
		if err := txdb.Exec(`SELECT set_config('enable_indexscan', 'off', true),
			set_config('enable_indexonlyscan', 'off', true), set_config('enable_bitmapscan', 'off', true)`).Error; err != nil {
			return err
		}
		chain := &solanaChain{store: claimRecorder{tx, &claims}, db: txdb, deployment: solanaprogram.Deployment{ID: chainidentity.DeploymentID(deployment)}}
		return chain.onReferralClaimed(ctx, event, marker)
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(claims) != 1 || claims[0].ReferrerUserID != first {
		t.Fatalf("claims = %+v, want one for %s", claims, first)
	}
}
