package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"github.com/League-fun/leaguefun/apps/api/pkg/errtrack"
	"github.com/League-fun/leaguefun/apps/api/pkg/kpireport"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

const (
	restateDays                = 7
	defaultReporterStepTimeout = 20 * time.Minute
)

var (
	errWalletSync    = errors.New("wallet sync")
	errBaseIndexer   = errors.New("base transfer indexer")
	errSolanaIndexer = errors.New("Solana transfer indexer")
)

type Deps struct {
	DB                   *gorm.DB
	LaunchDate           time.Time
	StepTimeout          time.Duration
	Logger               *slog.Logger
	SyncWallets          func(context.Context) error
	IndexBaseTransfers   func(context.Context) error
	IndexSolanaTransfers func(ctx context.Context, now time.Time, force bool) error
	ComputeDay           func(context.Context, time.Time) (kpireport.Row, map[string]string, error)
	LoadExisting         func(context.Context) (map[string]bool, error)
	UpsertDay            func(context.Context, time.Time, kpireport.Row, map[string]string, time.Time) error
	ClaimRecompute       func(context.Context, time.Time) (*models.KPIRecomputeRequest, error)
	FinishRecompute      func(context.Context, uuid.UUID, time.Time, string) error
}

func DaysToCompute(existing map[string]bool, launch, now time.Time) []time.Time {
	today := utcDay(now)
	first := utcDay(launch)
	restateFrom := today.AddDate(0, 0, -restateDays)
	var days []time.Time
	for day := first; day.Before(today); day = day.AddDate(0, 0, 1) {
		if !existing[day.Format(time.DateOnly)] || !day.Before(restateFrom) {
			days = append(days, day)
		}
	}
	return days
}

func RunOnce(ctx context.Context, deps Deps, now time.Time) error {
	deps = withDefaultDatabaseOperations(deps, now)
	runErrors, stepFailures := runInputSteps(ctx, deps, now, false)
	stepTimeout := reporterStepTimeout(deps)
	logger := reporterLogger(deps)

	loadCtx, cancelLoad := context.WithTimeout(ctx, stepTimeout)
	existing, err := deps.LoadExisting(loadCtx)
	cancelLoad()
	if err != nil {
		err = fmt.Errorf("load existing KPI days: %w", err)
		logger.Error("reporter step failed", "step", "load_existing", "error", err)
		return errors.Join(append(runErrors, err)...)
	}
	runErrors = append(runErrors, computeDays(ctx, deps, now, DaysToCompute(existing, deps.LaunchDate, now), stepFailures)...)
	return errors.Join(runErrors...)
}

func RunPendingRecompute(ctx context.Context, deps Deps, now time.Time) (bool, error) {
	deps = withDefaultDatabaseOperations(deps, now)
	stepTimeout := reporterStepTimeout(deps)
	claimCtx, cancelClaim := context.WithTimeout(ctx, stepTimeout)
	request, err := deps.ClaimRecompute(claimCtx, now.UTC())
	cancelClaim()
	if err != nil {
		return false, fmt.Errorf("claim KPI recompute request: %w", err)
	}
	if request == nil {
		return false, nil
	}

	runErrors, stepFailures := runInputSteps(ctx, deps, now, true)
	days := daysInRange(request.FromDay, request.ToDay)
	runErrors = append(runErrors, computeDays(ctx, deps, now, days, stepFailures)...)
	runErr := errors.Join(runErrors...)
	errorText := recomputeFailureSummary(runErrors)
	finishCtx, cancelFinish := context.WithTimeout(ctx, stepTimeout)
	finishErr := deps.FinishRecompute(finishCtx, request.ID, now.UTC(), errorText)
	cancelFinish()
	if finishErr != nil {
		finishErr = fmt.Errorf("finish KPI recompute request: %w", finishErr)
	}
	return true, errors.Join(runErr, finishErr)
}

