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
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
)

// referralLedger is one referrer on one new Base deployment, with helpers that
// mirror a credit or a claim and read the balance back. Uses TEST_MIRROR_DSN.
type referralLedger struct {
	t          *testing.T
	st         store.Store
	db         *gorm.DB
	deployment string
	referrer   models.UserID
}

func newReferralLedger(t *testing.T) *referralLedger {
	t.Helper()
	dsn := os.Getenv("TEST_MIRROR_DSN")
	if dsn == "" {
		t.Skip("set TEST_MIRROR_DSN (a cmd/migrate-migrated Postgres) to run the referral claim tests")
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
	base, err := chainidentity.EVMRegistration(big.NewInt(84532), append(proxy[:], 5, 6, 7, 8))
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := registrar.Gorm().DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := registrar.RegisterChainDeployment(ctx, base); err != nil {
		t.Fatal(err)
	}
	referrer := models.UserID("did:privy:claim-referrer-" + uuid.NewString())
	if _, err := st.User().Create(ctx, referrer, "claim-"+uuid.NewString()[:8], nil); err != nil {
		t.Fatal(err)
	}
	return &referralLedger{t: t, st: st, db: registrar.Gorm(), deployment: string(base.Identity.ID), referrer: referrer}
}

// credit mirrors one accrual from a new referee in a new league.
func (l *referralLedger) credit(amount int64) {
	l.t.Helper()
	if err := l.st.Referral().MirrorReferralAccrued(context.Background(), l.newCredit(amount, l.newUser())); err != nil {
		l.t.Fatal(err)
	}
}

func (l *referralLedger) newUser() models.UserID {
	l.t.Helper()
	user := models.UserID("did:privy:claim-referee-" + uuid.NewString())
	if _, err := l.st.User().Create(context.Background(), user, "claim-"+uuid.NewString()[:8], nil); err != nil {
		l.t.Fatal(err)
	}
	return user
}

// newCredit builds an accrual for the ledger's referrer from referee, in a new
// league.
func (l *referralLedger) newCredit(amount int64, referee models.UserID) models.ReferralCredit {
	l.t.Helper()
	now := time.Now()
	code := "ABCD12"
	league, err := l.st.League().Create(context.Background(), models.League{
		Name: "claim-league-" + uuid.NewString()[:8], LeagueType: "custom", EntryCode: &code,
		SupportedCoins: []models.CoinID{"bitcoin"}, EnrollmentStart: now, EnrollmentEnd: now.Add(time.Hour),
		StartTime: now.Add(time.Hour), EndTime: now.Add(2 * time.Hour), DeploymentID: l.deployment,
	})
	if err != nil {
		l.t.Fatal(err)
	}
	return models.ReferralCredit{
		LeagueID: league.ID, RefereeUserID: referee, ReferrerUserID: l.referrer, AmountUSDT: amount, DeploymentID: &l.deployment,
	}
}

func (l *referralLedger) claim(amount int64) {
	l.t.Helper()
	if err := l.st.Referral().MirrorReferralClaimed(context.Background(), models.ReferralClaim{
		ReferrerUserID: l.referrer, AmountUSDT: amount, TxHash: "claim-" + uuid.NewString(), BlockNumber: 1, DeploymentID: &l.deployment,
	}); err != nil {
		l.t.Fatal(err)
	}
}

// want asserts the deployment balance, the account totals and the claim ledger.
func (l *referralLedger) want(pending, claimed int64) {
	l.t.Helper()
	var balance models.ReferralBalance
	if err := l.db.Where("deployment_id = ? AND referrer_user_id = ?", l.deployment, l.referrer).Take(&balance).Error; err != nil {
		l.t.Fatalf("read the balance: %v", err)
	}
	if balance.Pending != pending || balance.Claimed != claimed {
		l.t.Fatalf("balance pending=%d claimed=%d, want %d %d", balance.Pending, balance.Claimed, pending, claimed)
	}
	user, err := l.st.User().GetByPrivyID(context.Background(), l.referrer)
	if err != nil {
		l.t.Fatal(err)
	}
	if user.ReferralEarningsPending != pending || user.ReferralEarningsClaimed != claimed {
		l.t.Fatalf("account totals pending=%d claimed=%d, want %d %d",
			user.ReferralEarningsPending, user.ReferralEarningsClaimed, pending, claimed)
	}
	var ledger int64
	if err := l.db.Model(&models.ReferralClaim{}).Where("referrer_user_id = ?", l.referrer).
		Select("COALESCE(SUM(amount_usdt), 0)").Scan(&ledger).Error; err != nil {
		l.t.Fatal(err)
	}
	if ledger != claimed {
		l.t.Fatalf("claim ledger sum = %d, want the chain amount %d", ledger, claimed)
	}
}

// The chain pays the whole claimable amount. A claim larger than the mirrored
// pending amount is recorded in full in claimed and in the ledger, pending
// stops at 0, and a later credit counts in full (docs/DECISIONS.md,
// 2026-11-17).
func TestReferralClaimAbovePendingRecordsTheChainAmount_Integration(t *testing.T) {
	ledger := newReferralLedger(t)
	ledger.credit(60)
	ledger.claim(100)
	ledger.want(0, 100)
	ledger.credit(40)
	ledger.want(40, 100)
}

// A claim that arrives before any mirrored credit is recorded too.
func TestReferralClaimWithNoMirroredCreditIsRecorded_Integration(t *testing.T) {
	ledger := newReferralLedger(t)
	ledger.claim(100)
	ledger.want(0, 100)
	ledger.credit(25)
	ledger.want(25, 100)
}

// The mirror check compares this sum with the chain's referral pool, so it
// counts one deployment only.
func TestSumReferralPendingCountsOneDeployment_Integration(t *testing.T) {
	ledger, other := newReferralLedger(t), newReferralLedger(t)
	ledger.credit(50)
	ledger.credit(70)
	ledger.claim(20)
	other.credit(900)
	sum, err := ledger.st.Referral().SumReferralPending(context.Background(), ledger.deployment)
	if err != nil || sum != 100 {
		t.Fatalf("sum = %d, err = %v; want the 100 pending on this deployment", sum, err)
	}
	if sum, err := ledger.st.Referral().SumReferralPending(context.Background(), "lfd1_no_such_deployment"); err != nil || sum != 0 {
		t.Fatalf("a deployment with no balance gave sum = %d, err = %v", sum, err)
	}
}

// Two accruals for one referrer can arrive at once: the Base subscription and
// its catch-up scan, or two chains. Each must be recorded. A writer that fails
// here loses a credit, because the Base handler skips on a mirror error.
func TestConcurrentReferralCreditsAreAllRecorded_Integration(t *testing.T) {
	ledger := newReferralLedger(t)
	const writers, amount = 12, int64(10)
	credits := make([]models.ReferralCredit, writers)
	for i := range credits {
		credits[i] = ledger.newCredit(amount, ledger.newUser())
	}
	errs := make(chan error, writers)
	for _, credit := range credits {
		go func() { errs <- ledger.st.Referral().MirrorReferralAccrued(context.Background(), credit) }()
	}
	for range credits {
		if err := <-errs; err != nil {
			t.Errorf("a concurrent credit failed: %v", err)
		}
	}
	ledger.want(writers*amount, 0)
}

// Two users can refer each other, and the Base and Solana readers write
// credits at the same moment. Each credit names one user as referee and the
// other as referrer. A writer that locks its referrer's row before the insert
// deadlocks with the other writer's foreign-key lock, and one credit is lost.
func TestConcurrentCreditsOfMutualReferrersDoNotDeadlock_Integration(t *testing.T) {
	one := newReferralLedger(t)
	two := *one
	two.referrer = one.newUser()
	const rounds, amount = 25, int64(10)
	var credits []models.ReferralCredit
	for range rounds {
		credits = append(credits, one.newCredit(amount, two.referrer), two.newCredit(amount, one.referrer))
	}
	errs := make(chan error, len(credits))
	start := make(chan struct{})
	for _, credit := range credits {
		go func() {
			<-start
			errs <- one.st.Referral().MirrorReferralAccrued(context.Background(), credit)
		}()
	}
	close(start)
	for range credits {
		if err := <-errs; err != nil {
			t.Errorf("a concurrent credit failed: %v", err)
		}
	}
	one.want(rounds*amount, 0)
	two.want(rounds*amount, 0)
}
