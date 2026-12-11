package gormstore_test

import (
	"context"
	"math/big"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
)

// A claim on one deployment moves only that deployment's pending referral
// balance (docs/DECISIONS.md 2026-09-23 #10). Uses TEST_MIRROR_DSN, as the
// mirror integration test does.
func TestScopedReferralClaimMovesOnlyItsDeployment_Integration(t *testing.T) {
	dsn := os.Getenv("TEST_MIRROR_DSN")
	if dsn == "" {
		t.Skip("set TEST_MIRROR_DSN (a cmd/migrate-migrated Postgres) to run the scoped referral integration test")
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
	proxy := uuid.New()
	base, err := chainidentity.EVMRegistration(big.NewInt(84532), append(proxy[:], 1, 2, 3, 4))
	if err != nil {
		t.Fatal(err)
	}
	solana, err := chainidentity.SolanaRegistration("scope-"+uuid.NewString()[:8], "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY",
		"3WTypo2uYrwMHJ5yFFwUPX6T25n39PwNwke7pz22P4Ut", solanatx.EncodeBase58(append(proxy[:], proxy[:]...)))
	if err != nil {
		t.Fatal(err)
	}
	for _, registration := range []chainidentity.Registration{base, solana} {
		if err := registrar.RegisterChainDeployment(ctx, registration); err != nil {
			t.Fatal(err)
		}
	}
	baseID, solanaID := string(base.Identity.ID), string(solana.Identity.ID)

	referrer := models.UserID("did:privy:scope-referrer-" + uuid.NewString())
	referee := models.UserID("did:privy:scope-referee-" + uuid.NewString())
	for _, id := range []models.UserID{referrer, referee} {
		if _, err := st.User().Create(ctx, id, "scope-"+uuid.NewString()[:8], nil); err != nil {
			t.Fatal(err)
		}
	}
	credit := func(deployment string, amount int64) {
		t.Helper()
		now := time.Now()
		code := "ABCD12"
		league, err := st.League().Create(ctx, models.League{
			Name: "scope-league-" + uuid.NewString()[:8], LeagueType: "custom", EntryCode: &code,
			SupportedCoins: []models.CoinID{"bitcoin"}, EnrollmentStart: now, EnrollmentEnd: now.Add(time.Hour),
			StartTime: now.Add(time.Hour), EndTime: now.Add(2 * time.Hour), DeploymentID: deployment,
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := st.Referral().MirrorReferralAccrued(ctx, models.ReferralCredit{
			LeagueID: league.ID, RefereeUserID: referee, ReferrerUserID: referrer, AmountUSDT: amount, DeploymentID: &deployment,
		}); err != nil {
			t.Fatal(err)
		}
	}
	credit(baseID, 100)
	credit(solanaID, 50)

	if err := st.Referral().MirrorReferralClaimed(ctx, models.ReferralClaim{
		ReferrerUserID: referrer, AmountUSDT: 80, TxHash: "scope-" + uuid.NewString(), LogIndex: 0, BlockNumber: 1, DeploymentID: &solanaID,
	}); err != nil {
		t.Fatal(err)
	}
	balances := map[string]models.ReferralBalance{}
	var rows []models.ReferralBalance
	if err := registrar.Gorm().Where("referrer_user_id = ?", referrer).Find(&rows).Error; err != nil {
		t.Fatal(err)
	}
	for _, row := range rows {
		balances[row.DeploymentID] = row
	}
	// The Solana claim of 80 is above its pending 50: claimed takes the chain
	// amount, and the rest takes nothing from Base.
	if balances[solanaID].Pending != 0 || balances[solanaID].Claimed != 80 ||
		balances[baseID].Pending != 100 || balances[baseID].Claimed != 0 {
		t.Fatalf("balances = %+v", balances)
	}
	user, err := st.User().GetByPrivyID(ctx, referrer)
	if err != nil {
		t.Fatal(err)
	}
	if user.ReferralEarningsPending != 100 || user.ReferralEarningsClaimed != 80 {
		t.Fatalf("account totals pending=%d claimed=%d", user.ReferralEarningsPending, user.ReferralEarningsClaimed)
	}

	// Scoping runs once per database: the first call records its marker, and a
	// later call for any deployment changes nothing.
	if _, err := gormstore.ScopeLegacyReferrals(ctx, registrar.Gorm(), baseID); err != nil {
		t.Fatal(err)
	}
	if scoped, err := gormstore.ScopeLegacyReferrals(ctx, registrar.Gorm(), baseID); err != nil || scoped {
		t.Fatalf("a second scoping ran: %v %v", scoped, err)
	}
}

// A Solana credit carries the gross fee of its join event, so the admin stats
// count its fee exactly and never as a missing one.
func TestSolanaReferralCreditCountsInTheReferralStats_Integration(t *testing.T) {
	dsn := os.Getenv("TEST_MIRROR_DSN")
	if dsn == "" {
		t.Skip("set TEST_MIRROR_DSN (a cmd/migrate-migrated Postgres) to run the Solana referral stats test")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	registrar := st.(interface {
		RegisterChainDeployment(context.Context, chainidentity.Registration) error
	})
	seed := uuid.New()
	solana, err := chainidentity.SolanaRegistration("stats-"+uuid.NewString()[:8], "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY",
		"3WTypo2uYrwMHJ5yFFwUPX6T25n39PwNwke7pz22P4Ut", solanatx.EncodeBase58(append(seed[:], seed[:]...)))
	if err != nil {
		t.Fatal(err)
	}
	if err := registrar.RegisterChainDeployment(ctx, solana); err != nil {
		t.Fatal(err)
	}
	solanaID := string(solana.Identity.ID)
	referrer := models.UserID("did:privy:stats-referrer-" + uuid.NewString())
	referee := models.UserID("did:privy:stats-referee-" + uuid.NewString())
	for _, id := range []models.UserID{referrer, referee} {
		if _, err := st.User().Create(ctx, id, "stats-"+uuid.NewString()[:8], nil); err != nil {
			t.Fatal(err)
		}
	}
	before, err := st.Referral().ReferralTotals(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	code := "ABCD12"
	league, err := st.League().Create(ctx, models.League{
		Name: "stats-league-" + uuid.NewString()[:8], LeagueType: "custom", EntryCode: &code,
		SupportedCoins: []models.CoinID{"bitcoin"}, EnrollmentStart: now, EnrollmentEnd: now.Add(time.Hour),
		StartTime: now.Add(time.Hour), EndTime: now.Add(2 * time.Hour), DeploymentID: solanaID,
	})
	if err != nil {
		t.Fatal(err)
	}
	fee := int64(250_000)
	if err := st.Referral().MirrorReferralAccrued(ctx, models.ReferralCredit{
		LeagueID: league.ID, RefereeUserID: referee, ReferrerUserID: referrer, AmountUSDT: 125_000,
		GrossFee: &fee, SplitBps: 5_000, DeploymentID: &solanaID,
	}); err != nil {
		t.Fatal(err)
	}
	after, err := st.Referral().ReferralTotals(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	if after.TotalFeesGenerated-before.TotalFeesGenerated != fee || after.MissingFeeCount != before.MissingFeeCount ||
		after.TotalPaidOutInSplits-before.TotalPaidOutInSplits != 125_000 {
		t.Fatalf("totals before %+v after %+v", before, after)
	}
	stats, err := st.Referral().ListReferrerStats(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range stats {
		if row.PrivyUserID == referrer {
			if row.FeesGenerated != fee {
				t.Fatalf("referrer fees generated = %d, want %d", row.FeesGenerated, fee)
			}
			return
		}
	}
	t.Fatal("the referrer has no stats row")
}

// Two requests that read the same expiry cannot both reserve a new one, so
// only one of them signs a voucher.
func TestLeagueApplicationExpiryIsReplacedOnlyFromTheValueRead_Integration(t *testing.T) {
	dsn := os.Getenv("TEST_MIRROR_DSN")
	if dsn == "" {
		t.Skip("set TEST_MIRROR_DSN (a cmd/migrate-migrated Postgres) to run the application expiry test")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	chain := st.(interface {
		RegisterChainDeployment(context.Context, chainidentity.Registration) error
		ClaimLeagueApplication(context.Context, models.LeagueApplication) (models.LeagueApplication, error)
		ReplaceLeagueApplicationVoucher(context.Context, uuid.UUID, time.Time, time.Time, []byte, uint16) (bool, error)
		LeagueApplicationOf(context.Context, models.LeagueID, models.UserID) (models.LeagueApplication, error)
	})
	seed := uuid.New()
	solana, err := chainidentity.SolanaRegistration("expiry-"+uuid.NewString()[:8], "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY",
		"3WTypo2uYrwMHJ5yFFwUPX6T25n39PwNwke7pz22P4Ut", solanatx.EncodeBase58(append(seed[:], seed[:]...)))
	if err != nil {
		t.Fatal(err)
	}
	if err := chain.RegisterChainDeployment(ctx, solana); err != nil {
		t.Fatal(err)
	}
	deployment := string(solana.Identity.ID)
	unset := time.Unix(0, 0).UTC()
	application, err := chain.ClaimLeagueApplication(ctx, models.LeagueApplication{
		DeploymentID: deployment, LeagueID: uuid.New(), WalletAddress: "expiry-" + uuid.NewString(), UserID: "did:privy:expiry",
		ApplicationID: append(seed[:], seed[:]...), VoucherExpiresAt: unset,
	})
	if err != nil {
		t.Fatal(err)
	}
	next := time.Now().Add(5 * time.Minute).Truncate(time.Second)
	if won, err := chain.ReplaceLeagueApplicationVoucher(ctx, application.ID, application.VoucherExpiresAt, next, seed[:], 250); err != nil || !won {
		t.Fatalf("first reservation = %v, %v", won, err)
	}
	stored, err := chain.LeagueApplicationOf(ctx, application.LeagueID, application.UserID)
	if err != nil || !stored.VoucherExpiresAt.Equal(next) || string(stored.VoucherReferrer) != string(seed[:]) || stored.VoucherReferralBps != 250 {
		t.Fatalf("stored voucher terms = %+v, %v", stored, err)
	}
	if won, err := chain.ReplaceLeagueApplicationVoucher(ctx, application.ID, application.VoucherExpiresAt, next.Add(time.Minute), nil, 0); err != nil || won {
		t.Fatalf("a reservation from a stale read = %v, %v", won, err)
	}
}

// A scoped Base credit that lands before scoping must not hide the legacy
// balance or count twice, and a second scoping changes nothing. The test runs
// in one rolled-back transaction, so it can clear the database's marker.
func TestScopingKeepsLegacyReferralsBesideAnEarlierScopedCredit_Integration(t *testing.T) {
	dsn := os.Getenv("TEST_MIRROR_DSN")
	if dsn == "" {
		t.Skip("set TEST_MIRROR_DSN (a cmd/migrate-migrated Postgres) to run the referral scoping integration test")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	tx := st.(interface{ Gorm() *gorm.DB }).Gorm().Begin()
	t.Cleanup(func() { tx.Rollback() })
	scoped := gormstore.NewStoreFromDB(tx)
	registrar := scoped.(interface {
		RegisterChainDeployment(context.Context, chainidentity.Registration) error
	})
	proxy := uuid.New()
	base, err := chainidentity.EVMRegistration(big.NewInt(84532), append(proxy[:], 5, 6, 7, 8))
	if err != nil {
		t.Fatal(err)
	}
	solana, err := chainidentity.SolanaRegistration("scope-race-"+uuid.NewString()[:8], "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY",
		"3WTypo2uYrwMHJ5yFFwUPX6T25n39PwNwke7pz22P4Ut", solanatx.EncodeBase58(append(proxy[:], proxy[:]...)))
	if err != nil {
		t.Fatal(err)
	}
	for _, registration := range []chainidentity.Registration{base, solana} {
		if err := registrar.RegisterChainDeployment(ctx, registration); err != nil {
			t.Fatal(err)
		}
	}
	baseID, solanaID := string(base.Identity.ID), string(solana.Identity.ID)
	if err := tx.Exec("DELETE FROM referral_balance_scopes").Error; err != nil {
		t.Fatal(err)
	}

	referrer := models.UserID("did:privy:scope-race-referrer-" + uuid.NewString())
	referee := models.UserID("did:privy:scope-race-referee-" + uuid.NewString())
	for _, id := range []models.UserID{referrer, referee} {
		if _, err := scoped.User().Create(ctx, id, "race-"+uuid.NewString()[:8], nil); err != nil {
			t.Fatal(err)
		}
	}
	credit := func(deployment *string, amount int64) {
		t.Helper()
		now := time.Now()
		code := "ABCD12"
		league, err := scoped.League().Create(ctx, models.League{
			Name: "scope-race-" + uuid.NewString()[:8], LeagueType: "custom", EntryCode: &code,
			SupportedCoins: []models.CoinID{"bitcoin"}, EnrollmentStart: now, EnrollmentEnd: now.Add(time.Hour),
			StartTime: now.Add(time.Hour), EndTime: now.Add(2 * time.Hour), DeploymentID: baseID,
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := scoped.Referral().MirrorReferralAccrued(ctx, models.ReferralCredit{
			LeagueID: league.ID, RefereeUserID: referee, ReferrerUserID: referrer, AmountUSDT: amount, DeploymentID: deployment,
		}); err != nil {
			t.Fatal(err)
		}
	}
	credit(nil, 300)
	if err := scoped.Referral().MirrorReferralClaimed(ctx, models.ReferralClaim{
		ReferrerUserID: referrer, AmountUSDT: 40, TxHash: "race-" + uuid.NewString(), BlockNumber: 1,
	}); err != nil {
		t.Fatal(err)
	}
	credit(&baseID, 100)
	credit(&solanaID, 50)

	balances := func() map[string]models.ReferralBalance {
		t.Helper()
		var rows []models.ReferralBalance
		if err := tx.Where("referrer_user_id = ?", referrer).Find(&rows).Error; err != nil {
			t.Fatal(err)
		}
		out := map[string]models.ReferralBalance{}
		for _, row := range rows {
			out[row.DeploymentID] = row
		}
		return out
	}
	for run := 1; run <= 2; run++ {
		ran, err := gormstore.ScopeLegacyReferrals(ctx, tx, baseID)
		if err != nil || ran != (run == 1) {
			t.Fatalf("scoping run %d = %v, %v", run, ran, err)
		}
		got := balances()
		if got[baseID].Pending != 360 || got[baseID].Claimed != 40 || got[solanaID].Pending != 50 || got[solanaID].Claimed != 0 {
			t.Fatalf("balances after run %d = %+v", run, got)
		}
	}
	var unscoped int64
	if err := tx.Model(&models.ReferralCredit{}).Where("referrer_user_id = ? AND deployment_id IS NULL", referrer).Count(&unscoped).Error; err != nil || unscoped != 0 {
		t.Fatalf("unscoped credits = %d, %v", unscoped, err)
	}
}
