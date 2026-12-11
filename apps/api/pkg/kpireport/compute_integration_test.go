package kpireport_test

import (
	"context"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/cloudflare"
	"github.com/League-fun/leaguefun/apps/api/pkg/kpireport"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
)

type visitsReaderStub struct {
	configured bool
	visits     cloudflare.Visits
	err        error
}

func (s visitsReaderStub) Configured() bool { return s.configured }

func (s visitsReaderStub) DailyVisits(context.Context, time.Time) (cloudflare.Visits, error) {
	return s.visits, s.err
}

func TestComputeDay(t *testing.T) {
	dsn := os.Getenv("TEST_MIRROR_DSN")
	if dsn == "" {
		t.Skip("set TEST_MIRROR_DSN to run the daily KPI computation test")
	}
	rootStore, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatal(err)
	}
	if sqlDB, err := rootStore.(interface{ Gorm() *gorm.DB }).Gorm().DB(); err == nil {
		t.Cleanup(func() { _ = sqlDB.Close() })
	}
	rootDB := rootStore.(interface{ Gorm() *gorm.DB }).Gorm()
	db := rootDB.Begin()
	if db.Error != nil {
		t.Fatal(db.Error)
	}
	t.Cleanup(func() { db.Rollback() })
	st := gormstore.NewStoreFromDB(db)

	day := time.Date(2001, 2, 3, 0, 0, 0, 0, time.UTC)
	baseDeployment := insertDeployment(t, db, uint8(chainidentity.FamilyEVM))
	solanaDeployment := insertDeployment(t, db, uint8(chainidentity.FamilySolana))
	users := insertComputeUsers(t, db, day)
	for _, userID := range users.synced() {
		if err := db.Create(&models.KPIWalletSync{UserID: userID, SyncedAt: day, Error: ""}).Error; err != nil {
			t.Fatal(err)
		}
	}
	setIndexedThrough(t, db, day.Add(25*time.Hour))

	freeBase := insertLeague(t, db, baseDeployment, 0, nil)
	freeSolana := insertLeague(t, db, solanaDeployment, 0, nil)
	paidBase := insertLeague(t, db, baseDeployment, 500, nil)
	cancelledAt := day.Add(12 * time.Hour)
	cancelledBase := insertLeague(t, db, baseDeployment, 500, &cancelledAt)

	insertParticipant(t, db, paidBase, users.both, day.Add(3*time.Hour))
	insertParticipant(t, db, cancelledBase, users.cancelled, day.Add(4*time.Hour))
	insertParticipant(t, db, freeBase, users.freeTwo, day.Add(5*time.Hour))
	insertParticipant(t, db, freeSolana, users.both, day.Add(6*time.Hour))
	insertParticipant(t, db, insertLeague(t, db, baseDeployment, 0, nil), users.freeThree, day.Add(-10*24*time.Hour))
	insertParticipant(t, db, insertLeague(t, db, solanaDeployment, 0, nil), users.freeFour, day.Add(-20*24*time.Hour))

	insertTransfer(t, db, uint8(chainidentity.FamilyEVM), users.both, "deposit", 1_000_000, day.Add(7*time.Hour))
	insertTransfer(t, db, uint8(chainidentity.FamilySolana), users.both, "deposit", 2_000_000, day.Add(8*time.Hour))
	insertTransfer(t, db, uint8(chainidentity.FamilyEVM), users.freeTwo, "withdrawal", 400_000, day.Add(9*time.Hour))
	insertProPurchase(t, db, solanaDeployment, users.pro, 900_000, day.Add(-10*24*time.Hour))
	if err := db.Create(&models.UserSeenDay{UserID: users.seen, Day: day}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.UserSeenDay{UserID: users.seen, Day: day.AddDate(0, 0, -29)}).Error; err != nil {
		t.Fatal(err)
	}

	referralDeployment := baseDeployment
	if err := st.Referral().MirrorReferralAccrued(context.Background(), models.ReferralCredit{
		LeagueID:       paidBase,
		RefereeUserID:  users.both,
		ReferrerUserID: users.referrer,
		AmountUSDT:     50_000,
		SplitBps:       0,
		DeploymentID:   &referralDeployment,
	}); err != nil {
		t.Fatalf("MirrorReferralAccrued: %v", err)
	}
	var storedCredit models.ReferralCredit
	if err := db.Where("league_id = ? AND referee_user_id = ?", paidBase, users.both).First(&storedCredit).Error; err != nil {
		t.Fatal(err)
	}
	sourceEvent := "repeat-payment:1"
	if err := db.Create(&models.ReferralCredit{
		LeagueID: paidBase, RefereeUserID: users.both, ReferrerUserID: users.referrer,
		AmountUSDT: 50_000, SplitBps: 1000, CreatedAt: storedCredit.CreatedAt.Add(time.Second),
		DeploymentID: &referralDeployment, SourceEvent: &sourceEvent,
	}).Error; err != nil {
		t.Fatal(err)
	}
	t.Run("referral amount units", func(t *testing.T) {
		if storedCredit.AmountUSDT != 50_000 {
			t.Fatalf("mirrored referral amount = %d, want 50000 atomic USDC", storedCredit.AmountUSDT)
		}
	})

	row, missing, err := kpireport.ComputeDay(context.Background(), db, day, visitsReaderStub{
		configured: true,
		err:        cloudflare.ErrNoData,
	})
	if err != nil {
		t.Fatalf("ComputeDay: %v", err)
	}

	t.Run("fee subtracts one referral credit per seat", func(t *testing.T) {
		assertSplit(t, row.ProtocolFeeRevenue, 200_000, 0, 200_000)
	})
	t.Run("cancelled league counts zero fee", func(t *testing.T) {
		assertSplit(t, row.PaidEntries, 2, 0, 2)
		assertSplit(t, row.ProtocolFeeRevenue, 200_000, 0, 200_000)
	})
	t.Run("user on both chains counts once in total DAU", func(t *testing.T) {
		assertSplit(t, row.TransactingDAU, 3, 1, 3)
	})
	t.Run("conversion", func(t *testing.T) {
		assertSplit(t, row.FreeToPaidConversionBps, 0, 0, 2_500)
	})
	t.Run("revenue per transacting user over 30 days", func(t *testing.T) {
		assertSplit(t, row.TransactingMAU, 4, 3, 6)
		assertSplit(t, row.RevenuePerTransactingUser, 50_000, 300_000, 183_333)
	})
	t.Run("seen-only user is active but not transacting", func(t *testing.T) {
		assertInt64(t, "ActiveDAU", row.ActiveDAU, 4)
		assertSplit(t, row.TransactingDAU, 3, 1, 3)
	})
	t.Run("active MAU is present with 30 days of seen data", func(t *testing.T) {
		if row.ActiveMAU != nil || missing["active_mau"] == "" {
			t.Fatalf("ActiveMAU = %v, missing = %#v; first seen day is partial", row.ActiveMAU, missing)
		}
	})
	t.Run("active metrics start after the partial first seen day", func(t *testing.T) {
		firstSeen := day.AddDate(0, 0, -29)
		before, beforeMissing, computeErr := kpireport.ComputeDay(context.Background(), db, firstSeen, visitsReaderStub{})
		if computeErr != nil {
			t.Fatal(computeErr)
		}
		if before.ActiveDAU != nil || beforeMissing["active_dau"] == "" {
			t.Fatalf("first-day ActiveDAU = %v, missing = %#v", before.ActiveDAU, beforeMissing)
		}
		after, afterMissing, computeErr := kpireport.ComputeDay(context.Background(), db, firstSeen.AddDate(0, 0, 1), visitsReaderStub{})
		if computeErr != nil {
			t.Fatal(computeErr)
		}
		if after.ActiveDAU == nil || afterMissing["active_dau"] != "" {
			t.Fatalf("next-day ActiveDAU = %v, missing = %#v", after.ActiveDAU, afterMissing)
		}
		if err := db.Create(&models.KPIWalletSync{UserID: users.referrer, SyncedAt: day, Error: ""}).Error; err != nil {
			t.Fatal(err)
		}
		setIndexedThrough(t, db, day.Add(49*time.Hour))
		fullWindow, fullWindowMissing, computeErr := kpireport.ComputeDay(context.Background(), db, day.AddDate(0, 0, 1), visitsReaderStub{})
		setIndexedThrough(t, db, day.Add(25*time.Hour))
		if computeErr != nil {
			t.Fatal(computeErr)
		}
		if fullWindow.ActiveMAU == nil || fullWindowMissing["active_mau"] != "" {
			t.Fatalf("30-full-day ActiveMAU = %v, missing = %#v", fullWindow.ActiveMAU, fullWindowMissing)
		}
	})
	t.Run("transfer and entry metrics", func(t *testing.T) {
		assertSplit(t, row.DepositCount, 1, 1, 2)
		assertSplit(t, row.DepositVolume, 1_000_000, 2_000_000, 3_000_000)
		assertSplit(t, row.WithdrawalCount, 1, 0, 1)
		assertSplit(t, row.WithdrawalVolume, 400_000, 0, 400_000)
		assertSplit(t, row.NetDeposits, 600_000, 2_000_000, 2_600_000)
		assertSplit(t, row.FreeEntries, 1, 1, 2)
	})
	t.Run("missing visits are named, not zero", func(t *testing.T) {
		if row.PageViews != nil || row.Visits != nil {
			t.Fatalf("visits = page views %v, visits %v; want missing", row.PageViews, row.Visits)
		}
		if missing["visits"] != kpireport.CloudflareNoDataReason {
			t.Fatalf("missing = %#v, want %q", missing, kpireport.CloudflareNoDataReason)
		}
	})

	t.Run("Cloudflare not configured", func(t *testing.T) {
		got, gotMissing, computeErr := kpireport.ComputeDay(context.Background(), db, day, visitsReaderStub{})
		if computeErr != nil {
			t.Fatal(computeErr)
		}
		if got.PageViews != nil || got.Visits != nil || gotMissing["visits"] != kpireport.CloudflareNotConfiguredReason {
			t.Fatalf("visits = %v, %v; missing = %#v", got.PageViews, got.Visits, gotMissing)
		}
	})

	t.Run("non-no-data visits error", func(t *testing.T) {
		got, gotMissing, computeErr := kpireport.ComputeDay(context.Background(), db, day, visitsReaderStub{
			configured: true,
			err:        fmt.Errorf("Cloudflare request failed"),
		})
		if computeErr != nil {
			t.Fatal(computeErr)
		}
		if got.PageViews != nil || got.Visits != nil || gotMissing["visits"] != "Cloudflare request failed" {
			t.Fatalf("visits = %v, %v; missing = %#v", got.PageViews, got.Visits, gotMissing)
		}
	})

	t.Run("zero ratio denominators are missing", func(t *testing.T) {
		emptyDay := day.AddDate(-10, 0, 0)
		setIndexedThrough(t, db, emptyDay.Add(25*time.Hour))
		got, gotMissing, computeErr := kpireport.ComputeDay(context.Background(), db, emptyDay, visitsReaderStub{})
		setIndexedThrough(t, db, day.Add(25*time.Hour))
		if computeErr != nil {
			t.Fatal(computeErr)
		}
		assertMissingSplit(t, "FreeToPaidConversionBps", got.FreeToPaidConversionBps)
		assertMissingSplit(t, "RevenuePerTransactingUser", got.RevenuePerTransactingUser)
		if gotMissing["free_to_paid_conversion_bps"] == "" || gotMissing["revenue_per_transacting_user"] == "" {
			t.Fatalf("missing = %#v, want reasons for zero ratio denominators", gotMissing)
		}
	})

	t.Run("absent cursor marks transfer-backed metrics missing", func(t *testing.T) {
		if err := db.Where("key = ?", "base:indexed_through").Delete(&models.KPICursor{}).Error; err != nil {
			t.Fatal(err)
		}
		got, gotMissing, computeErr := kpireport.ComputeDay(context.Background(), db, day, visitsReaderStub{})
		upsertCursor(t, db, "base:indexed_through", day.Add(25*time.Hour))
		if computeErr != nil {
			t.Fatal(computeErr)
		}
		if got.DepositCount.Total != nil || !strings.Contains(gotMissing["deposit_count"], "no indexed-through cursor") {
			t.Fatalf("deposit count = %v; missing = %#v", got.DepositCount.Total, gotMissing)
		}
	})

	t.Run("missing wallet sync row marks transfer-backed metrics missing", func(t *testing.T) {
		unsynced := models.UserID("did:privy:kpi-unsynced-" + uuid.NewString())
		insertUser(t, db, unsynced, day.Add(-time.Hour))
		got, gotMissing, computeErr := kpireport.ComputeDay(context.Background(), db, day, visitsReaderStub{})
		if computeErr != nil {
			t.Fatal(computeErr)
		}
		if got.TransactingDAU.Total != nil || got.DepositCount.Total != nil {
			t.Fatalf("incomplete wallet sync produced transacting/transfer values: %+v", got)
		}
		if gotMissing["transacting_dau"] == "" || gotMissing["deposit_count"] == "" {
			t.Fatalf("missing = %#v", gotMissing)
		}
		if err := db.Delete(&models.User{}, "privy_user_id = ?", unsynced).Error; err != nil {
			t.Fatal(err)
		}
	})

	t.Run("recent wallet sync error marks transfer-backed metrics missing", func(t *testing.T) {
		userID := models.UserID("did:privy:kpi-recent-sync-error-" + uuid.NewString())
		insertUser(t, db, userID, day.Add(-time.Hour))
		if err := db.Create(&models.KPIWalletSync{UserID: userID, SyncedAt: day, Error: "Privy failed"}).Error; err != nil {
			t.Fatal(err)
		}
		got, gotMissing, computeErr := kpireport.ComputeDay(context.Background(), db, day, visitsReaderStub{})
		if computeErr != nil {
			t.Fatal(computeErr)
		}
		if got.TransactingDAU.Total != nil || got.DepositCount.Total != nil {
			t.Fatalf("recent wallet sync error produced transacting/transfer values: %+v", got)
		}
		if gotMissing["transacting_dau"] == "" || gotMissing["deposit_count"] == "" {
			t.Fatalf("missing = %#v", gotMissing)
		}
		if err := db.Delete(&models.User{}, "privy_user_id = ?", userID).Error; err != nil {
			t.Fatal(err)
		}
	})

	t.Run("old wallet sync error is non-blocking", func(t *testing.T) {
		userID := models.UserID("did:privy:kpi-old-sync-error-" + uuid.NewString())
		insertUser(t, db, userID, day.Add(-8*24*time.Hour))
		if err := db.Create(&models.KPIWalletSync{UserID: userID, SyncedAt: day, Error: "Privy failed"}).Error; err != nil {
			t.Fatal(err)
		}
		got, gotMissing, computeErr := kpireport.ComputeDay(context.Background(), db, day, visitsReaderStub{})
		if computeErr != nil {
			t.Fatal(computeErr)
		}
		assertSplit(t, got.TransactingDAU, 3, 1, 3)
		assertSplit(t, got.DepositCount, 1, 1, 2)
		if gotMissing["wallet_sync_errors"] != "1" {
			t.Fatalf("missing = %#v, want wallet_sync_errors count 1", gotMissing)
		}
		if err := db.Delete(&models.User{}, "privy_user_id = ?", userID).Error; err != nil {
			t.Fatal(err)
		}
	})

	t.Run("slow chain cursor marks transfer-backed metrics missing", func(t *testing.T) {
		upsertCursor(t, db, "solana:indexed_through", day.Add(23*time.Hour))
		got, gotMissing, computeErr := kpireport.ComputeDay(context.Background(), db, day, visitsReaderStub{})
		if computeErr != nil {
			t.Fatal(computeErr)
		}
		if got.TransactingMAU.Base == nil || *got.TransactingMAU.Base != 4 || got.TransactingMAU.Solana != nil || got.TransactingMAU.Total != nil ||
			got.WithdrawalVolume.Base == nil || got.WithdrawalVolume.Solana != nil || got.WithdrawalVolume.Total != nil {
			t.Fatalf("incomplete cursor produced transacting/transfer values: %+v", got)
		}
		if gotMissing["transacting_mau"] == "" || gotMissing["withdrawal_volume"] == "" {
			t.Fatalf("missing = %#v", gotMissing)
		}
	})

	t.Run("Solana not configured leaves Base transfer totals complete", func(t *testing.T) {
		got, gotMissing, computeErr := kpireport.ComputeDayForChains(context.Background(), db, day, visitsReaderStub{}, false)
		if computeErr != nil {
			t.Fatal(computeErr)
		}
		if got.DepositCount.Base == nil || *got.DepositCount.Base != 1 || got.DepositCount.Solana != nil ||
			got.DepositCount.Total == nil || *got.DepositCount.Total != 1 {
			t.Fatalf("deposit count = %+v", got.DepositCount)
		}
		if gotMissing["deposit_count"] != kpireport.SolanaNotConfiguredReason {
			t.Fatalf("missing = %#v", gotMissing)
		}
	})
}

