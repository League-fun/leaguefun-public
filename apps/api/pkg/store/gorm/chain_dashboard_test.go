package gormstore

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/google/uuid"
)

type dashboardScheduleRepoFake struct {
	enabled  []models.ScheduledJob
	oneShots []models.ScheduledJob
	failures map[uuid.UUID][]models.ScheduledJobFire
}

func (fake dashboardScheduleRepoFake) ListEnabled(context.Context) ([]models.ScheduledJob, error) {
	return fake.enabled, nil
}

func (fake dashboardScheduleRepoFake) ListOneShotDue(context.Context) ([]models.ScheduledJob, error) {
	return fake.oneShots, nil
}

func (fake dashboardScheduleRepoFake) ListOpenFailures(_ context.Context, jobID uuid.UUID, _ time.Time, _ time.Duration) ([]models.ScheduledJobFire, error) {
	return fake.failures[jobID], nil
}

func TestChainDashboardQueriesUseAliasesAndTypedOperationWindow(t *testing.T) {
	if !strings.Contains(sponsoredLeaguesSelect, "native_league_reference AS native_reference") {
		t.Fatalf("sponsored select lacks native reference alias: %s", sponsoredLeaguesSelect)
	}
	if strings.Count(dashboardOperationsSQL, "?::timestamptz") != 4 {
		t.Fatalf("operation window lacks typed timestamps: %s", dashboardOperationsSQL)
	}
}

func TestLoadDashboardSchedulesUsesEnabledAndOneShotDueRepositories(t *testing.T) {
	recurringID, oneShotID := uuid.New(), uuid.New()
	recurring := models.ScheduledJob{ID: recurringID, DeploymentID: "base", Enabled: true}
	oneShot := models.ScheduledJob{ID: oneShotID, DeploymentID: "base", OneShot: true}
	repo := dashboardScheduleRepoFake{
		enabled: []models.ScheduledJob{recurring}, oneShots: []models.ScheduledJob{oneShot},
		failures: map[uuid.UUID][]models.ScheduledJobFire{
			recurringID: {{JobID: recurringID, Status: models.FireFailed}, {JobID: recurringID, Status: models.FireClaimed}},
			oneShotID:   {{JobID: oneShotID, Status: models.FireFailed}},
		},
	}
	jobs, failures, err := loadDashboardSchedules(context.Background(), repo, "base", time.Now())
	if err != nil || len(jobs) != 2 || len(failures) != 2 {
		t.Fatalf("jobs/failures/error = %d/%d/%v", len(jobs), len(failures), err)
	}
}

func TestLoadDashboardSchedulesExcludesDisabledRecurringJob(t *testing.T) {
	id := uuid.New()
	repo := dashboardScheduleRepoFake{failures: map[uuid.UUID][]models.ScheduledJobFire{
		id: {{JobID: id, Status: models.FireFailed}},
	}}
	jobs, failures, err := loadDashboardSchedules(context.Background(), repo, "base", time.Now())
	if err != nil || len(jobs) != 0 || len(failures) != 0 {
		t.Fatalf("jobs/failures/error = %d/%d/%v", len(jobs), len(failures), err)
	}
}

func TestLoadDashboardSchedulesExcludesClaimedFire(t *testing.T) {
	id := uuid.New()
	job := models.ScheduledJob{ID: id, DeploymentID: "base", Enabled: true}
	repo := dashboardScheduleRepoFake{
		enabled: []models.ScheduledJob{job},
		failures: map[uuid.UUID][]models.ScheduledJobFire{
			id: {{JobID: id, Status: models.FireClaimed}},
		},
	}
	_, failures, err := loadDashboardSchedules(context.Background(), repo, "base", time.Now())
	if err != nil || len(failures) != 0 {
		t.Fatalf("failures/error = %d/%v", len(failures), err)
	}
}
