package gormstore_test

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
)

// A Base Merkle credit carries its split and gross fee, as a Solana credit
// does, so the referrer stats and the platform totals count it and it never
// reads as a credit with a missing fee.
//
// Skipped unless TEST_ADMIN_DSN points at a cmd/migrate-migrated Postgres.
func TestReferralStats_CountABaseMerkleCredit_Integration(t *testing.T) {
	dsn := os.Getenv("TEST_ADMIN_DSN")
	if dsn == "" {
		t.Skip("set TEST_ADMIN_DSN (a cmd/migrate-migrated Postgres) to run the referral stats integration test")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	ctx := context.Background()
	sfx := uuid.NewString()[:8]
	referrer := models.UserID("did:privy:merkle-referrer-" + sfx)
	referee := models.UserID("did:privy:merkle-referee-" + sfx)
	if _, err := st.User().Create(ctx, referrer, "merkle-referrer-"+sfx, nil); err != nil {
		t.Fatalf("create referrer: %v", err)
	}
	if _, err := st.User().Create(ctx, referee, "merkle-referee-"+sfx, &referrer); err != nil {
		t.Fatalf("create referee: %v", err)
	}
	now := time.Now()
	entryCode := "MRKL01"
	mode := models.SettlementModeMerkle
	league, err := st.League().Create(ctx, models.League{
		Name: "merkle-referral-" + sfx, LeagueType: "custom", EntryCode: &entryCode, SupportedCoins: []models.CoinID{"bitcoin"},
		EnrollmentStart: now, EnrollmentEnd: now.Add(time.Hour), StartTime: now.Add(time.Hour), EndTime: now.Add(2 * time.Hour),
		DeploymentID: reviewedLocalDeployment, SettlementMode: &mode,
	})
	if err != nil {
		t.Fatalf("create league: %v", err)
	}
	before, err := st.Referral().ReferralTotals(ctx, nil)
	if err != nil {
		t.Fatalf("ReferralTotals (before): %v", err)
	}
	fee := int64(250_000)
	if err := st.Referral().MirrorReferralAccrued(ctx, models.ReferralCredit{
		LeagueID: league.ID, RefereeUserID: referee, ReferrerUserID: referrer, AmountUSDT: 37_500, GrossFee: &fee, SplitBps: 1500,
	}); err != nil {
		t.Fatalf("MirrorReferralAccrued: %v", err)
	}

	after, err := st.Referral().ReferralTotals(ctx, nil)
	if err != nil {
		t.Fatalf("ReferralTotals (after): %v", err)
	}
	if got := after.TotalFeesGenerated - before.TotalFeesGenerated; got != fee {
		t.Errorf("TotalFeesGenerated delta = %d, want %d", got, fee)
	}
	if got := after.TotalPaidOutInSplits - before.TotalPaidOutInSplits; got != 37_500 {
		t.Errorf("TotalPaidOutInSplits delta = %d, want 37500", got)
	}
	if after.MissingFeeCount != before.MissingFeeCount {
		t.Errorf("MissingFeeCount moved %d -> %d: the credit reads as missing its fee", before.MissingFeeCount, after.MissingFeeCount)
	}
	rows, err := st.Referral().ListReferrerStats(ctx, nil)
	if err != nil {
		t.Fatalf("ListReferrerStats: %v", err)
	}
	row := findRow(t, rows, "merkle-referrer-"+sfx)
	if row.FeesGenerated != fee || row.FeesAssigned != 37_500 || row.RefereesCount != 1 {
		t.Errorf("stats = %+v, want 250000 generated, 37500 assigned, 1 referee", row)
	}
	credit, err := st.Referral().GetCredit(ctx, league.ID, referee)
	if err != nil {
		t.Fatalf("GetCredit: %v", err)
	}
	if credit.SplitBps != 1500 || credit.GrossFee == nil || *credit.GrossFee != fee {
		t.Errorf("credit = %+v, want split 1500 and gross fee 250000", credit)
	}
}
