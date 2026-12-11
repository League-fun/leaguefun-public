package gormstore_test

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

// TestTelegramChat_Integration exercises gormTelegramRepo's raw-SQL ordering
// guard against a REAL Postgres — the WHERE clause inside an ON CONFLICT DO
// UPDATE is exactly the kind of thing a fake store cannot verify, since a
// fake has no SQL to get subtly wrong. Skipped unless TEST_TELEGRAM_DSN
// points at a database `migrate` has already run against — so it does NOT
// run under a bare `go test ./...`, but it DOES run as part of the signoff
// pipeline: dev/ci-local.sh's "store integration tests against the migrated
// DB" step sets TEST_TELEGRAM_DSN (alongside TEST_WALLET_DSN /
// TEST_MIRROR_DSN / TEST_ADMIN_DSN) to the same throwaway, already-migrated
// database the schema-drift check just used. A test skipped everywhere is a
// test nobody runs.
//
// Self-contained: uses a run-scoped chat_id derived from the current time so
// repeated runs against a shared/persistent database never collide, and
// deletes its own rows on the way out.
func TestTelegramChat_Integration(t *testing.T) {
	dsn := os.Getenv("TEST_TELEGRAM_DSN")
	if dsn == "" {
		t.Skip("set TEST_TELEGRAM_DSN to run the telegram store integration test")
	}

	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	rawDB, err := gorm.Open(postgres.Open(dsn), &gorm.Config{})
	if err != nil {
		t.Fatalf("gorm.Open (raw): %v", err)
	}

	ctx := context.Background()
	// Negative, like a real Telegram group id, and run-scoped so parallel /
	// repeated runs never collide.
	chatID := -(time.Now().UnixNano() % 1_000_000_000_000)
	t.Cleanup(func() {
		rawDB.Exec("DELETE FROM telegram_chats WHERE chat_id = ?", chatID)
	})

	base := time.Now().Truncate(time.Second)

	t.Run("first insert always applies", func(t *testing.T) {
		if err := st.Telegram().UpsertChat(ctx, chatID, "group", "Original Title", base); err != nil {
			t.Fatalf("UpsertChat: %v", err)
		}
		chats, err := st.Telegram().ListActiveChats(ctx)
		if err != nil {
			t.Fatalf("ListActiveChats: %v", err)
		}
		if !containsChat(chats, chatID, "Original Title") {
			t.Fatalf("chat %d not found with title %q after first insert: %+v", chatID, "Original Title", chats)
		}
	})

	t.Run("a newer event overwrites", func(t *testing.T) {
		newer := base.Add(1 * time.Minute)
		if err := st.Telegram().UpsertChat(ctx, chatID, "supergroup", "Renamed", newer); err != nil {
			t.Fatalf("UpsertChat (newer): %v", err)
		}
		chats, err := st.Telegram().ListActiveChats(ctx)
		if err != nil {
			t.Fatalf("ListActiveChats: %v", err)
		}
		if !containsChat(chats, chatID, "Renamed") {
			t.Fatalf("newer event did not apply: %+v", chats)
		}
	})

	t.Run("an older event is silently ignored — the ordering guard", func(t *testing.T) {
		older := base.Add(-1 * time.Hour)
		if err := st.Telegram().UpsertChat(ctx, chatID, "group", "Stale Out-Of-Order Title", older); err != nil {
			t.Fatalf("UpsertChat (older): %v", err)
		}
		chats, err := st.Telegram().ListActiveChats(ctx)
		if err != nil {
			t.Fatalf("ListActiveChats: %v", err)
		}
		if containsChat(chats, chatID, "Stale Out-Of-Order Title") {
			t.Fatalf("a stale, out-of-order event was applied — ordering guard failed: %+v", chats)
		}
		if !containsChat(chats, chatID, "Renamed") {
			t.Fatalf("the older event incorrectly clobbered the newer state: %+v", chats)
		}
	})

	t.Run("RemoveChat with a stale event does not delete", func(t *testing.T) {
		older := base.Add(-1 * time.Hour)
		if err := st.Telegram().RemoveChat(ctx, chatID, older); err != nil {
			t.Fatalf("RemoveChat (stale): %v", err)
		}
		chats, err := st.Telegram().ListActiveChats(ctx)
		if err != nil {
			t.Fatalf("ListActiveChats: %v", err)
		}
		if !containsChat(chats, chatID, "Renamed") {
			t.Fatalf("a stale kicked event deleted a chat that, per the newer stored event, is still active: %+v", chats)
		}
	})

	t.Run("RemoveChat with a fresh event deletes", func(t *testing.T) {
		fresh := base.Add(1 * time.Hour)
		if err := st.Telegram().RemoveChat(ctx, chatID, fresh); err != nil {
			t.Fatalf("RemoveChat (fresh): %v", err)
		}
		chats, err := st.Telegram().ListActiveChats(ctx)
		if err != nil {
			t.Fatalf("ListActiveChats: %v", err)
		}
		if containsChat(chats, chatID, "Renamed") {
			t.Fatalf("a fresh kicked event failed to delete the chat: %+v", chats)
		}
	})
}

func containsChat(chats []models.TelegramChat, chatID int64, title string) bool {
	for _, c := range chats {
		if c.ChatID == chatID && c.Title == title {
			return true
		}
	}
	return false
}
