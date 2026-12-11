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
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanaprogram"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanavoucher"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
)

// claimRecorder keeps the referral claims a Solana event writes.
type claimRecorder struct {
	store.Store
	claims *[]models.ReferralClaim
}

func (s claimRecorder) WithTx(ctx context.Context, fn func(store.Store) error) error {
	return s.Store.WithTx(ctx, func(tx store.Store) error { return fn(claimRecorder{tx, s.claims}) })
}

func (s claimRecorder) Referral() store.ReferralRepo {
	return claimRecorderRepo{s.Store.Referral(), s.claims}
}

type claimRecorderRepo struct {
	store.ReferralRepo
	claims *[]models.ReferralClaim
}

func (r claimRecorderRepo) MirrorReferralClaimed(_ context.Context, claim models.ReferralClaim) error {
	*r.claims = append(*r.claims, claim)
	return nil
}

// solanaTestDeployment registers a fresh Solana deployment and returns its ID
// and a wallet derived from the same seed.
func solanaTestDeployment(t *testing.T, st store.Store, label string) (string, solanaprogram.PublicKey) {
	t.Helper()
	seed := uuid.New()
	registration, err := chainidentity.SolanaRegistration(label+"-"+seed.String()[:8], "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY",
		"3WTypo2uYrwMHJ5yFFwUPX6T25n39PwNwke7pz22P4Ut", solanatx.EncodeBase58(append(seed[:], seed[:]...)))
	if err != nil {
		t.Fatal(err)
	}
	if err := st.(interface {
		RegisterChainDeployment(context.Context, chainidentity.Registration) error
	}).RegisterChainDeployment(context.Background(), registration); err != nil {
		t.Fatal(err)
	}
	var wallet solanaprogram.PublicKey
	copy(wallet[:], append(seed[:], seed[:]...))
	return string(registration.Identity.ID), wallet
}

// A referral claim credits the account that verified the wallet last, because
// Privy links a wallet to one account at a time. Uses TEST_MIRROR_DSN.
func TestSolanaReferralClaimCreditsTheNewestOwner_Integration(t *testing.T) {
	dsn := os.Getenv("TEST_MIRROR_DSN")
	if dsn == "" {
		t.Skip("set TEST_MIRROR_DSN (a cmd/migrate-migrated Postgres) to run the referral claim owner test")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	db := st.(interface{ Gorm() *gorm.DB }).Gorm()
	deployment, wallet := solanaTestDeployment(t, st, "owner")
	older := models.UserID("did:privy:claim-older-" + uuid.NewString())
	newer := models.UserID("did:privy:claim-newer-" + uuid.NewString())
	now := time.Now().UTC()
	for i, user := range []models.UserID{older, newer} {
		if _, err := st.User().Create(ctx, user, "co-"+uuid.NewString()[:8], nil); err != nil {
			t.Fatal(err)
		}
		verified := now.Add(time.Duration(i-1) * time.Hour)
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
	signature[2] ^= 0x33
	event := solanaprogram.Event{Name: "ReferralClaimed", Signature: signature, Slot: 1, Ordinal: 1, Account: wallet, Amount: 1_000}
	marker := eventMarker(event.Slot, event.Signature.String(), uint(event.Ordinal), "SolanaReferralClaimed")
	var claims []models.ReferralClaim
	chain := &solanaChain{store: claimRecorder{st, &claims}, db: db, deployment: solanaprogram.Deployment{ID: chainidentity.DeploymentID(deployment)}}
	if err := chain.onReferralClaimed(ctx, event, marker); err != nil {
		t.Fatal(err)
	}
	if len(claims) != 1 || claims[0].ReferrerUserID != newer {
		t.Fatalf("claims = %+v, want one for %s", claims, newer)
	}
}

// A pending team stays until its voucher expiry plus the finality margin has
// passed, the same margin the API waits before it fails the application.
// Uses TEST_MIRROR_DSN.
func TestSolanaExpiryWaitsForTheFinalityMargin_Integration(t *testing.T) {
	dsn := os.Getenv("TEST_MIRROR_DSN")
	if dsn == "" {
		t.Skip("set TEST_MIRROR_DSN (a cmd/migrate-migrated Postgres) to run the Solana expiry margin test")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	db := st.(interface{ Gorm() *gorm.DB }).Gorm()
	deployment, base := solanaTestDeployment(t, st, "expiry")
	code := "EXPM12"
	now := time.Now().UTC().Truncate(time.Second)
	league, err := st.League().Create(ctx, models.League{
		Name: "expiry-league-" + uuid.NewString()[:8], LeagueType: "custom", EntryCode: &code,
		SupportedCoins: []models.CoinID{"bitcoin"}, EnrollmentStart: now, EnrollmentEnd: now.Add(time.Hour),
		StartTime: now.Add(time.Hour), EndTime: now.Add(2 * time.Hour), DeploymentID: deployment,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		db.Exec("DELETE FROM pending_league_participants WHERE league_id = ?", league.ID)
		db.Exec("DELETE FROM league_applications WHERE league_id = ?", league.ID)
	})
	through := now
	inside := models.UserID("did:privy:expiry-inside-" + uuid.NewString())
	past := models.UserID("did:privy:expiry-past-" + uuid.NewString())
	for i, row := range []struct {
		user    models.UserID
		expired time.Time
	}{
		{inside, through.Add(-solanavoucher.FinalityMargin + time.Second)},
		{past, through.Add(-solanavoucher.FinalityMargin - time.Second)},
	} {
		if _, err := st.User().Create(ctx, row.user, "ex-"+uuid.NewString()[:8], nil); err != nil {
			t.Fatal(err)
		}
		wallet := base
		wallet[0] ^= byte(i + 1)
		if err := st.PendingLeagueParticipant().Create(ctx, models.PendingLeagueParticipant{
			LeagueID: league.ID, UserID: row.user, Captain: "btc", Players: pgarray.StringArray{"eth", "bnb", "sol", "xrp"}, WalletAddress: wallet.String(),
		}); err != nil {
			t.Fatal(err)
		}
		if err := db.Create(&models.LeagueApplication{
			DeploymentID: deployment, LeagueID: league.ID, WalletAddress: wallet.String(), UserID: row.user,
			ApplicationID: wallet[:], VoucherExpiresAt: row.expired,
		}).Error; err != nil {
			t.Fatal(err)
		}
	}

	chain := &solanaChain{store: st, db: db, deployment: solanaprogram.Deployment{ID: chainidentity.DeploymentID(deployment)}}
	if err := chain.expirePending(ctx, through); err != nil {
		t.Fatal(err)
	}
	if pending, err := st.PendingLeagueParticipant().Exists(ctx, league.ID, inside); err != nil || !pending {
		t.Fatalf("a team inside the finality margin was released: pending=%t %v", pending, err)
	}
	if pending, err := st.PendingLeagueParticipant().Exists(ctx, league.ID, past); err != nil || pending {
		t.Fatalf("a team past the finality margin was kept: pending=%t %v", pending, err)
	}
}