type computeUsers struct {
	both, cancelled, freeTwo, freeThree, freeFour models.UserID
	pro, seen, referrer                           models.UserID
}

func (u computeUsers) synced() []models.UserID {
	return []models.UserID{u.both, u.cancelled, u.freeTwo, u.freeThree, u.freeFour, u.pro, u.seen}
}

func insertComputeUsers(t *testing.T, db *gorm.DB, day time.Time) computeUsers {
	t.Helper()
	prefix := "did:privy:kpi-compute-" + uuid.NewString() + "-"
	users := computeUsers{
		both: prefix + "both", cancelled: prefix + "cancelled", freeTwo: prefix + "free-two",
		freeThree: prefix + "free-three", freeFour: prefix + "free-four", pro: prefix + "pro",
		seen: prefix + "seen", referrer: prefix + "referrer",
	}
	for _, userID := range users.synced() {
		createdAt := day.Add(-40 * 24 * time.Hour)
		if userID == users.seen {
			createdAt = day.Add(2 * time.Hour)
		}
		insertUser(t, db, userID, createdAt)
	}
	insertUser(t, db, users.referrer, day.Add(24*time.Hour))
	return users
}

func insertUser(t *testing.T, db *gorm.DB, userID models.UserID, createdAt time.Time) {
	t.Helper()
	username := "kpi-" + uuid.NewString()
	if err := db.Exec(`INSERT INTO users (privy_user_id, username, created_at, updated_at) VALUES (?, ?, ?, ?)`, userID, username, createdAt, createdAt).Error; err != nil {
		t.Fatal(err)
	}
}

