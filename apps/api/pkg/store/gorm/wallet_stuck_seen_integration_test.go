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

// A non-zero seenSince drops a no_embedded_wallet user with no seen day on or
// after it, and keeps every other bucket (docs/DECISIONS.md, 2026-11-23).
func TestCountUnresolvedWalletsByBucketSeenSince(t *testing.T) {
	dsn := os.Getenv("TEST_WALLET_DSN")
	if dsn == "" {
		t.Skip("set TEST_WALLET_DSN to run the stuck-wallet seen-since store test")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatal(err)
	}
	db := st.(interface{ Gorm() *gorm.DB }).Gorm()
	if sqlDB, err := db.DB(); err == nil {
		t.Cleanup(func() { _ = sqlDB.Close() })
	}
	ctx := context.Background()

	// An attempt count no other row holds keeps the counts to this test's users.
	attempts := 900000 + int(time.Now().UnixNano()%90000)
	now := time.Now().UTC()
	noWallet, httpErr := "no_embedded_wallet", "privy_http_error"
	users := []struct {
		name   string
		bucket string
		seen   *time.Time
	}{
		{"seen", noWallet, &now},
		{"dormant", noWallet, ptrTime(now.AddDate(0, 0, -30))},
		{"never-seen", noWallet, nil},
		{"http", httpErr, nil},
	}
	var ids []models.UserID
	t.Cleanup(func() {
		db.Exec("DELETE FROM user_seen_days WHERE user_id IN ?", ids)
		db.Exec("DELETE FROM users WHERE privy_user_id IN ?", ids)
	})
	for _, u := range users {
		id := models.UserID("did:privy:stuck-" + u.name + "-" + uuid.NewString())
		ids = append(ids, id)
		if err := db.Create(&models.User{PrivyUserID: id, Username: "stuck-" + uuid.NewString()}).Error; err != nil {
			t.Fatal(err)
		}
		if err := db.Exec("UPDATE users SET wallet_resolution_attempts = ?, wallet_resolution_last_error = ? WHERE privy_user_id = ?",
			attempts, u.bucket, id).Error; err != nil {
			t.Fatal(err)
		}
		if u.seen != nil {
			if err := db.Exec("INSERT INTO user_seen_days (user_id, day) VALUES (?, ?::date)", id, u.seen.Format("2006-01-02")).Error; err != nil {
				t.Fatal(err)
			}
		}
	}

	all, err := st.User().CountUnresolvedWalletsByBucket(ctx, attempts, time.Time{})
	if err != nil {
		t.Fatal(err)
	}
	if all[noWallet] != 3 || all[httpErr] != 1 {
		t.Errorf("zero seenSince = %v, want no_embedded_wallet=3 privy_http_error=1", all)
	}

	recent, err := st.User().CountUnresolvedWalletsByBucket(ctx, attempts, now.AddDate(0, 0, -7))
	if err != nil {
		t.Fatal(err)
	}
	if recent[noWallet] != 1 || recent[httpErr] != 1 {
		t.Errorf("seenSince 7 days ago = %v, want no_embedded_wallet=1 (the seen user) privy_http_error=1", recent)
	}
}

func ptrTime(t time.Time) *time.Time { return &t }
