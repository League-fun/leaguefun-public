package main

import (
	"bytes"
	"context"
	"encoding/json"
	"log"
	"os"
	"strings"
	"testing"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/logger"

	"github.com/League-fun/leaguefun/apps/api/pkg/errtrack"
	"github.com/League-fun/leaguefun/apps/api/pkg/kpireport"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
)

func TestClaimAndFinishRecomputeSQL(t *testing.T) {
	dsn := os.Getenv("TEST_MIRROR_DSN")
	if dsn == "" {
		t.Skip("set TEST_MIRROR_DSN to run the reporter recompute SQL test")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatal(err)
	}
	if sqlDB, err := st.(interface{ Gorm() *gorm.DB }).Gorm().DB(); err == nil {
		t.Cleanup(func() { _ = sqlDB.Close() })
	}
	db := st.(interface{ Gorm() *gorm.DB }).Gorm().Begin()
	if db.Error != nil {
		t.Fatal(db.Error)
	}
	t.Cleanup(func() { db.Rollback() })
	if err := db.Exec("SELECT pg_advisory_xact_lock(?)", int64(4_807_202_613)).Error; err != nil {
		t.Fatal(err)
	}

	oldStartedAt := time.Date(2026, time.November, 12, 1, 0, 0, 0, time.UTC)
	request := models.KPIRecomputeRequest{
		FromDay:     time.Date(2026, time.October, 1, 0, 0, 0, 0, time.UTC),
		ToDay:       time.Date(2026, time.October, 2, 0, 0, 0, 0, time.UTC),
		RequestedBy: "reporter-sql-test",
		StartedAt:   &oldStartedAt,
		Error:       "stale failure",
	}
	if err := db.Create(&request).Error; err != nil {
		t.Fatal(err)
	}

	claimedAt := oldStartedAt.Add(time.Hour)
	claimed, err := claimRecompute(context.Background(), db, claimedAt)
	if err != nil {
		t.Fatal(err)
	}
	if claimed == nil || claimed.ID != request.ID {
		t.Fatalf("claimed = %+v, want request %s", claimed, request.ID)
	}
	if claimed.StartedAt == nil || !claimed.StartedAt.Equal(claimedAt) || claimed.Error != "" {
		t.Fatalf("claimed = %+v, want new start time and cleared error", claimed)
	}
	var active models.KPIRecomputeRequest
	if err := db.First(&active, "id = ?", request.ID).Error; err != nil {
		t.Fatal(err)
	}
	if active.StartedAt == nil || !active.StartedAt.Equal(claimedAt) || active.Error != "" {
		t.Fatalf("stored active request = %+v, want new start time and cleared error", active)
	}

	finishedAt := claimedAt.Add(time.Hour)
	if err := finishRecompute(context.Background(), db, request.ID, finishedAt, "done with warning"); err != nil {
		t.Fatal(err)
	}
	if err := finishRecompute(context.Background(), db, request.ID, finishedAt.Add(time.Minute), "second finish"); err == nil {
		t.Fatal("second finish succeeded")
	} else if want := "is not active"; !strings.Contains(err.Error(), want) {
		t.Fatalf("second finish error = %q, want text %q", err, want)
	}
	var stored models.KPIRecomputeRequest
	if err := db.First(&stored, "id = ?", request.ID).Error; err != nil {
		t.Fatal(err)
	}
	if stored.FinishedAt == nil || !stored.FinishedAt.Equal(finishedAt) || stored.Error != "done with warning" {
		t.Fatalf("stored = %+v, want first finish values", stored)
	}
}