func insertDeployment(t *testing.T, db *gorm.DB, family uint8) string {
	t.Helper()
	suffix := strings.ReplaceAll(uuid.NewString(), "-", "")
	id := "lfd1_" + suffix + suffix
	addressSize := 20
	var configuration []byte
	if family == uint8(chainidentity.FamilySolana) {
		addressSize = 32
		configuration = filledBytes(32, 3)
	}
	deployment := models.ChainDeployment{
		ID: id, Family: family, NetworkIdentity: filledBytes(32, family+3),
		ExecutionAddress: filledBytes(addressSize, family+7), ConfigurationAddress: configuration,
		RegistryKey: "kpi-" + uuid.NewString(), ManifestPath: "test/kpi.json", EvidenceKind: "intended",
	}
	if err := db.Create(&deployment).Error; err != nil {
		t.Fatal(err)
	}
	return id
}

func filledBytes(size int, value byte) []byte {
	result := make([]byte, size)
	for i := range result {
		result[i] = value
	}
	return result
}

func insertLeague(t *testing.T, db *gorm.DB, deployment string, entryFee uint, cancelledAt *time.Time) models.LeagueID {
	t.Helper()
	league := models.League{
		Name: "kpi-league-" + uuid.NewString(), EnrollmentStart: time.Date(2000, 1, 1, 0, 0, 0, 0, time.UTC),
		EnrollmentEnd: time.Date(2002, 1, 2, 0, 0, 0, 0, time.UTC), StartTime: time.Date(2002, 1, 2, 0, 0, 0, 0, time.UTC),
		EndTime: time.Date(2002, 1, 3, 0, 0, 0, 0, time.UTC), EntryFee: entryFee,
		SupportedCoins: pgarray.StringArray{"bitcoin"}, LeagueType: "scheduled", DeploymentID: deployment,
		CancelledAt: cancelledAt,
	}
	if err := db.Create(&league).Error; err != nil {
		t.Fatal(err)
	}
	return league.ID
}

