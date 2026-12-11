package gormstore_test

import (
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"os"
	"reflect"
	"testing"
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
)

// The reporter tables preserve each storage type and reject a duplicate
// transfer without changing the first row. Uses TEST_MIRROR_DSN.
func TestKPITablesRoundTrip(t *testing.T) {
	dsn := os.Getenv("TEST_MIRROR_DSN")
	if dsn == "" {
		t.Skip("set TEST_MIRROR_DSN (a cmd/migrate-migrated Postgres) to run the KPI table test")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatal(err)
	}
	if sqlDB, err := st.(interface{ Gorm() *gorm.DB }).Gorm().DB(); err == nil {
		t.Cleanup(func() { _ = sqlDB.Close() })
	}
	db := st.(interface{ Gorm() *gorm.DB }).Gorm().Begin()
	if db.Error != nil {
		t.Fatal(db.Error)
	}
	t.Cleanup(func() { db.Rollback() })

	id := uuid.New()
	suffix := id.String()
	userID := models.UserID("did:privy:kpi-" + suffix)
	day := time.Date(3000+int(binary.BigEndian.Uint32(id[:4])%7000), time.Month(id[4]%12+1), int(id[5]%20+1), 0, 0, 0, 0, time.UTC)
	now := time.Date(2026, 11, 12, 7, 30, 0, 0, time.UTC)
	walletAddress := "0x" + hex.EncodeToString(append([]byte{1, 2, 3, 4}, id[:]...))
	counterpartyAddress := "0x" + hex.EncodeToString(append([]byte{5, 6, 7, 8}, id[:]...))
	cursorKey := "test:base:block:" + suffix
	rows := []any{
		&models.UserSeenDay{UserID: userID, Day: day},
		&models.KPIWallet{UserID: userID, Family: 1, Address: walletAddress, SyncedAt: now},
		&models.KPIWalletSync{UserID: userID, SyncedAt: now, Error: ""},
		&models.KPITransfer{
			Family: 1, TxID: "tx-" + suffix, Idx: 2, UserID: userID,
			Wallet: walletAddress, Counterparty: counterpartyAddress,
			Direction: "deposit", Amount: 12_345_678, BlockTime: now,
		},
		&models.KPICursor{Key: cursorKey, Value: "123456", UpdatedAt: now},
		&models.KPIDay{Day: day, Row: `{"signups":{"total":3}}`, Missing: `{}`, ComputedAt: now},
	}
	for _, row := range rows {
		if err := db.Create(row).Error; err != nil {
			t.Fatalf("insert %T: %v", row, err)
		}
	}

	var seen models.UserSeenDay
	if err := db.First(&seen, "user_id = ? AND day = ?", userID, day).Error; err != nil {
		t.Fatal(err)
	}
	if seen.UserID != userID || !seen.Day.Equal(day) {
		t.Fatalf("seen day = %+v", seen)
	}

	var wallet models.KPIWallet
	if err := db.First(&wallet, "family = ? AND address = ?", 1, walletAddress).Error; err != nil {
		t.Fatal(err)
	}
	if wallet.UserID != userID || !wallet.SyncedAt.Equal(now) {
		t.Fatalf("wallet = %+v", wallet)
	}

	var syncRow models.KPIWalletSync
	if err := db.First(&syncRow, "user_id = ?", userID).Error; err != nil {
		t.Fatal(err)
	}
	if !syncRow.SyncedAt.Equal(now) || syncRow.Error != "" {
		t.Fatalf("wallet sync = %+v", syncRow)
	}

	var transfer models.KPITransfer
	if err := db.First(&transfer, "family = ? AND tx_id = ? AND idx = ? AND wallet = ?", 1, "tx-"+suffix, 2, walletAddress).Error; err != nil {
		t.Fatal(err)
	}
	if transfer.UserID != userID || transfer.Direction != "deposit" || transfer.Amount != 12_345_678 || !transfer.BlockTime.Equal(now) {
		t.Fatalf("transfer = %+v", transfer)
	}

	var cursor models.KPICursor
	if err := db.First(&cursor, "key = ?", cursorKey).Error; err != nil {
		t.Fatal(err)
	}
	if cursor.Value != "123456" || !cursor.UpdatedAt.Equal(now) {
		t.Fatalf("cursor = %+v", cursor)
	}

	var reportDay models.KPIDay
	if err := db.First(&reportDay, "day = ?", day).Error; err != nil {
		t.Fatal(err)
	}
	if !reportDay.ComputedAt.Equal(now) {
		t.Fatalf("KPI day = %+v", reportDay)
	}
	assertJSONEqual(t, reportDay.Row, `{"signups":{"total":3}}`)
	assertJSONEqual(t, reportDay.Missing, `{}`)

	duplicate := models.KPITransfer{
		Family: 1, TxID: "tx-" + suffix, Idx: 2, UserID: userID,
		Wallet: walletAddress, Counterparty: counterpartyAddress, Direction: "deposit",
		Amount: 1, BlockTime: now,
	}
	result := db.Clauses(clause.OnConflict{DoNothing: true}).Create(&duplicate)
	if result.Error != nil {
		t.Fatal(result.Error)
	}
	if result.RowsAffected != 0 {
		t.Fatalf("duplicate insert affected %d rows, want 0", result.RowsAffected)
	}
	if err := db.First(&transfer, "family = ? AND tx_id = ? AND idx = ? AND wallet = ?", 1, "tx-"+suffix, 2, walletAddress).Error; err != nil {
		t.Fatal(err)
	}
	if transfer.Amount != 12_345_678 || transfer.Counterparty != counterpartyAddress {
		t.Fatalf("duplicate changed transfer: %+v", transfer)
	}
}

func assertJSONEqual(t *testing.T, got, want string) {
	t.Helper()
	var gotValue, wantValue any
	if err := json.Unmarshal([]byte(got), &gotValue); err != nil {
		t.Fatalf("decode stored JSON %q: %v", got, err)
	}
	if err := json.Unmarshal([]byte(want), &wantValue); err != nil {
		t.Fatalf("decode expected JSON %q: %v", want, err)
	}
	if !reflect.DeepEqual(gotValue, wantValue) {
		t.Fatalf("stored JSON = %s, want %s", got, want)
	}
}