func recomputeFailureSummary(runErrors []error) string {
	var failures []string
	for _, runErr := range runErrors {
		name := "daily KPI recompute"
		for _, step := range []error{errWalletSync, errBaseIndexer, errSolanaIndexer} {
			if errors.Is(runErr, step) {
				name = step.Error()
				break
			}
		}
		if !slices.Contains(failures, name) {
			failures = append(failures, name)
		}
	}
	return strings.Join(failures, "; ")
}

func RunLoop(ctx context.Context, deps Deps, interval, requestPollInterval time.Duration, now func() time.Time) {
	if now == nil {
		now = time.Now
	}
	logger := reporterLogger(deps)
	runPending := func(at time.Time) {
		_, err := RunPendingRecompute(ctx, deps, at)
		if err != nil {
			logger.Error("reporter recompute completed with errors", "error", err)
		}
	}
	runRegular := func(at time.Time) {
		if err := RunOnce(ctx, deps, at); err != nil {
			logger.Error("reporter run completed with errors", "error", err)
		}
	}
	bootTime := now()
	runPending(bootTime)
	runRegular(bootTime)

	hourly := time.NewTicker(interval)
	requests := time.NewTicker(requestPollInterval)
	defer hourly.Stop()
	defer requests.Stop()
	for {
		select {
		case at := <-hourly.C:
			runPending(at)
			runRegular(at)
		case at := <-requests.C:
			runPending(at)
		case <-ctx.Done():
			return
		}
	}
}

func runInputSteps(ctx context.Context, deps Deps, now time.Time, forceSolanaPoll bool) ([]error, map[string]string) {
	stepTimeout := reporterStepTimeout(deps)
	logger := reporterLogger(deps)

	var runErrors []error
	stepFailures := make(map[string]string)
	runStep := func(name string, sentinel error, step func(context.Context) error) {
		if step == nil {
			return
		}
		stepCtx, cancel := context.WithTimeout(ctx, stepTimeout)
		err := step(stepCtx)
		cancel()
		if err != nil {
			wrapped := fmt.Errorf("%w: %w", sentinel, err)
			runErrors = append(runErrors, wrapped)
			stepFailures[name] = sentinel.Error() + " failed during reporter run"
			logger.Error("reporter step failed", "step", name, "error", err)
		}
	}
	runStep("wallet_sync", errWalletSync, deps.SyncWallets)
	runStep("base_indexer", errBaseIndexer, deps.IndexBaseTransfers)
	if deps.IndexSolanaTransfers != nil {
		runStep("solana_indexer", errSolanaIndexer, func(stepCtx context.Context) error {
			return deps.IndexSolanaTransfers(stepCtx, now, forceSolanaPoll)
		})
	}
	return runErrors, stepFailures
}

func computeDays(ctx context.Context, deps Deps, now time.Time, days []time.Time, stepFailures map[string]string) []error {
	stepTimeout := reporterStepTimeout(deps)
	logger := reporterLogger(deps)
	var runErrors []error
	for _, day := range days {
		computeCtx, cancelCompute := context.WithTimeout(ctx, stepTimeout)
		row, missing, computeErr := deps.ComputeDay(computeCtx, day)
		cancelCompute()
		if computeErr != nil {
			wrapped := fmt.Errorf("compute KPI day %s: %w", day.Format(time.DateOnly), computeErr)
			runErrors = append(runErrors, wrapped)
			logger.Error("reporter day failed", "day", day.Format(time.DateOnly), "error", computeErr)
			continue
		}
		missing = addAffectedStepFailures(missing, stepFailures)
		upsertCtx, cancelUpsert := context.WithTimeout(ctx, stepTimeout)
		upsertErr := deps.UpsertDay(upsertCtx, day, row, missing, now.UTC())
		cancelUpsert()
		if upsertErr != nil {
			wrapped := fmt.Errorf("store KPI day %s: %w", day.Format(time.DateOnly), upsertErr)
			runErrors = append(runErrors, wrapped)
			logger.Error("reporter day failed", "day", day.Format(time.DateOnly), "error", upsertErr)
			continue
		}
		logger.Info("computed KPI day", "day", day.Format(time.DateOnly), "missing", len(missing))
	}
	return runErrors
}