func insertParticipant(t *testing.T, db *gorm.DB, leagueID models.LeagueID, userID models.UserID, joinedAt time.Time) {
	t.Helper()
	participant := models.LeagueParticipant{
		LeagueID: leagueID, UserID: userID, JoinedAt: joinedAt, Captain: "bitcoin",
		Players: pgarray.StringArray{"ethereum"}, WalletAddress: "wallet-" + uuid.NewString(), SwapEvents: "[]",
	}
	if err := db.Create(&participant).Error; err != nil {
		t.Fatal(err)
	}
}

func insertTransfer(t *testing.T, db *gorm.DB, family uint8, userID models.UserID, direction string, amount int64, blockTime time.Time) {
	t.Helper()
	suffix := uuid.NewString()
	transfer := models.KPITransfer{
		Family: family, TxID: "tx-" + suffix, Idx: 0, UserID: userID, Wallet: "wallet-" + suffix,
		Counterparty: "counterparty-" + suffix, Direction: direction, Amount: amount, BlockTime: blockTime,
	}
	if err := db.Create(&transfer).Error; err != nil {
		t.Fatal(err)
	}
}

func insertProPurchase(t *testing.T, db *gorm.DB, deployment string, userID models.UserID, amount int64, purchasedAt time.Time) {
	t.Helper()
	purchase := models.ProPurchase{
		DeploymentID: deployment, UserID: userID, WalletAddress: "wallet-" + uuid.NewString(),
		Amount: fmt.Sprint(amount), TxHash: "tx-" + uuid.NewString(), BlockNumber: 1, PurchasedAt: purchasedAt,
	}
	if err := db.Create(&purchase).Error; err != nil {
		t.Fatal(err)
	}
}

