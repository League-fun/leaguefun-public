package gormstore

import (
	"context"
	"math/big"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/google/uuid"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

// A test skipped everywhere is a test nobody runs: dev/ci-local.sh sets this DSN
// to the throwaway database the schema-drift step just migrated.
func scheduleStore(t *testing.T) (store.Store, *gorm.DB) {
	t.Helper()
	dsn := os.Getenv("TEST_SCHEDULE_DSN")
	if dsn == "" {
		t.Skip("TEST_SCHEDULE_DSN not set")
	}
	s, err := NewStore(dsn)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	db, err := gorm.Open(postgres.Open(dsn), &gorm.Config{})
	if err != nil {
		t.Fatalf("gorm.Open: %v", err)
	}
	return s, db
}

func newJob(t *testing.T, s store.Store, db *gorm.DB) *models.ScheduledJob {
	t.Helper()
	anchor := time.Date(2026, 9, 1, 0, 0, 0, 0, time.UTC)
	interval := int64(24 * time.Hour)
	job := &models.ScheduledJob{
		DisplayName:          "job-" + uuid.NewString()[:8],
		Enabled:              true,
		Kind:                 models.KindInterval,
		AnchorAt:             &anchor,
		IntervalNs:           &interval,
		WaveKey:              "test",
		WaveWindowNs:         int64(24 * time.Hour),
		NextIndex:            1,
		EnrollmentDurationNs: int64(12 * time.Hour),
		LeagueDurationNs:     int64(24 * time.Hour),
		RoundDurationNs:      int64(4 * time.Hour),
		DeploymentID:         reviewedLocalDeployment,
	}
	if err := s.ScheduledJob().UpsertByName(context.Background(), job); err != nil {
		t.Fatalf("UpsertByName: %v", err)
	}
	t.Cleanup(func() {
		db.Exec("DELETE FROM scheduled_job_fires WHERE job_id = ?", job.ID)
		db.Exec("DELETE FROM scheduled_jobs WHERE id = ?", job.ID)
	})
	return job
}

func TestClaimFire_IsExactlyOnceUnderConcurrency(t *testing.T) {
	s, db := scheduleStore(t)
	job := newJob(t, s, db)
	fire := time.Date(2026, 9, 10, 0, 0, 0, 0, time.UTC)

	var wg sync.WaitGroup
	won := make([]bool, 8)
	for i := range won {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			row, _, _, err := s.ScheduledJob().ClaimFire(
				context.Background(), job.ID, nil, fire, models.FireClaimed, "")
			if err != nil {
				t.Errorf("goroutine %d: %v", i, err)
				return
			}
			won[i] = row != nil
		}(i)
	}
	wg.Wait()

	n := 0
	for _, ok := range won {
		if ok {
			n++
		}
	}
	if n != 1 {
		t.Fatalf("%d goroutines claimed the fire, want exactly 1", n)
	}

	var fires int64
	db.Model(&models.ScheduledJobFire{}).Where("job_id = ?", job.ID).Count(&fires)
	if fires != 1 {
		t.Fatalf("%d fire rows written, want 1", fires)
	}
}

// The claim and the fire row are one transaction. A crash between two separate
// writes would advance the cursor and burn the index with no record at all, in
// the one table whose purpose is to record every decision.
func TestClaimFire_WritesTheCursorAndTheFireTogether(t *testing.T) {
	s, db := scheduleStore(t)
	job := newJob(t, s, db)
	fire := time.Date(2026, 9, 10, 0, 0, 0, 0, time.UTC)

	row, index, _, err := s.ScheduledJob().ClaimFire(
		context.Background(), job.ID, nil, fire, models.FireClaimed, "")
	if err != nil || row == nil {
		t.Fatalf("ClaimFire = (%v, %v), want a row", row, err)
	}
	if index != 1 {
		t.Fatalf("claimed index = %d, want 1", index)
	}

	got, err := s.ScheduledJob().GetByID(context.Background(), job.ID)
	if err != nil {
		t.Fatalf("GetByID: %v", err)
	}
	if got.NextIndex != 2 {
		t.Errorf("NextIndex = %d, want 2", got.NextIndex)
	}
	if got.LastFireAt == nil || !got.LastFireAt.Equal(fire) {
		t.Errorf("LastFireAt = %v, want %s", got.LastFireAt, fire)
	}
}

