package main

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

type scheduleBotFakeStore struct {
	store.Store
	job      models.ScheduledJob
	alloc    *models.BotAllocation
	applied  *store.BotPlan
	jobErr   error
	allocErr error
	applyErr error
}

func (s *scheduleBotFakeStore) ScheduledJob() store.ScheduledJobRepo {
	return &scheduleBotFakeJobs{s: s}
}

func (s *scheduleBotFakeStore) Bot() store.BotRepo { return &scheduleBotFakeRepo{s: s} }

type scheduleBotFakeJobs struct {
	store.ScheduledJobRepo
	s *scheduleBotFakeStore
}

func (r *scheduleBotFakeJobs) GetByID(context.Context, uuid.UUID) (*models.ScheduledJob, error) {
	if r.s.jobErr != nil {
		return nil, r.s.jobErr
	}
	job := r.s.job
	return &job, nil
}

type scheduleBotFakeRepo struct {
	store.BotRepo
	s *scheduleBotFakeStore
}

func (r *scheduleBotFakeRepo) GetAllocation(context.Context, models.GameMode, uuid.UUID) (models.BotAllocation, bool, error) {
	if r.s.allocErr != nil {
		return models.BotAllocation{}, false, r.s.allocErr
	}
	if r.s.alloc == nil {
		return models.BotAllocation{}, false, nil
	}
	return *r.s.alloc, true, nil
}

func (r *scheduleBotFakeRepo) IdleBots(context.Context, models.GameMode, uuid.UUID, int) ([]models.User, error) {
	return nil, nil
}

func (r *scheduleBotFakeRepo) NameSample(context.Context, int) (store.BotNameSample, error) {
	return store.BotNameSample{
		RealUsernames: []string{"Degen Gino", "satoshi_fan99"},
		RealPfps:      []int{1, 4},
		AllUsernames:  []string{"Degen Gino", "satoshi_fan99"},
	}, nil
}

func (r *scheduleBotFakeRepo) ApplyPlan(_ context.Context, plan store.BotPlan) error {
	if r.s.applyErr != nil {
		return r.s.applyErr
	}
	copied := plan
	r.s.applied = &copied
	alloc := plan.Allocation
	r.s.alloc = &alloc
	return nil
}

func xpOnlyScheduledLeague(now time.Time, jobID uuid.UUID) models.League {
	id := uint64(42)
	return models.League{
		ID:               models.LeagueID(uuid.New()),
		Name:             "XP Rush - #1",
		EntryFee:         0,
		PrizePool:        "0",
		ContractLeagueID: &id,
		SupportedCoins:   pgarray.StringArray{"bitcoin", "ethereum", "solana", "dogecoin", "cardano"},
		EnrollmentStart:  now.Add(time.Hour),
		EnrollmentEnd:    now.Add(12 * time.Hour),
		ScheduleJobID:    &jobID,
	}
}

func TestApplyScheduledBots_PlansTheScheduleCount(t *testing.T) {
	now := time.Date(2026, 12, 4, 10, 0, 0, 0, time.UTC)
	jobID := uuid.New()
	fs := &scheduleBotFakeStore{
		job: models.ScheduledJob{ID: jobID, BotCount: 3},
	}
	league := xpOnlyScheduledLeague(now, jobID)

	applyScheduledBots(context.Background(), fs, league, now)

	if fs.applied == nil {
		t.Fatal("no bot plan was applied")
	}
	if fs.applied.Allocation.TargetCount != 3 {
		t.Errorf("target = %d, want 3", fs.applied.Allocation.TargetCount)
	}
	if len(fs.applied.Add) != 3 || len(fs.applied.NewBots) != 3 {
		t.Errorf("add=%d new=%d, want 3 of each", len(fs.applied.Add), len(fs.applied.NewBots))
	}
	if fs.applied.Allocation.UpdatedBy != "scheduler" {
		t.Errorf("updated_by = %q, want scheduler", fs.applied.Allocation.UpdatedBy)
	}
}

func TestApplyScheduledBots_SkipsWhenCountIsZeroOrPlanExists(t *testing.T) {
	now := time.Date(2026, 12, 4, 10, 0, 0, 0, time.UTC)
	jobID := uuid.New()
	league := xpOnlyScheduledLeague(now, jobID)

	zero := &scheduleBotFakeStore{job: models.ScheduledJob{ID: jobID, BotCount: 0}}
	applyScheduledBots(context.Background(), zero, league, now)
	if zero.applied != nil {
		t.Error("a zero bot_count applied a plan")
	}

	existing := &scheduleBotFakeStore{
		job:   models.ScheduledJob{ID: jobID, BotCount: 10},
		alloc: &models.BotAllocation{TargetCount: 10},
	}
	applyScheduledBots(context.Background(), existing, league, now)
	if existing.applied != nil {
		t.Error("an existing allocation was overwritten")
	}
}

func TestApplyScheduledBots_SkipsAPaidLeague(t *testing.T) {
	now := time.Date(2026, 12, 4, 10, 0, 0, 0, time.UTC)
	jobID := uuid.New()
	fs := &scheduleBotFakeStore{job: models.ScheduledJob{ID: jobID, BotCount: 5}}
	league := xpOnlyScheduledLeague(now, jobID)
	league.EntryFee = 500

	applyScheduledBots(context.Background(), fs, league, now)
	if fs.applied != nil {
		t.Error("bots were planned into a paid league")
	}
}

func TestApplyScheduledBots_NoScheduleIsANoOp(t *testing.T) {
	now := time.Date(2026, 12, 4, 10, 0, 0, 0, time.UTC)
	fs := &scheduleBotFakeStore{job: models.ScheduledJob{BotCount: 5}}
	league := xpOnlyScheduledLeague(now, uuid.New())
	league.ScheduleJobID = nil

	applyScheduledBots(context.Background(), fs, league, now)
	if fs.applied != nil {
		t.Error("a custom league got schedule bots")
	}
}

func TestApplyScheduledBots_JobReadErrorIsSwallowed(t *testing.T) {
	now := time.Date(2026, 12, 4, 10, 0, 0, 0, time.UTC)
	jobID := uuid.New()
	fs := &scheduleBotFakeStore{jobErr: errors.New("db down")}
	league := xpOnlyScheduledLeague(now, jobID)

	applyScheduledBots(context.Background(), fs, league, now)
	if fs.applied != nil {
		t.Error("a failed job read applied bots")
	}
}
