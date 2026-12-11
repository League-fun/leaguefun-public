package main

import (
	"context"
	"fmt"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// pendingLeagueCodes numbers the entry codes within one cloned database.
var pendingLeagueCodes atomic.Int32

func createBasePendingLeague(t *testing.T, st store.Store) models.PendingLeague {
	t.Helper()
	now := time.Now()
	code := fmt.Sprintf("RSGN%02d", pendingLeagueCodes.Add(1)%100)
	deployment := reviewedLocalDeployment
	row, err := st.PendingLeague().Create(context.Background(), models.PendingLeague{
		Name: "pending-resign-" + uuid.NewString()[:8], EnrollmentStart: now, EnrollmentEnd: now.Add(time.Hour),
		StartTime: now.Add(time.Hour), EndTime: now.Add(2 * time.Hour), EntryFee: 500,
		SupportedCoins: []string{"bitcoin"}, LeagueType: "custom", EntryCode: &code, DeploymentID: &deployment,
	})
	if err != nil {
		t.Fatal(err)
	}
	return row
}

func pendingLeagueExists(t *testing.T, db *gorm.DB, id models.LeagueID) bool {
	t.Helper()
	var n int64
	if err := db.Model(&models.PendingLeague{}).Where("id = ?", id).Count(&n).Error; err != nil {
		t.Fatal(err)
	}
	return n == 1
}

// A creator asks to create a Base league, leaves, and comes back after the
// cleanup window. The replay signs a fresh create voucher for the stored
// pending league. A cleanup pass then runs before the transaction is sent.
// The pending league must survive it, or LeagueCreated finds nothing to
// promote. A pending league whose voucher was not re-signed is still deleted.
func TestPendingLeagueCleanupKeepsALeagueWhoseVoucherWasReSigned_Integration(t *testing.T) {
	st, db := cloneScheduleDatabase(t, "pending_league_resign_")
	ctx := context.Background()
	resigned, stale := createBasePendingLeague(t, st), createBasePendingLeague(t, st)
	firstIntent := time.Now().Add(-30 * time.Minute).UTC().Truncate(time.Microsecond)
	if err := db.Exec("UPDATE pending_leagues SET created_at = ?, voucher_signed_at = ?", firstIntent, firstIntent).Error; err != nil {
		t.Fatal(err)
	}

	if found, err := st.PendingLeague().MarkVoucherSigned(ctx, resigned.ID); err != nil || !found {
		t.Fatalf("MarkVoucherSigned = %t %v, want the pending league stamped", found, err)
	}
	if _, err := st.PendingLeague().DeleteStaleBefore(ctx, pendingCleanupCutoff(time.Now(), 5*time.Minute)); err != nil {
		t.Fatal(err)
	}
	if pendingLeagueExists(t, db, stale.ID) {
		t.Fatal("the stale pending league survived the cleanup")
	}
	kept, err := st.PendingLeague().GetByID(ctx, resigned.ID)
	if err != nil {
		t.Fatalf("the re-signed pending league is gone: %v", err)
	}
	if !kept.CreatedAt.Equal(firstIntent) {
		t.Fatalf("created_at = %s, want the first request %s", kept.CreatedAt, firstIntent)
	}
	if found, err := st.PendingLeague().MarkVoucherSigned(ctx, stale.ID); err != nil || found {
		t.Fatalf("MarkVoucherSigned on a deleted league = %t %v, want not found", found, err)
	}
}
