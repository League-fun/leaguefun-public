package gormstore_test

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
)

func TestRecordSeenDayIgnoresDuplicates(t *testing.T) {
	dsn := os.Getenv("TEST_MIRROR_DSN")
	if dsn == "" {
		t.Skip("set TEST_MIRROR_DSN to run the seen-day store test")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatal(err)
	}
	if sqlDB, err := st.(interface{ Gorm() *gorm.DB }).Gorm().DB(); err == nil {
		t.Cleanup(func() { _ = sqlDB.Close() })
	}
	db := st.(interface{ Gorm() *gorm.DB }).Gorm()
	seen := st.(store.SeenStore).Seen()
	userID := models.UserID("did:privy:seen-" + uuid.NewString())
	day := time.Date(2026, 11, 12, 0, 0, 0, 0, time.UTC)
	t.Cleanup(func() {
		db.Exec("DELETE FROM user_seen_days WHERE user_id = ?", userID)
		db.Exec("DELETE FROM users WHERE privy_user_id = ?", userID)
	})
	if err := db.Create(&models.User{PrivyUserID: userID, Username: "seen-" + uuid.NewString()}).Error; err != nil {
		t.Fatal(err)
	}

	for range 2 {
		registered, err := seen.RecordSeenDay(context.Background(), userID, day)
		if err != nil {
			t.Fatal(err)
		}
		if !registered {
			t.Fatal("registered user was not recognized")
		}
	}

	var count int64
	if err := db.Model(&models.UserSeenDay{}).Where("user_id = ? AND day = ?", userID, day).Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatalf("seen rows = %d, want 1", count)
	}
}

func TestRecordSeenDayIgnoresUnregisteredUser(t *testing.T) {
	dsn := os.Getenv("TEST_MIRROR_DSN")
	if dsn == "" {
		t.Skip("set TEST_MIRROR_DSN to run the seen-day store test")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatal(err)
	}
	db := st.(interface{ Gorm() *gorm.DB }).Gorm()
	if sqlDB, dbErr := db.DB(); dbErr == nil {
		t.Cleanup(func() { _ = sqlDB.Close() })
	}
	userID := models.UserID("did:privy:unregistered-" + uuid.NewString())
	registered, err := st.(store.SeenStore).Seen().RecordSeenDay(t.Context(), userID, time.Now().UTC())
	if err != nil {
		t.Fatal(err)
	}
	if registered {
		t.Fatal("unregistered user was reported as registered")
	}
	var count int64
	if err := db.Model(&models.UserSeenDay{}).Where("user_id = ?", userID).Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatalf("seen rows = %d, want 0", count)
	}
}