func reporterStepTimeout(deps Deps) time.Duration {
	if deps.StepTimeout > 0 {
		return deps.StepTimeout
	}
	return defaultReporterStepTimeout
}

func reporterLogger(deps Deps) *slog.Logger {
	if deps.Logger != nil {
		return deps.Logger
	}
	return slog.Default()
}

func daysInRange(from, to time.Time) []time.Time {
	var days []time.Time
	for day := utcDay(from); !day.After(utcDay(to)); day = day.AddDate(0, 0, 1) {
		days = append(days, day)
	}
	return days
}

func utcDay(value time.Time) time.Time {
	value = value.UTC()
	return time.Date(value.Year(), value.Month(), value.Day(), 0, 0, 0, 0, time.UTC)
}

func addAffectedStepFailures(missing, failures map[string]string) map[string]string {
	if missing == nil {
		missing = make(map[string]string)
	}
	// A failed indexer marks every day: its chain cursor can still cover a
	// wallet that the same run's wallet sync added, so coverage reads complete.
	for _, name := range []string{"base_indexer", "solana_indexer"} {
		if reason := failures[name]; reason != "" {
			missing[name] = reason
		}
	}
	if reason := failures["wallet_sync"]; reason != "" &&
		strings.Contains(missing["deposit_count"], kpireport.CoverageReasonWalletSync) {
		missing["wallet_sync"] = reason
	}
	return missing
}

func withDefaultDatabaseOperations(deps Deps, now time.Time) Deps {
	if deps.LoadExisting == nil {
		deps.LoadExisting = func(ctx context.Context) (map[string]bool, error) {
			return loadExistingDays(ctx, deps.DB)
		}
	}
	if deps.UpsertDay == nil {
		deps.UpsertDay = func(ctx context.Context, day time.Time, row kpireport.Row, missing map[string]string, computedAt time.Time) error {
			return upsertDay(ctx, deps.DB, day, row, missing, computedAt)
		}
	}
	if deps.ClaimRecompute == nil {
		deps.ClaimRecompute = func(ctx context.Context, startedAt time.Time) (*models.KPIRecomputeRequest, error) {
			return claimRecompute(ctx, deps.DB, startedAt)
		}
	}
	if deps.FinishRecompute == nil {
		deps.FinishRecompute = func(ctx context.Context, id uuid.UUID, finishedAt time.Time, runError string) error {
			return finishRecompute(ctx, deps.DB, id, finishedAt, runError)
		}
	}
	return deps
}

func claimRecompute(ctx context.Context, db *gorm.DB, startedAt time.Time) (*models.KPIRecomputeRequest, error) {
	if db == nil {
		return nil, errors.New("reporter database is nil")
	}
	var request models.KPIRecomputeRequest
	err := db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		// Find, not First: an empty queue is the idle case of every poll, and
		// GORM's logger prints First's ErrRecordNotFound as an error.
		result := tx.Clauses(clause.Locking{Strength: "UPDATE"}).
			Where("finished_at IS NULL").Order("requested_at ASC, id ASC").Limit(1).Find(&request)
		if result.Error != nil || result.RowsAffected == 0 {
			return result.Error
		}
		startedAt = startedAt.UTC()
		if err := tx.Model(&request).Updates(map[string]any{"started_at": startedAt, "error": ""}).Error; err != nil {
			return err
		}
		request.StartedAt = &startedAt
		return nil
	})
	if err != nil || request.ID == uuid.Nil {
		return nil, err
	}
	return &request, nil
}