// A skip is terminal, so it claims too. Recording without claiming would leave
// the cursor parked, and the next tick would re-plan the same fire, hit the
// unique index and fail before its heartbeat, once per tick, forever.
func TestClaimFire_ASkipAlsoAdvancesTheCursor(t *testing.T) {
	s, db := scheduleStore(t)
	job := newJob(t, s, db)
	fire := time.Date(2026, 9, 10, 0, 0, 0, 0, time.UTC)

	if _, _, _, err := s.ScheduledJob().ClaimFire(
		context.Background(), job.ID, nil, fire, models.FireSkipped, "window closed"); err != nil {
		t.Fatalf("ClaimFire: %v", err)
	}
	got, err := s.ScheduledJob().GetByID(context.Background(), job.ID)
	if err != nil {
		t.Fatalf("GetByID: %v", err)
	}
	if got.LastFireAt == nil || !got.LastFireAt.Equal(fire) {
		t.Fatal("a skipped fire left the cursor parked")
	}
}

func TestListOpenFailures_ReturnsOnlyStillJoinableOnes(t *testing.T) {
	s, db := scheduleStore(t)
	job := newJob(t, s, db)
	now := time.Date(2026, 9, 10, 6, 0, 0, 0, time.UTC)

	open := models.ScheduledJobFire{
		JobID: job.ID, FireAt: now.Add(-2 * time.Hour),
		Status: models.FireFailed, Reason: "rpc",
	}
	closed := models.ScheduledJobFire{
		JobID: job.ID, FireAt: now.Add(-30 * time.Hour),
		Status: models.FireFailed, Reason: "rpc",
	}
	for _, f := range []models.ScheduledJobFire{open, closed} {
		if err := s.ScheduledJobFire().RecordFire(context.Background(), f); err != nil {
			t.Fatalf("RecordFire: %v", err)
		}
	}

	got, err := s.ScheduledJob().ListOpenFailures(
		context.Background(), job.ID, now, 12*time.Hour)
	if err != nil {
		t.Fatalf("ListOpenFailures: %v", err)
	}
	if len(got) != 1 || !got[0].FireAt.Equal(open.FireAt) {
		t.Fatalf("ListOpenFailures = %+v, want only the fire whose window is open", got)
	}
}

// A conflict hands back the decision somebody else recorded and does NOT
// advance next_index. This is the path a rewound cursor takes over backfilled
// history: without it the caller mints again, and every fire burns a #N.
func TestClaimFire_AConflictReturnsTheExistingDecision(t *testing.T) {
	s, db := scheduleStore(t)
	job := newJob(t, s, db)
	fire := time.Date(2026, 9, 10, 0, 0, 0, 0, time.UTC)
	ctx := context.Background()

	// Backfill wrote this fire as minted.
	if _, _, _, err := s.ScheduledJob().ClaimFire(ctx, job.ID, nil, fire, models.FireMinted, "backfill"); err != nil {
		t.Fatalf("seed: %v", err)
	}
	before, _ := s.ScheduledJob().GetByID(ctx, job.ID)

	// A rewound cursor re-plans the same fire and tries to claim it as a mint.
	rewound := fire.Add(-time.Hour)
	if err := db.Model(&models.ScheduledJob{}).Where("id = ?", job.ID).
		Update("last_fire_at", rewound).Error; err != nil {
		t.Fatalf("rewind: %v", err)
	}
	row, index, _, err := s.ScheduledJob().ClaimFire(ctx, job.ID, &rewound, fire, models.FireClaimed, "")
	if err != nil {
		t.Fatalf("ClaimFire: %v", err)
	}
	if row == nil {
		t.Fatal("returned nil; the caller cannot tell this fire is already decided")
	}
	if row.Status != models.FireMinted {
		t.Errorf("returned status %q, want minted — the caller would mint again", row.Status)
	}
	if index != 0 {
		t.Errorf("returned index %d, want 0 on a conflict", index)
	}
	after, _ := s.ScheduledJob().GetByID(ctx, job.ID)
	if after.NextIndex != before.NextIndex {
		t.Errorf("next_index moved %d -> %d on a conflict: a rewind burns a #N per fire",
			before.NextIndex, after.NextIndex)
	}
	if after.LastFireAt == nil || !after.LastFireAt.Equal(fire) {
		t.Errorf("cursor = %v, want it advanced past the fire to %s", after.LastFireAt, fire)
	}
}

// SetOutcome settles the row ClaimFire wrote. Without it every claimed fire
// stays claimed: the audit trail never names its league, and ClaimForManualMint
// refuses the row forever as possibly on the wire.
func TestSetOutcome_SettlesTheClaimedFireAndNamesItsLeague(t *testing.T) {
	s, db := scheduleStore(t)
	job := newJob(t, s, db)
	fireAt := time.Date(2026, 9, 10, 6, 0, 0, 0, time.UTC)

	row, _, claimed, err := s.ScheduledJob().ClaimFire(
		context.Background(), job.ID, job.LastFireAt, fireAt, models.FireClaimed, "")
	if err != nil || !claimed {
		t.Fatalf("ClaimFire: %v (claimed=%v)", err, claimed)
	}

	pending := uuid.New()
	if err := s.ScheduledJobFire().SetOutcome(context.Background(),
		job.ID, fireAt, models.FireMinted, "", nil, &pending); err != nil {
		t.Fatalf("SetOutcome: %v", err)
	}

	var got models.ScheduledJobFire
	if err := db.First(&got, "id = ?", row.ID).Error; err != nil {
		t.Fatalf("read back: %v", err)
	}
	if got.Status != models.FireMinted {
		t.Errorf("status = %q, want minted", got.Status)
	}
	if got.PendingLeagueID == nil || *got.PendingLeagueID != pending {
		t.Errorf("pending_league_id = %v, want %s", got.PendingLeagueID, pending)
	}
}

