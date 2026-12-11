package gormstore_test

import (
	"context"
	"encoding/binary"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
)

func TestKPIDayListByRange(t *testing.T) {
	dsn := os.Getenv("TEST_MIRROR_DSN")
	if dsn == "" {
		t.Skip("set TEST_MIRROR_DSN to run the KPI report store test")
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

	id := uuid.New()
	year := 3000 + int(binary.BigEndian.Uint32(id[:4])%7000)
	month := time.Month(id[4]%12 + 1)
	start := time.Date(year, month, 1, 0, 0, 0, 0, time.UTC)
	end := start.AddDate(0, 1, 0)
	first := start.AddDate(0, 0, 2)
	second := start.AddDate(0, 0, 3)
	outside := end
	for _, day := range []time.Time{second, outside, first} {
		if err := db.Create(&models.KPIDay{Day: day, Row: `{"day":"test"}`, Missing: `{}`, ComputedAt: day}).Error; err != nil {
			t.Fatal(err)
		}
	}
	reportStore := gormstore.NewStoreFromDB(db).(store.KPIDayStore)
	rows, err := reportStore.KPIDay().ListByRange(context.Background(), start, end)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 2 || !rows[0].Day.Equal(first) || !rows[1].Day.Equal(second) {
		t.Fatalf("rows = %+v, want %s then %s", rows, first, second)
	}
}

func TestKPIRecomputeRequestAllowsOneActiveRequest(t *testing.T) {
	dsn := os.Getenv("TEST_MIRROR_DSN")
	if dsn == "" {
		t.Skip("set TEST_MIRROR_DSN to run the KPI report store test")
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
	reportStore := gormstore.NewStoreFromDB(db).(store.KPIDayStore)
	repo := reportStore.KPIDay()
	start := time.Date(9000+time.Now().Nanosecond()%500, time.January, 1, 0, 0, 0, 0, time.UTC)
	requestedAt := time.Now().UTC().Add(-time.Minute)

	first, created, err := repo.CreateRecompute(context.Background(), models.KPIRecomputeRequest{
		FromDay: start, ToDay: start.AddDate(0, 0, 1), RequestedBy: "first-admin", RequestedAt: requestedAt,
	})
	if err != nil || !created {
		t.Fatalf("first CreateRecompute() = %t, %v", created, err)
	}
	_, created, err = repo.CreateRecompute(context.Background(), models.KPIRecomputeRequest{
		FromDay: start, ToDay: start.AddDate(0, 0, 2), RequestedBy: "second-admin", RequestedAt: requestedAt.Add(time.Second),
	})
	if err != nil || created {
		t.Fatalf("active CreateRecompute() = %t, %v; want conflict", created, err)
	}
	finished := start.Add(time.Hour)
	if err := db.Model(&models.KPIRecomputeRequest{}).Where("id = ?", first.ID).Update("finished_at", finished).Error; err != nil {
		t.Fatal(err)
	}
	second, created, err := repo.CreateRecompute(context.Background(), models.KPIRecomputeRequest{
		FromDay: start, ToDay: start.AddDate(0, 0, 2), RequestedBy: "second-admin", RequestedAt: requestedAt.Add(time.Second),
	})
	if err != nil || !created {
		t.Fatalf("finished CreateRecompute() = %t, %v", created, err)
	}
	latest, found, err := repo.LatestRecompute(context.Background())
	if err != nil || !found || latest.ID != second.ID {
		t.Fatalf("LatestRecompute() = %+v, %t, %v; want %s", latest, found, err, second.ID)
	}
}