func setIndexedThrough(t *testing.T, db *gorm.DB, indexedThrough time.Time) {
	t.Helper()
	upsertCursor(t, db, "base:indexed_through", indexedThrough)
	upsertCursor(t, db, "solana:indexed_through", indexedThrough)
}

func upsertCursor(t *testing.T, db *gorm.DB, key string, indexedThrough time.Time) {
	t.Helper()
	row := models.KPICursor{Key: key, Value: indexedThrough.UTC().Format(time.RFC3339), UpdatedAt: indexedThrough}
	if err := db.Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "key"}},
		DoUpdates: clause.AssignmentColumns([]string{"value", "updated_at"}),
	}).Create(&row).Error; err != nil {
		t.Fatal(err)
	}
}

func assertSplit(t *testing.T, got kpireport.Split, base, solana, total int64) {
	t.Helper()
	assertInt64(t, "Base", got.Base, base)
	assertInt64(t, "Solana", got.Solana, solana)
	assertInt64(t, "Total", got.Total, total)
}

func assertMissingSplit(t *testing.T, name string, got kpireport.Split) {
	t.Helper()
	if got.Base != nil || got.Solana != nil || got.Total != nil {
		t.Fatalf("%s = %+v, want all values missing", name, got)
	}
}

func assertInt64(t *testing.T, name string, got *int64, want int64) {
	t.Helper()
	if got == nil || *got != want {
		t.Fatalf("%s = %v, want %d", name, got, want)
	}
}

var _ kpireport.VisitsReader = visitsReaderStub{}
