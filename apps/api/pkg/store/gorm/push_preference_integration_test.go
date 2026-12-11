package gormstore_test

import (
	"context"
	"os"
	"testing"

	"github.com/google/uuid"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
)

// An opt-out persists on the first write and on a later one. Skipped unless
// TEST_PUSH_DSN points at a database migrated by cmd/migrate.
func TestSetPreference_FalsePersists_Integration(t *testing.T) {
	dsn := os.Getenv("TEST_PUSH_DSN")
	if dsn == "" {
		t.Skip("set TEST_PUSH_DSN (a cmd/migrate-migrated Postgres) to run the push preference test")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	db, err := gorm.Open(postgres.Open(dsn), &gorm.Config{})
	if err != nil {
		t.Fatalf("gorm.Open: %v", err)
	}
	ctx := context.Background()
	did := "did:privy:push-pref-" + uuid.NewString()[:8]
	if err := db.Create(&models.User{PrivyUserID: did, Username: did}).Error; err != nil {
		t.Fatalf("create user: %v", err)
	}
	t.Cleanup(func() { db.Delete(&models.User{}, "privy_user_id = ?", did) })

	typ := models.NotifLeagueCompleted
	read := func() bool {
		t.Helper()
		prefs, err := st.Push().ListPreferences(ctx, did)
		if err != nil || len(prefs) != 1 {
			t.Fatalf("ListPreferences = %+v, %v; want one row", prefs, err)
		}
		return prefs[0].PushEnabled
	}

	if err := st.Push().SetPreference(ctx, did, typ, false); err != nil {
		t.Fatalf("insert false: %v", err)
	}
	if read() {
		t.Fatal("insert of false stored true")
	}
	if err := st.Push().SetPreference(ctx, did, typ, true); err != nil {
		t.Fatalf("update true: %v", err)
	}
	if !read() {
		t.Fatal("update to true stored false")
	}
	if err := st.Push().SetPreference(ctx, did, typ, false); err != nil {
		t.Fatalf("update false: %v", err)
	}
	if read() {
		t.Fatal("update to false stored true")
	}
}
