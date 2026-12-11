package gormstore_test

import (
	"context"
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

// TestSnapshotGlobalRanks_Integration exercises the load-bearing half of the
// rank-change arrow (issue #61 C1) against a REAL Postgres.
//
// It exists because nothing else could reach it. The handler test drives
// `rankChange` with a fake `ListRankedGlobal`, and every scheduler/handler fake
// stubs `SnapshotGlobalRanks` as unused — so a flipped ORDER BY, a guard that
// never fires, or a COALESCE that stopped treating a never-snapshotted table
// as stale would all ship green, as either "every arrow flat" or as movement
// that never happened. Invariant 7: the test that would have caught it.
//
// Skipped unless TEST_RANK_DSN (or TEST_WALLET_DSN, which ci-local already
// sets) points at a migrated database. Self-contained: every row it touches
// carries a run-scoped prefix and is deleted at the end, so it is safe against
// a shared database.
func TestSnapshotGlobalRanks_Integration(t *testing.T) {
	dsn := os.Getenv("TEST_RANK_DSN")
	if dsn == "" {
		dsn = os.Getenv("TEST_WALLET_DSN")
	}
	if dsn == "" {
		t.Skip("set TEST_RANK_DSN or TEST_WALLET_DSN to run the rank-snapshot store test")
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

	prefix := fmt.Sprintf("did:privy:ranksnap-%d", time.Now().UnixNano())
	id := func(n int) models.UserID { return models.UserID(fmt.Sprintf("%s-%d", prefix, n)) }
	t.Cleanup(func() {
		db.Exec("DELETE FROM users WHERE privy_user_id LIKE ?", prefix+"%")
	})

	// Three users with distinct XP, so their relative order is unambiguous.
	// XP is deliberately far above anything a shared database is likely to
	// hold, so these three occupy the top of the global ordering and their
	// ranks relative to one another are stable regardless of other rows.
	for i, xp := range []float64{9_000_003, 9_000_002, 9_000_001} {
		if err := db.Exec(
			`INSERT INTO users (privy_user_id, username, pfp_index, xp, created_at, updated_at)
			 VALUES (?, ?, 0, ?, NOW(), NOW())`,
			id(i), fmt.Sprintf("ranksnap%d", i), xp,
		).Error; err != nil {
			t.Fatalf("seed %d: %v", i, err)
		}
	}

	now := time.Now()

	// 1. A table whose newest snapshot is older than the period (or which has
	//    none at all) is stale, so the first run writes EVERY row.
	written, err := st.User().SnapshotGlobalRanks(ctx, now, 24*time.Hour)
	if err != nil {
		t.Fatalf("first run: %v", err)
	}
	if written == 0 {
		t.Fatal("first run wrote 0 rows; a never-snapshotted table must read as stale")
	}

	// 2. Immediately again: too early, nothing written. Without this guard the
	//    hourly ticker would redefine "yesterday" as "an hour ago".
	again, err := st.User().SnapshotGlobalRanks(ctx, now, 24*time.Hour)
	if err != nil {
		t.Fatalf("second run: %v", err)
	}
	if again != 0 {
		t.Fatalf("second run wrote %d rows, want 0 (guard did not fire)", again)
	}

	// 3. The captured ranks must match the ordering the ARROW subtracts
	//    against — ListRankedGlobal's (xp DESC, privy_user_id ASC). Two
	//    different sort orders would manufacture movement out of a tiebreak.
	var seeded []struct {
		PrivyUserID        models.UserID
		PreviousGlobalRank *int
	}
	if err := db.Raw(
		`SELECT privy_user_id, previous_global_rank FROM users
		 WHERE privy_user_id LIKE ? ORDER BY xp DESC, privy_user_id ASC`, prefix+"%",
	).Scan(&seeded).Error; err != nil {
		t.Fatalf("read back: %v", err)
	}
	if len(seeded) != 3 {
		t.Fatalf("read back %d rows, want 3", len(seeded))
	}
	for i := 1; i < len(seeded); i++ {
		if seeded[i].PreviousGlobalRank == nil || seeded[i-1].PreviousGlobalRank == nil {
			t.Fatalf("row %d has a NULL rank after a snapshot", i)
		}
		if *seeded[i].PreviousGlobalRank <= *seeded[i-1].PreviousGlobalRank {
			t.Fatalf("ranks not ascending with the leaderboard order: %d then %d",
				*seeded[i-1].PreviousGlobalRank, *seeded[i].PreviousGlobalRank)
		}
	}

	// 4. A user created AFTER the run has no measured movement. This is the
	//    property the whole feature rests on: null is not zero, and the UI
	//    must draw nothing rather than a flat arrow.
	late := models.UserID(prefix + "-late")
	if err := db.Exec(
		`INSERT INTO users (privy_user_id, username, pfp_index, xp, created_at, updated_at)
		 VALUES (?, 'ranksnaplate', 0, 9000000, NOW(), NOW())`, late,
	).Error; err != nil {
		t.Fatalf("seed late user: %v", err)
	}
	var lateRank *int
	if err := db.Raw(
		`SELECT previous_global_rank FROM users WHERE privy_user_id = ?`, late,
	).Scan(&lateRank).Error; err != nil {
		t.Fatalf("read late user: %v", err)
	}
	if lateRank != nil {
		t.Fatalf("late user has rank %d, want NULL (movement is unknown, not zero)", *lateRank)
	}
}
