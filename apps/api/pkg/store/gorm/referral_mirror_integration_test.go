package gormstore_test

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
)

// TestMirrorReferralAccrued_SplitBpsZero_Integration proves the on-chain
// referral mirror can actually land a row on a REAL migrated Postgres.
//
// Why this exists: the mirror write (handleReferralAccrued) deliberately
// stamps SplitBps: 0 — the event carries only the amount, the voucher owns
// the split — so referral_credits must allow split_bps = 0. Under a stricter
// CHECK every mirror insert fails, handleReferralAccrued swallows the error
// (anti-livelock), the inbox marker rolls back, and the write retries and
// fails on every sweep forever — users.referral_earnings_pending is never
// bumped from chain, silently.
//
// cmd/migrate/post_migrate.sql declares the constraint as split_bps >= 0 and
// db/schema.snapshot.txt pins it. This test is the executable half: a
// SplitBps=0 mirror insert must succeed AND bump the referrer's pending
// balance atomically.
//
// Skipped unless TEST_MIRROR_DSN points at a database brought up by
// `go run ./cmd/migrate` (any empty DB migrated by this repo's own tooling —
// the dev stack's Postgres qualifies). It creates its own rows under random
// UUIDs/DIDs, so it does not disturb seeded data and reruns cleanly.
func TestMirrorReferralAccrued_SplitBpsZero_Integration(t *testing.T) {
	dsn := os.Getenv("TEST_MIRROR_DSN")
	if dsn == "" {
		t.Skip("set TEST_MIRROR_DSN (a cmd/migrate-migrated Postgres) to run the referral mirror integration test")
	}

	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	ctx := context.Background()

	// Fresh referrer + referee + league so the FK targets exist. Random
	// identifiers keep reruns collision-free.
	referrerDID := models.UserID("did:privy:mirror-referrer-" + uuid.NewString())
	refereeDID := models.UserID("did:privy:mirror-referee-" + uuid.NewString())
	if _, err := st.User().Create(ctx, referrerDID, "mirror-referrer-"+uuid.NewString()[:8], nil); err != nil {
		t.Fatalf("create referrer: %v", err)
	}
	if _, err := st.User().Create(ctx, refereeDID, "mirror-referee-"+uuid.NewString()[:8], nil); err != nil {
		t.Fatalf("create referee: %v", err)
	}
	now := time.Now()
	entryCode := "ABCD12" // leagues_custom_must_have_entry_code CHECK
	league, err := st.League().Create(ctx, models.League{
		Name:            "mirror-league-" + uuid.NewString()[:8],
		LeagueType:      "custom",
		EntryCode:       &entryCode,
		SupportedCoins:  []models.CoinID{"bitcoin"},
		EnrollmentStart: now,
		EnrollmentEnd:   now.Add(time.Hour),
		StartTime:       now.Add(time.Hour),
		EndTime:         now.Add(2 * time.Hour),
		DeploymentID:    reviewedLocalDeployment,
	})
	if err != nil {
		t.Fatalf("create league: %v", err)
	}

	before, err := st.User().GetByPrivyID(ctx, referrerDID)
	if err != nil {
		t.Fatalf("read referrer before: %v", err)
	}

	// The exact shape handleReferralAccrued writes: chain amount, SplitBps 0.
	const amount = int64(250_000) // 0.25 USDC in atomic units
	if err := st.Referral().MirrorReferralAccrued(ctx, models.ReferralCredit{
		LeagueID:       league.ID,
		RefereeUserID:  refereeDID,
		ReferrerUserID: referrerDID,
		AmountUSDT:     amount,
		SplitBps:       0,
	}); err != nil {
		t.Fatalf("MirrorReferralAccrued(SplitBps=0) = %v — the split_bps CHECK still rejects mirror rows; cmd/migrate/post_migrate.sql's constraint relax did not apply", err)
	}

	after, err := st.User().GetByPrivyID(ctx, referrerDID)
	if err != nil {
		t.Fatalf("read referrer after: %v", err)
	}
	if got, want := after.ReferralEarningsPending-before.ReferralEarningsPending, amount; got != want {
		t.Errorf("referral_earnings_pending bumped by %d, want %d (the mirror write and the bump are one tx — a silent constraint failure shows up here as 0)", got, want)
	}
	// Repairing the fee must not credit the referral balance a second time.
	const grossFee = int64(833_334)
	if err := st.Referral().SetGrossFee(ctx, league.ID, refereeDID, grossFee); err != nil {
		t.Fatal(err)
	}
	if err := st.Referral().SetGrossFee(ctx, league.ID, refereeDID, grossFee); err != nil {
		t.Fatal(err)
	}
	if err := st.Referral().SetGrossFee(ctx, league.ID, refereeDID, grossFee+1); err == nil {
		t.Fatal("conflicting receipt accepted")
	}
	rows, err := st.Referral().ListReferrerStats(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, row := range rows {
		if row.PrivyUserID == referrerDID {
			found = true
			if row.FeesGenerated != grossFee || row.FeesPending != amount {
				t.Fatalf("repaired stats: %+v", row)
			}
		}
	}
	if !found {
		t.Fatal("missing referrer")
	}

}

// A Solana referee can pay into one league more than once, and the program
// credits the referrer each time. Each payment is its own credit, keyed by its
// event; a replay of either credits nothing. A Base credit, which has no
// source event, keeps one credit per league and referee.
func TestMirrorReferralAccruedCreditsEachPaymentOnce_Integration(t *testing.T) {
	dsn := os.Getenv("TEST_MIRROR_DSN")
	if dsn == "" {
		t.Skip("set TEST_MIRROR_DSN (a cmd/migrate-migrated Postgres) to run the referral mirror integration test")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatal(err)
	}
	db := st.(interface{ Gorm() *gorm.DB }).Gorm().Begin()
	if db.Error != nil {
		t.Fatal(db.Error)
	}
	t.Cleanup(func() { db.Rollback() })
	st = gormstore.NewStoreFromDB(db)
	ctx := context.Background()
	referrer := models.UserID("did:privy:payment-referrer-" + uuid.NewString())
	solanaReferee := models.UserID("did:privy:payment-solana-" + uuid.NewString())
	baseReferee := models.UserID("did:privy:payment-base-" + uuid.NewString())
	for _, id := range []models.UserID{referrer, solanaReferee, baseReferee} {
		if _, err := st.User().Create(ctx, id, "pay-"+uuid.NewString()[:8], nil); err != nil {
			t.Fatal(err)
		}
	}
	now := time.Now()
	entryCode := "ABCD12"
	league, err := st.League().Create(ctx, models.League{
		Name: "payment-league-" + uuid.NewString()[:8], LeagueType: "custom", EntryCode: &entryCode,
		SupportedCoins: []models.CoinID{"bitcoin"}, EnrollmentStart: now, EnrollmentEnd: now.Add(time.Hour),
		StartTime: now.Add(time.Hour), EndTime: now.Add(2 * time.Hour), DeploymentID: reviewedLocalDeployment,
	})
	if err != nil {
		t.Fatal(err)
	}
	const amount = int64(100_000)
	mirror := func(referee models.UserID, source *string) {
		t.Helper()
		if err := st.Referral().MirrorReferralAccrued(ctx, models.ReferralCredit{
			LeagueID: league.ID, RefereeUserID: referee, ReferrerUserID: referrer, AmountUSDT: amount, SourceEvent: source,
		}); err != nil {
			t.Fatal(err)
		}
	}
	sourcePrefix := uuid.NewString()
	first, second := sourcePrefix+":sig-a:0", sourcePrefix+":sig-b:0"
	mirror(solanaReferee, &first)
	mirror(solanaReferee, &second)
	mirror(solanaReferee, &first)
	mirror(solanaReferee, &second)
	mirror(baseReferee, nil)
	mirror(baseReferee, nil)

	user, err := st.User().GetByPrivyID(ctx, referrer)
	if err != nil {
		t.Fatal(err)
	}
	if user.ReferralEarningsPending != 3*amount {
		t.Fatalf("pending = %d, want two Solana payments and one Base credit (%d)", user.ReferralEarningsPending, 3*amount)
	}
}