// It keys on the pair, not on a row id, so it must never touch another job's
// fire at the same instant.
func TestSetOutcome_LeavesAnotherJobsFireAtTheSameInstantAlone(t *testing.T) {
	s, db := scheduleStore(t)
	mine := newJob(t, s, db)
	theirs := newJob(t, s, db)
	fireAt := time.Date(2026, 9, 10, 6, 0, 0, 0, time.UTC)

	for _, j := range []*models.ScheduledJob{mine, theirs} {
		if _, _, _, err := s.ScheduledJob().ClaimFire(
			context.Background(), j.ID, j.LastFireAt, fireAt, models.FireClaimed, ""); err != nil {
			t.Fatalf("ClaimFire: %v", err)
		}
	}
	if err := s.ScheduledJobFire().SetOutcome(context.Background(),
		mine.ID, fireAt, models.FireMinted, "", nil, nil); err != nil {
		t.Fatalf("SetOutcome: %v", err)
	}

	var other models.ScheduledJobFire
	if err := db.First(&other, "job_id = ? AND fire_at = ?", theirs.ID, fireAt).Error; err != nil {
		t.Fatalf("read back: %v", err)
	}
	if other.Status != models.FireClaimed {
		t.Errorf("the other job's fire moved to %q", other.Status)
	}
}

// A fire nobody claimed has no outcome to record. Creating one here would write
// a terminal status over a claim another process still holds.
func TestSetOutcome_CreatesNothingForAFireThatWasNeverClaimed(t *testing.T) {
	s, db := scheduleStore(t)
	job := newJob(t, s, db)
	fireAt := time.Date(2026, 9, 10, 6, 0, 0, 0, time.UTC)

	if err := s.ScheduledJobFire().SetOutcome(context.Background(),
		job.ID, fireAt, models.FireMinted, "", nil, nil); err != nil {
		t.Fatalf("SetOutcome: %v", err)
	}
	var n int64
	db.Model(&models.ScheduledJobFire{}).Where("job_id = ?", job.ID).Count(&n)
	if n != 0 {
		t.Errorf("SetOutcome wrote %d rows for an unclaimed fire", n)
	}
}

// reviewedLocalDeployment is the local-evm row post_migrate.sql writes on every
// migrated database, so a test schedule can name a registered deployment.
const reviewedLocalDeployment = "lfd1_a315a38eef516559ab7e4d28f3bb9bcbc79d16d0b15e38f837bf1fb88c353b96"

// A schedule names a registered deployment, the column refuses none, and an
// edit never moves it (docs/DECISIONS.md 2026-09-23 #11 and #12).
func TestScheduleDeployment_RequiredRegisteredAndFixedOnEdit(t *testing.T) {
	s, db := scheduleStore(t)
	ctx := context.Background()
	proxy := uuid.New()
	other, err := chainidentity.EVMRegistration(big.NewInt(84532), append(proxy[:], 1, 2, 3, 4))
	if err != nil {
		t.Fatal(err)
	}
	registrar := s.(interface {
		RegisterChainDeployment(context.Context, chainidentity.Registration) error
	})
	if err := registrar.RegisterChainDeployment(ctx, other); err != nil {
		t.Fatal(err)
	}
	job := newJob(t, s, db)

	for _, statement := range []string{
		"UPDATE scheduled_jobs SET deployment_id = NULL WHERE id = ?",
		"UPDATE scheduled_jobs SET deployment_id = 'unregistered' WHERE id = ?",
	} {
		if err := db.Exec(statement, job.ID).Error; err == nil {
			t.Errorf("%s was accepted", statement)
		}
	}

	job.DeploymentID = string(other.Identity.ID)
	if err := s.ScheduledJob().Update(ctx, job); err != nil {
		t.Fatalf("Update: %v", err)
	}
	var stored models.ScheduledJob
	if err := db.First(&stored, "id = ?", job.ID).Error; err != nil {
		t.Fatal(err)
	}
	if stored.DeploymentID != reviewedLocalDeployment {
		t.Errorf("Update moved the deployment to %s; it is fixed at create", stored.DeploymentID)
	}
}
