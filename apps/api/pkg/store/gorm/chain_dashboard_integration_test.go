package gormstore

import (
	"context"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

func TestSnapshotReadsTypedOpenFailuresAndTrailingSevenDayWindow(t *testing.T) {
	store, db := scheduleStore(t)
	job := newJob(t, store, db)
	job.Enabled = false
	job.OneShot = true
	job.SponsorAmountCents = 100
	if err := db.Save(job).Error; err != nil {
		t.Fatal(err)
	}
	// ListOneShotDue windows retries against the database's now(), so the
	// fixture times must be relative to the real clock.
	now := time.Now().UTC().Truncate(time.Second)
	fire := models.ScheduledJobFire{JobID: job.ID, FireAt: now.Add(-time.Hour), Status: models.FireFailed}
	if err := db.Create(&fire).Error; err != nil {
		t.Fatal(err)
	}
	inside := models.ScheduledJobFire{JobID: job.ID, FireAt: now.Add(-2 * time.Hour), Status: models.FireMinted, UpdatedAt: now.Add(-7*24*time.Hour + time.Minute)}
	outside := models.ScheduledJobFire{JobID: job.ID, FireAt: now.Add(-3 * time.Hour), Status: models.FireMinted, UpdatedAt: now.Add(-7*24*time.Hour - time.Minute)}
	if err := db.Create(&inside).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&outside).Error; err != nil {
		t.Fatal(err)
	}
	dashboard := NewStoreFromDB(db).(*gormStore)
	snapshot, err := dashboard.Snapshot(context.Background(), reviewedLocalDeployment, now)
	if err != nil {
		t.Fatalf("Snapshot: %v", err)
	}
	if len(snapshot.OpenFailures) != 1 || snapshot.OpenFailures[0].ID != fire.ID {
		t.Fatalf("open failures = %+v", snapshot.OpenFailures)
	}
	if snapshot.OperationCount != 1 {
		t.Fatalf("operation count = %d", snapshot.OperationCount)
	}
}