func finishRecompute(ctx context.Context, db *gorm.DB, id uuid.UUID, finishedAt time.Time, runError string) error {
	if db == nil {
		return errors.New("reporter database is nil")
	}
	result := db.WithContext(ctx).Model(&models.KPIRecomputeRequest{}).
		Where("id = ? AND finished_at IS NULL", id).
		Updates(map[string]any{"finished_at": finishedAt.UTC(), "error": errtrack.ScrubString(runError)})
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return fmt.Errorf("KPI recompute request %s is not active", id)
	}
	return nil
}

func loadExistingDays(ctx context.Context, db *gorm.DB) (map[string]bool, error) {
	if db == nil {
		return nil, errors.New("reporter database is nil")
	}
	var rows []models.KPIDay
	if err := db.WithContext(ctx).Select("day", "missing").Find(&rows).Error; err != nil {
		return nil, err
	}
	return existingDaysFromRows(rows)
}

func existingDaysFromRows(rows []models.KPIDay) (map[string]bool, error) {
	existing := make(map[string]bool, len(rows))
	for _, row := range rows {
		missing := make(map[string]string)
		if err := json.Unmarshal([]byte(row.Missing), &missing); err != nil {
			return nil, fmt.Errorf("decode missing values for %s: %w", row.Day.UTC().Format(time.DateOnly), err)
		}
		existing[row.Day.UTC().Format(time.DateOnly)] = !hasRecoverableMissing(missing)
	}
	return existing, nil
}

func hasRecoverableMissing(missing map[string]string) bool {
	for key, reason := range missing {
		if key == "wallet_sync" || key == "base_indexer" || key == "solana_indexer" {
			return true
		}
		if strings.Contains(reason, kpireport.CoverageReasonBaseTransferIndex) ||
			strings.Contains(reason, kpireport.CoverageReasonSolanaTransferIndex) ||
			strings.Contains(reason, kpireport.CoverageReasonWalletSync) {
			return true
		}
	}
	return false
}

// scrubbedReasons copies missing with each reason scrubbed: a reason can be a
// client error that quotes a URL and its key, and kpi_days is readable by
// lf_observer (docs/DECISIONS.md 2026-11-10, row 2).
func scrubbedReasons(missing map[string]string) map[string]string {
	out := make(map[string]string, len(missing))
	for name, reason := range missing {
		out[name] = errtrack.ScrubString(reason)
	}
	return out
}

func upsertDay(ctx context.Context, db *gorm.DB, day time.Time, row kpireport.Row, missing map[string]string, computedAt time.Time) error {
	if db == nil {
		return errors.New("reporter database is nil")
	}
	return db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		if _, visitsMissing := missing["visits"]; visitsMissing {
			var existing models.KPIDay
			err := tx.Where("day = ?", utcDay(day)).Take(&existing).Error
			if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
				return fmt.Errorf("load stored visits: %w", err)
			}
			if err == nil {
				var stored kpireport.Row
				if err := json.Unmarshal([]byte(existing.Row), &stored); err != nil {
					return fmt.Errorf("decode stored visits: %w", err)
				}
				if stored.PageViews != nil && stored.Visits != nil && stored.VisitsSource != "" {
					row.PageViews, row.Visits, row.VisitsSource = stored.PageViews, stored.Visits, stored.VisitsSource
					delete(missing, "visits")
				}
			}
		}
		rowJSON, err := json.Marshal(row)
		if err != nil {
			return fmt.Errorf("encode row: %w", err)
		}
		missingJSON, err := json.Marshal(scrubbedReasons(missing))
		if err != nil {
			return fmt.Errorf("encode missing metrics: %w", err)
		}
		record := models.KPIDay{
			Day: utcDay(day), Row: string(rowJSON), Missing: string(missingJSON), ComputedAt: computedAt,
		}
		return tx.Clauses(clause.OnConflict{
			Columns:   []clause.Column{{Name: "day"}},
			DoUpdates: clause.AssignmentColumns([]string{"row", "missing", "computed_at"}),
		}).Create(&record).Error
	})
}
