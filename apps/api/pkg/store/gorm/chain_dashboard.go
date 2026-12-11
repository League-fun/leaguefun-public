package gormstore

import (
	"context"
	"fmt"
	"math/big"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/chaindashboarddata"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/google/uuid"
)

// The Sponsorship tab lists leagues that ended within this window, newest
// first. Only open leagues feed the gap totals, and they are the newest rows.
const (
	sponsoredLeagueHistory = 30 * 24 * time.Hour
	sponsoredLeagueLimit   = 200
)

type chainDashboardOperationCount struct {
	Count uint64
}

const sponsoredLeaguesSelect = `l.id, l.name, l.native_league_reference AS native_reference, l.contract_league_id,
			l.sponsor_requested_usdt AS sponsor_requested_cents,
			l.sponsor_amount_usdt AS sponsor_applied_cents, l.enrollment_end,
			l.end_time, l.cancelled_at,
			(SELECT COUNT(*) FROM league_participants p WHERE p.league_id = l.id) AS participant_count`

const dashboardOperationsSQL = `
	SELECT COUNT(*) AS count
	FROM (
		SELECT f.updated_at AS operation_at
		FROM scheduled_job_fires f
		JOIN scheduled_jobs j ON j.id = f.job_id
		WHERE j.deployment_id = ? AND f.status = ?
		  AND f.updated_at >= ?::timestamptz AND f.updated_at <= ?::timestamptz
		UNION ALL
		SELECT sl.published_at AS operation_at
		FROM settlement_lists sl
		JOIN leagues l ON l.id = sl.league_id
		WHERE l.deployment_id = ? AND sl.publish_tx IS NOT NULL
		  AND sl.published_at >= ?::timestamptz AND sl.published_at <= ?::timestamptz
	) operations`

// Snapshot reads the durable inputs for one deployment's dashboard.
func (s *gormStore) Snapshot(ctx context.Context, deploymentID string, now time.Time) (chaindashboarddata.Snapshot, error) {
	snapshot := chaindashboarddata.Snapshot{OpenPrizePool: new(big.Int)}
	jobs, failures, err := loadDashboardSchedules(ctx, &gormScheduledJobRepo{db: s.db}, deploymentID, now)
	if err != nil {
		return snapshot, err
	}
	snapshot.Jobs, snapshot.OpenFailures = jobs, failures
	if err := s.db.WithContext(ctx).Table("leagues AS l").
		Select(sponsoredLeaguesSelect).
		Where("l.deployment_id = ? AND l.sponsor_requested_usdt > 0 AND l.end_time > ?::timestamptz", deploymentID, now.Add(-sponsoredLeagueHistory)).
		Order("l.enrollment_end DESC").
		Limit(sponsoredLeagueLimit).
		Scan(&snapshot.Sponsored).Error; err != nil {
		return snapshot, err
	}
	var pool string
	if err := s.db.WithContext(ctx).Table("leagues").
		Select("COALESCE(SUM(CAST(prize_pool AS NUMERIC)), 0)::text").
		Where("deployment_id = ? AND end_time > ? AND cancelled_at IS NULL", deploymentID, now).
		Scan(&pool).Error; err != nil {
		return snapshot, err
	}
	if _, ok := snapshot.OpenPrizePool.SetString(pool, 10); !ok {
		return snapshot, fmt.Errorf("open prize pool %q is not an integer", pool)
	}
	start := now.Add(-7 * 24 * time.Hour)
	var operations chainDashboardOperationCount
	if err := s.db.WithContext(ctx).Raw(
		dashboardOperationsSQL,
		deploymentID, models.FireMinted, start, now,
		deploymentID, start, now,
	).Scan(&operations).Error; err != nil {
		return snapshot, err
	}
	snapshot.OperationCount = operations.Count
	return snapshot, nil
}

type dashboardScheduleRepo interface {
	ListEnabled(ctx context.Context) ([]models.ScheduledJob, error)
	ListOneShotDue(ctx context.Context) ([]models.ScheduledJob, error)
	ListOpenFailures(ctx context.Context, jobID uuid.UUID, now time.Time, enrollment time.Duration) ([]models.ScheduledJobFire, error)
}

func loadDashboardSchedules(ctx context.Context, repo dashboardScheduleRepo, deploymentID string, now time.Time) ([]models.ScheduledJob, []models.ScheduledJobFire, error) {
	enabled, err := repo.ListEnabled(ctx)
	if err != nil {
		return nil, nil, err
	}
	oneShots, err := repo.ListOneShotDue(ctx)
	if err != nil {
		return nil, nil, err
	}
	jobs := make([]models.ScheduledJob, 0, len(enabled)+len(oneShots))
	seen := make(map[uuid.UUID]bool, len(enabled)+len(oneShots))
	for _, candidates := range [][]models.ScheduledJob{enabled, oneShots} {
		for _, job := range candidates {
			if job.DeploymentID != deploymentID || seen[job.ID] {
				continue
			}
			seen[job.ID] = true
			jobs = append(jobs, job)
		}
	}
	failures := []models.ScheduledJobFire{}
	for _, job := range jobs {
		open, listErr := repo.ListOpenFailures(ctx, job.ID, now, time.Duration(job.EnrollmentDurationNs))
		if listErr != nil {
			return nil, nil, listErr
		}
		for _, fire := range open {
			if fire.Status == models.FireFailed {
				failures = append(failures, fire)
			}
		}
	}
	return jobs, failures, nil
}

var _ chaindashboarddata.Store = (*gormStore)(nil)
var _ dashboardScheduleRepo = (store.ScheduledJobRepo)(nil)