// The reporter polls the queue every minute, so an empty queue is its idle
// case. GORM's logger printed First's ErrRecordNotFound on each poll.
func TestClaimRecomputeOnAnEmptyQueueLogsNothing(t *testing.T) {
	dsn := os.Getenv("TEST_MIRROR_DSN")
	if dsn == "" {
		t.Skip("set TEST_MIRROR_DSN to run the reporter recompute SQL test")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	gormLog := logger.New(log.New(&out, "", 0), logger.Config{LogLevel: logger.Warn})
	db := st.(interface{ Gorm() *gorm.DB }).Gorm().Session(&gorm.Session{Logger: gormLog}).Begin()
	if db.Error != nil {
		t.Fatal(db.Error)
	}
	t.Cleanup(func() { db.Rollback() })
	if err := db.Exec("SELECT pg_advisory_xact_lock(?)", int64(4_807_202_613)).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Exec("UPDATE kpi_recompute_requests SET finished_at = now() WHERE finished_at IS NULL").Error; err != nil {
		t.Fatal(err)
	}

	claimed, err := claimRecompute(t.Context(), db, time.Now())
	if err != nil || claimed != nil {
		t.Fatalf("claimRecompute = %+v, %v; want nil, nil", claimed, err)
	}
	if out.Len() != 0 {
		t.Fatalf("an empty queue logged:\n%s", out.String())
	}
}

func TestUpsertDayKeepsStoredVisitsWhenRecomputeHasNoVisits(t *testing.T) {
	dsn := os.Getenv("TEST_MIRROR_DSN")
	if dsn == "" {
		t.Skip("set TEST_MIRROR_DSN to run the reporter recompute SQL test")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatal(err)
	}
	db := st.(interface{ Gorm() *gorm.DB }).Gorm().Begin()
	if db.Error != nil {
		t.Fatal(db.Error)
	}
	t.Cleanup(func() { db.Rollback() })
	day := time.Date(2003, 4, 5, 0, 0, 0, 0, time.UTC)
	pageViews, visits := int64(41), int64(17)
	storedRow, _ := json.Marshal(kpireport.Row{Day: day.Format(time.DateOnly), PageViews: &pageViews, Visits: &visits, VisitsSource: "web_analytics"})
	if err := db.Create(&models.KPIDay{Day: day, Row: string(storedRow), Missing: `{}`, ComputedAt: day}).Error; err != nil {
		t.Fatal(err)
	}
	if err := upsertDay(t.Context(), db, day, kpireport.Row{Day: day.Format(time.DateOnly)}, map[string]string{"visits": "Cloudflare request failed"}, day.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	var stored models.KPIDay
	if err := db.First(&stored, "day = ?", day).Error; err != nil {
		t.Fatal(err)
	}
	var row kpireport.Row
	var missing map[string]string
	if err := json.Unmarshal([]byte(stored.Row), &row); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal([]byte(stored.Missing), &missing); err != nil {
		t.Fatal(err)
	}
	if row.PageViews == nil || *row.PageViews != pageViews || row.Visits == nil || *row.Visits != visits || row.VisitsSource != "web_analytics" {
		t.Fatalf("stored row = %+v", row)
	}
	if _, found := missing["visits"]; found {
		t.Fatalf("missing = %#v", missing)
	}
}

func TestStoredReporterErrorsAreScrubbed(t *testing.T) {
	dsn := os.Getenv("TEST_MIRROR_DSN")
	if dsn == "" {
		t.Skip("set TEST_MIRROR_DSN to run the reporter recompute SQL test")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatal(err)
	}
	db := st.(interface{ Gorm() *gorm.DB }).Gorm().Begin()
	if db.Error != nil {
		t.Fatal(db.Error)
	}
	t.Cleanup(func() { db.Rollback() })
	const rpcURL = "https://rpc.example.invalid/v2/reporter-secret-0123456789"
	errtrack.RegisterSecrets(rpcURL)
	failure := `Post "` + rpcURL + `": context deadline exceeded`

	day := time.Date(2003, 4, 6, 0, 0, 0, 0, time.UTC)
	if err := upsertDay(t.Context(), db, day, kpireport.Row{Day: day.Format(time.DateOnly)}, map[string]string{"deposit_count": failure}, day); err != nil {
		t.Fatal(err)
	}
	var storedDay models.KPIDay
	if err := db.First(&storedDay, "day = ?", day).Error; err != nil {
		t.Fatal(err)
	}
	if strings.Contains(storedDay.Missing, "reporter-secret") || !strings.Contains(storedDay.Missing, "deadline exceeded") {
		t.Fatalf("stored missing = %s, want the cause without the URL key", storedDay.Missing)
	}

	startedAt := day.Add(time.Hour)
	request := models.KPIRecomputeRequest{FromDay: day, ToDay: day, RequestedBy: "reporter-scrub-test", StartedAt: &startedAt}
	if err := db.Create(&request).Error; err != nil {
		t.Fatal(err)
	}
	if err := finishRecompute(t.Context(), db, request.ID, startedAt.Add(time.Minute), failure); err != nil {
		t.Fatal(err)
	}
	var storedRequest models.KPIRecomputeRequest
	if err := db.First(&storedRequest, "id = ?", request.ID).Error; err != nil {
		t.Fatal(err)
	}
	if strings.Contains(storedRequest.Error, "reporter-secret") || !strings.Contains(storedRequest.Error, "deadline exceeded") {
		t.Fatalf("stored request error = %q, want the cause without the URL key", storedRequest.Error)
	}
}
